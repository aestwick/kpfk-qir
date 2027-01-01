// The one place QIR asks a chat model for text. Summaries, compliance, report
// curation, translation and week verification all come through here, so they
// share the same retries, the same backup and the same cost records.
//
// The `openai` SDK does the work for both providers: Groq's API speaks the same
// protocol, and the SDK already retries 408/429/5xx with back-off and honours
// retry-after. What this file adds is only the hand-over: when OpenAI can't
// serve a call (lib/ai-errors.ts), Groq does it, and OpenAI is then left alone
// for a few minutes so an empty account doesn't cost every call a failed try.

import OpenAI from 'openai'
import { BACKUP_CHAT_MODEL, type ChatProviderId } from './openai-models'
import { AiAnswerError, AiOutageError, OUTAGE_LABELS, outageReason, type OutageReason } from './ai-errors'
import type { JsonSchema } from './ai-schemas'

export interface BackupInfo {
  reason: OutageReason
  detail: string
}

export interface ChatRequest {
  /** An OpenAI model id (lib/openai-models.ts). */
  model: string
  system: string
  user: string
  /** How hard the model thinks before answering. Reasoning is billed as output. */
  effort?: 'low' | 'medium' | 'high'
  /** Ceiling on reasoning + answer. Groq's default is too low, so always send one. */
  maxOutputTokens?: number
  /** Every paid call is added here, including one whose answer was unusable. */
  usage?: UsageTally
}

export interface UsageEntry {
  provider: ChatProviderId
  model: string
  inputTokens: number
  outputTokens: number
  calls: number
  backup?: BackupInfo
}

/** Adds up tokens per provider and model: one episode can be served by both if
 *  OpenAI goes down part-way, and each has its own price. */
export class UsageTally {
  private readonly byModel = new Map<string, UsageEntry>()

  add(e: Omit<UsageEntry, 'calls'>) {
    const key = `${e.provider}:${e.model}`
    const cur = this.byModel.get(key)
    if (!cur) {
      this.byModel.set(key, { ...e, calls: 1 })
      return
    }
    cur.inputTokens += e.inputTokens
    cur.outputTokens += e.outputTokens
    cur.calls++
    cur.backup ??= e.backup
  }

  entries(): UsageEntry[] {
    return Array.from(this.byModel.values())
  }
}

const TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_MAX_OUTPUT_TOKENS = 16_000

// How long to go straight to the backup before trying OpenAI again.
const COOLDOWN_MS: Record<OutageReason, number> = {
  billing: 10 * 60_000,
  auth: 10 * 60_000,
  model_unavailable: 10 * 60_000,
  outage: 2 * 60_000,
  rate_limit: 30_000,
}

interface Provider {
  id: ChatProviderId
  name: string
  client: OpenAI
}

const clients = new Map<string, OpenAI>()

function provider(id: ChatProviderId): Provider | null {
  const apiKey = id === 'openai' ? process.env.OPENAI_API_KEY : process.env.GROQ_API_KEY
  if (!apiKey) return null
  const cacheKey = `${id}:${apiKey}`
  let client = clients.get(cacheKey)
  if (!client) {
    client = id === 'openai'
      ? new OpenAI({ apiKey, timeout: TIMEOUT_MS, maxRetries: 2 })
      // Nothing stands behind Groq, so let it wait out a busy minute.
      : new OpenAI({ apiKey, baseURL: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1', timeout: TIMEOUT_MS, maxRetries: 5 })
    clients.set(cacheKey, client)
  }
  return { id, name: id === 'openai' ? 'OpenAI' : 'Groq', client }
}

/** True when at least one provider has a key. */
export function isAiChatConfigured(): boolean {
  return !!(process.env.OPENAI_API_KEY || process.env.GROQ_API_KEY)
}

// Per process and per model: a retired model shouldn't bench the others.
const cooldowns = new Map<string, { until: number; info: BackupInfo }>()

/** For tests. */
export function resetAiChatState() {
  cooldowns.clear()
  clients.clear()
}

async function ask(p: Provider, model: string, req: ChatRequest, schema: JsonSchema | null, backup?: BackupInfo): Promise<string> {
  const res = await p.client.chat.completions.create({
    model,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.user },
    ],
    reasoning_effort: req.effort ?? 'low',
    max_completion_tokens: req.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    ...(schema
      ? { response_format: { type: 'json_schema' as const, json_schema: { name: schema.name, strict: true, schema: schema.schema } } }
      : {}),
  })
  req.usage?.add({
    provider: p.id,
    model,
    inputTokens: res.usage?.prompt_tokens ?? 0,
    outputTokens: res.usage?.completion_tokens ?? 0,
    backup,
  })
  const choice = res.choices?.[0]
  if (choice?.finish_reason === 'length') throw new AiAnswerError(`${p.name} ran out of room before finishing its answer`)
  if (choice?.message?.refusal) throw new AiAnswerError(`${p.name} declined to answer: ${choice.message.refusal.slice(0, 200)}`)
  const content = choice?.message?.content
  if (!content) throw new AiAnswerError(`Empty response from ${p.name}`)
  return content
}

async function chat(req: ChatRequest, schema: JsonSchema | null): Promise<string> {
  const main = provider('openai')
  const standby = provider('groq')
  if (!main && !standby) throw new AiOutageError('neither OPENAI_API_KEY nor GROQ_API_KEY is set')

  const coolKey = req.model
  let why: BackupInfo = { reason: 'auth', detail: 'OPENAI_API_KEY is not set' }
  if (main) {
    const cooling = cooldowns.get(coolKey)
    if (cooling && cooling.until > Date.now()) {
      why = cooling.info
    } else {
      try {
        const content = await ask(main, req.model, req, schema)
        cooldowns.delete(coolKey)
        return content
      } catch (err) {
        const reason = outageReason(err)
        if (!reason) throw err
        why = { reason, detail: (err instanceof Error ? err.message : String(err)).slice(0, 300) }
        cooldowns.set(coolKey, { until: Date.now() + COOLDOWN_MS[reason], info: why })
        console.warn(`[ai] OpenAI ${OUTAGE_LABELS[reason]} (${why.detail})${standby ? ', using the Groq backup' : ''}`)
      }
    }
  }

  if (!standby) throw new AiOutageError(`OpenAI: ${why.detail}. No backup: GROQ_API_KEY is not set`)
  try {
    return await ask(standby, BACKUP_CHAT_MODEL.id, req, schema, why)
  } catch (err) {
    // 413: this account's per-minute allowance is smaller than the request.
    if (!outageReason(err) && (err as { status?: number })?.status !== 413) throw err
    throw new AiOutageError(`OpenAI: ${why.detail} | Groq: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`)
  }
}

/** Ask for plain text. */
export function chatText(req: ChatRequest): Promise<string> {
  return chat(req, null)
}

/** Ask for JSON in a fixed shape. Both providers enforce strict schemas, so the
 *  shape holds whatever a station's edited prompt says about format. */
export async function chatJson<T>(req: ChatRequest, schema: JsonSchema): Promise<T> {
  const content = await chat(req, schema)
  try {
    return JSON.parse(content) as T
  } catch {
    throw new AiAnswerError(`Invalid JSON from the AI: ${content.slice(0, 200)}`)
  }
}
