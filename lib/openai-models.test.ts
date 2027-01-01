import { describe, it, expect } from 'vitest'
import { BACKUP_CHAT_MODEL, DEFAULT_CHAT_MODEL, DEFAULT_COMPLIANCE_MODEL, OPENAI_CHAT_MODELS, chatModelCost, resolveChatModel } from './openai-models'

describe('resolveChatModel', () => {
  it('moves stored retired models to the default (KPFK has "gpt-4o-mini" saved)', () => {
    for (const old of ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4.1', 'gpt-4o']) {
      expect(resolveChatModel(old)).toBe('gpt-6-luna')
    }
    expect(resolveChatModel(undefined)).toBe('gpt-6-luna')
  })
  it('keeps a model that is still offered', () => {
    expect(resolveChatModel('gpt-6.1-sol')).toBe('gpt-6.1-sol')
  })
  it('only defaults to models it offers', () => {
    const ids = OPENAI_CHAT_MODELS.map((m) => m.id)
    expect(ids).toContain(DEFAULT_CHAT_MODEL)
    expect(ids).toContain(DEFAULT_COMPLIANCE_MODEL)
  })
})

describe('chatModelCost', () => {
  it('prices the main model and the backup at their own rates', () => {
    expect(chatModelCost('gpt-6-luna', 1_000_000, 1_000_000)).toBeCloseTo(0.6)
    expect(chatModelCost(BACKUP_CHAT_MODEL.id, 1_000_000, 1_000_000)).toBeCloseTo(1.04)
  })
})
