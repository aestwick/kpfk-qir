// Is a failed AI call the provider's problem or this request's? Pure.
//
// The provider's problem (no credits, retired model, outage) means the next
// episode would fail too: use the backup, and don't charge a retry to the
// episode. The request's problem (a 400) would fail anywhere: surface it.

import { isSpendLimitError } from './retry-policy'

export type OutageReason = 'billing' | 'rate_limit' | 'model_unavailable' | 'auth' | 'outage'

interface ApiErrorLike {
  status?: number
  code?: string | null
  type?: string | null
  name?: string
  message?: string
}

/** Why the provider couldn't serve the call, or null when the request itself was at fault. */
export function outageReason(err: unknown): OutageReason | null {
  const e = (err ?? {}) as ApiErrorLike
  if (e.status === 402 || isSpendLimitError(`${e.code ?? ''} ${e.type ?? ''} ${e.message ?? ''}`)) return 'billing'
  if (e.status === 429) return 'rate_limit'
  if (e.status === 401 || e.status === 403) return 'auth'
  if (e.status === 404 || e.code === 'model_not_found') return 'model_unavailable'
  if (e.status === 408 || (e.status !== undefined && e.status >= 500)) return 'outage'
  // The OpenAI SDK's network failures and timeouts carry no status.
  if (e.status === undefined && /^APIConnection/.test((err as object)?.constructor?.name ?? '')) return 'outage'
  return null
}

export const OUTAGE_LABELS: Record<OutageReason, string> = {
  billing: 'is out of credits or over its spending limit',
  rate_limit: 'is turning calls away for sending too many at once',
  model_unavailable: 'no longer offers the model QIR asked for',
  auth: 'rejected the API key',
  outage: 'is down or not answering',
}

/** Every provider is unavailable. Starts with this text wherever it is stored,
 *  which is how the dashboard finds work that is waiting on one. */
export const AI_OUTAGE_PREFIX = 'AI services unavailable'

export class AiOutageError extends Error {
  constructor(detail: string) {
    super(`${AI_OUTAGE_PREFIX}: ${detail}`)
    this.name = 'AiOutageError'
  }
}

/** The model answered, but not usably (cut off, empty, refused, not JSON). */
export class AiAnswerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AiAnswerError'
  }
}
