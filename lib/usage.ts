import { supabaseAdmin } from './supabase'
import { chatModelCost } from './openai-models'
import type { UsageTally } from './ai-chat'
import { DEFAULT_GROQ_MODEL } from './groq-models'
import { transcriptionCostPerSecond, GROQ_BATCH_DISCOUNT } from './transcription/pricing'

// usage_log.station_id is NOT NULL — every row must carry the tenant it belongs
// to. These inserts are best-effort (a logging failure must never fail the
// pipeline stage that produced the work), but we surface the error instead of
// swallowing it silently, since a silently-dropped insert is what previously
// hid a missing-station_id regression for every non-embedding operation.
async function insertUsage(row: Record<string, unknown>, context: string) {
  const { error } = await supabaseAdmin.from('usage_log').insert(row)
  if (error) {
    console.warn(`[usage] failed to log ${context} usage:`, error.message)
  }
}

// OpenAI text-embedding-3-small pricing: $0.02/1M tokens
export const OPENAI_EMBEDDING_COST_PER_TOKEN = 0.02 / 1_000_000

// Provider/model are recorded per call now that transcription is pluggable
// (Groq Whisper, Deepgram, AssemblyAI). Cost is derived from the provider's
// per-second rate; an unknown provider logs zero cost rather than mispricing.
export async function logTranscriptionUsage(
  stationId: string,
  episodeId: number,
  durationSeconds: number,
  options?: { provider?: string; model?: string; metadata?: Record<string, unknown>; batch?: boolean }
) {
  const provider = options?.provider ?? 'groq'
  const model = options?.model ?? DEFAULT_GROQ_MODEL
  const rate = transcriptionCostPerSecond(provider, model) * (options?.batch ? GROQ_BATCH_DISCOUNT : 1)
  const estimatedCost = durationSeconds * rate

  await insertUsage({
    station_id: stationId,
    episode_id: episodeId,
    service: provider,
    model,
    operation: 'transcribe',
    input_tokens: 0,
    output_tokens: 0,
    duration_seconds: durationSeconds,
    estimated_cost: estimatedCost,
    metadata: options?.metadata ?? {},
  }, 'transcription')
}

/** The text work done by chat models (lib/ai-chat.ts). */
export const CHAT_OPERATIONS = ['summarize', 'compliance', 'curate', 'translate', 'verify'] as const
export type ChatOperation = (typeof CHAT_OPERATIONS)[number]

/** Log what a piece of chat work cost: one row per provider and model that
 *  really did it, at that model's price. Backup rows say why OpenAI was skipped
 *  (the dashboard's "running on the backup" notice reads that). */
export async function logChatUsage(
  operation: ChatOperation,
  stationId: string,
  episodeId: number | null,
  usage: UsageTally,
  metadata: Record<string, unknown> = {}
) {
  for (const u of usage.entries()) {
    await insertUsage({
      station_id: stationId,
      episode_id: episodeId,
      service: u.provider,
      model: u.model,
      operation,
      input_tokens: u.inputTokens,
      output_tokens: u.outputTokens,
      duration_seconds: null,
      estimated_cost: chatModelCost(u.model, u.inputTokens, u.outputTokens),
      metadata: u.backup ? { ...metadata, backup_reason: u.backup.reason, backup_detail: u.backup.detail } : metadata,
    }, operation)
  }
}

// Corpus embedding for semantic search (Phase 2). episode_id may be null
// (e.g. a future ad-hoc embed); for the per-episode corpus embed it is set.
export async function logEmbeddingUsage(
  stationId: string,
  episodeId: number | null,
  inputTokens: number,
  model = 'text-embedding-3-small',
  metadata?: Record<string, unknown>
) {
  const estimatedCost = inputTokens * OPENAI_EMBEDDING_COST_PER_TOKEN

  await insertUsage({
    station_id: stationId,
    episode_id: episodeId,
    service: 'openai',
    model,
    operation: 'embed',
    input_tokens: inputTokens,
    output_tokens: 0,
    duration_seconds: null,
    estimated_cost: estimatedCost,
    metadata: metadata ?? {},
  }, 'embedding')
}
