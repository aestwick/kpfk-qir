import { describe, it, expect } from 'vitest'
import { detectAiStatus } from './ai-status'

const now = new Date('2027-01-02T12:00:00Z')
const backup = (at: string) => ({ service: 'groq', created_at: at, metadata: { backup_reason: 'billing', backup_detail: '429 You have no credits remaining.' } })
const main = (at: string) => ({ service: 'openai', created_at: at, metadata: {} })

describe('detectAiStatus', () => {
  it('says nothing when OpenAI did the latest work', () => {
    expect(detectAiStatus({ recent: [main('2027-01-02T11:00:00Z')], waitingCount: 0, now })).toBeNull()
    expect(detectAiStatus({ recent: [], waitingCount: 0, now })).toBeNull()
  })
  it('reports the backup and why', () => {
    expect(detectAiStatus({ recent: [backup('2027-01-02T11:00:00Z')], waitingCount: 0, now })).toMatchObject({
      state: 'backup', reason: 'billing', reasonText: 'is out of credits or over its spending limit', detail: '429 You have no credits remaining.',
    })
  })
  it('clears once OpenAI answers again, or after a day without work', () => {
    expect(detectAiStatus({ recent: [main('2027-01-02T11:30:00Z'), backup('2027-01-02T11:00:00Z')], waitingCount: 0, now })).toBeNull()
    expect(detectAiStatus({ recent: [backup('2027-01-01T11:00:00Z')], waitingCount: 0, now })).toBeNull()
  })
  it('reports waiting episodes even when the last paid call was fine', () => {
    expect(detectAiStatus({ recent: [main('2027-01-02T11:00:00Z')], waitingCount: 3, waitingError: 'AI services unavailable: x', now })).toMatchObject({
      state: 'stopped', waitingCount: 3, detail: 'AI services unavailable: x', reason: null,
    })
  })
})
