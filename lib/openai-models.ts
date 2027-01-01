// Catalog of the chat models QIR can use for its text work (summaries,
// compliance, report curation, translation, week verification). Pure constants:
// safe to import from client pages and server code alike. The calls themselves
// go through lib/ai-chat.ts.
//
// Every fact here came from the providers' own model pages on 2026-12-31
// (developers.openai.com/api/docs/models, console.groq.com/docs/models). Prices
// are USD per 1M tokens and feed the usage_log cost estimates: update them if a
// provider reprices.
//
// These are reasoning models. They reject `temperature` (unless effort is
// `none`) and bill their hidden reasoning as output tokens.

export type ChatProviderId = 'openai' | 'groq'

export interface ChatModel {
  id: string
  provider: ChatProviderId
  label: string
  /** One-line description surfaced as the dropdown hover tooltip. */
  description: string
  inputCostPerMTok: number
  outputCostPerMTok: number
}

// OpenAI's named replacement for both models QIR used before: gpt-4o-mini
// (summaries, report) and gpt-4.1-mini (compliance), shut down 2027-01-14.
export const DEFAULT_CHAT_MODEL = 'gpt-6-luna'

// gpt-4.1-mini was picked for compliance because on the 2026-10-09 KPFK
// broadcast day it caught 29 lyric profanities against gpt-4o-mini's 17. Re-run
// that test for any replacement: scripts/compare-compliance.mjs.
export const DEFAULT_COMPLIANCE_MODEL = 'gpt-6-luna'

/** Models offered in Settings. */
export const OPENAI_CHAT_MODELS: ChatModel[] = [
  {
    id: 'gpt-6-luna',
    provider: 'openai',
    label: 'GPT-6 Luna (default)',
    description: 'Default: fast and cheap ($0.10/$0.50 per 1M tokens). OpenAI\'s replacement for GPT-4o mini and GPT-4.1 mini.',
    inputCostPerMTok: 0.1,
    outputCostPerMTok: 0.5,
  },
  {
    id: 'gpt-6.1-terra',
    provider: 'openai',
    label: 'GPT-6.1 Terra',
    description: 'Mid-size model at 10× the default\'s price ($1/$5 per 1M tokens).',
    inputCostPerMTok: 1,
    outputCostPerMTok: 5,
  },
  {
    id: 'gpt-6.1-sol',
    provider: 'openai',
    label: 'GPT-6.1 Sol',
    description: 'For complex work, at 20× the default\'s price ($2/$10 per 1M tokens).',
    inputCostPerMTok: 2,
    outputCostPerMTok: 10,
  },
]

// Takes over when OpenAI can't do the work (lib/ai-chat.ts). Runs on the Groq
// account QIR already uses for transcription, so it needs no new key.
export const BACKUP_CHAT_MODEL: ChatModel = {
  id: 'openai/gpt-oss-120b',
  provider: 'groq',
  label: 'GPT-OSS 120B on Groq',
  description: 'Automatic backup ($0.33/$0.71 per 1M tokens).',
  inputCostPerMTok: 0.33,
  outputCostPerMTok: 0.71,
}

/** Coerce a stored setting to a model this pipeline supports. Unknown, absent
 *  and retired values (a stored 'gpt-4o-mini') become the default, so a stale
 *  setting never reaches OpenAI and needs no database change. */
export function resolveChatModel(raw: unknown): string {
  return OPENAI_CHAT_MODELS.some((m) => m.id === raw) ? (raw as string) : DEFAULT_CHAT_MODEL
}

/** Estimated USD cost of one call; unknown models are priced at the default's rates. */
export function chatModelCost(model: string, inputTokens: number, outputTokens: number): number {
  const m = [...OPENAI_CHAT_MODELS, BACKUP_CHAT_MODEL].find((x) => x.id === model)
    ?? OPENAI_CHAT_MODELS.find((x) => x.id === DEFAULT_CHAT_MODEL)!
  return (inputTokens * m.inputCostPerMTok + outputTokens * m.outputCostPerMTok) / 1_000_000
}
