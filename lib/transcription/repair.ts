// Re-apply correction rules to transcripts that are ALREADY stored.
//
// Rules used to touch only future transcripts, so a fix added today left every
// past episode misspelled — invisible to search. A rule now carries
// `backfilled_at` (migration 047): null means "not yet re-applied". This module
// walks the stored transcripts each pending rule can reach, rewrites the
// transcript text and the captions (cue text only — never timings or speaker
// tags), rebuilds the search cues, and stamps the rule. New rules only exist
// once a person creates or approves them, so nothing reaches stored text without
// a human decision.
//
// HOW IT READS (rebuilt after the 2026-12-17 outage, migration 056). The first
// version regex-scanned `transcripts` in the database once per pending rule
// (no index can serve that), with offset paging, fell back to fetching every
// transcript one by one when a scan failed — timeouts included — and stamped
// only at the very end, so every timeout made the next job repeat everything.
// Now one PASS covers a snapshot of pending rules:
//   1. list the episode ids in the union of those rules' scopes (ids only);
//   2. walk them in small keyset batches by episode_id: fetch the batch's
//      transcript text, test every in-scope rule in memory (JS regex — the one
//      rule engine, lib/transcription/corrections.ts), fetch VTT only for the
//      episodes a rule can change, write the changed ones;
//   3. save the cursor after each batch (corrections_backfill_progress), so a
//      crash, timeout or pause resumes after the last finished batch;
//   4. stamp each rule only once the whole pass is done, and only if it still
//      matches its snapshot (an edit mid-pass clears backfilled_at and must get
//      a full pass of its own).
// Before every batch the caller's shouldStop() is asked (pipeline pause, the
// corrections_backfill_enabled switch), with an optional pause between batches.
// Any database error stops the pass where it is and is returned to the caller
// (workers/corrections.ts backs off); there is no wider fallback scan.
//
// The cached English translation (english_transcript / english_vtt, written by
// app/api/episodes/[id]/translate) was made from the OLD text, so a repair that
// changes an episode nulls it; the next translate request rebuilds it from the
// corrected text.
//
// Per-chunk embeddings (transcript_chunks) are NOT refreshed: nothing writes
// them any more except the one-off backfill script, they only feed the snippet
// of a "by meaning" hit with no word match (episode_moments), and their HNSW
// inserts cost ~1s/row. Re-embedding was dropped from the repair on 2026-12-29.
//
// Text-only: no audio is re-transcribed. Idempotent: re-running finds nothing
// left to change. Summaries are not rewritten (re-summarize regenerates them).
// Known limit: no lock against the transcribe worker — a re-transcription that
// commits between this read and write would be overwritten with the corrected
// OLD text. The window is seconds; re-transcribe again if it ever happens.

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  applyCorrections,
  applyCorrectionsToVtt,
  correctionMatches,
  correctionsForEpisode,
  isSelfReapplying,
  toPrefilterPattern,
} from './corrections'
import { replaceEpisodeCues } from './cues'
import { loadCorrectionRules, loadShowGroups, type StoredCorrection } from './store'
import { bumpCacheVersion } from '../api-cache'

// ─── Types ───────────────────────────────────────────────────────────────────

/** A rule as it was when a pass began. */
export interface RuleSnapshot {
  id: number
  wrong: string
  correct: string
  isRegex: boolean
  caseSensitive: boolean
  showKey: string | null
  episodeId: number | null
}

export interface BackfillProgress {
  rules: RuleSnapshot[]
  /** Last episode id whose batch completed (0 = pass not started). */
  cursor: number
  scanned: number
  changed: number
  passStartedAt: string
}

/** Where a pass keeps its place. The worker uses the database
 *  (dbProgressStore); dry runs and tests keep it in memory. */
export interface ProgressStore {
  load(): Promise<BackfillProgress | null>
  save(p: BackfillProgress): Promise<void>
  clear(): Promise<void>
}

export type StopReason = 'paused' | 'disabled' | string

export interface BackfillOptions {
  /** false = dry run: count what would change, write nothing (not even progress). */
  apply: boolean
  /** Restrict to these rule ids (default: every pending rule). */
  ruleIds?: number[] | null
  /** Episodes read per batch (default 10). */
  batchSize?: number
  /** Pause between batches, ms (default 0). */
  batchDelayMs?: number
  /** Asked before every batch; a non-null answer stops the pass where it is. */
  shouldStop?: () => Promise<StopReason | null>
  /** Where the pass keeps its place (default: in memory, lost on exit). */
  progress?: ProgressStore
  /** Upper bound on passes in one call (default 5; a dry run always does 1). */
  maxPasses?: number
  sleep?: (ms: number) => Promise<void>
  /** Called after each batch with the running totals (for progress output). */
  onBatch?: (totals: { read: number; changed: number }) => void
}

export interface BackfillError {
  message: string
  /** Statement timeout, 5xx, rate limit or a connection failure. */
  transient: boolean
}

export interface BackfillResult {
  /** done: nothing eligible left · stopped: shouldStop said so · error: a
   *  database call failed (progress kept; retry later) · more: maxPasses hit
   *  with rules still eligible. */
  status: 'done' | 'stopped' | 'error' | 'more'
  stopReason?: StopReason
  error?: BackfillError
  pendingRules: number
  skippedSelfReapplying: number[]
  /** Passes started or resumed in this call. */
  passes: number
  /** Episodes whose transcript text was read in this call. */
  candidateEpisodes: number
  changedEpisodes: number
  /** Per rule: episodes whose text it changed. */
  changesByRule: Record<number, number>
  /** Rules stamped backfilled_at in this call. */
  stampedRules: number[]
  /** Rules whose pass finished but whose stamp matched no row (edited or
   *  switched off meanwhile) — left pending. */
  unstampedRules: number[]
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export class BackfillQueryError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
  ) {
    super(message)
    this.name = 'BackfillQueryError'
  }
}

const TRANSIENT_MESSAGE =
  /statement timeout|canceling statement|timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|network|connection|upstream|too many/i

/** Statement timeout (57014), any 5xx, 429, a failed fetch (status 0) or a
 *  connection-shaped message. Every error stops the pass; this only labels it. */
export function isTransientDbError(err: unknown): boolean {
  if (err instanceof BackfillQueryError) {
    if (err.code === '57014') return true
    if (err.status != null && (err.status === 0 || err.status === 429 || err.status >= 500)) return true
  }
  const msg = err instanceof Error ? err.message : String(err)
  return TRANSIENT_MESSAGE.test(msg)
}

interface QueryResult<T> {
  data: T | null
  error: { message: string; code?: string | null } | null
  status?: number
}

function must<T>(res: QueryResult<T>, what: string): T {
  if (res.error) {
    throw new BackfillQueryError(`${what}: ${res.error.message}`, res.status ?? null, res.error.code ?? null)
  }
  return res.data as T
}

// ─── Rules ───────────────────────────────────────────────────────────────────

export function snapshotRule(r: StoredCorrection): RuleSnapshot {
  return {
    id: r.id,
    wrong: r.wrong,
    correct: r.correct,
    isRegex: r.isRegex,
    caseSensitive: r.caseSensitive,
    showKey: r.showKey ?? null,
    episodeId: r.episodeId ?? null,
  }
}

function sameRule(a: RuleSnapshot, b: RuleSnapshot): boolean {
  return (
    a.id === b.id &&
    a.wrong === b.wrong &&
    a.correct === b.correct &&
    a.isRegex === b.isRegex &&
    a.caseSensitive === b.caseSensitive &&
    a.showKey === b.showKey &&
    a.episodeId === b.episodeId
  )
}

const fingerprint = (s: RuleSnapshot) => JSON.stringify(s)

/** The pending rules this call may process, minus self-reapplying ones. */
async function eligibleRules(
  client: SupabaseClient,
  stationId: string,
  ruleIds: number[] | null | undefined,
  result: BackfillResult,
): Promise<StoredCorrection[]> {
  const all = await loadCorrectionRules(client, stationId)
  let pending = all.filter((r) => r.backfilledAt == null)
  if (ruleIds) pending = pending.filter((r) => ruleIds.includes(r.id))
  result.pendingRules = pending.length
  result.skippedSelfReapplying = []
  // A rule that changes its own output again would grow on every re-run. It
  // stays pending (never stamped as applied) and is reported, not re-applied.
  return pending.filter((r) => {
    if (!isSelfReapplying(r)) return true
    result.skippedSelfReapplying.push(r.id)
    return false
  })
}

// ─── Scope ───────────────────────────────────────────────────────────────────

const ID_PAGE = 1000

/** Episode ids after `cursor` (this station, with a stored transcript) that any
 *  of the pass's rules can reach, ascending. Reads ids only — no transcript text. */
async function scopeEpisodeIds(
  client: SupabaseClient,
  stationId: string,
  rules: StoredCorrection[],
  keysInGroup: (showKey: string) => string[],
  cursor: number,
): Promise<number[]> {
  const stationWide = rules.some((r) => r.episodeId == null && !r.showKey)
  const showKeys = stationWide
    ? null
    : Array.from(new Set(rules.filter((r) => r.episodeId == null && r.showKey).flatMap((r) => keysInGroup(r.showKey!))))
  const ids = new Set<number>()

  if (stationWide || (showKeys && showKeys.length)) {
    for (let last = cursor; ; ) {
      let q = client
        .from('transcripts')
        .select('episode_id, episode_log!inner(station_id)')
        .eq('episode_log.station_id', stationId)
        .gt('episode_id', last)
        .order('episode_id', { ascending: true })
        .limit(ID_PAGE)
      if (showKeys) q = q.in('episode_log.show_key', showKeys)
      const page = must(await q, 'list episodes in scope') as Array<{ episode_id: number }>
      for (const row of page) ids.add(row.episode_id)
      if (page.length < ID_PAGE) break
      last = page[page.length - 1].episode_id
    }
  }
  // Episode-scoped rules: their one episode (its station is checked when read).
  for (const r of rules) if (r.episodeId != null && r.episodeId > cursor) ids.add(r.episodeId)
  return Array.from(ids).sort((a, b) => a - b)
}

// ─── One batch ───────────────────────────────────────────────────────────────

interface BatchContext {
  client: SupabaseClient
  stationId: string
  rules: StoredCorrection[]
  groupOf: (key: string) => string
  apply: boolean
  result: BackfillResult
}

/** Read, test and (when applying) write one batch. Returns how many episodes
 *  were read and how many changed. Throws on any database error. */
async function processBatch(ctx: BatchContext, ids: number[]): Promise<{ scanned: number; changed: number }> {
  const { client, stationId, result } = ctx
  const rows = must(
    await client
      .from('transcripts')
      .select('episode_id, transcript, episode_log!inner(station_id, show_key)')
      .in('episode_id', ids)
      .eq('episode_log.station_id', stationId)
      .order('episode_id', { ascending: true }),
    'read transcripts',
  ) as unknown as Array<{ episode_id: number; transcript: string | null; episode_log: { show_key: string | null } }>

  // Which episodes need their VTT: a rule matches the transcript text, or a
  // rule has no SQL-expressible prefilter (the old code read every caption in
  // such a rule's scope, so this keeps its reach).
  const work: Array<{ episodeId: number; before: string; rules: StoredCorrection[] }> = []
  for (const row of rows) {
    const rules = correctionsForEpisode(ctx.rules, row.episode_id, row.episode_log?.show_key ?? null, ctx.groupOf)
    if (!rules.length) continue
    const before = row.transcript ?? ''
    if (!rules.some((r) => !toPrefilterPattern(r) || correctionMatches(before, r))) continue
    work.push({ episodeId: row.episode_id, before, rules })
  }

  const vttById = new Map<number, string | null>()
  if (work.length) {
    const vtts = must(
      await client
        .from('transcripts')
        .select('episode_id, vtt, episode_log!inner(station_id)')
        .in('episode_id', work.map((w) => w.episodeId))
        .eq('episode_log.station_id', stationId),
      'read captions',
    ) as Array<{ episode_id: number; vtt: string | null }>
    for (const v of vtts) vttById.set(v.episode_id, v.vtt)
  }

  let changed = 0
  for (const { episodeId, before, rules } of work) {
    const vtt = vttById.get(episodeId) ?? null
    // Apply in creation order, crediting each rule with what it changed on
    // the text it actually ran on (a chained rule only matches an earlier
    // rule's output; a rule an earlier one pre-empted changes nothing).
    let after = before
    let vttAfter = vtt
    for (const r of rules) {
      const t = applyCorrections(after, [r])
      const v = vttAfter ? applyCorrectionsToVtt(vttAfter, [r]) : vttAfter
      if (t !== after || v !== vttAfter) result.changesByRule[r.id] = (result.changesByRule[r.id] ?? 0) + 1
      after = t
      vttAfter = v
    }
    if (after === before && vttAfter === vtt) continue

    changed++
    result.changedEpisodes++
    if (!ctx.apply) continue

    // The transcript row is written LAST. Until it is, the episode still reads
    // as "needs this rule", so a failure in any step below leaves it for the
    // retry to redo whole — cues, feed timestamp and text (each idempotent).
    // Written first, a failure after it would leave stale cues forever: the
    // retry would see corrected text and skip the episode.
    //
    // Search cues derived from the captions.
    try {
      await replaceEpisodeCues(client, episodeId, vttAfter)
    } catch (err) {
      throw new BackfillQueryError(
        `episode ${episodeId}: rebuild cues: ${err instanceof Error ? err.message : err}`,
        null,
        null,
      )
    }
    // Captions changed: move the episode in the public feed's updated_since
    // delta (/api/v1/episodes) so caption consumers re-pull them.
    must(
      await client
        .from('episode_log')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', episodeId)
        .eq('station_id', stationId),
      `episode ${episodeId}: touch updated_at`,
    )
    must(
      await client
        .from('transcripts')
        .update({
          transcript: after,
          vtt: vttAfter,
          // Stale: translated from the uncorrected text (see header).
          english_transcript: null,
          english_vtt: null,
        })
        .eq('episode_id', episodeId),
      `episode ${episodeId}: write transcript`,
    )
  }
  return { scanned: rows.length, changed }
}

// ─── Stamping ────────────────────────────────────────────────────────────────

/** Stamp each rule of a finished pass — only where the row still matches the
 *  snapshot and is still pending (an edit mid-pass clears backfilled_at and
 *  changes the text, so it fails this guard and stays pending). */
async function stampRules(client: SupabaseClient, stationId: string, rules: StoredCorrection[], result: BackfillResult) {
  for (const rule of rules) {
    let q = client
      .from('transcript_corrections')
      .update({ backfilled_at: new Date().toISOString() })
      .eq('id', rule.id)
      .eq('station_id', stationId)
      .eq('wrong', rule.wrong)
      .eq('correct', rule.correct)
      .eq('is_regex', rule.isRegex)
      .eq('case_sensitive', rule.caseSensitive)
      .is('backfilled_at', null)
    q = rule.showKey ? q.eq('show_key', rule.showKey) : q.is('show_key', null)
    q = rule.episodeId != null ? q.eq('episode_id', rule.episodeId) : q.is('episode_id', null)
    const rows = must(await q.select('id'), `stamp rule ${rule.id}`) as Array<{ id: number }> | null
    if (rows && rows.length) result.stampedRules.push(rule.id)
    else result.unstampedRules.push(rule.id)
  }
}

// ─── Progress stores ─────────────────────────────────────────────────────────

export function memoryProgressStore(initial: BackfillProgress | null = null): ProgressStore & { current: BackfillProgress | null } {
  const store = {
    current: initial,
    async load() {
      return store.current ? { ...store.current, rules: [...store.current.rules] } : null
    },
    async save(p: BackfillProgress) {
      store.current = { ...p, rules: [...p.rules] }
    },
    async clear() {
      store.current = null
    },
  }
  return store
}

/** The worker's store: one row per station in corrections_backfill_progress
 *  (migration 056). Service role only. */
export function dbProgressStore(client: SupabaseClient, stationId: string): ProgressStore {
  return {
    async load() {
      const row = must(
        await client
          .from('corrections_backfill_progress')
          .select('rules, cursor_episode_id, episodes_scanned, episodes_changed, pass_started_at')
          .eq('station_id', stationId)
          .maybeSingle(),
        'load backfill progress',
      ) as {
        rules: RuleSnapshot[]
        cursor_episode_id: number
        episodes_scanned: number
        episodes_changed: number
        pass_started_at: string
      } | null
      if (!row) return null
      return {
        rules: Array.isArray(row.rules) ? row.rules : [],
        cursor: Number(row.cursor_episode_id) || 0,
        scanned: row.episodes_scanned ?? 0,
        changed: row.episodes_changed ?? 0,
        passStartedAt: row.pass_started_at,
      }
    },
    async save(p) {
      must(
        await client.from('corrections_backfill_progress').upsert(
          {
            station_id: stationId,
            rules: p.rules,
            cursor_episode_id: p.cursor,
            episodes_scanned: p.scanned,
            episodes_changed: p.changed,
            pass_started_at: p.passStartedAt,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'station_id' },
        ),
        'save backfill progress',
      )
    },
    async clear() {
      must(await client.from('corrections_backfill_progress').delete().eq('station_id', stationId), 'clear backfill progress')
    },
  }
}

// ─── The backfill ────────────────────────────────────────────────────────────

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function backfillPendingCorrections(
  client: SupabaseClient,
  stationId: string,
  opts: BackfillOptions,
): Promise<BackfillResult> {
  const result: BackfillResult = {
    status: 'done',
    pendingRules: 0,
    skippedSelfReapplying: [],
    passes: 0,
    candidateEpisodes: 0,
    changedEpisodes: 0,
    changesByRule: {},
    stampedRules: [],
    unstampedRules: [],
  }
  const batchSize = Math.max(1, Math.floor(opts.batchSize ?? 10))
  const delayMs = Math.max(0, opts.batchDelayMs ?? 0)
  const sleep = opts.sleep ?? defaultSleep
  // A dry run stamps nothing, so a second pass would only repeat the first.
  const maxPasses = opts.apply ? Math.max(1, opts.maxPasses ?? 5) : 1
  // A dry run never touches the progress table.
  const store = opts.apply ? (opts.progress ?? memoryProgressStore()) : memoryProgressStore()
  // Rule versions already given a full pass in this call: never passed twice,
  // so a stamp that somehow keeps failing cannot loop a full read.
  const passedThisCall = new Set<string>()
  let changedAny = false

  try {
    while (result.passes < maxPasses) {
      const stop = opts.shouldStop ? await opts.shouldStop() : null
      if (stop) return { ...result, status: 'stopped', stopReason: stop }

      const eligible = await eligibleRules(client, stationId, opts.ruleIds, result)
      const byId = new Map(eligible.map((r) => [r.id, r]))

      // Resume the pass in progress, keeping only its rules that are unchanged
      // and still eligible; otherwise begin a new pass over what is eligible.
      let progress = await store.load()
      let rules: StoredCorrection[] = []
      if (progress && progress.rules.length) {
        rules = progress.rules
          .map((s) => {
            const cur = byId.get(s.id)
            return cur && sameRule(snapshotRule(cur), s) ? cur : null
          })
          .filter((r): r is StoredCorrection => r != null)
        if (!rules.length) {
          await store.clear()
          progress = null
        }
      } else {
        progress = null
      }
      if (!progress) {
        rules = eligible.filter((r) => !passedThisCall.has(fingerprint(snapshotRule(r))))
        if (!rules.length) return { ...result, status: 'done' }
        progress = {
          rules: rules.map(snapshotRule),
          cursor: 0,
          scanned: 0,
          changed: 0,
          passStartedAt: new Date().toISOString(),
        }
        await store.save(progress)
      } else if (rules.length !== progress.rules.length) {
        progress = { ...progress, rules: rules.map(snapshotRule) }
        await store.save(progress)
      }
      result.passes++

      const { groupOf, keysInGroup } = await loadShowGroups(client, stationId)
      const ids = await scopeEpisodeIds(client, stationId, rules, keysInGroup, progress.cursor)
      const ctx: BatchContext = { client, stationId, rules, groupOf, apply: opts.apply, result }

      for (let i = 0; i < ids.length; i += batchSize) {
        if (i > 0) {
          const s = opts.shouldStop ? await opts.shouldStop() : null
          if (s) return { ...result, status: 'stopped', stopReason: s }
        }
        const batch = ids.slice(i, i + batchSize)
        const { scanned, changed } = await processBatch(ctx, batch)
        result.candidateEpisodes += scanned
        if (changed) changedAny = true
        progress = {
          ...progress,
          cursor: batch[batch.length - 1],
          scanned: progress.scanned + scanned,
          changed: progress.changed + changed,
        }
        await store.save(progress)
        opts.onBatch?.({ read: result.candidateEpisodes, changed: result.changedEpisodes })
        if (delayMs > 0 && i + batchSize < ids.length) await sleep(delayMs)
      }

      // The whole pass is done: every rule in it has covered its scope.
      for (const r of rules) passedThisCall.add(fingerprint(snapshotRule(r)))
      if (opts.apply) await stampRules(client, stationId, rules, result)
      await store.clear()
    }
    // Out of passes: report whether anything eligible is still waiting.
    const left = (await eligibleRules(client, stationId, opts.ruleIds, result)).filter(
      (r) => !passedThisCall.has(fingerprint(snapshotRule(r))),
    )
    return { ...result, status: opts.apply && left.length ? 'more' : 'done' }
  } catch (err) {
    return {
      ...result,
      status: 'error',
      error: { message: err instanceof Error ? err.message : String(err), transient: isTransientDbError(err) },
    }
  } finally {
    // Whatever stopped the call (done, pause, error), episodes rewritten in it
    // have stale cached API responses: orphan them once.
    if (changedAny && opts.apply) {
      void bumpCacheVersion(stationId, 'transcripts')
      void bumpCacheVersion(stationId, 'episodes')
    }
  }
}
