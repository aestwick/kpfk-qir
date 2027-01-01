/**
 * Mark models on the AI compliance pass against an answer key made by hand.
 *
 * Why: compare-compliance.mjs can only count words QIR's word list finds on its
 * own. This asks the real question: of everything a person would want flagged,
 * how much does each model catch, and how often does it raise a false alarm?
 *
 * Two test sets, reported apart:
 *   KPFK   Sections of real shows, read in full and marked by hand. The key says
 *          which lines of which shows break the rules, and this repository is
 *          public, so the key is NOT kept here. Pass it with --key.
 *   MuTox  Short public English and Spanish clips (Meta, MIT licence). Public
 *          data may have been in the models' training, so trust it less.
 *          scripts/data/mutox-clips.json holds ids and marks; the text is
 *          downloaded when this runs.
 *
 * READ-ONLY. It writes no flags, statuses or usage rows, and no files. The model
 * calls are real and cost money (about $0.70 with the defaults).
 *
 * Needs OPENAI_API_KEY and GROQ_API_KEY. For the database, see
 * scripts/lib/compliance-bench.mjs.
 *   node scripts/score-compliance.mjs --key kpfk-key.txt
 *
 * Options:
 *   --runs 2        ask each model this many times, since answers vary
 *   --models ...    see MODELS in scripts/lib/compliance-bench.mjs
 *   --rulings midword=ok,sexlyric=flag   settle the key's open questions
 *   --clips none    leave MuTox out, or give a path to a downloaded .tsv
 *   --dry-run       check the key and the clips, ask no model
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { loadStation, loadTranscripts, log, opt, pickModels, runModels } from './lib/compliance-bench.mjs'
import { applyRulings, buildClipSections, parseKey, report, scoreModel, scoreWordList } from './lib/compliance-score.mjs'

const CLIPS = new URL('./data/mutox-clips.json', import.meta.url)

async function loadKpfk(path, rulings) {
  if (!path) throw new Error('Pass the KPFK answer key with --key <file>, or --key none to leave it out.')
  const key = parseKey(readFileSync(path, 'utf8'))
  applyRulings(key, rulings)
  const texts = await loadTranscripts(key.map((s) => s.episode))
  return key.map((s) => {
    // By character, as the database counts them, so an emoji doesn't shift the cut.
    const text = [...(texts.get(s.episode) ?? '')].slice(s.offset, s.offset + s.length).join('')
    // The marks are positions, so they only mean anything on the same text.
    if (createHash('md5').update(text).digest('hex').slice(0, 8) !== s.hash) {
      throw new Error(`The transcript of episode ${s.episode} has changed since the key was made. Mark it again or drop it from the key.`)
    }
    return { ...s, id: `kpfk:${s.episode}`, set: 'KPFK', text }
  })
}

async function loadClips(where) {
  if (where === 'none') return []
  const picked = JSON.parse(readFileSync(CLIPS, 'utf8'))
  let tsv
  if (existsSync(where)) {
    tsv = readFileSync(where, 'utf8')
  } else {
    const res = await fetch(picked.source, { signal: AbortSignal.timeout(120_000) })
    if (!res.ok) throw new Error(`Could not download MuTox: ${res.status}. Use --clips none to go without it.`)
    tsv = await res.text()
  }
  return buildClipSections(picked, tsv)
}

async function main() {
  const names = pickModels()
  const runs = Number(opt('runs', '2'))
  const station = await loadStation(opt('station', 'kpfk'))
  const keyPath = opt('key')
  const kpfk = keyPath === 'none' ? [] : await loadKpfk(keyPath, opt('rulings', ''))
  const clips = await loadClips(opt('clips', 'download'))
  const sections = [...kpfk, ...clips]
  log(`${kpfk.length} KPFK sections, ${clips.length} MuTox sections, ${sections.reduce((n, s) => n + s.items.length, 0)} marks. Everything matches the key.`)
  if (process.argv.includes('--dry-run')) return

  const ran = await runModels(names, station.prompt, sections, runs)
  if (!ran) return
  const wordList = scoreWordList(sections, station.words)
  const scores = new Map(ran.ready.map((name) => [name, scoreModel(ran.results[name], sections, runs, station.words, wordList)]))
  console.log(report({ sections, runs, scores, results: ran.results, wordList, unavailable: ran.unavailable }))
}

main().catch((e) => {
  console.error(`ERROR: ${e.message}`)
  process.exitCode = 1
})
