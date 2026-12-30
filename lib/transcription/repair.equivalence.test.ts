// Old engine (verbatim copy, test-support/repair-legacy.ts) vs the new one, on
// the same fixtures: the stored transcript text, the VTT, the cleared English
// translation and the stamped rules must come out identical.

import { describe, it, expect, vi } from 'vitest'

vi.mock('../api-cache', () => ({ bumpCacheVersion: vi.fn(async () => {}) }))
// The old engine re-embedded chunks when embeddings were on; off here, as the
// new engine no longer re-embeds (see repair.ts header).
vi.mock('../settings', () => ({ isEmbeddingsEnabled: vi.fn(async () => false), getEmbeddingModel: vi.fn(async () => '') }))
vi.mock('../usage', () => ({ logEmbeddingUsage: vi.fn() }))
vi.mock('../transcript-embeddings', () => ({ buildEpisodeChunkRows: vi.fn(), storeEpisodeChunks: vi.fn() }))

import { backfillPendingCorrections } from './repair'
import { legacyBackfillPendingCorrections } from './test-support/repair-legacy'
import { createFakeDb, rule, STATION, OTHER_STATION, type Row } from './test-support/fake-supabase'

const cue = (i: number, text: string) =>
  `${i}\n00:00:${String(i).padStart(2, '0')}.000 --> 00:00:${String(i).padStart(2, '0')}.900\n${text}`
const vtt = (...cues: string[]) => 'WEBVTT\n\n' + cues.map((c, i) => cue(i + 1, c)).join('\n\n') + '\n'

function fixture(): Record<string, Row[]> {
  const ep = (id: number, show: string, transcript: string, v: string | null, station = STATION) => ({
    log: { id, station_id: station, show_key: show, updated_at: null },
    tx: { episode_id: id, transcript, vtt: v, english_transcript: 'en', english_vtt: 'en-vtt' },
  })
  const eps = [
    // Station-wide regex with \b and \s+, inside speaker voice spans.
    ep(1, 'uprising', 'Welcome back. Mitch   Jesserich is here with Gary Baka.',
      vtt('<v Speaker 0>Welcome back.', '<v Speaker 1>Mitch   Jesserich is here', 'with Gary Baka.')),
    // Escaped characters in cue text; plain rule containing regex specials.
    ep(2, 'uprising', 'Dr. Smith & Pacifica Radios <live> today.',
      vtt('Dr. Smith &amp; Pacifica Radios', '&lt;live&gt; today.')),
    // Order: rule 3 ("Jesse" → "Jessie") runs before rule 4 ("Jesse Rich" →
    // …), so rule 4 never sees its text — in both engines.
    ep(3, 'bradcast', 'Jesse Rich and Jesse Rich again.', vtt('Jesse Rich and', 'Jesse Rich again.')),
    // Show group: bradcast6am is the same show as bradcast.
    ep(4, 'bradcast6am', 'Jesse Rich on the early feed.', vtt('Jesse Rich on the early feed.')),
    // Another show: show-scoped rules must not reach it.
    ep(5, 'music', 'Jesse Rich is a different person here. Cary on.', vtt('Jesse Rich is a different person here.', 'Cary on.')),
    // Episode-scoped rule.
    ep(6, 'uprising', 'Nick Richard on bikes.', vtt('Nick Richard on bikes.')),
    // Lookbehind (no SQL prefilter): the old engine scanned the whole scope for it.
    ep(7, 'uprising', 'Ms Lopez and Mr Lopez.', vtt('Ms Lopez and Mr Lopez.')),
    // Case-sensitive rule: only the exact case changes.
    ep(8, 'uprising', 'kpfk and KPFK and Kpfk', vtt('kpfk and KPFK and Kpfk')),
    // No captions at all.
    ep(9, 'uprising', 'Gary Baka, transcript only.', null),
    // Nothing to fix.
    ep(10, 'uprising', 'All spelled right.', vtt('All spelled right.')),
    // Another station: never touched.
    ep(11, 'uprising', 'Gary Baka elsewhere.', vtt('Gary Baka elsewhere.'), OTHER_STATION),
  ]
  return {
    show_keys: [
      { station_id: STATION, key: 'bradcast', show_group: 'bradcast' },
      { station_id: STATION, key: 'bradcast6am', show_group: 'bradcast' },
      { station_id: STATION, key: 'uprising', show_group: null },
      { station_id: STATION, key: 'music', show_group: null },
    ],
    transcript_corrections: [
      rule({ id: 1, wrong: '\\bMitch\\s+Jesserich\\b', correct: 'Mitch Jeserich', is_regex: true }),
      rule({ id: 2, wrong: 'Gary Baka', correct: 'Gary Baca' }),
      rule({ id: 3, wrong: '\\bJesse\\b', correct: 'Jessie', is_regex: true, show_key: 'bradcast' }),
      rule({ id: 4, wrong: 'Jesse Rich', correct: 'Jesse Ritch', show_key: 'bradcast' }),
      rule({ id: 5, wrong: 'Pacifica Radios', correct: 'Pacifica Radio' }),
      rule({ id: 6, wrong: 'Dr. Smith & ', correct: 'Dr. Smyth & ' }),
      rule({ id: 7, wrong: 'Nick Richard', correct: 'Nick Richert', episode_id: 6 }),
      rule({ id: 8, wrong: '(?<=Mr )Lopez', correct: 'López', is_regex: true }),
      rule({ id: 9, wrong: 'kpfk', correct: 'KPFK', case_sensitive: true }),
      rule({ id: 10, wrong: 'Cary', correct: 'Cary Harrison' }), // self-reapplying: skipped by both
      rule({ id: 11, wrong: 'Gary Baka', correct: 'WRONG', station_id: OTHER_STATION }),
      rule({ id: 12, wrong: 'already applied', correct: 'x', backfilled_at: '2026-01-01T00:00:00Z' }),
      rule({ id: 13, wrong: 'inactive', correct: 'x', active: false }),
    ],
    episode_log: eps.map((e) => e.log),
    transcripts: eps.map((e) => e.tx),
    transcript_cues: [],
    transcript_chunks: [],
  }
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))
const outcome = (tables: Record<string, Row[]>) => ({
  transcripts: tables.transcripts.map((t) => ({
    id: t.episode_id,
    transcript: t.transcript,
    vtt: t.vtt,
    english_transcript: t.english_transcript,
    english_vtt: t.english_vtt,
  })),
  stamped: tables.transcript_corrections.filter((r) => r.backfilled_at && r.backfilled_at !== '2026-01-01T00:00:00Z').map((r) => r.id).sort((a, b) => Number(a) - Number(b)),
  cues: tables.transcript_cues
    .map((c) => [c.episode_id, c.cue_idx, c.text])
    .sort((a, b) => Number(a[0]) - Number(b[0]) || Number(a[1]) - Number(b[1])),
})

describe('old vs new backfill — identical output', () => {
  for (const batchSize of [1, 3, 100]) {
    it(`same transcripts, captions, translations and stamps (batch size ${batchSize})`, async () => {
      const oldDb = createFakeDb(clone(fixture()))
      const newDb = createFakeDb(clone(fixture()))

      const oldRes = await legacyBackfillPendingCorrections(oldDb.client, STATION, { apply: true })
      const newRes = await backfillPendingCorrections(newDb.client, STATION, { apply: true, batchSize })

      expect(newRes.status).toBe('done')
      expect(outcome(newDb.tables)).toEqual(outcome(oldDb.tables))
      expect(newRes.changedEpisodes).toBe(oldRes.changedEpisodes)
      // Per-rule COUNTS differ in one known way: the old engine credited each
      // rule against the original text, so rule 4 ("Jesse Rich"), pre-empted
      // by rule 3 on every episode, was counted as changing 2 episodes it never
      // changed. The new engine counts what each rule changed in sequence.
      expect(oldRes.changesByRule[4]).toBe(2)
      expect(newRes.changesByRule[4]).toBeUndefined()
      const { 4: _ignored, ...oldRest } = oldRes.changesByRule
      expect(newRes.changesByRule).toEqual(oldRest)
      expect(newRes.skippedSelfReapplying).toEqual(oldRes.skippedSelfReapplying)
      expect(newRes.stampedRules.sort()).toEqual([...oldRes.stampedRules].sort())
    })
  }

  it('the fixture really exercises the rules (sanity)', async () => {
    const d = createFakeDb(clone(fixture()))
    await backfillPendingCorrections(d.client, STATION, { apply: true })
    const t = (id: number) => d.tables.transcripts.find((r) => r.episode_id === id)!
    expect(t(1).transcript).toBe('Welcome back. Mitch Jeserich is here with Gary Baca.')
    expect(t(1).vtt).toContain('<v Speaker 1>Mitch Jeserich is here')
    expect(t(2).vtt).toContain('Dr. Smyth &amp; Pacifica Radio')
    expect(t(3).transcript).toBe('Jessie Rich and Jessie Rich again.')
    expect(t(4).transcript).toBe('Jessie Rich on the early feed.')
    expect(t(5).transcript).toBe('Jesse Rich is a different person here. Cary on.')
    expect(t(6).transcript).toBe('Nick Richert on bikes.')
    expect(t(7).transcript).toBe('Ms Lopez and Mr López.')
    expect(t(8).transcript).toBe('KPFK and KPFK and Kpfk')
    expect(t(9).transcript).toBe('Gary Baca, transcript only.')
    expect(t(10).english_transcript).toBe('en')
    expect(t(11).transcript).toBe('Gary Baka elsewhere.')
  })
})

// The one deliberate difference. The old engine picked each rule's episodes by
// matching that rule against the ORIGINAL stored text, so a rule that only
// matches the output of an earlier rule ("Jesse" → "Jessie", then "Jessie Rich"
// → "Jessie Ritch") was never applied — and was stamped as done anyway. The new
// engine applies every in-scope rule in creation order to each transcript, which
// is exactly what transcription does for a new episode (applyCorrections over
// correctionsForEpisode of all active rules).
describe('chained rules — new engine matches transcription time', () => {
  const tables = (): Record<string, Row[]> => ({
    show_keys: [],
    transcript_corrections: [
      rule({ id: 1, wrong: '\\bJesse\\b', correct: 'Jessie', is_regex: true }),
      rule({ id: 2, wrong: 'Jessie Rich', correct: 'Jessie Ritch' }),
    ],
    episode_log: [{ id: 1, station_id: STATION, show_key: 'bradcast' }],
    transcripts: [{ episode_id: 1, transcript: 'Jesse Rich.', vtt: vtt('Jesse Rich.'), english_transcript: null, english_vtt: null }],
    transcript_cues: [],
  })

  it('old: rule 2 never applied but stamped; new: applied, as at transcription', async () => {
    const oldDb = createFakeDb(tables())
    const newDb = createFakeDb(tables())
    await legacyBackfillPendingCorrections(oldDb.client, STATION, { apply: true })
    await backfillPendingCorrections(newDb.client, STATION, { apply: true })

    expect(oldDb.tables.transcripts[0].transcript).toBe('Jessie Rich.')
    expect(oldDb.tables.transcript_corrections.every((r) => r.backfilled_at)).toBe(true)

    const { applyCorrections } = await import('./corrections')
    const atTranscription = applyCorrections('Jesse Rich.', [
      { wrong: '\\bJesse\\b', correct: 'Jessie', isRegex: true, caseSensitive: false },
      { wrong: 'Jessie Rich', correct: 'Jessie Ritch', isRegex: false, caseSensitive: false },
    ])
    expect(newDb.tables.transcripts[0].transcript).toBe(atTranscription)
    expect(newDb.tables.transcripts[0].transcript).toBe('Jessie Ritch.')
    expect(newDb.tables.transcripts[0].vtt).toContain('Jessie Ritch.')
  })
})
