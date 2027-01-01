/**
 * The marking for score-compliance.mjs: reads the answer key, lines each model
 * flag up with it, and prints the result. No network and no files, so
 * lib/compliance-score.test.ts can check it.
 *
 * Every mark is a stretch of text with a verdict:
 *   flag  a clear problem that should be caught
 *   ok    a near miss that should be left alone (mild words, pledge pitches...)
 *   ask   unclear until the station rules on its group, so it counts for nothing
 */
import { CENSORED, escapeRe, norm, wordRe } from './compliance-bench.mjs'

/**
 * @typedef {{ type: string, verdict: string, group: string, at: number[], wordAt: number[] | null }} Mark
 * @typedef {{ lang: string, items: Mark[], [key: string]: any }} Section
 * @typedef {(pick: (...args: any[]) => boolean, withList?: boolean) => { hit: number, total: number }} Rate
 */

const TYPES = { P: 'profanity', I: 'indecency', A: 'payola_plugola', S: 'sponsor_id' }
const VERDICTS = { f: 'flag', o: 'ok', a: 'ask' }
// Payola and sponsor ID are two names for "this sounds like an ad".
const family = (type) => (type === 'sponsor_id' ? 'payola_plugola' : type)

/**
 * The KPFK key, as positions instead of words so it can be passed around
 * without quoting the shows:
 *   # episode offset length md5-start language
 *   P f word 1234 30 1240 4     type, verdict, group, start, length, and for a
 *                               single word its own start and length
 *
 * @returns {Section[]}
 */
export function parseKey(text) {
  const sections = []
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const p = line.split(/\s+/)
    if (p[0] === '#') {
      sections.push({ episode: p[1], offset: Number(p[2]), length: Number(p[3]), hash: p[4], lang: p[5], items: [] })
      continue
    }
    const [type, verdict, group, start, length, wordStart, wordLength] = p
    if (!sections.length || !TYPES[type] || !VERDICTS[verdict] || !Number.isInteger(Number(start)) || !(Number(length) > 0)) {
      throw new Error(`The answer key has a line I can't read: ${line.slice(0, 60)}`)
    }
    sections.at(-1).items.push({
      type: TYPES[type],
      verdict: VERDICTS[verdict],
      group,
      at: [Number(start), Number(start) + Number(length)],
      wordAt: wordLength ? [Number(wordStart), Number(wordStart) + Number(wordLength)] : null,
    })
  }
  return sections
}

/** "midword=ok,sexlyric=flag" turns those open questions into settled marks. */
export function applyRulings(sections, rulings) {
  for (const [group, verdict] of rulings.split(',').filter(Boolean).map((r) => r.trim().split('='))) {
    const items = sections.flatMap((s) => s.items).filter((i) => i.verdict === 'ask' && i.group === group)
    if (!items.length || !['ok', 'flag'].includes(verdict)) throw new Error(`I can't apply the ruling "${group}=${verdict}".`)
    for (const i of items) i.verdict = verdict
  }
}

/**
 * MuTox clips packed into sections, one clip a line, so models see show-length text.
 * @returns {Section[]}
 */
export function buildClipSections(picked, tsv) {
  const textById = new Map()
  for (const line of tsv.split('\n')) {
    const f = line.replace(/\r$/, '').split('\t')
    // The key shortens "27539bd85bdba208ba9f6c9d_2117952_2120094" to "27539bd85b_2117952_2120094".
    if (f.length > 4) textById.set(f[0].replace(/^(\w{10})\w*?_/, '$1_'), f[4].replace(/["\s]+/g, ' ').trim())
  }
  return picked.sections.map(({ lang, clips }, n) => {
    const s = { id: `mutox:${n}`, set: `MuTox ${lang}`, lang, text: '', items: [] }
    for (const [id, mark] of clips.split(' ').map((c) => c.split(':'))) {
      const clip = textById.get(id)
      if (!clip) throw new Error(`MuTox clip ${id} is missing from the download.`)
      s.items.push({
        type: 'profanity',
        verdict: mark === 'f' ? 'flag' : 'ok',
        group: { f: 'clip', n: 'clip', u: 'unread' }[mark],
        at: [s.text.length, s.text.length + clip.length],
        wordAt: null,
      })
      s.text += `${clip}\n`
    }
    return s
  })
}

const overlap = ([a, b], [c, d]) => Math.min(b, d) - Math.max(a, c) > 0

const findAll = (text, tokens) => {
  const body = tokens.map((t) => escapeRe(t).replace(/'/g, "['\u2018\u2019]")).join('\\s+')
  return [...text.matchAll(new RegExp(body, 'giu'))].map((m) => [m.index, m.index + m[0].length])
}

/**
 * Where a flag's quote sits in the section. Models trim and tidy quotes, so if
 * the whole thing isn't there, the longest run of four or more words will do.
 */
export function locate(text, excerpt) {
  const tokens = norm(excerpt).replace(/^[\s"'.\u2026\u201c]+|[\s"'.\u2026\u201d]+$/g, '').split(' ').filter(Boolean)
  if (!tokens.length) return []
  const whole = findAll(text, tokens)
  if (whole.length) return whole
  for (let size = tokens.length - 1; size >= 4; size--) {
    for (let i = 0; i + size <= tokens.length; i++) {
      const part = findAll(text, tokens.slice(i, i + size))
      if (part.length) return part
    }
  }
  return []
}

/** Fill in what needs the text: the word itself, and every place the same line is repeated. */
function prepare(s) {
  if (s.ready) return
  s.ready = true
  for (const item of s.items) {
    item.word = item.wordAt ? norm(s.text.slice(...item.wordAt)) : ''
    item.quote = s.text.slice(...item.at).replace(/\s+/g, ' ')
    item.ranges = s.set === 'KPFK' ? findAll(s.text, norm(item.quote).split(' ')) : []
    if (!item.ranges.length) item.ranges = [item.at]
  }
  s.flagWords = [...new Set(s.items.filter((i) => i.verdict === 'flag' && i.word).map((i) => i.word))]
}

/** Which marks QIR's word list catches with no AI at all. */
export function scoreWordList(sections, words) {
  const caught = new Set()
  const wrong = []
  for (const s of sections) {
    prepare(s)
    for (const w of words) {
      for (const m of s.text.matchAll(wordRe(w, 'giu'))) {
        const at = [m.index, m.index + m[0].length]
        const touched = s.items.filter((i) => i.ranges.some((r) => overlap(r, at)))
        for (const i of touched) if (i.verdict === 'flag') caught.add(i)
        if (touched.length && touched.every((i) => i.verdict === 'ok')) wrong.push({ s, text: m[0] })
      }
    }
  }
  return { caught, wrong }
}

/**
 * Sort one model's flags into right, false alarm and undecided.
 * @returns {{ caught: Map<Mark, Set<number>>, alarms: any[], unmarked: any[], pending: Map<Mark, Set<number>>,
 *   otherReason: number, repeats: number, notInText: number, rate: Rate, sectionRate: Rate }}
 */
export function scoreModel(result, sections, runs, words, wordList) {
  for (const s of sections) prepare(s)
  const listRe = words.map((w) => wordRe(w))
  const caught = new Map() // item -> set of runs that caught it
  /** @type {any} */
  const out = { caught, alarms: [], unmarked: [], pending: new Map(), otherReason: 0, repeats: 0, notInText: 0 }
  const shortSeen = new Map()

  for (const f of result.flags) {
    const said = norm(`${f.term ?? ''} | ${f.excerpt ?? ''}`)
    let places = locate(f.s.text, f.excerpt)
    // A bare word quoted on its own points at one place, not at every one:
    // the first such flag gets the first place, the next gets the second.
    if (places.length > 1 && norm(f.excerpt).split(' ').length < 3) {
      const k = `${f.s.id}#${f.run}#${f.type}#${norm(f.excerpt)}`
      const n = shortSeen.get(k) ?? 0
      shortSeen.set(k, n + 1)
      places = [places[Math.min(n, places.length - 1)]]
    }
    if (!places.length) out.notInText++
    const names = (i) => !i.word || said.includes(i.word) || (norm(f.term).length > 2 && i.word.includes(norm(f.term)))
    const touched = places.length
      ? f.s.items.filter((i) => i.ranges.some((r) => places.some((p) => overlap(r, p))))
      : f.s.items.filter((i) => i.word && said.includes(i.word)).slice(0, 1)

    const right = touched.filter((i) => i.verdict === 'flag' && family(i.type) === family(f.type) && names(i))
    if (right.length) {
      for (const i of right) caught.set(i, (caught.get(i) ?? new Set()).add(f.run))
      continue
    }
    const ask = touched.filter((i) => i.verdict === 'ask')
    if (touched.some((i) => i.verdict === 'flag')) out.otherReason++
    else if (ask.length) for (const i of ask) out.pending.set(i, (out.pending.get(i) ?? new Set()).add(f.run))
    // The key marks a repeated word a few times, not every time. Another
    // genuine one is neither a catch to count nor a false alarm.
    else if (f.type === 'profanity' && f.s.set === 'KPFK'
      && (f.s.flagWords.some((w) => said.includes(w)) || listRe.some((r) => r.test(said)) || said.match(CENSORED))) out.repeats++
    else if (touched.some((i) => i.group !== 'unread')) out.alarms.push(f)
    else out.unmarked.push(f)
  }

  // Sections a model never answered are left out, not counted as misses.
  const answered = (s) => Array.from({ length: runs }, (_, run) => run).filter((run) => !result.failed.has(`${s.id}#${run}`))
  out.rate = (pick, withList = false) => {
    let hit = 0
    let total = 0
    for (const s of sections) for (const i of s.items) {
      if (!pick(i, s) || i.verdict !== 'flag') continue
      for (const run of answered(s)) {
        total++
        if (caught.get(i)?.has(run) || (withList && wordList.caught.has(i))) hit++
      }
    }
    return { hit, total }
  }
  out.sectionRate = (pick, withList = false) => {
    let hit = 0
    let total = 0
    for (const s of sections) {
      const bad = s.items.filter((i) => i.verdict === 'flag')
      if (!pick(s) || !bad.length) continue
      for (const run of answered(s)) {
        total++
        if (bad.some((i) => caught.get(i)?.has(run) || (withList && wordList.caught.has(i)))) hit++
      }
    }
    return { hit, total }
  }
  return out
}

const pct = ({ hit, total }) => (total ? `${Math.round((100 * hit) / total)}% ${hit}/${total}` : '-')
const WIDTH = 17

export function report({ sections, runs, scores, results, wordList, unavailable }) {
  const names = [...scores.keys()]
  const out = []
  const row = (label, fn) => out.push(label.padEnd(44) + names.map((n) => String(fn(scores.get(n), results[n])).padStart(WIDTH)).join(''))
  const perRun = (n) => (n / runs).toFixed(1)
  const sets = [...new Set(sections.map((s) => s.set))]

  out.push(`QIR COMPLIANCE SCORES  ${sections.length} sections, each asked ${runs} times`)
  out.push('Counts are added up over every time of asking. False alarms are the average for one pass.')
  for (const set of sets) {
    const mine = sections.filter((s) => s.set === set)
    const items = mine.flatMap((s) => s.items)
    const count = (v) => items.filter((i) => i.verdict === v).length
    const inSet = (i, s) => s.set === set
    out.push('', `${set}: ${mine.length} sections, ${count('flag')} clear problems, ${count('ok')} fine, ${count('ask')} waiting on a ruling`)
    out.push(''.padEnd(44) + names.map((n) => n.padStart(WIDTH)).join(''))
    row('Problems caught by the AI alone', (x) => pct(x.rate(inSet)))
    row('Problems caught with the word list too', (x) => pct(x.rate(inSet, true)))
    if (set === 'KPFK') {
      for (const g of [...new Set(items.filter((i) => i.verdict === 'flag').map((i) => i.group))]) row(`  AI alone: ${g}`, (x) => pct(x.rate((i, s) => inSet(i, s) && i.group === g)))
      for (const l of [...new Set(mine.filter((s) => s.items.some((i) => i.verdict === 'flag')).map((s) => s.lang))]) row(`  AI alone: shows in ${l}`, (x) => pct(x.rate((i, s) => inSet(i, s) && s.lang === l)))
      row('Problem sections with at least one catch', (x) => pct(x.sectionRate((s) => s.set === set)))
      row('  with the word list too', (x) => pct(x.sectionRate((s) => s.set === set, true)))
    }
    // Ad flags get a row of their own: QIR can have its payola and sponsor
    // checks switched off (KPFK's are), and then nobody ever sees them.
    const isAd = (f) => family(f.type) === 'payola_plugola'
    const ofSet = (list) => list.filter((f) => f.s.set === set && !isAd(f))
    row('False alarms on lines marked fine', (x) => perRun(ofSet(x.alarms).length))
    row('Flags on lines not marked (check these)', (x) => perRun(ofSet(x.unmarked).length))
    for (const t of ['profanity', 'indecency']) {
      row(`  the two together: ${t}`, (x) => perRun(ofSet([...x.alarms, ...x.unmarked]).filter((f) => f.type === t).length))
    }
    row('Ad flags, hidden if those checks are off', (x) => perRun([...x.alarms, ...x.unmarked].filter((f) => f.s.set === set && isAd(f)).length))
    for (const g of [...new Set(items.filter((i) => i.verdict === 'ask').map((i) => i.group))]) {
      const group = items.filter((i) => i.verdict === 'ask' && i.group === g)
      row(`Waiting on a ruling, flagged: ${g}`, (x) => `${group.reduce((n, i) => n + (x.pending.get(i)?.size ?? 0), 0)}/${group.length * runs}`)
    }
    out.push(`Word list alone: ${pct({ hit: items.filter((i) => wordList.caught.has(i)).length, total: count('flag') })} caught, ${wordList.wrong.filter((w) => w.s.set === set).length} false alarms`)
  }

  out.push('', 'RUNNING')
  row('Flags whose quote is not in the text', (x) => perRun(x.notInText))
  row('Right line, different reason', (x) => perRun(x.otherReason))
  row('Sections failed', (x, r) => r.failed.size)
  row('Seconds per section', (x, r) => (r.ms / sections.length / runs / 1000).toFixed(1))
  row('Cost of this test', (x, r) => `$${r.cost.toFixed(3)}`)

  const list = (title, lines) => {
    const tally = lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map())
    out.push(`${title}: ${tally.size || 'none'}`)
    for (const [l, n] of tally) out.push(`  ${n}x ${l}`)
  }
  const line = (f) => `${f.s.id} ${f.type} "${norm(f.excerpt).slice(0, 90)}"${f.term ? ` (${norm(f.term).slice(0, 30)})` : ''}`
  for (const n of names) {
    const x = scores.get(n)
    out.push('', `== ${n}`)
    list('Missed every time', sections.flatMap((s) => s.items.filter((i) => i.verdict === 'flag' && !x.caught.has(i))
      .map((i) => `${s.id} ${i.group}${wordList.caught.has(i) ? ' [word list has it]' : ''} "${i.quote.slice(0, 90)}"`)))
    list('False alarms', x.alarms.map(line))
    list('Flags on lines not marked', x.unmarked.map(line))
    for (const [why, c] of results[n].errors) out.push(`failed x${c}: ${why}`)
  }
  for (const u of unavailable) out.push('', `NOT RUN  ${u}`)
  out.push('', 'END. Nothing was written to the database.')
  return out.join('\n')
}
