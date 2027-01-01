import { describe, expect, it } from 'vitest'
import { applyRulings, buildClipSections, locate, parseKey, scoreModel, scoreWordList } from '../scripts/lib/compliance-score.mjs'

// An invented section. Marks are found by text here so the numbers can't drift.
const TEXT = 'Good morning. That was bullshit and you know it. Well damn, what a day. '
  + 'Say f*** the rules. Our pledge line is open, call now. Jerk chicken is a bastard to cook. '
  + 'That was bullshit and you know it. Later he said bullshit again.'

const mark = (type: string, verdict: string, group: string, quote: string, word = '') => {
  const at = TEXT.indexOf(quote)
  const wordAt = word ? ` ${at + quote.indexOf(word)} ${word.length}` : ''
  return `${type} ${verdict} ${group} ${at} ${quote.length}${wordAt}`
}
const KEY = [
  `# 1 0 ${TEXT.length} abcd1234 English`,
  mark('P', 'f', 'word', 'That was bullshit and you know it', 'bullshit'),
  mark('P', 'f', 'starred', 'Say f*** the rules', 'f***'),
  mark('P', 'o', 'mild', 'Well damn, what a day', 'damn'),
  mark('A', 'o', 'pledge', 'Our pledge line is open'),
  mark('P', 'a', 'midword', 'is a bastard to cook', 'bastard'),
].join('\n')

const section = () => ({ ...parseKey(KEY)[0], id: 'kpfk:1', set: 'KPFK', text: TEXT })
const flag = (type: string, excerpt: string, term: string | null = null, run = 0) => ({ type, excerpt, term, run })

function score(flags: ReturnType<typeof flag>[], { runs = 1, failed = [] as string[], s = section() } = {}) {
  const words = ['bullshit']
  const list = scoreWordList([s], words)
  const result = { flags: flags.map((f) => ({ ...f, s })), failed: new Set(failed) }
  return scoreModel(result, [s], runs, words, list)
}
const all = () => true

describe('reading the key', () => {
  it('refuses a damaged line instead of skipping it', () => {
    expect(() => parseKey('# 1 0 10 abcd1234 English\nP f word twelve 4')).toThrow(/can't read/)
    expect(() => parseKey('P f word 1 4')).toThrow(/can't read/)
  })

  it('settles an open question by group, and refuses an unknown group', () => {
    const key = parseKey(KEY)
    applyRulings(key, 'midword=flag')
    expect(key[0].items.at(-1)!.verdict).toBe('flag')
    expect(() => applyRulings(key, 'nosuch=ok')).toThrow(/nosuch/)
  })
})

describe('finding a quote', () => {
  it('copes with case, curly quotes, line breaks and trimmed ends', () => {
    expect(locate('He said don\u2019t\nyou dare', '"DON\'T you dare..."')).toEqual([[8, 22]])
  })

  it('falls back to a run of four words, and no fewer', () => {
    expect(locate('one two three four five', 'zero one two three four')).toEqual([[0, 18]])
    expect(locate('one two three four five', 'one two three nine')).toEqual([])
  })
})

describe('marking a model', () => {
  it('counts catches, with and without the word list', () => {
    const x = score([flag('profanity', 'Say f*** the rules', 'f***')])
    expect(x.rate(all)).toEqual({ hit: 1, total: 2 })
    expect(x.rate(all, true)).toEqual({ hit: 2, total: 2 })
  })

  it('treats a repeat of the same line as the same problem', () => {
    const x = score([flag('profanity', 'bullshit and you know it. Later he said', 'bullshit')])
    expect(x.rate(all).hit).toBe(1)
  })

  it('does not credit a bare word to every place it appears', () => {
    const s = { ...section(), text: 'one bad line. two bad lines.', items: parseKey('# 1 0 9 a English\nP f word 0 12 4 3\nP f word 14 13 18 3')[0].items }
    expect(score([flag('profanity', 'bad', 'bad')], { s }).rate(all).hit).toBe(1)
    expect(score([flag('profanity', 'bad', 'bad'), flag('profanity', 'bad', 'bad')], { s }).rate(all).hit).toBe(2)
  })

  it('tells false alarms from open questions, real repeats and unmarked lines', () => {
    const x = score([
      flag('profanity', 'Well damn, what a day', 'damn'),
      flag('payola_plugola', 'Our pledge line is open, call now'),
      flag('profanity', 'is a bastard to cook', 'bastard'),
      flag('profanity', 'Later he said bullshit again', 'bullshit'),
      flag('indecency', 'Good morning'),
    ])
    expect(x.alarms).toHaveLength(2)
    expect(x.pending.size).toBe(1)
    expect(x.repeats).toBe(1)
    expect(x.unmarked).toHaveLength(1)
    expect(x.rate(all).hit).toBe(0)
  })

  it('wants the right reason, not just the right line', () => {
    const x = score([flag('sponsor_id', 'Say f*** the rules')])
    expect(x.rate(all).hit).toBe(0)
    expect(x.otherReason).toBe(1)
  })

  it('leaves out a section the model never answered', () => {
    const x = score([flag('profanity', 'Say f*** the rules', 'f***', 1)], { runs: 2, failed: ['kpfk:1#0'] })
    expect(x.rate(all)).toEqual({ hit: 1, total: 2 })
  })
})

describe('public clips', () => {
  it('packs clips one a line, in order, and stops if one is missing', () => {
    const tsv = 'id\tlang\tp\turl\ttext\r\nabcdefabcdef1234_10_20\teng\tx\tu\tWell ""hello""  there\r\n0123456789ffff_5_9\teng\tx\tu\tGoodbye now\r\n'
    const picked = { sections: [{ lang: 'English', clips: '0123456789_5_9:n abcdefabcd_10_20:f' }] }
    const [s] = buildClipSections(picked, tsv)
    expect(s.text).toBe('Goodbye now\nWell hello there\n')
    expect(s.items.map((i) => s.text.slice(...(i.at as [number, number])))).toEqual(['Goodbye now', 'Well hello there'])
    expect(s.items.map((i) => i.verdict)).toEqual(['ok', 'flag'])
    expect(() => buildClipSections({ sections: [{ lang: 'English', clips: 'ffffffffff_1_2:n' }] }, tsv)).toThrow(/missing/)
  })
})
