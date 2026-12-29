import { DelayedError, type Job } from 'bullmq'
import { supabaseAdmin } from '../lib/supabase'
import { listStationIds } from '../lib/stations'
import {
  getCorrectionsBackfillRuleIds,
  getCorrectionsBackfillThrottle,
  isCorrectionsBackfillEnabled,
  isPipelinePaused,
} from '../lib/settings'
import { correctionsQueue } from '../lib/queue'
import { enqueueCorrectionsBackfill } from '../lib/corrections-api'
import { logAuditEvent, AUDIT_ACTIONS } from '../lib/audit'
import { backfillPendingCorrections, dbProgressStore, type BackfillResult } from '../lib/transcription/repair'
import { syncCmsHosts, mineSuggestions } from '../lib/transcription/miner'

/** Back-off after a failed backfill call: 5 min, doubling, capped at 6 h. */
export const BACKOFF_BASE_MS = 5 * 60_000
export const BACKOFF_CAP_MS = 6 * 60 * 60_000
export function backoffDelayMs(failures: number): number {
  const n = Math.max(1, Math.floor(failures))
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 20), BACKOFF_CAP_MS)
}

/** When a pass ran out of passes with rules still eligible: come back soon. */
const MORE_DELAY_MS = 60_000

/** Is this station's backfill allowed right now? Pause first (global OR
 *  station), then the backfill's own switch — both read fresh. */
async function stopReason(stationId: string): Promise<'paused' | 'disabled' | null> {
  if (await isPipelinePaused(stationId)) return 'paused'
  if (!(await isCorrectionsBackfillEnabled(stationId))) return 'disabled'
  return null
}

/**
 * Transcript-name upkeep. Job data: `{ stationId?, task, failures? }`.
 *
 *   task 'backfill' — re-apply pending correction rules (backfilled_at null) to
 *     that station's STORED transcripts (lib/transcription/repair.ts). Queued,
 *     coalesced to one job per station, by the corrections API when a rule is
 *     created, edited or approved, and by the nightly task. Runs only while the
 *     station is unpaused AND corrections_backfill_enabled is on (default off);
 *     both are re-checked before every batch. On a database error the same job
 *     is rescheduled with back-off (backoffDelayMs) and resumes where it stopped.
 *   task 'nightly'  — behind the same switch: sync new website hosts into the
 *     name list, mine suggested corrections (queued for human approval, never
 *     applied), then queue the coalesced backfill.
 *
 * Without a stationId the job is a dispatcher (cron) and fans out one job per
 * station. Nothing is queued at worker startup.
 */
export async function processCorrections(job: Job, token?: string) {
  const task = (job.data?.task as 'backfill' | 'nightly' | undefined) ?? 'backfill'
  const stationId = job.data?.stationId as string | undefined

  if (!stationId) {
    const ids = await listStationIds()
    for (const id of ids) {
      await correctionsQueue.add(`corrections-${task}`, { stationId: id, task }, { removeOnComplete: true, removeOnFail: true })
    }
    return { dispatched: ids.length, task }
  }

  const blocked = await stopReason(stationId)
  if (blocked) return { skipped: blocked, task }

  if (task === 'nightly') return runNightly(stationId)
  return runBackfill(job, stationId, token)
}

async function runNightly(stationId: string) {
  // Upkeep steps are independent: a miner or CMS-sync failure must never stop
  // the backfill of rules a person already approved.
  let cmsAdded = 0
  let mined: Awaited<ReturnType<typeof mineSuggestions>> | null = null
  const errors: string[] = []
  try {
    cmsAdded = await syncCmsHosts(supabaseAdmin, stationId)
  } catch (err) {
    errors.push(`cms sync: ${err instanceof Error ? err.message : err}`)
  }
  try {
    mined = await mineSuggestions(supabaseAdmin, stationId)
  } catch (err) {
    errors.push(`miner: ${err instanceof Error ? err.message : err}`)
  }
  for (const e of errors) console.warn(`[corrections] station ${stationId} ${e}`)

  let backfill: string
  try {
    backfill = await enqueueCorrectionsBackfill(stationId)
  } catch (err) {
    backfill = 'not queued'
    errors.push(`queue backfill: ${err instanceof Error ? err.message : err}`)
  }

  if (cmsAdded || mined?.queued || errors.length) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.CORRECTIONS_NIGHTLY,
      operation: 'update',
      stationId,
      resourceType: 'transcript',
      metadata: {
        errors,
        cmsHostsAdded: cmsAdded,
        suggestionsQueued: mined?.queued ?? 0,
        suggestionsUpdated: mined?.updated ?? 0,
        backfill,
      },
    })
  }
  return { task: 'nightly' as const, cmsAdded, mined, backfill, errors }
}

async function runBackfill(job: Job, stationId: string, token?: string) {
  let r: BackfillResult
  try {
    const [ruleIds, throttle] = await Promise.all([
      getCorrectionsBackfillRuleIds(stationId),
      getCorrectionsBackfillThrottle(stationId),
    ])
    r = await backfillPendingCorrections(supabaseAdmin, stationId, {
      apply: true,
      ruleIds,
      batchSize: throttle.batchSize,
      batchDelayMs: throttle.delayMs,
      shouldStop: () => stopReason(stationId),
      progress: dbProgressStore(supabaseAdmin, stationId),
    })
  } catch (err) {
    // A settings read failed before the pass began: same back-off as a pass error.
    r = {
      status: 'error',
      error: { message: err instanceof Error ? err.message : String(err), transient: true },
      pendingRules: 0,
      skippedSelfReapplying: [],
      passes: 0,
      candidateEpisodes: 0,
      changedEpisodes: 0,
      changesByRule: {},
      stampedRules: [],
      unstampedRules: [],
    }
  }

  if (r.changedEpisodes || r.stampedRules.length || r.unstampedRules.length || r.status === 'error') {
    void logAuditEvent({
      action: AUDIT_ACTIONS.CORRECTIONS_BACKFILL,
      operation: 'update',
      stationId,
      resourceType: 'transcript',
      metadata: {
        status: r.status,
        stopReason: r.stopReason ?? null,
        error: r.error ?? null,
        changedEpisodes: r.changedEpisodes,
        episodesRead: r.candidateEpisodes,
        passes: r.passes,
        rulesBackfilled: r.stampedRules,
        rulesLeftPending: r.unstampedRules,
        skippedSelfReapplying: r.skippedSelfReapplying,
        changesByRule: r.changesByRule,
      },
    })
  }

  if (r.status === 'error' || r.status === 'more') {
    const failures = r.status === 'error' ? Number(job.data?.failures ?? 0) + 1 : 0
    const delay = r.status === 'error' ? backoffDelayMs(failures) : MORE_DELAY_MS
    if (r.status === 'error') {
      console.warn(
        `[corrections] station ${stationId} backfill stopped (${r.error?.transient ? 'transient' : 'error'}, failure ${failures}): ` +
          `${r.error?.message} — retrying in ${Math.round(delay / 60_000)} min`,
      )
    }
    if (token) {
      // Same job id, so new rule saves still coalesce into it while it waits.
      await job.updateData({ ...job.data, failures, lastError: r.error?.message ?? null })
      await job.moveToDelayed(Date.now() + delay, token)
      throw new DelayedError()
    }
  }

  return {
    task: 'backfill' as const,
    status: r.status,
    stopReason: r.stopReason,
    changedEpisodes: r.changedEpisodes,
    episodesRead: r.candidateEpisodes,
    rulesBackfilled: r.stampedRules.length,
    error: r.error?.message,
  }
}
