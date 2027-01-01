import { describe, it, expect } from 'vitest'
import { AI_OUTAGE_RETRY_MS, outageRetryOptions } from './job-chain'

describe('outageRetryOptions', () => {
  it('shares one id per station, stage and window', () => {
    const live = outageRetryOptions('summarize', { stationId: 's1', source: 'chain', chain: true })
    expect(live.delay).toBe(AI_OUTAGE_RETRY_MS)
    expect(outageRetryOptions('summarize', { stationId: 's1' })).toEqual(live)
    const ids = [
      live,
      outageRetryOptions('compliance', { stationId: 's1' }),
      outageRetryOptions('summarize', { stationId: 's2' }),
      outageRetryOptions('summarize', { stationId: 's1', window: { start: '2026-10-01', end: '2026-12-31' } }),
    ].map((o) => o.deduplication.id)
    expect(new Set(ids).size).toBe(4)
  })
})
