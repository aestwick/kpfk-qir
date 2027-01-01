// Is QIR's AI text work running on the backup, or stopped? Pure, so it's
// testable and shared by the API.
//
// Why this exists: with a backup in place, an empty OpenAI account no longer
// breaks anything, which also means nobody would notice it. The signal comes
// from the database (usage rows and waiting episodes), not the worker, because
// the app and the worker are separate processes.

import { OUTAGE_LABELS, type OutageReason } from './ai-errors'

/** How far back a backup call still counts as "now". */
export const AI_STATUS_WINDOW_MS = 24 * 60 * 60_000

export interface AiStatusInputs {
  /** The station's latest chat-model usage rows, newest first. */
  recent: { service: string; created_at: string; metadata: Record<string, unknown> | null }[]
  /** Episodes handed back because every AI service was unavailable. */
  waitingCount: number
  /** The stored error on one of them. */
  waitingError?: string | null
  now?: Date
}

export interface AiStatus {
  /** 'backup': Groq is doing the work. 'stopped': nothing is. */
  state: 'backup' | 'stopped'
  reason: OutageReason | null
  /** Plain words for the reason, e.g. "is out of credits or over its spending limit". */
  reasonText: string | null
  detail: string | null
  waitingCount: number
  /** When the backup last did something (ISO). */
  lastBackupAt: string | null
}

export function detectAiStatus({ recent, waitingCount, waitingError, now = new Date() }: AiStatusInputs): AiStatus | null {
  const latest = recent[0]
  // Any newer OpenAI row means OpenAI is back, so the notice clears by itself.
  const onBackup = !!latest
    && typeof latest.metadata?.backup_reason === 'string'
    && now.getTime() - Date.parse(latest.created_at) < AI_STATUS_WINDOW_MS
  if (waitingCount <= 0 && !onBackup) return null

  const raw = onBackup ? (latest.metadata!.backup_reason as string) : null
  const reason = raw && raw in OUTAGE_LABELS ? (raw as OutageReason) : null
  return {
    state: waitingCount > 0 ? 'stopped' : 'backup',
    reason,
    reasonText: reason ? OUTAGE_LABELS[reason] : null,
    detail: waitingCount > 0
      ? waitingError ?? null
      : typeof latest.metadata!.backup_detail === 'string' ? latest.metadata!.backup_detail : null,
    waitingCount,
    lastBackupAt: onBackup ? latest.created_at : null,
  }
}
