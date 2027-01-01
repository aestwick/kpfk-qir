import { beforeEach, describe, expect, it, vi } from 'vitest'

// A minimal in-memory stand-in for the episode_log/transcripts queries the two
// workers make. Filters that matter here (id, status) are applied; others pass.
type Row = Record<string, unknown>
const db = vi.hoisted(() => ({ episode_log: [] as Row[], transcripts: [] as Row[], compliance_flags: [] as Row[], compliance_wordlist: [] as Row[] }))
vi.mock('../lib/supabase', () => {
  const from = (table: keyof typeof db) => {
    const filters: ((r: Row) => boolean)[] = []
    let patch: Row | null = null
    let limit = Infinity
    const q: Record<string, unknown> = {}
    const chain = (fn?: (...a: never[]) => void) => (...a: never[]) => { fn?.(...a); return q }
    Object.assign(q, {
      select: chain(), order: chain(), or: chain(), not: chain(), insert: chain(), delete: chain(() => { patch = {} }),
      update: chain((p: Row) => { patch = p }),
      limit: chain((n: number) => { limit = n }),
      eq: chain((k: string, v: unknown) => { if (k === 'id' || k === 'status') filters.push((r) => r[k] === v) }),
      in: chain((k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])) }),
      then: (resolve: (v: unknown) => void) => {
        const rows = db[table].filter((r) => filters.every((f) => f(r))).slice(0, limit)
        if (patch) rows.forEach((r) => Object.assign(r, patch))
        resolve({ data: rows.map((r) => ({ ...r })), error: null, count: rows.length })
      },
    })
    return q
  }
  return { supabaseAdmin: { from } }
})
vi.mock('../lib/settings', () => ({
  getExcludedCategories: async () => [], getSummarizeBatchSize: async () => 10, getSummarizationPrompt: async () => 'p',
  getSummarizationModel: async () => 'gpt-6-luna', isPipelinePaused: async () => false, isEmbeddingsEnabled: async () => false,
  getEmbeddingModel: async () => 'e', getComplianceChecksEnabled: async () => ({ profanity: true }), getComplianceModel: async () => 'gpt-6-luna',
  getCompliancePrompt: async () => 'p',
}))
vi.mock('../lib/stations', () => ({ getStation: async () => ({ slug: 'kpfk', name: 'KPFK', station_id_patterns: [] }) }))
vi.mock('../lib/usage', () => ({ logChatUsage: vi.fn(), logEmbeddingUsage: vi.fn() }))
vi.mock('../lib/audit', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: {} }))
vi.mock('../lib/transcript-search', () => ({ refreshSearchVocab: vi.fn() }))
vi.mock('../lib/ai-chat', async (real) => ({ ...(await real<typeof import('../lib/ai-chat')>()), isAiChatConfigured: () => true, chatJson: vi.fn() }))

import type { Job } from 'bullmq'
import { chatJson } from '../lib/ai-chat'
import { AiAnswerError, AiOutageError } from '../lib/ai-errors'
import { processCompliance } from './compliance'
import { processSummarize } from './summarize'

const chat = vi.mocked(chatJson)
const job = { data: { stationId: 's1' }, updateProgress: async () => {} } as unknown as Job
const summary = { headline: 'h', summary: 's', host: '', guest: '', discrepancy: '', issue_category: 'Health' }

beforeEach(() => {
  chat.mockReset()
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  db.transcripts = [1, 2, 3].map((id) => ({ episode_id: id, transcript: 'words '.repeat(20), vtt: null }))
})
const seed = (status: string) => { db.episode_log = [1, 2, 3].map((id) => ({ id, status, retry_count: 2, error_message: null, air_start: '10:00', duration: 60 })) }

describe('when OpenAI and the backup are both out', () => {
  it('summarize keeps what it finished and hands the rest back without spending a retry', async () => {
    seed('transcribed')
    chat.mockResolvedValueOnce(summary).mockRejectedValue(new AiOutageError('OpenAI: no credits | Groq: down'))
    expect(await processSummarize(job)).toEqual({ summarized: 1, remaining: true, outage: true })
    expect(db.episode_log.map((e) => e.status)).toEqual(['summarized', 'transcribed', 'transcribed'])
    expect(db.episode_log.map((e) => e.retry_count)).toEqual([2, 2, 2])
    expect(db.episode_log[2].error_message).toMatch(/^AI services unavailable/)
    expect(chat).toHaveBeenCalledTimes(2) // stopped at the first, didn't try the third
  })

  it('compliance stops and leaves the episodes to be checked later', async () => {
    seed('summarized')
    chat.mockRejectedValue(new AiOutageError('x'))
    expect(await processCompliance(job)).toEqual({ checked: 0, remaining: true, outage: true })
    expect(db.episode_log.map((e) => e.status)).toEqual(['summarized', 'summarized', 'summarized'])
    expect(db.episode_log[0].error_message).toBe('AI services unavailable: x')
    expect(chat).toHaveBeenCalledTimes(1)
  })
})

describe('when one answer is unusable', () => {
  it('summarize fails only that episode, with a retry spent', async () => {
    seed('transcribed')
    chat.mockRejectedValueOnce(new AiAnswerError('Empty response')).mockResolvedValue(summary)
    expect(await processSummarize(job)).toMatchObject({ summarized: 2, outage: false })
    expect(db.episode_log[0]).toMatchObject({ status: 'failed', retry_count: 3 })
  })
  it('compliance skips that section and still finishes the episode', async () => {
    seed('summarized')
    chat.mockRejectedValueOnce(new AiAnswerError('cut off')).mockResolvedValue({ flags: [] })
    expect(await processCompliance(job)).toMatchObject({ checked: 3, outage: false })
  })
})
