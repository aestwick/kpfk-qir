import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../api-cache', () => ({ bumpCacheVersion: vi.fn(async () => {}) }))

import {
  backfillPendingCorrections,
  isTransientDbError,
  memoryProgressStore,
  BackfillQueryError,
} from './repair'
import { bumpCacheVersion } from '../api-cache'
import { createFakeDb, episodes, rule, STATION, OTHER_STATION, vttOf, type Row, type FakeDb } from './test-support/fake-supabase'

const EPISODE = 10705
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHoy con Shireen Nishat\n'

function db(tables: Record<string, Row[]>): FakeDb {
  return createFakeDb({ show_keys: [], transcript_cues: [], ...tables })
}

const writesTo = (d: FakeDb, table: string) => d.log.filter((q) => q.table === table && q.op !== 'select')
const textReads = (d: FakeDb) => d.log.filter((q) => q.table === 'transcripts' && q.op === 'select' && q.select?.includes('transcript,'))
const vttReads = (d: FakeDb) => d.log.filter((q) => q.table === 'transcripts' && q.op === 'select' && q.select?.includes('vtt'))
/** Episode ids a text read asked for. */
const idsRead = (d: FakeDb) => textReads(d).flatMap((q) => q.filters.find((f) => f.op === 'in')?.value as number[])
const ruleRow = (d: FakeDb, id: number) => d.tables.transcript_corrections.find((r) => r.id === id)!
const transcriptOf = (d: FakeDb, id: number) => d.tables.transcripts.find((r) => r.episode_id === id)!

// ─── The original three (kept: translation cache, no-op, dry run) ────────────

function singleEpisode(transcript: string, vtt: string | null) {
  return db({
    transcript_corrections: [rule({ id: 1, wrong: 'Shireen Nishat', correct: 'Shirin Neshat', episode_id: EPISODE })],
    episode_log: [{ id: EPISODE, station_id: STATION, show_key: 'bradcast' }],
    transcripts: [{ episode_id: EPISODE, transcript, vtt, english_transcript: 'old', english_vtt: 'old' }],
  })
}

describe('backfillPendingCorrections — cached English translation', () => {
  beforeEach(() => vi.mocked(bumpCacheVersion).mockClear())

  it('nulls english_transcript/english_vtt when the repair changes the transcript', async () => {
    const d = singleEpisode('Hoy con Shireen Nishat.', VTT)
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true })

    expect(res.changedEpisodes).toBe(1)
    expect(transcriptOf(d, EPISODE)).toMatchObject({
      transcript: 'Hoy con Shirin Neshat.',
      english_transcript: null,
      english_vtt: null,
    })
    expect(transcriptOf(d, EPISODE).vtt).toContain('Shirin Neshat')
    // Public API caches for captions/episodes are orphaned so ?lang=en can't
    // serve the stale translation from Redis.
    expect(bumpCacheVersion).toHaveBeenCalledWith(STATION, 'transcripts')
    expect(bumpCacheVersion).toHaveBeenCalledWith(STATION, 'episodes')
  })

  it('leaves the translation alone when the rule changes nothing', async () => {
    const d = singleEpisode('Hoy con Shirin Neshat.', null)
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true })

    expect(res.changedEpisodes).toBe(0)
    expect(writesTo(d, 'transcripts')).toHaveLength(0)
    expect(bumpCacheVersion).not.toHaveBeenCalled()
  })

  it('writes nothing on a dry run', async () => {
    const d = singleEpisode('Hoy con Shireen Nishat.', VTT)
    const res = await backfillPendingCorrections(d.client, STATION, { apply: false })

    expect(res.changedEpisodes).toBe(1)
    expect(d.log.filter((q) => q.op !== 'select')).toHaveLength(0)
    expect(ruleRow(d, 1).backfilled_at).toBeNull()
  })
})

// ─── Read once, in batches ───────────────────────────────────────────────────

/** 25 episodes; every 5th mentions "Mitch Jesserich". */
function station(extraRules: Row[] = []) {
  const ids = Array.from({ length: 25 }, (_, i) => i + 1)
  const eps = episodes(ids, (id) => (id % 5 === 0 ? `Hoy con Mitch Jesserich, episode ${id}.` : `Episode ${id}, nothing to fix.`))
  return db({
    transcript_corrections: [
      rule({ id: 1, wrong: '\\bMitch\\s+Jesserich\\b', correct: 'Mitch Jeserich', is_regex: true }),
      rule({ id: 2, wrong: '\\bPacifica Radios\\b', correct: 'Pacifica Radio', is_regex: true }),
      rule({ id: 3, wrong: 'Gary Baka', correct: 'Gary Baca' }),
      ...extraRules,
    ],
    ...eps,
  })
}

describe('backfillPendingCorrections — reads each transcript once', () => {
  it('tests every rule in memory: one text read per batch, no regex scan in the database', async () => {
    const d = station()
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10 })

    expect(res.status).toBe('done')
    expect(d.log.some((q) => q.filters.some((f) => f.op === 'match' || f.op === 'imatch'))).toBe(false)
    expect(textReads(d)).toHaveLength(3) // 25 episodes / 10
    expect(idsRead(d)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
    // VTT only for the 5 episodes a rule can change.
    const vttIds = vttReads(d).flatMap((q) => q.filters.find((f) => f.op === 'in')?.value as number[])
    expect(vttIds).toEqual([5, 10, 15, 20, 25])
    expect(res.changedEpisodes).toBe(5)
    expect(transcriptOf(d, 10).transcript).toBe('Hoy con Mitch Jeserich, episode 10.')
    expect(transcriptOf(d, 10).vtt).toContain('Mitch Jeserich')
    expect(res.stampedRules.sort()).toEqual([1, 2, 3])
    // Cues rebuilt for changed episodes only.
    expect(new Set(d.tables.transcript_cues.map((c) => c.episode_id))).toEqual(new Set([5, 10, 15, 20, 25]))
  })

  it('never reads another station\'s transcripts', async () => {
    const eps = episodes([1, 2], (id) => `Mitch Jesserich ${id}`, () => 'bradcast', (id) => (id === 2 ? OTHER_STATION : STATION))
    const d = db({ transcript_corrections: [rule({ id: 1, wrong: 'Jesserich', correct: 'Jeserich' })], ...eps })
    await backfillPendingCorrections(d.client, STATION, { apply: true })
    expect(transcriptOf(d, 1).transcript).toBe('Mitch Jeserich 1')
    expect(transcriptOf(d, 2).transcript).toBe('Mitch Jesserich 2')
  })

  it('pauses between batches by the configured delay', async () => {
    const d = station()
    const sleep = vi.fn(async () => {})
    await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10, batchDelayMs: 1500, sleep })
    expect(sleep).toHaveBeenCalledTimes(2) // between 3 batches, not after the last
    expect(sleep).toHaveBeenCalledWith(1500)
  })

  it('reads only the show group of a show-scoped rule, and only the episode of an episode rule', async () => {
    const eps = episodes([1, 2, 3, 4], (id) => `Gary Baka ${id}`, (id) => (id === 1 ? 'bradcast' : id === 2 ? 'bradcast6am' : 'uprising'))
    const d = db({
      show_keys: [
        { station_id: STATION, key: 'bradcast', show_group: 'bradcast' },
        { station_id: STATION, key: 'bradcast6am', show_group: 'bradcast' },
        { station_id: STATION, key: 'uprising', show_group: null },
      ],
      transcript_corrections: [
        rule({ id: 1, wrong: 'Gary Baka', correct: 'Gary Baca', show_key: 'bradcast' }),
        rule({ id: 2, wrong: 'Baka 4', correct: 'Baca 4', episode_id: 4 }),
      ],
      ...eps,
    })
    await backfillPendingCorrections(d.client, STATION, { apply: true })
    expect(idsRead(d).sort()).toEqual([1, 2, 4])
    expect(d.tables.transcripts.map((t) => t.transcript)).toEqual(['Gary Baca 1', 'Gary Baca 2', 'Gary Baka 3', 'Gary Baca 4'])
  })
})

// ─── Mid-run changes ─────────────────────────────────────────────────────────

describe('backfillPendingCorrections — rules that change mid-run', () => {
  it('a rule added mid-run is not lost: it gets its own full pass, then is stamped', async () => {
    const d = station()
    let added = false
    d.beforeQuery = (q) => {
      // After the first batch of the first pass has been read, a person saves a rule.
      if (!added && textReads(d).length === 1 && q.table === 'transcripts') {
        added = true
        d.tables.transcript_corrections.push(rule({ id: 9, wrong: 'nothing to fix', correct: 'all good' }))
      }
    }
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10 })

    expect(res.status).toBe('done')
    expect(res.passes).toBe(2)
    // Applied to the episodes read BEFORE it existed, too.
    expect(transcriptOf(d, 1).transcript).toBe('Episode 1, all good.')
    expect(ruleRow(d, 9).backfilled_at).not.toBeNull()
    expect(ruleRow(d, 1).backfilled_at).not.toBeNull()
  })

  it('a rule edited mid-run stays pending after that pass', async () => {
    const d = station()
    d.beforeQuery = () => {
      if (textReads(d).length === 2) ruleRow(d, 3).wrong = 'Gary Bakka' // edited in the UI (backfilled_at stays null)
    }
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10, maxPasses: 1 })

    expect(res.stampedRules.sort()).toEqual([1, 2])
    expect(res.unstampedRules).toEqual([3])
    expect(ruleRow(d, 3).backfilled_at).toBeNull()
    expect(res.status).toBe('more')
  })

  it('…and the edited version then gets a full pass of its own before it is stamped', async () => {
    const d = station()
    for (const t of d.tables.transcripts) if (t.episode_id === 1) t.transcript = 'Gary Bakka was here.'
    d.beforeQuery = () => {
      if (textReads(d).length === 2) ruleRow(d, 3).wrong = 'Gary Bakka'
    }
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10 })

    expect(res.passes).toBe(2)
    expect(transcriptOf(d, 1).transcript).toBe('Gary Baca was here.') // episode 1 was in the first batch
    expect(ruleRow(d, 3).backfilled_at).not.toBeNull()
  })

  it('skips self-reapplying rules and leaves them pending', async () => {
    const d = station([rule({ id: 7, wrong: 'Cary', correct: 'Cary Harrison' })])
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true })
    expect(res.skippedSelfReapplying).toEqual([7])
    expect(ruleRow(d, 7).backfilled_at).toBeNull()
  })
})

// ─── Failures, timeouts, resume ──────────────────────────────────────────────

const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014', status: 500 }

describe('backfillPendingCorrections — failures', () => {
  it('a failure midway keeps its place, stamps nothing, and the next call resumes after it', async () => {
    const d = station()
    const store = memoryProgressStore()
    d.failOn = (q) => (q.table === 'transcripts' && q.select?.includes('transcript,') && textReads(d).length === 1 ? TIMEOUT : null) // the 2nd batch's read
    const first = await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10, progress: store })

    expect(first.status).toBe('error')
    expect(first.error).toMatchObject({ transient: true })
    expect(first.stampedRules).toEqual([])
    expect(d.tables.transcript_corrections.every((r) => r.backfilled_at === null)).toBe(true)
    expect(store.current?.cursor).toBe(10)
    expect(transcriptOf(d, 5).transcript).toContain('Jeserich') // batch 1 was written

    d.failOn = null
    const before = textReads(d).length
    const second = await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10, progress: store })
    expect(second.status).toBe('done')
    const resumed = textReads(d).slice(before).flatMap((q) => q.filters.find((f) => f.op === 'in')?.value as number[])
    expect(resumed[0]).toBe(11) // nothing before the cursor is read again
    expect(second.stampedRules.sort()).toEqual([1, 2, 3])
    expect(store.current).toBeNull()
  })

  it('a timeout stops the pass: no second scan, no wider fallback', async () => {
    const d = station()
    d.failOn = (q) => (q.table === 'transcripts' && q.select?.includes('transcript,') ? TIMEOUT : null)
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true, batchSize: 10 })

    expect(res.status).toBe('error')
    const after = d.log.findIndex((q) => q.rows === 0 && q.table === 'transcripts' && q.select?.includes('transcript,'))
    // Nothing touches transcripts after the failed read.
    expect(d.log.slice(after + 1).filter((q) => q.table === 'transcripts')).toHaveLength(0)
    expect(textReads(d)).toHaveLength(1)
  })

  it('a timeout while listing the scope also stops at once', async () => {
    const d = station()
    d.failOn = (q) => (q.table === 'transcripts' && q.select?.startsWith('episode_id, episode_log') ? TIMEOUT : null)
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true })
    expect(res.status).toBe('error')
    expect(d.log.filter((q) => q.table === 'transcripts')).toHaveLength(1)
  })

  it('labels timeouts, 5xx and connection errors transient', () => {
    expect(isTransientDbError(new BackfillQueryError('x', 500, null))).toBe(true)
    expect(isTransientDbError(new BackfillQueryError('x', 200, '57014'))).toBe(true)
    expect(isTransientDbError(new BackfillQueryError('TypeError: fetch failed', 0, null))).toBe(true)
    expect(isTransientDbError(new Error('Failed to load corrections: canceling statement due to statement timeout'))).toBe(true)
    expect(isTransientDbError(new BackfillQueryError('column does not exist', 400, '42703'))).toBe(false)
  })
})

// ─── Stop controls ───────────────────────────────────────────────────────────

describe('backfillPendingCorrections — pause and switch stop work between batches', () => {
  for (const reason of ['paused', 'disabled'] as const) {
    it(`stops when shouldStop says "${reason}", keeping its place`, async () => {
      const d = station()
      const store = memoryProgressStore()
      let asked = 0
      const res = await backfillPendingCorrections(d.client, STATION, {
        apply: true,
        batchSize: 10,
        progress: store,
        shouldStop: async () => (++asked >= 3 ? reason : null), // 1: before the pass, 2: before batch 2, 3: before batch 3
      })
      expect(res).toMatchObject({ status: 'stopped', stopReason: reason })
      expect(textReads(d)).toHaveLength(2)
      expect(store.current?.cursor).toBe(20)
      expect(res.stampedRules).toEqual([])
      expect(d.tables.transcript_corrections.every((r) => r.backfilled_at === null)).toBe(true)
    })
  }

  it('does nothing at all when stopped before it starts', async () => {
    const d = station()
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true, shouldStop: async () => 'disabled' })
    expect(res.status).toBe('stopped')
    expect(d.log).toHaveLength(0)
  })
})

// ─── Allowlist ───────────────────────────────────────────────────────────────

describe('backfillPendingCorrections — rule allowlist', () => {
  it('processes and stamps only the listed rules', async () => {
    const d = station()
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true, ruleIds: [1] })
    expect(res.stampedRules).toEqual([1])
    expect(ruleRow(d, 2).backfilled_at).toBeNull()
    expect(ruleRow(d, 3).backfilled_at).toBeNull()
  })

  it('the dry run never writes progress either', async () => {
    const d = station()
    const store = memoryProgressStore()
    const save = vi.spyOn(store, 'save')
    await backfillPendingCorrections(d.client, STATION, { apply: false, progress: store })
    expect(save).not.toHaveBeenCalled()
    expect(d.log.filter((q) => q.op !== 'select')).toHaveLength(0)
  })
})

// ─── Review follow-ups (PR #189) ─────────────────────────────────────────────

describe('backfillPendingCorrections — review follow-ups', () => {
  it('counts a chained rule against the text it actually ran on', async () => {
    const d = db({
      transcript_corrections: [
        rule({ id: 1, wrong: '\\bJesse\\b', correct: 'Jessie', is_regex: true }),
        rule({ id: 2, wrong: 'Jessie Rich', correct: 'Jessie Ritch' }),
        // Matches the ORIGINAL text, but rule 1 runs first, so it changes nothing.
        rule({ id: 3, wrong: 'Jesse Rich', correct: 'Jesse Ritch' }),
      ],
      ...episodes([1], () => 'Jesse Rich.'),
    })
    const res = await backfillPendingCorrections(d.client, STATION, { apply: false })
    expect(res.changesByRule).toEqual({ 1: 1, 2: 1 })
  })

  it('a write that fails after the transcript would be fixed still rebuilds cues and the feed timestamp on retry', async () => {
    const d = db({
      transcript_corrections: [rule({ id: 1, wrong: 'Jesserich', correct: 'Jeserich' })],
      ...episodes([1], () => 'Mitch Jesserich.'),
    })
    d.tables.transcript_cues.push({ episode_id: 1, cue_idx: 1, start_ms: 1000, end_ms: 1900, text: 'Mitch Jesserich.' })
    const store = memoryProgressStore()
    let failed = false
    d.failOn = (q) => {
      if (!failed && q.table === 'episode_log' && q.op === 'update') {
        failed = true
        return TIMEOUT
      }
      return null
    }
    const first = await backfillPendingCorrections(d.client, STATION, { apply: true, progress: store })
    expect(first.status).toBe('error')
    const second = await backfillPendingCorrections(d.client, STATION, { apply: true, progress: store })
    expect(second.status).toBe('done')
    expect(transcriptOf(d, 1).transcript).toBe('Mitch Jeserich.')
    expect(d.tables.transcript_cues.map((c) => c.text)).toEqual(['Mitch Jeserich.'])
    expect(d.tables.episode_log[0].updated_at).not.toBeNull()
    expect(ruleRow(d, 1).backfilled_at).not.toBeNull()
  })

  it('a failed cue rebuild stops the pass (it is retried) instead of being skipped', async () => {
    const d = db({
      transcript_corrections: [rule({ id: 1, wrong: 'Jesserich', correct: 'Jeserich' })],
      ...episodes([1], () => 'Mitch Jesserich.'),
    })
    d.failOn = (q) => (q.table === 'transcript_cues' && q.op === 'delete' ? TIMEOUT : null)
    const res = await backfillPendingCorrections(d.client, STATION, { apply: true })
    expect(res.status).toBe('error')
    expect(transcriptOf(d, 1).transcript).toBe('Mitch Jesserich.') // not written yet: the retry redoes everything
    expect(ruleRow(d, 1).backfilled_at).toBeNull()
  })
})

describe('fixture helpers', () => {
  it('vttOf builds numbered cues', () => {
    expect(vttOf(['a', 'b'])).toBe('WEBVTT\n\n1\n00:00:00.000 --> 00:00:00.900\na\n\n2\n00:00:01.000 --> 00:00:01.900\nb\n')
  })
})
