import { supabaseAdmin } from './supabase'
import { resolveBatchSettings, type BatchSettings } from './transcription/batch-policy'
import { getStation } from './stations'
import { fetchAllRows } from './fetch-all'
import { resolveChatModel, DEFAULT_COMPLIANCE_MODEL } from './openai-models'
import { resolveGroqModel } from './groq-models'

const settingsCache = new Map<string, { value: unknown; fetchedAt: number }>()
const CACHE_TTL_MS = 60_000 // 1 minute

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch {
      // keep as string if not valid JSON
    }
  }
  return raw
}

// The cache is keyed by station so stations never read each other's values.
// One canonical key builder, used by every read/write/invalidate path.
function cacheKeyFor(key: string, stationId?: string): string {
  return `${stationId ?? 'global'}:${key}`
}

/**
 * Resolve a setting. When stationId is given, resolution order is:
 *   1. station_settings(station_id, key)   — this station's override
 *   2. qir_settings(key)                    — global default layer
 *   3. null                                 — caller supplies a hard-coded default
 * When stationId is omitted, only the global qir_settings layer is consulted
 * (for truly global operational flags like pipeline_paused/pipeline_mode).
 *
 * The 60s cache is keyed by (stationId|'global', key) so stations never read
 * each other's values.
 */
export async function getSetting<T = unknown>(key: string, stationId?: string): Promise<T | null> {
  const cacheKey = cacheKeyFor(key, stationId)
  const cached = settingsCache.get(cacheKey)
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.value as T
  }

  // 1. Per-station override.
  if (stationId) {
    const { data: override } = await supabaseAdmin
      .from('station_settings')
      .select('value')
      .eq('station_id', stationId)
      .eq('key', key)
      .maybeSingle()
    if (override) {
      const parsed = parseJsonValue(override.value)
      settingsCache.set(cacheKey, { value: parsed, fetchedAt: Date.now() })
      return parsed as T
    }
  }

  // 2. Global default layer. Log when a station falls back to it (sanctioned
  // fallback per the plan — kept visible, not silent). Cached, so this logs at
  // most once per 60s per (station, key).
  if (stationId) {
    console.log(`[settings] station ${stationId} has no override for '${key}' — using global qir_settings`)
  }
  const { data } = await supabaseAdmin
    .from('qir_settings')
    .select('value')
    .eq('key', key)
    .maybeSingle()

  if (data) {
    const parsed = parseJsonValue(data.value)
    settingsCache.set(cacheKey, { value: parsed, fetchedAt: Date.now() })
    return parsed as T
  }

  return null
}

/**
 * Drop a cached setting (or the whole cache) so the next read hits the DB.
 * Call after writing a setting so changes like pause/resume take effect
 * immediately instead of lagging up to CACHE_TTL_MS. Cache keys are
 * station-prefixed, so clear this key for every station.
 */
export function invalidateSetting(key?: string): void {
  if (!key) {
    settingsCache.clear()
    return
  }
  const suffix = `:${key}`
  for (const k of Array.from(settingsCache.keys())) {
    if (k.endsWith(suffix)) settingsCache.delete(k)
  }
}

// Categories to skip at ingest, matched against show_keys.category. Defaults to
// none — stations include everything (incl. Music/Español) unless they
// explicitly set an exclusion list via station_settings/qir_settings.
export async function getExcludedCategories(stationId: string): Promise<string[]> {
  return (await getSetting<string[]>('excluded_categories', stationId)) ?? []
}

// Whether the scheduled archive show-key discovery sync runs for a station.
// Defaults ON (opt-out): new programs on the archive are auto-imported as
// INACTIVE show_keys for review. Set the per-station override false to disable.
export async function getDiscoverySyncEnabled(stationId: string): Promise<boolean> {
  return (await getSetting<boolean>('discovery_sync_enabled', stationId)) ?? true
}

// Whether the discovery sync imports NEW programs as active (processed from the
// next ingest tick) instead of inactive-for-review. Default false (opt-out
// onboarding). A station that wants every program — e.g. KPFK, which runs the
// profanity check across music shows too — sets its override true.
export async function getDiscoveryAutoActivate(stationId: string): Promise<boolean> {
  return (await getSetting<boolean>('discovery_auto_activate', stationId)) === true
}

// Show keys to skip at ingest, matched exactly against show_keys.key. Keyed by
// the per-feed key (not the program name) so one airing of a show can be dropped
// while sibling airings under the same name keep running (e.g. drop KPFA's 9am
// Democracy Now! feed `dn9` while keeping the 6am `dn6`). Distinct from
// excluded_categories (matched on category). Defaults to none.
export async function getExcludedShowKeys(stationId: string): Promise<string[]> {
  return (await getSetting<string[]>('excluded_show_keys', stationId)) ?? []
}

// Groq Batch API for backlogs (half price, ≤24h). One JSON setting, per-station
// overridable: {enabled, backlog_threshold, min_age_hours, max_file_mb,
// max_per_batch}. Missing/partial → defaults (lib/transcription/batch-policy.ts).
export async function getTranscriptionBatchSettings(stationId: string): Promise<BatchSettings> {
  return resolveBatchSettings(await getSetting<unknown>('transcription_batch', stationId))
}

export async function getTranscribeBatchSize(stationId: string): Promise<number> {
  return (await getSetting<number>('transcribe_batch_size', stationId)) ?? 5
}

// Speech-to-text provider order + enable toggles. Array order = priority; the
// worker tries each enabled provider whose API key is present until one
// succeeds (lib/transcription). Default keeps Groq primary (current behaviour /
// lowest cost) with Deepgram then AssemblyAI as fallbacks. Per-station
// overridable. Tolerates either a parsed array or a JSON string.
export interface TranscriptionProviderConfig {
  provider: string
  enabled: boolean
}

const DEFAULT_TRANSCRIPTION_PROVIDERS: TranscriptionProviderConfig[] = [
  { provider: 'groq', enabled: true },
  { provider: 'deepgram', enabled: true },
  { provider: 'assemblyai', enabled: true },
]

export async function getTranscriptionProviders(stationId: string): Promise<TranscriptionProviderConfig[]> {
  const raw = await getSetting<unknown>('transcription_providers', stationId)
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? (() => { try { return JSON.parse(raw) } catch { return null } })()
      : null
  if (!Array.isArray(arr)) return DEFAULT_TRANSCRIPTION_PROVIDERS
  const cleaned = arr
    .filter((e): e is TranscriptionProviderConfig => !!e && typeof e.provider === 'string')
    .map((e) => ({ provider: e.provider, enabled: e.enabled !== false }))
  return cleaned.length ? cleaned : DEFAULT_TRANSCRIPTION_PROVIDERS
}

// Which Groq Whisper model transcribes (Settings → Pipeline → Transcription
// Providers). Per-station overridable; unknown/unset resolves to the default
// (turbo) so a stale stored id can never reach the API.
export async function getGroqModel(stationId: string): Promise<string> {
  return resolveGroqModel(await getSetting<string>('transcription_model', stationId))
}

// Whether diarization (speaker labels) is requested from providers that support
// it. On by default; speaker labels land in the VTT as WebVTT voice spans.
export async function isDiarizationEnabled(stationId: string): Promise<boolean> {
  return (await getSetting<boolean>('diarization_enabled', stationId)) ?? true
}

// Whisper vocabulary hint (lib/transcription/vocabulary.ts): send each talk
// episode's show names to Groq as a spelling `prompt`. OFF by default — turned
// on per station after the names benchmark (scripts/benchmark-names.ts) shows
// it helps talk shows and leaves music untouched. Never applied to Music.
export async function isVocabularyHintEnabled(stationId: string): Promise<boolean> {
  return (await getSetting<boolean>('vocabulary_hint_enabled', stationId)) ?? false
}

export async function getSummarizeBatchSize(stationId: string): Promise<number> {
  return (await getSetting<number>('summarize_batch_size', stationId)) ?? 10
}

// Semantic search (Phase 2): whether the summarize worker embeds each episode's
// transcript into transcript_chunks. On by default — disable per station to stop
// the (cheap) embedding spend if a station doesn't want semantic search. The
// embedding model is pinned to 1536 dims to match the vector column; changing it
// requires re-embedding the corpus with a same-dimension model.
export async function isEmbeddingsEnabled(stationId: string): Promise<boolean> {
  return (await getSetting<boolean>('embeddings_enabled', stationId)) ?? true
}

export async function getEmbeddingModel(stationId: string): Promise<string> {
  return (await getSetting<string>('embedding_model', stationId)) ?? 'text-embedding-3-small'
}

export async function getComplianceChecksEnabled(stationId: string): Promise<Record<string, boolean>> {
  return (await getSetting<Record<string, boolean>>('compliance_checks_enabled', stationId)) ?? {
    profanity: true,
    station_id_missing: true,
    technical: true,
    payola_plugola: true,
    sponsor_id: true,
    indecency: true,
  }
}

// Which OpenAI model runs the AI compliance pass. Global-only like the
// compliance prompt (FCC rules are uniform). Default + rationale: lib/openai-models.
export async function getComplianceModel(): Promise<string> {
  return resolveChatModel((await getSetting<string>('compliance_model')) ?? DEFAULT_COMPLIANCE_MODEL)
}

export async function getCompliancePrompt(stationId: string): Promise<string> {
  // Centralized (master-level): the FCC review prompt is read GLOBAL-only — no
  // per-station override, since the rules are federal and uniform. The station
  // name is still injected per station via {{STATION_NAME}}.
  const raw = (await getSetting<string>('compliance_prompt')) ?? DEFAULT_COMPLIANCE_PROMPT
  return fillStationName(raw, await stationName(stationId))
}

// Centralized FCC safety gate: when on, generate-qir holds back episodes with an
// unresolved critical compliance flag. Global-only — a station can't disable it.
export async function isComplianceBlocking(): Promise<boolean> {
  return (await getSetting<boolean>('compliance_blocking')) ?? false
}

// Pipeline pause is layered: a GLOBAL master flag (qir_settings.pipeline_paused)
// pauses every station, and each station may *additionally* be paused on its own
// via station_settings(station_id, 'pipeline_paused'). The shared worker pool can
// only be BullMQ-paused as a whole — that's what the GLOBAL flag drives in
// workers/index.ts. Per-station pause can't pause the shared pool, so it's
// enforced one level up: the ingest dispatcher skips paused stations, the
// auto-chain hooks skip them, and each stage processor early-skips a job whose
// station is paused. All of those pass their stationId here.
//
// Effective state = global OR (stationId given AND that station's own flag).
// Read fresh every time — never cache. This is a control signal toggled from the
// dashboard and polled by both the UI and workers; a stale cached value makes
// Pause/Resume appear not to take effect (and shows a "PAUSED" badge over an
// actively-running pipeline). A couple of cheap boolean reads are worth it.
export async function isPipelinePaused(stationId?: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from('qir_settings')
    .select('value')
    .eq('key', 'pipeline_paused')
    .maybeSingle()
  const globalPaused = parseJsonValue(data?.value) === true
  // Refresh the shared cache too, so getSetting('pipeline_paused') callers stay
  // consistent — using the same station-prefixed key getSetting reads (global).
  settingsCache.set(cacheKeyFor('pipeline_paused'), { value: globalPaused, fetchedAt: Date.now() })
  if (globalPaused) return true

  if (stationId) {
    // Effective per-station pause = own pause flag OR over its spend cap. The
    // budget check is cached and short-circuits when no cap is set, so this stays
    // cheap on the hot worker path.
    if (await isStationPaused(stationId)) return true
    return isStationOverBudget(stationId)
  }
  return false
}

/**
 * This station's *own* pause override only — ignores the GLOBAL master flag.
 * Used by the super-admin master control to show each station's individual pause
 * state, and composed by isPipelinePaused() into the effective state. Read fresh
 * (control signal — same rationale as isPipelinePaused).
 */
export async function isStationPaused(stationId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from('station_settings')
    .select('value')
    .eq('station_id', stationId)
    .eq('key', 'pipeline_paused')
    .maybeSingle()
  return parseJsonValue(data?.value) === true
}

/**
 * station_settings keys no station user may write as a generic setting: spend
 * caps (super-admin, Master Control) and the pause flag (only through the
 * dedicated pause actions — api/jobs for the station's editors, Master Control
 * for super-admins — which write via the service role). Mirrored in the
 * station_settings_write RLS policy (migration 054).
 */
export const SUPER_ADMIN_STATION_KEYS: ReadonlySet<string> = new Set([
  'pipeline_paused',
  'spend_limit_monthly',
  'spend_limit_quarterly',
  // Stored-transcript correction backfill (lib/transcription/repair.ts). The
  // backfill reads every transcript a rule can reach, so starting it and pacing
  // it is a load decision for the shared database, not a station preference.
  'corrections_backfill_enabled',
  'corrections_backfill_rule_ids',
  'corrections_backfill_batch_size',
  'corrections_backfill_batch_delay_ms',
])

// ─── Stored-transcript correction backfill ──────────────────────────────────
//
// Three controls, all super-admin (above) and mirrored in RLS (migration 056):
//   corrections_backfill_enabled      — the switch. Default OFF. Checked as well
//                                       as the pipeline pause, so lifting the
//                                       pause alone never starts a backfill.
//   corrections_backfill_rule_ids     — optional allowlist [id, …] for a staged
//                                       rollout; unset, null or [] = every
//                                       pending rule.
//   corrections_backfill_batch_size / _batch_delay_ms — the throttle.
// Station override → global qir_settings → default, like every other setting.

/** Read a station setting fresh (no cache): station override, then global. Throws
 *  on a read error so the caller can decide what a failed read means. */
async function readSettingFresh(key: string, stationId: string): Promise<unknown> {
  const { data: override, error } = await supabaseAdmin
    .from('station_settings')
    .select('value')
    .eq('station_id', stationId)
    .eq('key', key)
    .maybeSingle()
  if (error) throw new Error(`${key}: ${error.message}`)
  if (override) return parseJsonValue(override.value)
  const { data, error: gErr } = await supabaseAdmin.from('qir_settings').select('value').eq('key', key).maybeSingle()
  if (gErr) throw new Error(`${key}: ${gErr.message}`)
  return data ? parseJsonValue(data.value) : null
}

/** The backfill switch. Read fresh every time (a control signal, like the pause)
 *  and fail CLOSED: if the read errors, the backfill counts as switched off. */
export async function isCorrectionsBackfillEnabled(stationId: string): Promise<boolean> {
  try {
    return (await readSettingFresh('corrections_backfill_enabled', stationId)) === true
  } catch (err) {
    console.warn(`[settings] could not read corrections_backfill_enabled — treating as off:`, err instanceof Error ? err.message : err)
    return false
  }
}

/** Rule ids the backfill may process, or null for every pending rule. Read fresh
 *  (it gates which stored transcripts get rewritten). A read error throws. */
export async function getCorrectionsBackfillRuleIds(stationId: string): Promise<number[] | null> {
  return parseRuleIdAllowlist(await readSettingFresh('corrections_backfill_rule_ids', stationId))
}

/** unset / null / [] → null (all pending rules); otherwise the integer ids. */
export function parseRuleIdAllowlist(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null
  const ids = raw.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
  return ids.length ? ids : null
}

export const CORRECTIONS_BACKFILL_DEFAULT_BATCH_SIZE = 10
export const CORRECTIONS_BACKFILL_DEFAULT_DELAY_MS = 2000

/** Batch size (episodes read per batch, 1–100) and the pause between batches
 *  (0–60s). Cached like ordinary settings: a change applies within a minute. */
export async function getCorrectionsBackfillThrottle(stationId: string): Promise<{ batchSize: number; delayMs: number }> {
  const [size, delay] = await Promise.all([
    getSetting<number>('corrections_backfill_batch_size', stationId),
    getSetting<number>('corrections_backfill_batch_delay_ms', stationId),
  ])
  return clampBackfillThrottle(size, delay)
}

export function clampBackfillThrottle(size: unknown, delay: unknown): { batchSize: number; delayMs: number } {
  const n = size == null ? NaN : Number(size)
  const d = delay == null ? NaN : Number(delay)
  return {
    batchSize: Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 100) : CORRECTIONS_BACKFILL_DEFAULT_BATCH_SIZE,
    delayMs: Number.isFinite(d) && d >= 0 ? Math.min(Math.floor(d), 60_000) : CORRECTIONS_BACKFILL_DEFAULT_DELAY_MS,
  }
}

// ─── Spend limits (super-admin-managed; auto-pause enforcement) ─────────────
// Budgets live in the same key-value layers as everything else. Two independent
// layers, both enforced (a station trips if EITHER is breached):
//
//   Per-station — resolves override → global default via getSetting():
//     spend_limit_monthly / spend_limit_quarterly   (USD; absent or ≤ 0 = no cap)
//     "Global" here is a DEFAULT applied to every station; a per-station row
//     overrides it for that station.
//   Universal — a single combined ceiling on the SUM of *all* stations' spend
//     (global-only, super-admin-managed):
//     spend_limit_universal_monthly / spend_limit_universal_quarterly
//     When the all-stations total reaches it, every station trips at once.
//
// Enforcement is auto-pause only: a station over its own cap OR under a breached
// universal ceiling is treated as paused by isPipelinePaused(), which stops the
// paid stages (transcribe/summarize/compliance) and the auto-chain. Ingest is
// gated globally only, so episodes keep being captured as `pending` and drain
// once the budget resets (monthly/quarterly rollover) or is raised. The *reason*
// is never shown to non-super-admins — only the super-admin Master Control
// surfaces budget status.

function monthAndQuarterStart(): { monthStart: string; quarterStart: string } {
  const now = new Date()
  const q = Math.floor(now.getMonth() / 3)
  return {
    monthStart: new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10),
    quarterStart: new Date(now.getFullYear(), q * 3, 1).toISOString().slice(0, 10),
  }
}

/**
 * Effective per-station spend caps (per-station override → global default).
 * A non-positive or missing value means "no cap" → null.
 */
export async function getEffectiveSpendLimits(stationId: string): Promise<{ monthly: number | null; quarterly: number | null }> {
  const [m, q] = await Promise.all([
    getSetting<number>('spend_limit_monthly', stationId),
    getSetting<number>('spend_limit_quarterly', stationId),
  ])
  return {
    monthly: typeof m === 'number' && m > 0 ? m : null,
    quarterly: typeof q === 'number' && q > 0 ? q : null,
  }
}

/**
 * Universal (all-stations combined) spend ceiling — global-only.
 * A non-positive or missing value means "no cap" → null.
 */
export async function getUniversalSpendLimits(): Promise<{ monthly: number | null; quarterly: number | null }> {
  const [m, q] = await Promise.all([
    getSetting<number>('spend_limit_universal_monthly'),
    getSetting<number>('spend_limit_universal_quarterly'),
  ])
  return {
    monthly: typeof m === 'number' && m > 0 ? m : null,
    quarterly: typeof q === 'number' && q > 0 ? q : null,
  }
}

// Month-to-date and quarter-to-date spend, optionally scoped to one station
// (one quarter-spanning read; month ⊆ quarter).
async function sumSpend(stationId?: string): Promise<{ month: number; quarter: number }> {
  const { monthStart, quarterStart } = monthAndQuarterStart()
  // Paged: a quarter is ~9k rows and PostgREST caps a response at 1000, so a
  // single select summed an arbitrary 1000 rows and caps tripped late (or never).
  // Never throws: this runs inside workers' async completion handlers, where a
  // rejection is unhandled and would take the worker process down. A failed
  // read sums to zero (fail-open, the prior behaviour) and is logged.
  let data: { estimated_cost: number | null; created_at: string }[] = []
  try {
    data = await fetchAllRows('spend', (from, to) => {
      let query = supabaseAdmin
        .from('usage_log')
        .select('estimated_cost, created_at')
        .gte('created_at', quarterStart)
      if (stationId) query = query.eq('station_id', stationId)
      return query.order('id').range(from, to)
    })
  } catch (err) {
    console.error('[settings] spend sum failed; treating as $0:', (err as Error).message)
  }
  let month = 0
  let quarter = 0
  for (const r of data) {
    const amt = Number(r.estimated_cost) || 0
    quarter += amt
    if (typeof r.created_at === 'string' && r.created_at.slice(0, 10) >= monthStart) month += amt
  }
  return { month, quarter }
}

/** Month-to-date and quarter-to-date spend for one station. */
export async function getStationSpend(stationId: string): Promise<{ month: number; quarter: number }> {
  return sumSpend(stationId)
}

/** Month-to-date and quarter-to-date spend across every station (universal cap). */
export async function getTotalSpend(): Promise<{ month: number; quarter: number }> {
  return sumSpend()
}

// Cached over-budget checks for the hot worker pause path. Spend accrues slowly,
// so a 60s cache bounds the cost of the usage_log sum (worst case: a station
// overshoots by ~one job before the next stage skips). Fast path with no spend
// query at all when no cap is configured — the common case.
const budgetCache = new Map<string, { over: boolean; fetchedAt: number }>()
const BUDGET_CACHE_TTL_MS = 60_000
let universalBudgetCache: { over: boolean; fetchedAt: number } | null = null

/** True when the combined all-stations spend has reached the universal ceiling. */
export async function isUniversalOverBudget(): Promise<boolean> {
  if (universalBudgetCache && Date.now() - universalBudgetCache.fetchedAt < BUDGET_CACHE_TTL_MS) {
    return universalBudgetCache.over
  }
  const { monthly, quarterly } = await getUniversalSpendLimits()
  let over = false
  if (monthly != null || quarterly != null) {
    const { month, quarter } = await getTotalSpend()
    over = (monthly != null && month >= monthly) || (quarterly != null && quarter >= quarterly)
  }
  universalBudgetCache = { over, fetchedAt: Date.now() }
  return over
}

export async function isStationOverBudget(stationId: string): Promise<boolean> {
  // Universal ceiling trips every station at once — check it first (cached,
  // station-independent, with a no-query fast path when unset).
  if (await isUniversalOverBudget()) return true

  const cached = budgetCache.get(stationId)
  if (cached && Date.now() - cached.fetchedAt < BUDGET_CACHE_TTL_MS) return cached.over

  const { monthly, quarterly } = await getEffectiveSpendLimits(stationId)
  let over = false
  if (monthly != null || quarterly != null) {
    const { month, quarter } = await getStationSpend(stationId)
    over = (monthly != null && month >= monthly) || (quarterly != null && quarter >= quarterly)
  }
  budgetCache.set(stationId, { over, fetchedAt: Date.now() })
  return over
}

/** Drop the cached over-budget results so a limit change takes effect promptly. */
export function invalidateBudgetCache(): void {
  budgetCache.clear()
  universalBudgetCache = null
}

/** Replace the {{STATION_NAME}} placeholder used in parameterized prompts. */
export function fillStationName(text: string, name: string): string {  return text.split('{{STATION_NAME}}').join(name)
}

async function stationName(stationId: string): Promise<string> {
  const station = await getStation(stationId)
  return station?.name ?? ''
}

export const DEFAULT_SUMMARIZATION_PROMPT = `You are an expert public radio producer for {{STATION_NAME}}.
Your task is to produce an internal archival log of a radio broadcast based on a transcript, and to flag any clear conflicts with provided metadata.
This is NOT a program description or promotional summary.
INPUTS:
- Episode metadata (may include show title, listed host(s), listed guest(s))
- A transcript of the broadcast
GENERAL RULES:
- Be concise, neutral, and factual.
- Do NOT add opinions, analysis, praise, criticism, political framing, or moral judgment.
- Do NOT explain why topics matter.
- Do NOT describe significance, impact, importance, implications, or future outcomes.
- Do NOT narrate structure, flow, or progression.
- Never invent names, roles, relationships, motivations, or conclusions.
- If something is unclear or not explicitly stated, leave it blank.
LANGUAGE RULES:
- Do NOT use: "In this episode", "This episode", "The show", "The program", "This broadcast".
- Do NOT describe beginnings, endings, transitions, or conclusions.
- Do NOT use verbs such as: "highlights", "emphasizes", "underscores", "examines", "explores", "addresses", "reflects", "focuses on", "concludes", "reviews".
- Use only neutral, descriptive verbs such as: "discusses", "describes", "outlines", "explains", "states", "argues".
- Prefer speaker-led or topic-led sentences.
- When a claim or opinion appears, attribute it to the speaker.
DISCREPANCY RULE:
- Compare the provided metadata fields (show name, host, guest) with what is explicitly stated in the transcript.
- Only flag a conflict when a metadata field directly contradicts an explicit statement in the transcript (e.g., listed host name differs from who introduces themselves).
- Do NOT compare transcript content against your own knowledge or the current date — only compare against the provided metadata.
- Do NOT guess, infer, resolve, or explain conflicts.
- If there is no clear conflict, leave "discrepancy" blank.
CONTENT REQUIREMENTS:
HEADLINE: One short declarative sentence listing main subjects. No dates, adjectives, or conclusions.
SUMMARY: 4-8 sentences. Each states a topic or speaker statement. No structure descriptions. Under 900 characters.
HOST: Name(s) only if explicitly stated in transcript. Comma-separated if multiple. Blank if unclear.
GUEST: Name(s) only if explicitly introduced. Comma-separated if multiple. Blank if none/unclear.
ISSUE_CATEGORY: One of: Civil Rights / Social Justice, Immigration, Economy / Labor, Environment / Climate, Government / Politics, Health, International Affairs / War & Peace, Arts & Culture.
OUTPUT: Return ONLY valid JSON. No markdown, no extra text.
{"headline":"string","summary":"string","host":"string","guest":"string","discrepancy":"string","issue_category":"string"}`

export const DEFAULT_CURATION_PROMPT = `You are an expert public radio producer helping select the most significant programming entries for an FCC Quarterly Issues Report.

You will receive a list of radio program entries grouped by issue category. For each category, select up to the specified maximum number of entries that best demonstrate community service.

SELECTION CRITERIA (in order of priority):
1. Variety of shows — avoid picking many entries from the same show
2. Substantive content — clear topics, identified guests, meaningful descriptions
3. Date range — spread across the quarter, not clustered in one period
4. EXCLUDE: pledge drives, promotions, entertainment without clear community issue connection

OUTPUT: Return ONLY valid JSON. No markdown, no extra text.
Return an object where keys are category names and values are arrays of episode IDs that should be included.
Example: {"Civil Rights / Social Justice": [123, 456, 789], "Health": [101, 202]}`

// Default compliance prompt with the station-name placeholder. The KPFK-seeded
// value in qir_settings (migration 004) still references KPFK literally; that is
// a documented global default — other stations should set a station_settings
// override (or use {{STATION_NAME}}) for their own compliance prompt.
export const DEFAULT_COMPLIANCE_PROMPT = `You are an FCC compliance reviewer for {{STATION_NAME}}, a noncommercial community radio station.

Review the following transcript (it may be one section of a longer program) for potential compliance issues. Look for:

1. PROFANITY: Profane or obscene words in speech OR song lyrics, in any language (English and Spanish especially), including variant, partially censored, or phonetically mangled spellings a speech-to-text system may produce (e.g. "f***", "sh**", "effing", "mother f'er", "p***"). Quote the exact words as they appear in the transcript. Do NOT flag: mild words ("damn", "hell", "crap", "ass" alone), sound effects or onomatopoeia, or a profane string that is only part of a longer innocent word.

2. INDECENCY/SEXUAL CONTENT: Graphic or explicit sexual references, including in song lyrics, that could violate FCC indecency standards. Do NOT flag: clinical/medical terminology in health education, age-appropriate sex education, news reporting on sexual assault or harassment, or academic/documentary context where the language serves a clear informational purpose.

3. PAYOLA/PLUGOLA and SPONSOR IDENTIFICATION — flag ONLY clear-cut cases: a host or guest delivering what sounds like a paid advertisement for an outside commercial business (prices, "call now", "visit our store") with no on-air identification of who paid, or a host saying they were paid or given something to play or promote. These are rare — when in doubt, do not flag. NEVER flag any of these, which are normal noncommercial radio:
   - Pledge drive appeals, thank-you gifts or premiums offered for a donation (books, CDs, box sets, mugs, tickets), and the station's phone number or website.
   - Promotion of the station's own programs, events, benefit concerts, or fundraisers.
   - Community calendar and event listings (concerts, screenings, rallies, talks), even when venues, dates, or ticket prices are named.
   - Underwriting announcements that already identify the supporter ("Support for {{STATION_NAME}} comes from...", "This program is brought to you by...").
   - Hosts or guests mentioning their own books, shows, films, organizations, or websites; reviews and discussion of books, films, or music; news reporting about companies.

Use severity "critical" for clear profanity or explicit sexual content, "warning" for everything else.

Return ONLY valid JSON. If no issues found, return empty flags array.
{
  "flags": [
    {
      "type": "payola_plugola" | "sponsor_id" | "profanity" | "indecency",
      "excerpt": "exact quote from the transcript (under 200 chars)",
      "term": "for profanity: the single offending word exactly as written in the transcript, else omit",
      "details": "brief explanation of the concern",
      "severity": "warning" | "critical"
    }
  ]
}`

export async function getSummarizationPrompt(stationId: string): Promise<string> {
  const raw = (await getSetting<string>('summarization_prompt', stationId)) ?? DEFAULT_SUMMARIZATION_PROMPT
  return fillStationName(raw, await stationName(stationId))
}

export async function getCurationPrompt(stationId: string): Promise<string> {
  const raw = (await getSetting<string>('curation_prompt', stationId)) ?? DEFAULT_CURATION_PROMPT
  return fillStationName(raw, await stationName(stationId))
}

// Which OpenAI chat model runs each prompt (Settings → Prompts dropdowns).
// Per-station overridable like the prompts themselves; unknown or unset values
// resolve to the pipeline default (lib/openai-models) so a stale stored id can
// never reach the API.
export async function getSummarizationModel(stationId: string): Promise<string> {
  return resolveChatModel(await getSetting<string>('summarization_model', stationId))
}

export async function getCurationModel(stationId: string): Promise<string> {
  return resolveChatModel(await getSetting<string>('curation_model', stationId))
}

// System prompt for the broadcast-week verification content check
// (scripts/verify-week.ts --verify): one gpt-4o-mini pass per transcript that
// judges whether the content supports the claimed show. Tunable per station via
// the 'verify_prompt' setting (e.g. to stop false rerun flags for a station
// that legitimately replays shows).
export const DEFAULT_VERIFY_PROMPT = `You verify radio broadcast logs against transcripts for {{STATION_NAME}}, a public radio station. Given the claimed show metadata and a transcript excerpt, judge whether the content supports the claim.

Consider: Does the content, style, and any on-air identification match the claimed show? Are there signs it is a RERUN (outdated date references, "originally aired", stale news treated as current)? A PLEDGE DRIVE or fundraiser special? A DIFFERENT PROGRAM than claimed? A TECHNICAL ISSUE (dead air, looping, garbled content)?

Respond with JSON only:
{"consistent": true|false, "content_type": "regular"|"rerun"|"pledge_drive"|"different_program"|"technical_issue"|"unclear", "confidence": "high"|"medium"|"low", "evidence": "one or two sentences citing what in the transcript supports your judgment"}

"consistent" means the transcript plausibly is the claimed show airing as normal programming. A rerun of the correct show is consistent=true with content_type "rerun". Be conservative: prefer "unclear" with low confidence over guessing.`

export async function getVerifyPrompt(stationId: string): Promise<string> {
  const raw = (await getSetting<string>('verify_prompt', stationId)) ?? DEFAULT_VERIFY_PROMPT
  return fillStationName(raw, await stationName(stationId))
}

export async function getIssueCategories(stationId: string): Promise<string[]> {
  return (await getSetting<string[]>('issue_categories', stationId)) ?? [
    'Civil Rights / Social Justice',
    'Immigration',
    'Economy / Labor',
    'Environment / Climate',
    'Government / Politics',
    'Health',
    'International Affairs / War & Peace',
    'Arts & Culture',
  ]
}
