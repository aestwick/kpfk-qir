import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatJson, chatText, resetAiChatState, UsageTally } from './ai-chat'
import { AiAnswerError, AiOutageError } from './ai-errors'
import { SUMMARY_SCHEMA } from './ai-schemas'

// The real SDK against a local server, so retries, error parsing and the
// request body are the real thing.
type Reply = { status?: number; body: unknown }
const calls: { provider: string; body: Record<string, unknown> }[] = []
let reply: Record<string, () => Reply>
let server: Server

const answer = (content: string, finish = 'stop'): Reply => ({
  body: { choices: [{ finish_reason: finish, message: { role: 'assistant', content } }], usage: { prompt_tokens: 1000, completion_tokens: 50 } },
})
const error = (status: number, message: string, code = ''): Reply => ({ status, body: { error: { message, code } } })
const noCredits = () => error(429, 'You have no credits remaining. Add credits to continue using the API.', 'credit_balance_exhausted')
const count = (p: string) => calls.filter((c) => c.provider === p).length

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d)).on('end', () => {
      const provider = req.url!.split('/')[1]
      calls.push({ provider, body: JSON.parse(raw) })
      const r = reply[provider]()
      // No SDK retries: these tests are about the hand-over, not the back-off.
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json', 'x-should-retry': 'false' })
      res.end(JSON.stringify(r.body))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  vi.stubEnv('OPENAI_BASE_URL', `${base}/openai`)
  vi.stubEnv('GROQ_BASE_URL', `${base}/groq`)
})
afterAll(() => {
  vi.unstubAllEnvs()
  server.close()
})
beforeEach(() => {
  calls.length = 0
  reply = { openai: () => answer('main'), groq: () => answer('backup') }
  vi.stubEnv('OPENAI_API_KEY', 'test-openai')
  vi.stubEnv('GROQ_API_KEY', 'test-groq')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  resetAiChatState()
})

const req = { model: 'gpt-6-luna', system: 's', user: 'u' }

describe('chat', () => {
  it('uses OpenAI when it works, with settings a reasoning model accepts', async () => {
    const usage = new UsageTally()
    expect(await chatText({ ...req, usage })).toBe('main')
    expect(count('groq')).toBe(0)
    expect(calls[0].body).toMatchObject({ model: 'gpt-6-luna', reasoning_effort: 'low', max_completion_tokens: 16000 })
    expect(calls[0].body).not.toHaveProperty('temperature')
    expect(usage.entries()).toEqual([{ provider: 'openai', model: 'gpt-6-luna', inputTokens: 1000, outputTokens: 50, calls: 1, backup: undefined }])
  })

  it.each([
    ['no credits', noCredits, 'billing'],
    ['a retired model', () => error(404, 'The model does not exist', 'model_not_found'), 'model_unavailable'],
    ['a rate limit', () => error(429, 'Rate limit reached'), 'rate_limit'],
    ['a rejected key', () => error(401, 'Incorrect API key provided'), 'auth'],
    ['an outage', () => error(503, 'overloaded', 'server_is_overloaded'), 'outage'],
  ])('hands over to Groq on %s, and records who did the work and why', async (_name, fail, reason) => {
    reply.openai = fail
    const usage = new UsageTally()
    expect(await chatText({ ...req, usage })).toBe('backup')
    expect(calls.at(-1)!.body.model).toBe('openai/gpt-oss-120b')
    expect(usage.entries()).toHaveLength(1)
    expect(usage.entries()[0]).toMatchObject({ provider: 'groq', model: 'openai/gpt-oss-120b', backup: { reason } })
  })

  it('leaves OpenAI alone for a while after a hand-over, then goes back to it', async () => {
    reply.openai = noCredits
    await chatText(req)
    await chatText(req)
    expect(count('openai')).toBe(1)
    expect(count('groq')).toBe(2)

    reply.openai = () => answer('main')
    const later = Date.now() + 11 * 60_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later)
    expect(await chatText(req)).toBe('main')
    clock.mockRestore()
  })

  it('surfaces a bad request instead of hiding it behind the backup', async () => {
    reply.openai = () => error(400, 'Unsupported parameter')
    await expect(chatText(req)).rejects.toThrow('Unsupported parameter')
    expect(count('groq')).toBe(0)
  })

  it('reports an outage naming both providers when the backup is out too', async () => {
    reply.openai = noCredits
    reply.groq = () => error(413, 'Request too large for model on tokens per minute')
    const err = await chatText(req).catch((e) => e)
    expect(err).toBeInstanceOf(AiOutageError)
    expect(err.message).toMatch(/^AI services unavailable: OpenAI: .*no credits remaining.* \| Groq: .*too large/)
  })

  it('works with only one key set, and says so when there is no backup', async () => {
    vi.stubEnv('OPENAI_API_KEY', '')
    expect(await chatText(req)).toBe('backup')
    resetAiChatState()
    vi.stubEnv('OPENAI_API_KEY', 'test-openai')
    vi.stubEnv('GROQ_API_KEY', '')
    reply.openai = noCredits
    await expect(chatText(req)).rejects.toThrow(/No backup: GROQ_API_KEY is not set/)
  })
})

describe('chatJson', () => {
  it('sends the strict schema to both providers', async () => {
    reply.openai = noCredits
    reply.groq = () => answer('{"headline":"h"}')
    expect(await chatJson(req, SUMMARY_SCHEMA)).toEqual({ headline: 'h' })
    for (const c of calls) {
      expect(c.body.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'episode_summary', strict: true } })
    }
  })
  it.each([
    ['cut off', () => answer('{"headline":', 'length')],
    ['empty', () => answer('')],
    ['not JSON', () => answer('sorry')],
  ])('rejects an answer that is %s, but still counts what it cost', async (_name, bad) => {
    reply.openai = bad
    const usage = new UsageTally()
    await expect(chatJson({ ...req, usage }, SUMMARY_SCHEMA)).rejects.toBeInstanceOf(AiAnswerError)
    expect(usage.entries()[0].inputTokens).toBe(1000)
    expect(count('groq')).toBe(0)
  })
})
