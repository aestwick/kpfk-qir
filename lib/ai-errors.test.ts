import { describe, it, expect } from 'vitest'
import { outageReason } from './ai-errors'
import { isSpendLimitError } from './retry-policy'

// Verbatim from episode 12448's error_message, 2026-12-31.
const NO_CREDITS = '429 You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.'

describe('isSpendLimitError', () => {
  it('recognises the message an empty OpenAI account gives', () => {
    expect(isSpendLimitError(NO_CREDITS)).toBe(true)
  })
  it('still recognises the older wordings', () => {
    expect(isSpendLimitError('spend_limit_reached')).toBe(true)
    expect(isSpendLimitError('blocked API access because')).toBe(true)
  })
  it('does not mistake an ordinary rate limit or other failure for billing', () => {
    expect(isSpendLimitError('429 Rate limit reached for requests')).toBe(false)
    expect(isSpendLimitError('Failed to save summary: statement timeout')).toBe(false)
    expect(isSpendLimitError(null)).toBe(false)
  })
})

describe('outageReason', () => {
  it('tells the provider\'s problems apart', () => {
    expect(outageReason({ status: 429, message: NO_CREDITS })).toBe('billing')
    expect(outageReason({ status: 429, code: 'project_spend_limit_exceeded', message: 'x' })).toBe('billing')
    expect(outageReason({ status: 429, message: 'Rate limit reached' })).toBe('rate_limit')
    expect(outageReason({ status: 404, code: 'model_not_found', message: 'x' })).toBe('model_unavailable')
    expect(outageReason({ status: 401, message: 'Incorrect API key' })).toBe('auth')
    expect(outageReason({ status: 503, message: 'overloaded' })).toBe('outage')
  })
  it('leaves the request\'s own problems alone', () => {
    expect(outageReason({ status: 400, message: 'Unsupported parameter' })).toBeNull()
    expect(outageReason(new Error('anything else'))).toBeNull()
    expect(outageReason(null)).toBeNull()
  })
})
