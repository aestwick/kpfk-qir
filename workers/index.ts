import { Queue, Worker } from 'bullmq'
import { processIngest } from './ingest'
import { processTranscribe } from './transcribe'
import { processSummarize } from './summarize'
import { processCompliance } from './compliance'
import { processGenerateQir } from './generate-qir'
import { processAutoRetry } from './auto-retry'
import { processDiscoverSync } from './discover-sync'
import { processCorrections } from './corrections'
import { processConfessorResync } from './confessor-resync'
import { processBatchPoll } from './transcribe-batch'
import { isPipelinePaused } from '../lib/settings'
import { jobPriority } from '../lib/tier'
import { continuationData, outageRetryOptions, ZERO_PROGRESS_BACKOFF_MS } from '../lib/job-chain'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379'

// -- Fixed worker concurrency --
// The steady/catch-up mode toggle was throughput theater (the pipeline is
// I/O-bound on Groq + archive bandwidth, which local concurrency can't raise).
// A fixed floor ≥ 2 on the expensive stages is for *isolation*, not speed: at 1,
// one station head-of-line-blocks KPFK. Production-first ordering comes from
// BullMQ job priority (lib/tier.ts); the per-(station,stage) lock (lib/locks.ts)
// keeps any one station to a single chain so it can't occupy both slots.
const TRANSCRIBE_CONCURRENCY = 2
const SUMMARIZE_CONCURRENCY = 5

function parseRedisUrl(url: string) {
  const parsed = new URL(url)
  return {
    host: parsed.hostname || 'localhost',
    port: parseInt(parsed.port) || 6379,
  }
}

const connection = parseRedisUrl(redisUrl)

// Queues (with default job options for retry)
const ingestQueue = new Queue('ingest', {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
  },
})
const transcribeQueue = new Queue('transcribe', {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
  },
})
const summarizeQueue = new Queue('summarize', {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
  },
})
const complianceQueue = new Queue('compliance', {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
  },
})
const generateQirQueue = new Queue('generate-qir', {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
  },
})
const autoRetryQueue = new Queue('auto-retry', {
  connection,
  defaultJobOptions: {
    attempts: 1,
  },
})
const discoverSyncQueue = new Queue('discover-sync', {
  connection,
  defaultJobOptions: {
    attempts: 1,
  },
})

// -- Ingest Worker --
const ingestWorker = new Worker('ingest', processIngest, {
  connection,
  concurrency: 1,
})

ingestWorker.on('completed', async (job) => {
  const newCount = job.returnvalue?.newEpisodes ?? 0
  console.log(`[ingest] completed — ${newCount} new episodes`)
  // Auto-chain: new episodes flow straight into transcription, which cascades on
  // through summarize → compliance. Skipped while the pipeline is paused (the
  // station-level job carries stationId; the cron fan-out tick does not).
  const stationId = job.data?.stationId
  if (newCount > 0 && stationId && !(await isPipelinePaused(stationId))) {
    console.log('[ingest] auto-chain → transcribe')
    await transcribeQueue.add('chain-transcribe', { stationId, source: 'chain', chain: true }, { priority: await jobPriority(stationId) })
  }
})
ingestWorker.on('failed', (job, err) => {
  console.error(`[ingest] failed:`, err.message)
})

// -- Transcribe Worker --
const transcribeWorker = new Worker('transcribe', processTranscribe, {
  connection,
  concurrency: TRANSCRIBE_CONCURRENCY,
})

transcribeWorker.on('completed', async (job) => {
  const stationId = job.data?.stationId
  const priority = await jobPriority(stationId)
  const count = job.returnvalue?.transcribed ?? 0
  const remaining = job.returnvalue?.remaining ?? false
  console.log(`[transcribe] completed — ${count} episodes transcribed${remaining ? ' (more remaining)' : ''}`)
  // A backfill job carries an explicit date window; thread it through every
  // re-enqueue (continue/backoff/chain) so the whole drain stays scoped to that
  // quarter instead of snapping back to the current-quarter default.
  const window = job.data?.window ? { window: job.data.window } : {}
  if (remaining) {
    if (count === 0) {
      console.warn('[transcribe] zero progress with remaining episodes — backing off 5 minutes')
      await transcribeQueue.add('transcribe-backoff', continuationData(job.data), { delay: ZERO_PROGRESS_BACKOFF_MS, priority })
    } else {
      await transcribeQueue.add('transcribe-continue', continuationData(job.data), { priority })
    }
  }
  // Auto-chain to summarize when part of a cascade (audit or pipeline chain).
  // Skipped while paused so a resumed pipeline doesn't fan out stale work — but a
  // windowed backfill bypasses the per-station park (global pause still stops it),
  // matching the processor, so the cascade keeps draining for a parked station.
  const chainPaused = job.data?.window ? await isPipelinePaused() : await isPipelinePaused(job.data?.stationId)
  if ((job.data?.source === 'audit' || job.data?.source === 'chain') && job.data?.chain && count > 0 && !chainPaused) {
    console.log(`[transcribe] ${job.data.source} auto-chain → summarize`)
    await summarizeQueue.add('chain-summarize', { stationId, ...window, source: job.data.source, chain: true }, { priority })
  }
})
transcribeWorker.on('failed', (job, err) => {
  console.error(`[transcribe] failed:`, err.message)
})

// -- Summarize Worker --
const summarizeWorker = new Worker('summarize', processSummarize, {
  connection,
  concurrency: SUMMARIZE_CONCURRENCY,
})

summarizeWorker.on('completed', async (job) => {
  const stationId = job.data?.stationId
  const priority = await jobPriority(stationId)
  const count = job.returnvalue?.summarized ?? 0
  const remaining = job.returnvalue?.remaining ?? false
  console.log(`[summarize] completed — ${count} episodes summarized${remaining ? ' (more remaining)' : ''}`)
  // Carry the backfill window through summarize's own continue/backoff loop too.
  const window = job.data?.window ? { window: job.data.window } : {}
  if (job.returnvalue?.outage) {
    console.warn('[summarize] no AI service available — trying again in 10 minutes')
    await summarizeQueue.add('summarize-outage', continuationData(job.data), { ...outageRetryOptions('summarize', job.data), priority })
  } else if (remaining) {
    if (count === 0) {
      console.warn('[summarize] zero progress with remaining episodes — backing off 5 minutes')
      await summarizeQueue.add('summarize-backoff', continuationData(job.data), { delay: ZERO_PROGRESS_BACKOFF_MS, priority })
    } else {
      await summarizeQueue.add('summarize-continue', continuationData(job.data), { priority })
    }
  }
  // Auto-chain to compliance/QIR when part of a cascade (audit or pipeline chain).
  // This is the final automated stage — episodes get compliance-checked without a
  // manual trigger. Skipped while paused, but a windowed backfill bypasses the
  // per-station park (global pause still stops it) and threads its window through.
  const compliancePaused = job.data?.window ? await isPipelinePaused() : await isPipelinePaused(job.data?.stationId)
  if ((job.data?.source === 'audit' || job.data?.source === 'chain') && job.data?.chain && count > 0 && !compliancePaused) {
    console.log(`[summarize] ${job.data.source} auto-chain → compliance`)
    await complianceQueue.add('chain-compliance', { stationId, ...window, source: job.data.source }, { priority })
  }
})
summarizeWorker.on('failed', (job, err) => {
  console.error(`[summarize] failed:`, err.message)
})

// -- Compliance Worker --
const complianceWorker = new Worker('compliance', processCompliance, {
  connection,
  concurrency: 1,
})

complianceWorker.on('completed', async (job) => {
  const count = job.returnvalue?.checked ?? 0
  const remaining = job.returnvalue?.remaining ?? false
  console.log(`[compliance] completed — ${count} episodes checked${remaining ? ' (more remaining)' : ''}`)
  if (job.returnvalue?.outage) {
    console.warn('[compliance] no AI service available — trying again in 10 minutes')
    await complianceQueue.add('compliance-outage', continuationData(job.data), { ...outageRetryOptions('compliance', job.data), priority: await jobPriority(job.data?.stationId) })
  } else if (remaining) {
    const priority = await jobPriority(job.data?.stationId)
    if (count === 0) {
      // A batch where every episode failed (they stay `summarized` and are
      // re-selected first) used to re-run immediately, forever, re-paying the
      // AI pass each time. Back off like transcribe/summarize do.
      console.warn('[compliance] zero progress with remaining episodes — backing off 5 minutes')
      await complianceQueue.add('compliance-backoff', continuationData(job.data), { delay: ZERO_PROGRESS_BACKOFF_MS, priority })
    } else {
      await complianceQueue.add('compliance-continue', continuationData(job.data), { priority })
    }
  }
})
complianceWorker.on('failed', (job, err) => {
  console.error(`[compliance] failed:`, err.message)
})

// -- Generate QIR Worker --
const generateQirWorker = new Worker('generate-qir', processGenerateQir, {
  connection,
  concurrency: 1,
})

generateQirWorker.on('completed', (job) => {
  const result = job.returnvalue
  console.log(`[generate-qir] completed —`, result)
})
generateQirWorker.on('failed', (job, err) => {
  console.error(`[generate-qir] failed:`, err.message)
})

// -- Auto-Retry Worker --
const autoRetryWorker = new Worker('auto-retry', processAutoRetry, {
  connection,
  concurrency: 1,
})

autoRetryWorker.on('completed', async (job) => {
  const { retried, dead } = job.returnvalue ?? {}
  console.log(`[auto-retry] completed — ${retried ?? 0} retried, ${dead ?? 0} moved to dead`)
  // No auto-chain: retried episodes wait in pending until manually triggered
})
autoRetryWorker.on('failed', (job, err) => {
  console.error(`[auto-retry] failed:`, err.message)
})

// -- Discover-Sync Worker --
// Periodically imports each station's archive program list as INACTIVE show_keys
// (opt-out onboarding). Not paused with the pipeline — it only writes inactive
// metadata and never pulls/processes.
const discoverSyncWorker = new Worker('discover-sync', processDiscoverSync, {
  connection,
  concurrency: 1,
})

discoverSyncWorker.on('completed', (job) => {
  const { dispatched, added, discovered, skipped } = (job.returnvalue ?? {}) as {
    dispatched?: number; added?: number; discovered?: number; skipped?: string
  }
  if (dispatched != null) console.log(`[discover-sync] dispatched ${dispatched} station(s)`)
  else if (skipped) console.log(`[discover-sync] skipped (${skipped})`)
  else console.log(`[discover-sync] completed — ${added ?? 0} new of ${discovered ?? 0} programs`)
})
discoverSyncWorker.on('failed', (job, err) => {
  console.error(`[discover-sync] failed:`, err.message)
})

// -- Corrections Worker --
// Re-applies correction rules to stored transcripts (text only — no audio) and,
// nightly, syncs website hosts into the name list and mines suggested
// corrections for human approval. All of it runs only while the station is
// unpaused AND corrections_backfill_enabled is on (enforced in the processor,
// re-checked between backfill batches).
const correctionsQueue = new Queue('corrections', {
  connection,
  defaultJobOptions: { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
})
const correctionsWorker = new Worker('corrections', processCorrections, {
  connection,
  concurrency: 1,
})
correctionsWorker.on('completed', (job) => {
  const r = (job.returnvalue ?? {}) as {
    dispatched?: number; task?: string; skipped?: string; status?: string; stopReason?: string
    changedEpisodes?: number; episodesRead?: number; rulesBackfilled?: number; backfill?: string
  }
  if (r.dispatched != null) console.log(`[corrections] dispatched ${r.task} to ${r.dispatched} station(s)`)
  else if (r.skipped) console.log(`[corrections] ${r.task} skipped (${r.skipped})`)
  else if (r.task === 'nightly') console.log(`[corrections] nightly done — backfill ${r.backfill}`)
  else console.log(`[corrections] backfill ${r.status}${r.stopReason ? ` (${r.stopReason})` : ''} — ${r.episodesRead ?? 0} transcripts read, ${r.changedEpisodes ?? 0} fixed, ${r.rulesBackfilled ?? 0} rules backfilled`)
})
correctionsWorker.on('failed', (job, err) => {
  console.error(`[corrections] failed:`, err.message)
})

// -- Confessor Re-sync Worker --
// Nightly: re-reads Confessor for the last 60 days and pulls producers' after-air
// edits onto existing episodes (ingest is insert-only). Re-summarizes episodes
// whose host/guest moved. Per-station pause is enforced in the processor.
const confessorResyncQueue = new Queue('confessor-resync', {
  connection,
  defaultJobOptions: { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
})
const confessorResyncWorker = new Worker('confessor-resync', processConfessorResync, {
  connection,
  concurrency: 1,
})
confessorResyncWorker.on('completed', (job) => {
  const r = (job.returnvalue ?? {}) as Record<string, unknown>
  if (r.dispatched != null) console.log(`[confessor-resync] dispatched ${r.dispatched} station(s)`)
  else if (r.skipped) console.log(`[confessor-resync] skipped (${r.skipped})`)
  else console.log(`[confessor-resync] ${r.station} — ${r.written} updated, ${r.resummarized} re-summarized (${r.matched} matched, ${r.failedShows} show(s) unreadable)`)
})
confessorResyncWorker.on('failed', (job, err) => {
  console.error(`[confessor-resync] failed:`, err.message)
})

// -- Groq Batch Poller --
// Collects finished Groq transcription batches (backlogs sent at half price by
// the transcribe worker): stores the transcripts, returns failures to the sync
// path, chains summarize. Runs regardless of pause — results already paid for.
const transcribeBatchQueue = new Queue('transcribe-batch', {
  connection,
  defaultJobOptions: { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
})
const transcribeBatchWorker = new Worker('transcribe-batch', processBatchPoll, {
  connection,
  concurrency: 1,
})
transcribeBatchWorker.on('completed', (job) => {
  const r = (job.returnvalue ?? {}) as { open?: number; collected?: number; swept?: number }
  if (r.open || r.collected || r.swept) {
    console.log(`[transcribe-batch] ${r.open} open batch(es), ${r.collected} episode(s) collected, ${r.swept} stranded returned`)
  }
})
transcribeBatchWorker.on('failed', (job, err) => {
  console.error(`[transcribe-batch] poll failed:`, err.message)
})

// -- Cron Schedules --
async function setupCron() {
  // Remove any existing repeatable jobs first
  const existingIngest = await ingestQueue.getRepeatableJobs()
  for (const job of existingIngest) {
    await ingestQueue.removeRepeatableByKey(job.key)
  }
  const existingRetry = await autoRetryQueue.getRepeatableJobs()
  for (const job of existingRetry) {
    await autoRetryQueue.removeRepeatableByKey(job.key)
  }
  for (const job of await correctionsQueue.getRepeatableJobs()) {
    await correctionsQueue.removeRepeatableByKey(job.key)
  }
  for (const job of await confessorResyncQueue.getRepeatableJobs()) {
    await confessorResyncQueue.removeRepeatableByKey(job.key)
  }
  for (const job of await transcribeBatchQueue.getRepeatableJobs()) {
    await transcribeBatchQueue.removeRepeatableByKey(job.key)
  }
  const existingDiscover = await discoverSyncQueue.getRepeatableJobs()
  for (const job of existingDiscover) {
    await discoverSyncQueue.removeRepeatableByKey(job.key)
  }

  await ingestQueue.add(
    'ingest-cron',
    {},
    {
      repeat: { pattern: '2 * * * *' }, // minute :02 of every hour
    }
  )

  await autoRetryQueue.add(
    'auto-retry-cron',
    {},
    {
      repeat: { pattern: '17 */4 * * *' }, // every 4 hours at minute :17
    }
  )

  await discoverSyncQueue.add(
    'discover-sync-cron',
    {},
    {
      repeat: { pattern: '37 6 * * *' }, // daily at 06:37 — program lineups change rarely
    }
  )

  await correctionsQueue.add(
    'corrections-nightly-cron',
    { task: 'nightly' },
    {
      repeat: { pattern: '47 3 * * *' }, // daily at 03:47 — after the evening shows land
    }
  )

  await confessorResyncQueue.add(
    'confessor-resync-cron',
    {},
    {
      // daily at 11:23 UTC (~3–4am Pacific): after producers' evening edits.
      repeat: { pattern: '23 11 * * *' },
    }
  )

  await transcribeBatchQueue.add(
    'transcribe-batch-poll-cron',
    {},
    {
      repeat: { pattern: '*/10 * * * *' }, // every 10 min — Groq batches finish in minutes to 24h
    }
  )

  console.log('[cron] hourly ingest scheduled at minute :02')
  console.log('[cron] Groq batch poll scheduled every 10 minutes')
  console.log('[cron] auto-retry scheduled every 4 hours at minute :17')
  console.log('[cron] archive discovery sync scheduled daily at 06:37')
  console.log('[cron] transcript-name upkeep scheduled daily at 03:47')
  console.log('[cron] Confessor re-sync scheduled daily at 11:23 UTC')
}

setupCron().catch(console.error)

// Recover episodes orphaned mid-stage (transcribing/summarizing) by a prior crash
// or restart. recoverAll resets them immediately since no worker is running yet.
autoRetryQueue.add('auto-retry-startup', { recoverAll: true }).then(() => {
  console.log('[workers] startup orphan recovery queued')
}).catch(console.error)

// Run ingest immediately on startup
ingestQueue.add('ingest-startup', {}).then(() => {
  console.log('[workers] startup ingest queued')
}).catch(console.error)

// Sync the archive program list on startup so a freshly-configured station gets
// its (inactive) show_keys without waiting for the daily cron.
discoverSyncQueue.add('discover-sync-startup', {}).then(() => {
  console.log('[workers] startup discovery sync queued')
}).catch(console.error)

// -- Pause Polling --
// pipeline_paused is the global kill switch (toggled from the dashboard). Poll it
// and pause/resume every worker to match. The steady/catch-up mode toggle was
// removed — concurrency is fixed (see the constants near the top).
let currentlyPaused = false

async function syncPipelinePause() {
  try {
    // GLOBAL master pause only (no stationId) — this is the one signal that can
    // BullMQ-pause the shared worker pool wholesale. Per-station pause can't pause
    // the shared pool, so it's enforced inside the dispatcher/chain/processors via
    // isPipelinePaused(stationId); it never reaches here.
    const paused = await isPipelinePaused()
    if (paused === currentlyPaused) return
    currentlyPaused = paused
    if (paused) {
      console.log('[workers] pipeline PAUSED (global) — all workers will skip new jobs')
      await Promise.all([
        ingestWorker.pause(),
        transcribeWorker.pause(),
        summarizeWorker.pause(),
        complianceWorker.pause(),
        generateQirWorker.pause(),
      ])
    } else {
      console.log('[workers] pipeline RESUMED — workers accepting jobs again')
      await Promise.all([
        ingestWorker.resume(),
        transcribeWorker.resume(),
        summarizeWorker.resume(),
        complianceWorker.resume(),
        generateQirWorker.resume(),
      ])
    }
  } catch (err) {
    console.error('[workers] failed to sync pause state:', err)
  }
}

// Check on startup, then every 30s
syncPipelinePause()
const pauseInterval = setInterval(syncPipelinePause, 30_000)

console.log('[workers] all workers started')

// Graceful shutdown
async function shutdown() {
  console.log('[workers] shutting down...')
  clearInterval(pauseInterval)
  await Promise.all([
    ingestWorker.close(),
    transcribeWorker.close(),
    summarizeWorker.close(),
    complianceWorker.close(),
    generateQirWorker.close(),
    autoRetryWorker.close(),
    discoverSyncWorker.close(),
    confessorResyncWorker.close(),
    transcribeBatchWorker.close(),
  ])
  process.exit(0)
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

// No corrections work is queued at startup. Until 2026-12 every restart or
// deploy queued the whole nightly task (miner + backfill) for every station,
// which re-ran an unfinished backfill from the top each time. The backfill now
// runs only when a rule changes or nightly, behind corrections_backfill_enabled.
