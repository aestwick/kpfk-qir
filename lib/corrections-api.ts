// Server helpers shared by the /api/corrections routes (rules, names,
// suggestions). Kept out of the route files so all three validate scope and
// queue the stored-transcript backfill the same way.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Queue } from 'bullmq'
import { correctionsQueue } from './queue'

// One backfill job per station, however many rules change. BullMQ ignores an
// add whose jobId already exists in ANY state — waiting, delayed, active, and
// also completed or failed if those are kept — so every add here removes the
// job when it finishes; otherwise the first finished job would silently block
// every later backfill. (Checked against BullMQ 5.70 with a real Redis.)
export const BACKFILL_COALESCE_MS = 120_000
const ONE_SHOT = { removeOnComplete: true, removeOnFail: true } as const

/** BullMQ custom ids may not contain ":". */
export const backfillJobId = (stationId: string) => `corrections-backfill-${stationId}`
export const backfillFollowupJobId = (stationId: string) => `corrections-backfill-${stationId}-followup`

/**
 * Coalesce a backfill for this station. A burst of rule saves inside the
 * coalesce window becomes one job. If that job is already RUNNING (an add is
 * then a no-op), one follow-up job is queued instead, so a rule saved mid-run
 * is still picked up even if the running job has already looked for new rules.
 * The job itself checks the switch and the pause; with the switch off it
 * returns at once.
 */
export async function enqueueCorrectionsBackfill(
  stationId: string,
  queue: Pick<Queue, 'add'> = correctionsQueue,
): Promise<'queued' | 'followup'> {
  const data = { stationId, task: 'backfill' }
  const job = await queue.add('corrections-backfill', data, {
    ...ONE_SHOT,
    jobId: backfillJobId(stationId),
    delay: BACKFILL_COALESCE_MS,
  })
  const state = await job.getState()
  if (state === 'waiting' || state === 'delayed' || state === 'prioritized' || state === 'waiting-children') {
    return 'queued' // it will load the pending rules when it starts
  }
  // Running, or finished and removed between the add and now: one follow-up.
  await queue.add('corrections-backfill', data, {
    ...ONE_SHOT,
    jobId: backfillFollowupJobId(stationId),
    delay: BACKFILL_COALESCE_MS,
  })
  return 'followup'
}

/** Fire-and-forget wrapper for API routes: the nightly run (when the switch is
 *  on) picks up anything a failed enqueue missed. */
export function queueCorrectionsBackfill(stationId: string): void {
  enqueueCorrectionsBackfill(stationId).catch((err) =>
    console.warn('[corrections] could not queue backfill:', err instanceof Error ? err.message : err),
  )
}

/** A show scope must be one of this station's show keys (null = station-wide). */
export async function validShowKey(
  client: SupabaseClient,
  stationId: string,
  showKey: unknown,
): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> {
  if (showKey == null || showKey === '') return { ok: true, value: null }
  if (typeof showKey !== 'string') return { ok: false, error: 'show_key must be a string' }
  const { data, error } = await client
    .from('show_keys')
    .select('key')
    .eq('station_id', stationId)
    .eq('key', showKey)
    .maybeSingle()
  if (error) return { ok: false, error: error.message }
  if (!data) return { ok: false, error: `Unknown show: ${showKey}` }
  return { ok: true, value: showKey }
}
