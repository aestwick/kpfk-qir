/**
 * Operator CLI for the stored-transcript correction backfill
 * (lib/transcription/repair.ts). The worker is the only thing that WRITES; this
 * previews, reports and nudges it.
 *
 *   npm run repair-corrections -- --station kpfk                 # dry run, every pending rule
 *   npm run repair-corrections -- --station kpfk --rules 170,171 # dry run, these rules
 *   npm run repair-corrections -- --station kpfk --status        # switch, pause, allowlist, progress, queue
 *   npm run repair-corrections -- --station kpfk --kick          # queue the worker's coalesced backfill
 *
 * DRY RUN IS THE DEFAULT and writes nothing — no transcripts, no stamps, no
 * progress row. It reads every transcript in the rules' scope through the same
 * throttled batches as the worker (corrections_backfill_batch_size /
 * _batch_delay_ms, or --batch-size / --delay-ms), so on KPFK it takes about as
 * long as a real pass (~45 min at the defaults) and puts the same read load on
 * the database. It ignores the pause and the switch (it is read-only); Ctrl-C
 * stops it at any time.
 *
 * --kick only queues the job. The job still does nothing unless the station is
 * unpaused AND corrections_backfill_enabled is on; with
 * corrections_backfill_rule_ids set it processes only those rules.
 *
 * Requirements: worker env (SUPABASE service role; REDIS_URL for --status's
 * queue line and for --kick).
 */
import { supabaseAdmin } from '../lib/supabase'
import { backfillPendingCorrections, dbProgressStore } from '../lib/transcription/repair'
import { loadCorrectionRules } from '../lib/transcription/store'
import {
  getCorrectionsBackfillRuleIds,
  getCorrectionsBackfillThrottle,
  isCorrectionsBackfillEnabled,
  isPipelinePaused,
} from '../lib/settings'
import { backfillJobId, backfillFollowupJobId, enqueueCorrectionsBackfill } from '../lib/corrections-api'
import { correctionsQueue } from '../lib/queue'
import { readBackoff } from '../workers/corrections'

function parseArgs(argv: string[]) {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const station = get('--station')
  if (!station || argv.includes('--apply')) {
    console.error(
      'Usage: npm run repair-corrections -- --station <slug> [--rules 1,2] [--batch-size N] [--delay-ms N] [--status | --kick]\n' +
        '(There is no --apply: the worker applies, behind corrections_backfill_enabled.)',
    )
    process.exit(1)
  }
  const rules = get('--rules')
  return {
    station,
    ruleIds: rules ? rules.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0) : null,
    batchSize: get('--batch-size') ? Number(get('--batch-size')) : undefined,
    delayMs: get('--delay-ms') ? Number(get('--delay-ms')) : undefined,
    status: argv.includes('--status'),
    kick: argv.includes('--kick'),
  }
}

async function status(stationId: string) {
  const [paused, enabled, allow, throttle, rules, progress] = await Promise.all([
    isPipelinePaused(stationId),
    isCorrectionsBackfillEnabled(stationId),
    getCorrectionsBackfillRuleIds(stationId),
    getCorrectionsBackfillThrottle(stationId),
    loadCorrectionRules(supabaseAdmin, stationId),
    dbProgressStore(supabaseAdmin, stationId).load(),
  ])
  const pending = rules.filter((r) => r.backfilledAt == null)
  console.log(`pipeline paused:            ${paused}`)
  console.log(`corrections_backfill_enabled: ${enabled}`)
  console.log(`rule allowlist:             ${allow ? allow.join(', ') : '(none — every pending rule)'}`)
  console.log(`throttle:                   ${throttle.batchSize} episodes / batch, ${throttle.delayMs} ms between batches`)
  console.log(`active rules pending:       ${pending.length} (${pending.filter((r) => !r.showKey && r.episodeId == null).length} station-wide)`)
  if (progress) {
    console.log(
      `pass in progress:           started ${progress.passStartedAt}, ${progress.rules.length} rules, ` +
        `after episode ${progress.cursor}, ${progress.scanned} read, ${progress.changed} changed`,
    )
  } else console.log('pass in progress:           none')
  if (process.env.REDIS_URL) {
    for (const id of [backfillJobId(stationId), backfillFollowupJobId(stationId)]) {
      const job = await correctionsQueue.getJob(id)
      const state = job ? await job.getState() : 'none'
      console.log(`queue ${id.endsWith('followup') ? 'follow-up' : 'job      '}:            ${state}`)
    }
    const b = await readBackoff(stationId)
    console.log(
      b
        ? `back-off:                   ${b.failures} failure(s); next attempt ${new Date(b.until).toISOString()}; last error: ${b.lastError ?? '?'}`
        : 'back-off:                   none',
    )
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { data: station, error } = await supabaseAdmin.from('stations').select('id').eq('slug', args.station).maybeSingle()
  if (error) throw new Error(`station lookup failed: ${error.message}`)
  if (!station) throw new Error(`no station with slug "${args.station}"`)
  const stationId = station.id as string

  if (args.status) return status(stationId)
  if (args.kick) {
    const r = await enqueueCorrectionsBackfill(stationId)
    console.log(`backfill ${r} for ${args.station}. It runs only while the station is unpaused and corrections_backfill_enabled is on.`)
    return
  }

  const throttle = await getCorrectionsBackfillThrottle(stationId)
  const batchSize = args.batchSize ?? throttle.batchSize
  const delayMs = args.delayMs ?? throttle.delayMs
  console.log(`DRY RUN for ${args.station}: ${batchSize} episodes / batch, ${delayMs} ms between batches — nothing is written.`)
  let lastLog = Date.now()
  const r = await backfillPendingCorrections(supabaseAdmin, stationId, {
    apply: false,
    ruleIds: args.ruleIds,
    batchSize,
    batchDelayMs: delayMs,
    onBatch: ({ read, changed }) => {
      if (Date.now() - lastLog < 60_000) return
      lastLog = Date.now()
      console.log(`  … ${read} transcripts read, ${changed} would change`)
    },
  })
  console.log(`status:                ${r.status}${r.error ? ` — ${r.error.message}` : ''}`)
  console.log(`pending rules:         ${r.pendingRules}${args.ruleIds ? ` (of --rules ${args.ruleIds.join(',')})` : ''}`)
  console.log(`self-reapplying (skip): ${r.skippedSelfReapplying.join(', ') || 'none'}`)
  console.log(`transcripts read:      ${r.candidateEpisodes}`)
  console.log(`would change:          ${r.changedEpisodes} episodes`)
  const byRule = Object.entries(r.changesByRule).sort((a, b) => b[1] - a[1])
  for (const [id, n] of byRule) console.log(`  rule ${id}: ${n} episodes`)
  if (r.status === 'error') process.exitCode = 1
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
