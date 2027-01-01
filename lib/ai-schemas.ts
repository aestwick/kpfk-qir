// The answer shapes QIR asks chat models for (lib/ai-chat.ts chatJson). Pure.
//
// Strict mode's rules, the same at OpenAI and Groq: every property is listed in
// `required`, every object is closed, and "may be missing" is written as null.

export interface JsonSchema {
  name: string
  schema: Record<string, unknown>
}

const object = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
})
const string = { type: 'string' }
const nullableString = { type: ['string', 'null'] }

export interface SummaryAnswer {
  headline: string
  summary: string
  host: string
  guest: string
  discrepancy: string
  issue_category: string
}

// issue_category is free text on purpose: the allowed list lives in each
// station's prompt (including SKIP), not here.
export const SUMMARY_SCHEMA: JsonSchema = {
  name: 'episode_summary',
  schema: object({ headline: string, summary: string, host: string, guest: string, discrepancy: string, issue_category: string }),
}

// Flag types the AI pass may return. Profanity/indecency depend on air time
// (FCC safe harbor), the rest don't.
export const AI_FLAG_TYPES = ['payola_plugola', 'sponsor_id', 'indecency', 'profanity'] as const
export type AiFlagType = (typeof AI_FLAG_TYPES)[number]

export interface ComplianceAnswer {
  flags: { type: AiFlagType; excerpt: string; term: string | null; details: string; severity: 'warning' | 'critical' }[]
}

export const COMPLIANCE_SCHEMA: JsonSchema = {
  name: 'compliance_flags',
  schema: object({
    flags: {
      type: 'array',
      items: object({
        type: { type: 'string', enum: [...AI_FLAG_TYPES] },
        excerpt: string,
        term: nullableString,
        details: string,
        severity: { type: 'string', enum: ['warning', 'critical'] },
      }),
    },
  }),
}

// The curation prompts describe an object keyed by category name. A strict
// schema can't have open-ended keys, and each call covers one category anyway,
// so the entries come back under one fixed key. parseCurationResponse() reads
// every array in the object, whatever its key. topic/description are null when
// a station's prompt only asks for ids.
export const CURATION_SCHEMA: JsonSchema = {
  name: 'curated_entries',
  schema: object({
    entries: {
      type: 'array',
      items: object({ id: { type: 'integer' }, topic: nullableString, description: nullableString }),
    },
  }),
}

/** Tells the model where the category's entries go, since the prompt says otherwise. */
export const CURATION_FORMAT_NOTE =
  '\n\nRESPONSE FORMAT: put this category\'s entries in the "entries" array instead of under the category name. Set topic and description to null if your instructions ask only for IDs.'

export const VERDICT_SCHEMA: JsonSchema = {
  name: 'broadcast_verdict',
  schema: object({
    consistent: { type: 'boolean' },
    content_type: { type: 'string', enum: ['regular', 'rerun', 'pledge_drive', 'different_program', 'technical_issue', 'unclear'] },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    evidence: string,
  }),
}
