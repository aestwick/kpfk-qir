import { describe, it, expect, vi, beforeEach } from 'vitest'

const settings = vi.hoisted(() => ({
  paused: false,
  enabled: false,
}))

// A tiny Redis stand-in for the shared per-station back-off.
const redis = vi.hoisted(() => {
  const kv = new Map<string, string>()
  return {
    kv,
    client: {
      get: async (k: string) => kv.get(k) ?? null,
      set: async (k: string, v: string) => (kv.set(k, v), 'OK'),
      del: async (k: string) => (kv.delete(k) ? 1 : 0),
    },
  }
})
vi.mock('../lib/redis', () => ({ getRedis: () => redis.client }))
vi.mock('../lib/supabase', () => ({ supabaseAdmin: {} }))
vi.mock('../lib/stations', () => ({ listStationIds: vi.fn(async () => ['s1', 's2']) }))
vi.mock('../lib/settings', () => ({
  isPipelinePaused: vi.fn(async () => settings.paused),
  isCorrectionsBackfillEnabled: vi.fn(async () => settings.enabled),
  getCorrectionsBackfillRuleIds: vi.fn(async () => null),
  getCorrectionsBackfillThrottle: vi.fn(async () => ({ batchSize: 10, delayMs: 2000 })),
}))
vi.mock('../lib/queue', () => ({ correctionsQueue: { add: vi.fn(async () => ({})) } }))
vi.mock('../lib/corrections-api', () => ({ enqueueCorrectionsBackfill: vi.fn(async () => 'queued') }))
vi.mock('../lib/audit', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { CORRECTIONS_BACKFILL: 'b', CORRECTIONS_NIGHTLY: 'n' } }))
vi.mock('../lib/transcription/miner', () => ({
  syncCmsHosts: vi.fn(async () => 0),
  mineSuggestions: vi.fn(async () => ({ candidates: 0, queued: 0, updated: 0 })),
}))
vi.mock('../lib/transcription/repair', () => ({
  backfillPendingCorrections: vi.fn(),
  dbProgressStore: vi.fn(() => ({})),
}))

import { DelayedError } from 'bullmq'
import { processCorrections, backoffDelayMs, BACKOFF_CAP_MS } from './corrections'
import { backfillPendingCorrections } from '../lib/transcription/repair'
import { syncCmsHosts, mineSuggestions } from '../lib/transcription/miner'
import { enqueueCorrectionsBackfill } from '../lib/corrections-api'

const base = {
  pendingRules: 0,
  skippedSelfReapplying: [],
  passes: 1,
  candidateEpisodes: 0,
  changedEpisodes: 0,
  changesByRule: {},
  stampedRules: [],
  unstampedRules: [],
}

function job(data: Record<string, unknown>) {
  return {
    data: { ...data },
    updateData: vi.fn(async function (this: { data: unknown }, d: unknown) {
      this.data = d
    }),
    moveToDelayed: vi.fn(async () => {}),
  }
}

beforeEach(() => {
  redis.kv.clear()
  settings.paused = false
  settings.enabled = false
  vi.mocked(backfillPendingCorrections).mockReset()
  vi.mocked(syncCmsHosts).mockClear()
  vi.mocked(mineSuggestions).mockClear()
  vi.mocked(enqueueCorrectionsBackfill).mockClear()
})

describe('processCorrections — the switch and the pause', () => {
  it('with the switch off (the default) a backfill does nothing, even unpaused', async () => {
    const r = await processCorrections(job({ stationId: 's1', task: 'backfill' }) as never, 'tok')
    expect(r).toMatchObject({ skipped: 'disabled' })
    expect(backfillPendingCorrections).not.toHaveBeenCalled()
  })

  it('paused stations do nothing, switch on or not', async () => {
    settings.paused = true
    settings.enabled = true
    const r = await processCorrections(job({ stationId: 's1', task: 'backfill' }) as never, 'tok')
    expect(r).toMatchObject({ skipped: 'paused' })
    expect(backfillPendingCorrections).not.toHaveBeenCalled()
  })

  it('the nightly miner and host sync sit behind the switch too', async () => {
    const r = await processCorrections(job({ stationId: 's1', task: 'nightly' }) as never, 'tok')
    expect(r).toMatchObject({ skipped: 'disabled' })
    expect(syncCmsHosts).not.toHaveBeenCalled()
    expect(mineSuggestions).not.toHaveBeenCalled()
    expect(enqueueCorrectionsBackfill).not.toHaveBeenCalled()
  })

  it('nightly (switch on) runs upkeep, then QUEUES the coalesced backfill instead of running it inline', async () => {
    settings.enabled = true
    const r = await processCorrections(job({ stationId: 's1', task: 'nightly' }) as never, 'tok')
    expect(r).toMatchObject({ task: 'nightly', backfill: 'queued' })
    expect(mineSuggestions).toHaveBeenCalled()
    expect(enqueueCorrectionsBackfill).toHaveBeenCalledWith('s1')
    expect(backfillPendingCorrections).not.toHaveBeenCalled()
  })

  it('passes a shouldStop that re-reads pause and switch between batches', async () => {
    settings.enabled = true
    vi.mocked(backfillPendingCorrections).mockImplementation(async (_c, _s, opts) => {
      expect(await opts.shouldStop!()).toBeNull()
      settings.paused = true
      expect(await opts.shouldStop!()).toBe('paused')
      settings.paused = false
      settings.enabled = false
      expect(await opts.shouldStop!()).toBe('disabled')
      return { ...base, status: 'stopped', stopReason: 'disabled' }
    })
    const r = await processCorrections(job({ stationId: 's1', task: 'backfill' }) as never, 'tok')
    expect(r).toMatchObject({ status: 'stopped', stopReason: 'disabled' })
    expect(vi.mocked(backfillPendingCorrections).mock.calls[0][2]).toMatchObject({ apply: true, batchSize: 10, batchDelayMs: 2000 })
  })
})

describe('processCorrections — back-off', () => {
  it('on an error it reschedules the same job with growing delay and gives the next attempt the count', async () => {
    settings.enabled = true
    vi.mocked(backfillPendingCorrections).mockResolvedValue({
      ...base,
      status: 'error',
      error: { message: 'canceling statement due to statement timeout', transient: true },
    })
    redis.kv.set('qir:corrections-backoff:s1', JSON.stringify({ failures: 2, until: 0 }))
    const j = job({ stationId: 's1', task: 'backfill' })
    const now = Date.now()
    await expect(processCorrections(j as never, 'tok')).rejects.toBeInstanceOf(DelayedError)
    expect(JSON.parse(redis.kv.get('qir:corrections-backoff:s1')!)).toMatchObject({ failures: 3 })
    const [until, token] = j.moveToDelayed.mock.calls[0] as unknown as [number, string]
    expect(token).toBe('tok')
    expect(until - now).toBeGreaterThanOrEqual(backoffDelayMs(3) - 50)
    expect(backfillPendingCorrections).toHaveBeenCalledTimes(1) // no retry inside the job
  })

  it('a failed settings read backs off the same way', async () => {
    settings.enabled = true
    const { getCorrectionsBackfillThrottle } = await import('../lib/settings')
    vi.mocked(getCorrectionsBackfillThrottle).mockRejectedValueOnce(new Error('fetch failed'))
    const j = job({ stationId: 's1', task: 'backfill' })
    await expect(processCorrections(j as never, 'tok')).rejects.toBeInstanceOf(DelayedError)
    expect(JSON.parse(redis.kv.get('qir:corrections-backoff:s1')!)).toMatchObject({ failures: 1 })
  })

  it('the follow-up job (or any job) waits out the station\'s back-off instead of touching the database', async () => {
    settings.enabled = true
    vi.mocked(backfillPendingCorrections).mockResolvedValue({
      ...base,
      status: 'error',
      error: { message: 'canceling statement due to statement timeout', transient: true },
    })
    // The main job fails and backs off…
    await expect(processCorrections(job({ stationId: 's1', task: 'backfill' }) as never, 'tok')).rejects.toBeInstanceOf(DelayedError)
    const { until } = JSON.parse(redis.kv.get('qir:corrections-backoff:s1')!)
    // …then the follow-up (saved mid-run) comes due before the back-off ends.
    vi.mocked(backfillPendingCorrections).mockClear()
    const followup = job({ stationId: 's1', task: 'backfill' })
    await expect(processCorrections(followup as never, 'tok')).rejects.toBeInstanceOf(DelayedError)
    expect(backfillPendingCorrections).not.toHaveBeenCalled()
    expect((followup.moveToDelayed.mock.calls[0] as unknown as [number])[0]).toBe(until)
    // The shared counter was not bumped by the deferred job.
    expect(JSON.parse(redis.kv.get('qir:corrections-backoff:s1')!)).toMatchObject({ failures: 1 })
  })

  it('a run that finishes clears the station\'s back-off', async () => {
    settings.enabled = true
    redis.kv.set('qir:corrections-backoff:s1', JSON.stringify({ failures: 4, until: Date.now() - 1 }))
    vi.mocked(backfillPendingCorrections).mockResolvedValue({ ...base, status: 'done' })
    await processCorrections(job({ stationId: 's1', task: 'backfill' }) as never, 'tok')
    expect(redis.kv.has('qir:corrections-backoff:s1')).toBe(false)
  })

  it('delays: 5 min, doubling, capped at 6 h', () => {
    expect(backoffDelayMs(1)).toBe(5 * 60_000)
    expect(backoffDelayMs(2)).toBe(10 * 60_000)
    expect(backoffDelayMs(4)).toBe(40 * 60_000)
    expect(backoffDelayMs(8)).toBe(BACKOFF_CAP_MS)
    expect(backoffDelayMs(500)).toBe(BACKOFF_CAP_MS)
  })
})

describe('processCorrections — dispatcher', () => {
  it('fans out one job per station, freeing ids when done', async () => {
    const { correctionsQueue } = await import('../lib/queue')
    const r = await processCorrections(job({ task: 'nightly' }) as never)
    expect(r).toEqual({ dispatched: 2, task: 'nightly' })
    expect(correctionsQueue.add).toHaveBeenCalledWith('corrections-nightly', { stationId: 's1', task: 'nightly' }, { removeOnComplete: true, removeOnFail: true })
  })
})
