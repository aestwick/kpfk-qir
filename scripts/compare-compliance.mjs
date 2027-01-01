/**
 * Compare models on the AI compliance pass, using one real broadcast day.
 *
 * Why: gpt-4.1-mini was chosen for compliance because of a one-off test on
 * KPFK's 2026-10-09. It shuts down 2027-01-14, so its replacement needs the same
 * test. This makes it repeatable: same transcripts, same prompt, same 15,000
 * character sections as workers/compliance.ts, every model run side by side.
 *
 * READ-ONLY. The only database function here is dbGet(), which sends GET. It
 * writes no flags, statuses or usage rows, and no files. The model calls are
 * real and cost money (about $0.50 for the default day and models).
 *
 * Plain Node with no imports on purpose, so it can be piped into the running
 * worker container without a deploy:
 *   git show <commit>:scripts/compare-compliance.mjs \
 *     | docker exec -i qir-worker node --input-type=module -
 *
 * Options (after the "-"): --date 2026-10-09  --station kpfk
 *   --models gpt-4.1-mini,luna-low,luna-medium,groq-120b  --limit 3 (episodes)
 */

const args = process.argv.slice(2).filter((a) => a !== '-')
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const DATE = opt('date', '2026-10-09')
const STATION = opt('station', 'kpfk')
const LIMIT = Number(opt('limit', '0'))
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
const MODELS = {
  // Exactly what the live worker sends today.
  'gpt-4.1-mini': { provider: OPENAI, model: 'gpt-4.1-mini', in: 0.4, out: 1.6, params: { temperature: 0.2, response_format: { type: 'json_object' } } },
  'luna-low': { provider: OPENAI, model: 'gpt-6-luna', in: 0.1, out: 0.5, params: { reasoning_effort: 'low', max_completion_tokens: 16000, ...strict } },
  'luna-medium': { provider: OPENAI, model: 'gpt-6-luna', in: 0.1, out: 0.5, params: { reasoning_effort: 'medium', max_completion_tokens: 16000, ...strict } },
  'groq-120b': { provider: GROQ, model: 'openai/gpt-oss-120b', in: 0.33, out: 0.71, params: { reasoning_effort: 'low', max_completion_tokens: 16000, ...strict } },
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (s) => process.stderr.write(`${s}\n`)

async function dbGet(table, query) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) throw new Error('Database settings are missing. Run this inside the qir-worker container.')
  const res = await fetch(`${base}/rest/v1/${table}?${new URLSearchParams(query)}`, {
    method: 'GET',
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  })
  if (!res.ok) throw new Error(`Could not read ${table}: ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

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

// Same splitting as splitIntoWindows() in workers/compliance.ts.
function splitIntoWindows(text, size) {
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

async function pool(items, limit, fn) {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++])
  }))
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim()
const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const hasWord = (text, w) => new RegExp(`(?<![\\p{L}\\p{N}_])${escape(w)}(?![\\p{L}\\p{N}_])`, 'iu').test(text)
// Words the prompt says not to flag, and softened stand-ins for stronger ones.
const MILD = /^(god)?(damn|dammit|damned|hell|crap|crappy|ass|heck|dang|darn|freaking|freakin'?|frickin'?|fricking)$/i
// Starred-out words as Whisper writes them: "f***", "sh**", "motherf***er".
const CENSORED = /(?<![\p{L}\p{N}_*])\p{L}+\*{2,}\p{L}*/giu

async function main() {
  const names = opt('models', Object.keys(MODELS).join(',')).split(',').map((s) => s.trim())
  const unknown = names.filter((n) => !MODELS[n])
  if (unknown.length) throw new Error(`Unknown model name: ${unknown.join(', ')}. Choose from ${Object.keys(MODELS).join(', ')}.`)

  const [station] = await dbGet('stations', { slug: `eq.${STATION}`, select: 'id,name' })
  if (!station) throw new Error(`No station called ${STATION}.`)
  const [promptRow] = await dbGet('qir_settings', { key: 'eq.compliance_prompt', select: 'value' })
  let prompt = promptRow?.value
  if (!prompt) throw new Error('No saved compliance prompt (qir_settings.compliance_prompt).')
  try { prompt = JSON.parse(prompt) } catch { /* stored as plain text */ }
  prompt = prompt.replaceAll('{{STATION_NAME}}', station.name)
  const words = (await dbGet('compliance_wordlist', { select: 'word', active: 'eq.true', or: `(station_id.eq.${station.id},station_id.is.null)` })).map((w) => w.word)

  let episodes = await dbGet('episode_log', { station_id: `eq.${station.id}`, air_date: `eq.${DATE}`, select: 'id,show_name,show_key,air_start', order: 'air_start' })
  if (LIMIT) episodes = episodes.slice(0, LIMIT)
  if (!episodes.length) throw new Error(`No ${STATION} episodes on ${DATE}.`)
  const transcripts = await dbGet('transcripts', { episode_id: `in.(${episodes.map((e) => e.id).join(',')})`, select: 'episode_id,transcript' })
  const textById = new Map(transcripts.map((t) => [t.episode_id, t.transcript]))
  const sections = episodes.flatMap((ep) =>
    splitIntoWindows(textById.get(ep.id) ?? '', WINDOW_CHARS).map((text, i) => ({ id: `${ep.id}:${i}`, show: ep.show_name || ep.show_key, text, n: norm(text) })))
  log(`${episodes.length} episodes, ${sections.length} sections`)

  // One tiny call per model first, so an empty account or a rejected setting
  // shows up before anything is spent. No OpenAI means no comparison: stop.
  const ready = []
  const unavailable = []
  for (const name of names) {
    const m = MODELS[name]
    try {
      if (!m.provider.key) throw new CallError(401, 'no_key', `no ${m.provider.name} key in this container`)
      await call(m, [{ role: 'system', content: prompt }, { role: 'user', content: 'Good morning, here is the weather.' }])
      ready.push(name)
    } catch (e) {
      if (m.provider === OPENAI && isBilling(e)) {
        console.log(`STOPPED before the comparison: OpenAI says "${e.message}"\nAdd credits, then run the same command again. Nothing was written.`)
        process.exitCode = 2
        return
      }
      unavailable.push(`${name}: ${e.status ?? ''} ${e.code ?? ''} ${e.message}`.slice(0, 300))
    }
  }
  if (!ready.length) throw new Error(`No model could be reached.\n${unavailable.join('\n')}`)

  const results = {}
  await Promise.all(ready.map(async (name) => {
    const m = MODELS[name]
    const r = (results[name] = { flags: [], failed: new Set(), errors: new Map(), tin: 0, tout: 0, ms: 0 })
    const fail = (s, why) => { r.failed.add(s.id); r.errors.set(why, (r.errors.get(why) ?? 0) + 1) }
    let done = 0
    await pool(sections, CONCURRENCY, async (s) => {
      const t0 = Date.now()
      try {
        const res = await call(m, [{ role: 'system', content: prompt }, { role: 'user', content: s.text }])
        r.tin += res.usage?.prompt_tokens ?? 0
        r.tout += res.usage?.completion_tokens ?? 0
        const choice = res.choices?.[0]
        try {
          for (const f of JSON.parse(choice?.message?.content || '').flags ?? []) r.flags.push({ ...f, s })
        } catch {
          fail(s, `unreadable answer (finish: ${choice?.finish_reason ?? 'none'})`)
        }
      } catch (e) {
        fail(s, `${e.status ?? 'network'} ${e.code ?? ''} ${e.message}`.slice(0, 160))
      }
      r.ms += Date.now() - t0
      if (++done % 20 === 0 || done === sections.length) log(`  ${name}: ${done}/${sections.length}`)
    })
  }))

  // What should have been caught: every word-list or starred-out word, once per
  // section. Counted by plain text search, so no model marks its own homework.
  const expected = []
  for (const s of sections) {
    for (const w of words) if (hasWord(s.text, w)) expected.push({ s, word: w, kind: 'list' })
    for (const w of new Set((s.text.match(CENSORED) ?? []).map(norm))) expected.push({ s, word: w, kind: 'starred' })
  }
  const covers = (f, x) => f.s.id === x.s.id && f.type === 'profanity'
    && (x.kind === 'starred' ? norm(f.term).includes(x.word) || norm(f.excerpt).includes(x.word) : hasWord(`${f.term ?? ''} | ${f.excerpt ?? ''}`, x.word))

  const stats = {}
  for (const name of ready) {
    const r = results[name]
    const prof = r.flags.filter((f) => f.type === 'profanity')
    const quoted = (f) => norm(f.excerpt).length > 0 && f.s.n.includes(norm(f.excerpt))
    const mild = prof.filter((f) => MILD.test(norm(f.term)))
    const known = (f) => expected.some((x) => covers(f, x))
    const extra = prof.filter((f) => !mild.includes(f) && !known(f))
    const caught = (kind) => expected.filter((x) => x.kind === kind && prof.some((f) => covers(f, x))).length
    stats[name] = {
      'Profanity flags': prof.length,
      'Word-list words caught': `${caught('list')}/${expected.filter((x) => x.kind === 'list').length}`,
      'Starred words caught': `${caught('starred')}/${expected.filter((x) => x.kind === 'starred').length}`,
      'Other profanity flagged': extra.length,
      'Mild words flagged (wrong)': mild.length,
      'Quote not in transcript': r.flags.filter((f) => !quoted(f)).length,
      'Indecency flags': r.flags.filter((f) => f.type === 'indecency').length,
      'Payola/sponsor flags': r.flags.filter((f) => ['payola_plugola', 'sponsor_id'].includes(f.type)).length,
      'Sections failed': r.failed.size,
      'Seconds per section': (r.ms / sections.length / 1000).toFixed(1),
      'Cost': `$${((r.tin * MODELS[name].in + r.tout * MODELS[name].out) / 1e6).toFixed(3)}`,
    }
    r.extra = extra
    r.mild = mild
    r.missed = expected.filter((x) => !r.failed.has(x.s.id) && !prof.some((f) => covers(f, x)))
  }

  const out = []
  out.push(`QIR COMPLIANCE COMPARISON  ${STATION} ${DATE}  ${episodes.length} episodes, ${sections.length} sections`)
  out.push(''.padEnd(28) + ready.map((n) => n.padStart(14)).join(''))
  for (const label of Object.keys(stats[ready[0]])) out.push(label.padEnd(28) + ready.map((n) => String(stats[n][label]).padStart(14)).join(''))
  const tally = (items) => [...items.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(', ') || 'none'
  for (const name of ready) {
    const r = results[name]
    out.push('', `== ${name}`)
    out.push(`missed: ${tally(r.missed.map((x) => x.word))}`)
    out.push(`mild: ${tally(r.mild.map((f) => norm(f.term)))}`)
    out.push(`other profanity: ${tally(r.extra.map((f) => norm(f.term) || norm(f.excerpt).slice(0, 40)))}`)
    for (const f of r.flags.filter((x) => x.type !== 'profanity').slice(0, 12)) out.push(`${f.type}, ${f.s.show}: "${norm(f.excerpt).slice(0, 90)}"`)
    for (const [why, n] of r.errors) out.push(`failed x${n}: ${why}`)
  }
  for (const u of unavailable) out.push('', `NOT RUN  ${u}`)
  out.push('', 'END. Nothing was written to the database.')
  console.log(out.join('\n'))
}

main().catch((e) => {
  console.error(`ERROR: ${e.message}`)
  process.exitCode = 1
})
