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
 * Run it from a checkout, with OPENAI_API_KEY and GROQ_API_KEY set. It reads
 * the database with NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or
 * through scripts/claude/sbq.sh when there is no address (cloud sessions):
 *   node scripts/compare-compliance.mjs
 *
 * This is an easy test: it counts words QIR's word list finds without any AI.
 * score-compliance.mjs marks the same models against a hand-made answer key.
 *
 * Options: --date 2026-10-09  --station kpfk  --limit 3 (episodes)
 *   --models gpt-4.1-mini,luna-low,luna-medium,groq-120b,groq-medium
 */
import {
  CENSORED, MILD, hasWord, loadEpisodes, loadStation, loadTranscripts, log, norm, opt, pickModels, runModels, splitIntoWindows,
} from './lib/compliance-bench.mjs'

const DATE = opt('date', '2026-10-09')
const STATION = opt('station', 'kpfk')
const LIMIT = Number(opt('limit', '0'))

async function main() {
  const names = pickModels()
  const station = await loadStation(STATION)
  const { words } = station

  let episodes = await loadEpisodes(station.id, DATE)
  if (LIMIT) episodes = episodes.slice(0, LIMIT)
  if (!episodes.length) throw new Error(`No ${STATION} episodes on ${DATE}.`)
  const textById = await loadTranscripts(episodes.map((e) => e.id))
  const sections = episodes.flatMap((ep) =>
    splitIntoWindows(textById.get(String(ep.id)) ?? '').map((text, i) => ({ id: `${ep.id}:${i}`, show: ep.show_name || ep.show_key, text, n: norm(text) })))
  log(`${episodes.length} episodes, ${sections.length} sections`)

  const ran = await runModels(names, station.prompt, sections)
  if (!ran) return
  const { ready, unavailable, results } = ran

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
      'Cost': `$${r.cost.toFixed(3)}`,
    }
    r.extra = extra
    r.mild = mild
    r.missed = expected.filter((x) => !r.failed.has(`${x.s.id}#0`) && !prof.some((f) => covers(f, x)))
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
