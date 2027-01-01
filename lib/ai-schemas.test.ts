import { describe, it, expect } from 'vitest'
import { COMPLIANCE_SCHEMA, CURATION_SCHEMA, SUMMARY_SCHEMA, VERDICT_SCHEMA } from './ai-schemas'
import { parseCurationResponse } from './qir-curation'

// Strict mode rejects the whole request if any object breaks these rules.
function check(node: unknown): void {
  if (!node || typeof node !== 'object') return
  const n = node as Record<string, unknown>
  if (n.type === 'object') {
    expect(n.additionalProperties).toBe(false)
    expect(n.required).toEqual(Object.keys(n.properties as object))
  }
  Object.values(n).forEach(check)
}

describe('strict schemas', () => {
  it.each([SUMMARY_SCHEMA, COMPLIANCE_SCHEMA, CURATION_SCHEMA, VERDICT_SCHEMA])('$name closes every object and requires every field', (s) => {
    check(s.schema)
  })
})

describe('the curation shape', () => {
  it('is read by parseCurationResponse, with null meaning "no rewrite"', () => {
    const p = parseCurationResponse({ entries: [{ id: 5, topic: 't', description: 'd' }, { id: 6, topic: null, description: null }] })
    expect(Array.from(p.ids)).toEqual([5, 6])
    expect(p.rewrites.get(5)).toEqual({ topic: 't', description: 'd' })
    expect(p.rewrites.get(6)).toEqual({ topic: undefined, description: undefined })
  })
})
