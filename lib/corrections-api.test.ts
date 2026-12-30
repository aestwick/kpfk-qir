import { describe, it, expect, vi } from 'vitest'

vi.mock('./queue', () => ({ correctionsQueue: {} }))

import { enqueueCorrectionsBackfill, backfillJobId, backfillFollowupJobId } from './corrections-api'

type State = 'delayed' | 'waiting' | 'active' | 'completed' | 'failed'

/** BullMQ's jobId behaviour, as measured against BullMQ 5.70 + Redis: an add
 *  whose id exists in ANY state (completed/failed included, when kept) is a
 *  no-op; removeOnComplete/removeOnFail free the id when the job finishes. */
function fakeQueue() {
  const jobs = new Map<string, { state: State; opts: Record<string, unknown> }>()
  let created = 0
  const queue = {
    async add(_name: string, _data: unknown, opts: { jobId: string } & Record<string, unknown>) {
      if (!jobs.has(opts.jobId)) {
        jobs.set(opts.jobId, { state: opts.delay ? 'delayed' : 'waiting', opts })
        created++
      }
      const id = opts.jobId
      return { id, getState: async () => jobs.get(id)?.state ?? 'unknown' }
    },
  }
  const finish = (id: string, outcome: 'completed' | 'failed' = 'completed') => {
    const j = jobs.get(id)!
    const remove = outcome === 'completed' ? j.opts.removeOnComplete : j.opts.removeOnFail
    if (remove) jobs.delete(id)
    else j.state = outcome
  }
  return { queue: queue as never, jobs, finish, created: () => created }
}

const S = 'e4e747d0-b001-4b6c-be2c-ef5fe35dda95'

describe('enqueueCorrectionsBackfill — coalescing', () => {
  it('49 rapid rule changes lead to one backfill job', async () => {
    const q = fakeQueue()
    for (let i = 0; i < 49; i++) await enqueueCorrectionsBackfill(S, q.queue)
    expect(q.created()).toBe(1)
    expect([...q.jobs.keys()]).toEqual([backfillJobId(S)])
    expect(q.jobs.get(backfillJobId(S))!.opts).toMatchObject({ removeOnComplete: true, removeOnFail: true })
  })

  it('a rule saved while the job runs gets exactly one follow-up, however many saves', async () => {
    const q = fakeQueue()
    await enqueueCorrectionsBackfill(S, q.queue)
    q.jobs.get(backfillJobId(S))!.state = 'active'
    const results = []
    for (let i = 0; i < 10; i++) results.push(await enqueueCorrectionsBackfill(S, q.queue))
    expect(results.every((r) => r === 'followup')).toBe(true)
    expect([...q.jobs.keys()].sort()).toEqual([backfillJobId(S), backfillFollowupJobId(S)].sort())
    expect(q.created()).toBe(2)
  })

  it('a finished job never blocks the next backfill (ids are freed)', async () => {
    const q = fakeQueue()
    await enqueueCorrectionsBackfill(S, q.queue)
    q.finish(backfillJobId(S), 'failed')
    await enqueueCorrectionsBackfill(S, q.queue)
    expect(q.created()).toBe(2)
  })

  it('ids are per station and contain no ":" (BullMQ rejects it)', () => {
    expect(backfillJobId('a')).not.toEqual(backfillJobId('b'))
    expect(backfillJobId(S)).not.toContain(':')
    expect(backfillFollowupJobId(S)).not.toContain(':')
  })
})
