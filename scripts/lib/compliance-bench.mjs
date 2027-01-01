/**
 * Shared by the two checks on which model should run the AI compliance pass:
 *   compare-compliance.mjs  one whole broadcast day, models side by side
 *   score-compliance.mjs    the same models marked against a hand-made answer key
 *
 * READ-ONLY: dbGet() sends GET, and sql() goes through scripts/claude/sbq.sh,
 * whose connection refuses writes.
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const WINDOW_CHARS = 15000 // AI_WINDOW_CHARS in workers/compliance.ts
const CONCURRENCY = 4 // per model

const OPENAI = { name: 'OpenAI', url: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1', key: process.env.OPENAI_API_KEY }
const GROQ = { name: 'Groq', url: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY }

// Strict schemas need every field required, so "no term" is null, not absent.
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['flags'],
  properties: {
    flags: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'excerpt', 'term', 'details', 'severity'],
        properties: {
          type: { type: 'string', enum: ['payola_plugola', 'sponsor_id', 'profanity', 'indecency'] },
          excerpt: { type: 'string' },
          term: { type: ['string', 'null'] },
          details: { type: 'string' },
          severity: { type: 'string', enum: ['warning', 'critical'] },
        },
      },
    },
  },
}
const strict = { response_format: { type: 'json_schema', json_schema: { name: 'compliance_flags', strict: true, schema: SCHEMA } } }

// Prices: USD per 1M tokens, from the providers' model pages on 2026-12-31.
export const MODELS = {
  // Exactly what the live worker sends today.
  'gpt-4.1-mini': { provider: OPENAI, model: 'gpt-4.1-mini', in: 0.4, out: 1.6, params: { temperature: 0.2, response_format: { type: 'json_object' } } },
  'luna-low': { provider: OPENAI, model: 'gpt-6-luna', in: 0.1, out: 0.5, params: { reasoning_effort: 'low', max_completion_tokens: 16000, ...strict } },
  'luna-medium': { provider: OPENAI, model: 'gpt-6-luna', in: 0.1, out: 0.5, params: { reasoning_effort: 'medium', max_completion_tokens: 16000, ...strict } },
  'groq-120b': { provider: GROQ, model: 'openai/gpt-oss-120b', in: 0.33, out: 0.71, params: { reasoning_effort: 'low', max_completion_tokens: 16000, ...strict } },
  // What the backup really gets: workers/compliance.ts asks both providers for medium effort.
  'groq-medium': { provider: GROQ, model: 'openai/gpt-oss-120b', in: 0.33, out: 0.71, params: { reasoning_effort: 'medium', max_completion_tokens: 16000, ...strict } },
  // Ten times Luna's price, so not run unless asked for. Worth it only if Luna falls short.
  'terra-medium': { provider: OPENAI, model: 'gpt-6.1-terra', in: 1, out: 5, params: { reasoning_effort: 'medium', max_completion_tokens: 16000, ...strict } },
}
const DEFAULT_MODELS = 'gpt-4.1-mini,luna-low,luna-medium,groq-120b,groq-medium'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const log = (s) => process.stderr.write(`${s}\n`)

/** A command-line option, e.g. opt('date', '2026-10-09'). */
export function opt(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

export function pickModels() {
  const names = opt('models', DEFAULT_MODELS).split(',').map((s) => s.trim())
  const unknown = names.filter((n) => !MODELS[n])
  if (unknown.length) throw new Error(`Unknown model name: ${unknown.join(', ')}. Choose from ${Object.keys(MODELS).join(', ')}.`)
  return names
}

// ---- Reading the database ----

async function dbGet(table, query) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is missing.')
  const res = await fetch(`${base}/rest/v1/${table}?${new URLSearchParams(query)}`, {
    method: 'GET',
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  })
  if (!res.ok) throw new Error(`Could not read ${table}: ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

// Claude Code cloud sessions have sbq.sh but no REST address.
const useSql = () => !process.env.NEXT_PUBLIC_SUPABASE_URL

function sql(query) {
  const helper = fileURLToPath(new URL('../claude/sbq.sh', import.meta.url))
  const answer = execFileSync(helper, [query], { encoding: 'utf8', maxBuffer: 1e8 })
  // Rows come back as JSON inside a wrapper tag that marks them as data.
  let rows
  try { rows = JSON.parse(answer).result.match(/<untrusted-data-[^>]+>\n([\s\S]*)\n<\/untrusted-data/)[1] } catch { /* handled below */ }
  if (rows === undefined) throw new Error(`The read-only database helper failed: ${answer.slice(0, 200)}`)
  return JSON.parse(rows)
}

/** sql() takes plain text, so only plain names, ids and dates may go into it. */
function safe(value) {
  if (!/^[\w-]+$/.test(String(value))) throw new Error(`Unexpected value: ${value}`)
  return value
}

/** The station with its saved prompt and word list, as workers/compliance.ts uses them. */
export async function loadStation(slug) {
  const [station] = useSql()
    ? sql(`select id, name from stations where slug = '${safe(slug)}'`)
    : await dbGet('stations', { slug: `eq.${slug}`, select: 'id,name' })
  if (!station) throw new Error(`No station called ${slug}.`)
  const [promptRow] = useSql()
    ? sql("select value from qir_settings where key = 'compliance_prompt'")
    : await dbGet('qir_settings', { key: 'eq.compliance_prompt', select: 'value' })
  let prompt = promptRow?.value
  if (!prompt) throw new Error('No saved compliance prompt (qir_settings.compliance_prompt).')
  try { prompt = JSON.parse(prompt) } catch { /* stored as plain text */ }
  const words = useSql()
    ? sql(`select word from compliance_wordlist where active and (station_id = '${safe(station.id)}' or station_id is null)`)
    : await dbGet('compliance_wordlist', { select: 'word', active: 'eq.true', or: `(station_id.eq.${station.id},station_id.is.null)` })
  return { ...station, prompt: prompt.replaceAll('{{STATION_NAME}}', station.name), words: words.map((w) => w.word) }
}

export async function loadEpisodes(stationId, date) {
  return useSql()
    ? sql(`select id, show_name, show_key, air_start from episode_log where station_id = '${safe(stationId)}' and air_date = '${safe(date)}' order by air_start`)
    : dbGet('episode_log', { station_id: `eq.${stationId}`, air_date: `eq.${date}`, select: 'id,show_name,show_key,air_start', order: 'air_start' })
}

/** Episode id (as text) to transcript. */
export async function loadTranscripts(ids) {
  // One at a time over SQL, because a day in one answer can outlast the helper's timeout.
  const rows = useSql()
    ? ids.flatMap((id) => sql(`select episode_id, transcript from transcripts where episode_id = ${safe(id)}`))
    : await dbGet('transcripts', { episode_id: `in.(${ids.join(',')})`, select: 'episode_id,transcript' })
  return new Map(rows.map((t) => [String(t.episode_id), t.transcript]))
}

// ---- Calling the models ----

class CallError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** Out of credits or over a spend limit: waiting a few seconds won't help. */
const isBilling = (e) => e.status === 402 || /credit|quota|spend_limit|usage_limit|billing/i.test(`${e.code} ${e.message}`)

async function callOnce(m, messages) {
  const res = await fetch(`${m.provider.url}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${m.provider.key}` },
    body: JSON.stringify({ model: m.model, messages, ...m.params }),
    signal: AbortSignal.timeout(180_000),
  })
  const text = await res.text()
  if (!res.ok) {
    let err = {}
    try { err = JSON.parse(text).error ?? {} } catch { /* not JSON */ }
    const e = new CallError(res.status, err.code ?? err.type ?? '', err.message ?? text.slice(0, 200))
    e.retryAfter = Number(res.headers.get('retry-after')) || 0
    throw e
  }
  return JSON.parse(text)
}

async function call(m, messages) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce(m, messages)
    } catch (e) {
      const transient = e.status === undefined || [408, 429, 500, 502, 503].includes(e.status)
      if (attempt >= 5 || !transient || isBilling(e)) throw e
      await sleep(Math.min(60, e.retryAfter || 2 ** (attempt + 1)) * 1000)
    }
  }
}

async function pool(items, limit, fn) {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++])
  }))
}

/**
 * Send every section to every model, `runs` times over. Each flag comes back
 * with its section (`s`) and run number. Returns null if OpenAI has no credits.
 */
export async function runModels(names, prompt, sections, runs = 1) {
  // One tiny call per model first, so an empty account or a rejected setting
  // shows up before anything is spent. No OpenAI means no comparison: stop.
  const ready = []
  const unavailable = []
  for (const name of names) {
    const m = MODELS[name]
    try {
      if (!m.provider.key) throw new CallError(401, 'no_key', `no ${m.provider.name} key here`)
      await call(m, [{ role: 'system', content: prompt }, { role: 'user', content: 'Good morning, here is the weather.' }])
      ready.push(name)
    } catch (e) {
      if (m.provider === OPENAI && isBilling(e)) {
        console.log(`STOPPED before the comparison: OpenAI says "${e.message}"\nAdd credits, then run the same command again. Nothing was written.`)
        process.exitCode = 2
        return null
      }
      unavailable.push(`${name}: ${e.status ?? ''} ${e.code ?? ''} ${e.message}`.slice(0, 300))
    }
  }
  if (!ready.length) throw new Error(`No model could be reached.\n${unavailable.join('\n')}`)

  const jobs = Array.from({ length: runs }, (_, run) => sections.map((s) => ({ s, run }))).flat()
  const results = {}
  await Promise.all(ready.map(async (name) => {
    const m = MODELS[name]
    const r = (results[name] = { flags: [], failed: new Set(), errors: new Map(), tin: 0, tout: 0, ms: 0 })
    let done = 0
    await pool(jobs, CONCURRENCY, async ({ s, run }) => {
      const fail = (why) => { r.failed.add(`${s.id}#${run}`); r.errors.set(why, (r.errors.get(why) ?? 0) + 1) }
      const t0 = Date.now()
      try {
        const res = await call(m, [{ role: 'system', content: prompt }, { role: 'user', content: s.text }])
        r.tin += res.usage?.prompt_tokens ?? 0
        r.tout += res.usage?.completion_tokens ?? 0
        const choice = res.choices?.[0]
        try {
          for (const f of JSON.parse(choice?.message?.content || '').flags ?? []) r.flags.push({ ...f, s, run })
        } catch {
          fail(`unreadable answer (finish: ${choice?.finish_reason ?? 'none'})`)
        }
      } catch (e) {
        fail(`${e.status ?? 'network'} ${e.code ?? ''} ${e.message}`.slice(0, 160))
      }
      r.ms += Date.now() - t0
      if (++done % 20 === 0 || done === jobs.length) log(`  ${name}: ${done}/${jobs.length}`)
    })
    r.cost = (r.tin * m.in + r.tout * m.out) / 1e6
  }))
  return { ready, unavailable, results }
}

// ---- Text ----

// Same splitting as splitIntoWindows() in workers/compliance.ts.
export function splitIntoWindows(text, size = WINDOW_CHARS) {
  const windows = []
  let i = 0
  while (i < text.length) {
    let end = Math.min(text.length, i + size)
    if (end < text.length) {
      const ws = text.lastIndexOf(' ', end)
      if (ws > i + size / 2) end = ws
    }
    windows.push(text.slice(i, end))
    i = end
  }
  return windows
}

export const norm = (s) => String(s ?? '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim()
export const escapeRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Whole-word search, as wordPattern() in lib/compliance-match.ts does it. */
export const wordRe = (w, flags = 'iu') => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(w)}(?![\\p{L}\\p{N}_])`, flags)
export const hasWord = (text, w) => wordRe(w).test(text)
// Words the prompt says not to flag, and softened stand-ins for stronger ones.
export const MILD = /^(god)?(damn|dammit|damned|hell|crap|crappy|ass|heck|dang|darn|freaking|freakin'?|frickin'?|fricking)$/i
// Starred-out words as Whisper writes them: "f***", "sh**", "motherf***er".
export const CENSORED = /(?<![\p{L}\p{N}_*])\p{L}+\*{2,}\p{L}*/giu
