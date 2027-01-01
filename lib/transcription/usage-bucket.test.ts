import { describe, it, expect } from 'vitest'
import { usageBucket } from './pricing'

describe('usageBucket', () => {
  it('splits Groq by the job it did', () => {
    expect(usageBucket({ service: 'groq', operation: 'transcribe' })).toBe('transcription')
    expect(usageBucket({ service: 'groq', operation: 'summarize' })).toBe('text')
    expect(usageBucket({ service: 'groq', operation: 'compliance' })).toBe('text')
  })
  it('keeps the other providers where they were', () => {
    expect(usageBucket({ service: 'deepgram', operation: 'transcribe' })).toBe('transcription')
    expect(usageBucket({ service: 'openai', operation: 'embed' })).toBe('text')
    expect(usageBucket({ service: 'unknown', operation: 'summarize' })).toBeNull()
  })
})
