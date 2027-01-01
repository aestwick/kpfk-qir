import { NextRequest, NextResponse } from 'next/server'
import { ingestQueue, transcribeQueue, summarizeQueue, complianceQueue } from '@/lib/queue'
import { getIssueCategories, getSetting, isPipelinePaused, isStationPaused, isComplianceBlocking, getExcludedCategories } from '@/lib/settings'
import { getProcessingWindowBounds } from '@/lib/quarters'
import { detectTranscriptionStall } from '@/lib/pipeline-stall'
import { BLOCKING_SEVERITY, CLEARING_REVIEW_STATUS, summarizeBlockedEpisodes, type BlockingFlagRow } from '@/lib/compliance-blocking'
import { isReportableCategory, QIR_CANDIDATE_STATUSES, quarterEpisodeOrFilter } from '@/lib/qir-format'
import { getStationContext, stationErrorResponse, StationContext } from '@/lib/auth'
import { ACTIVE_REVIEW_STATUSES } from '@/lib/compliance-status'
import { fetchAllRows } from '@/lib/fetch-all'
import { TRANSCRIBED_STATUSES } from '@/lib/episode-feed'
import { usageBucket } from '@/lib/transcription/pricing'
import { detectAiStatus } from '@/lib/ai-status'
import { AI_OUTAGE_PREFIX } from '@/lib/ai-errors'
import { CHAT_OPERATIONS } from '@/lib/usage'

export const dynamic = 'force-dynamic'

// Page past PostgREST's 1000-row cap, shaped like a single query result so it
// slots into the Promise.all below. A quarter of KPFK usage is ~9k rows; the
// capped single select under-reported spend by ~60%.
function pagedRows<T>(
  context: string,
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<{ data: T[] }> {
  return fetchAllRows(context, page).then((data) => ({ data }))
}

function getQuarterBounds() {
  const now = new Date()
  const q = Math.floor(now.getMonth() / 3)
  const year = now.getFullYear()
  const quarter = q + 1
  const start = new Date(year, q * 3, 1).toISOString().slice(0, 10)
  const end = new Date(year, q * 3 + 3, 0).toISOString().slice(0, 10)
  return { year, quarter, start, end, label: `Q${quarter} ${year}` }
}

// Queue counts are a peripheral widget backed by Redis. A Redis hiccup must
// never take down the whole dashboard, so a failed count degrades to zeros
// instead of rejecting the route's Promise.all (which had no catch → bare 500).
async function getQueueCounts(queue: typeof ingestQueue) {
  try {
    const counts = await queue.getJobCounts()
    return {
      active: counts.active ?? 0,
      waiting: counts.waiting ?? 0,
      completed: counts.completed ?? 0,
      failed: counts.failed ?? 0,
    }
  } catch (err) {
    console.error('[dashboard] queue counts unavailable:', err instanceof Error ? err.message : err)
    return { active: 0, waiting: 0, completed: 0, failed: 0 }
  }
}

// Read from the database, not the worker: the worker is what's stuck when this
// fires (see lib/pipeline-stall.ts). Mirrors the transcribe candidate query —
// pending, inside the processing window, not an excluded category.
async function getTranscriptionStall(supabase: StationContext['supabase'], stationId: string, paused: boolean) {
  if (paused) return null
  try {
    const { start, end } = getProcessingWindowBounds()
    const [pending, lastUsage, excluded] = await Promise.all([
      supabase
        .from('episode_log')
        .select('category, created_at')
        .eq('station_id', stationId)
        .eq('status', 'pending')
        .or(`priority.is.true,and(air_date.gte.${start},air_date.lte.${end}),and(air_date.is.null,created_at.gte.${start}T00:00:00Z,created_at.lte.${end}T23:59:59Z)`)
        .order('created_at', { ascending: true })
        .limit(1000),
      supabase
        .from('usage_log')
        .select('created_at')
        .eq('station_id', stationId)
        .eq('operation', 'transcribe')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
      getExcludedCategories(stationId),
    ])
    const claimable = (pending.data ?? []).filter(
      (ep) => !excluded.some((exc) => ep.category?.includes(exc)),
    )
    return detectTranscriptionStall({
      paused,
      pendingCount: claimable.length,
      oldestPendingAt: claimable[0]?.created_at ?? null,
      lastTranscribedAt: lastUsage.data?.created_at ?? null,
    })
  } catch (err) {
    console.error('[dashboard] stall check failed:', err instanceof Error ? err.message : err)
    return null
  }
}

// Read from the database for the same reason as above (see lib/ai-status.ts).
async function getAiStatus(supabase: StationContext['supabase'], stationId: string) {
  try {
    const [recent, waiting] = await Promise.all([
      supabase
        .from('usage_log')
        .select('service, created_at, metadata')
        .eq('station_id', stationId)
        .in('operation', [...CHAT_OPERATIONS])
        .order('created_at', { ascending: false })
        .limit(1),
      supabase
        .from('episode_log')
        .select('error_message', { count: 'exact' })
        .eq('station_id', stationId)
        .in('status', ['transcribed', 'summarized'])
        .like('error_message', `${AI_OUTAGE_PREFIX}%`)
        .order('updated_at', { ascending: false })
        .limit(1),
    ])
    return detectAiStatus({ recent: recent.data ?? [], waitingCount: waiting.count ?? 0, waitingError: waiting.data?.[0]?.error_message })
  } catch (err) {
    console.error('[dashboard] AI status check failed:', err instanceof Error ? err.message : err)
    return null
  }
}

export async function GET(request: NextRequest) {
  const result = await getStationContext(request)
  if (result.error) return stationErrorResponse(result.error)
  const { supabase, stationId, isSuperAdmin } = result.context

  try {
    return await buildDashboard(supabase, stationId, isSuperAdmin)
  } catch (err) {
    // Never crash the dashboard with a bare 500 — surface a diagnosable error
    // so the client can show something better than a blank "failed to load".
    console.error('[dashboard] failed to build dashboard:', err)
    return NextResponse.json(
      { error: 'Failed to build dashboard', detail: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    )
  }
}

async function buildDashboard(
  supabase: StationContext['supabase'],
  stationId: string,
  isSuperAdmin: boolean
) {
  const qtr = getQuarterBounds()

  const [
    statusCounts,
    qtrStatusCounts,
    recentEpisodes,
    recentActivity,
    activityUsage,
    usageThisQuarter,
    dailyCosts,
    categoryBreakdown,
    showBreakdown,
    ingestCounts,
    transcribeCounts,
    summarizeCounts,
    complianceCounts,
    processingTimes,
    activeShows,
    complianceFlags,
    qirDrafts,
    monthlyUsage,
    qualityFlagEpisodes,
    lastFiledQir,
    lastCompletedJobs,
    blockingFlagRows,
    complianceBlockingOn,
  ] = await Promise.all([
    // 1. Overall status counts
    Promise.all(
      (['pending', 'transcribed', 'summarized', 'compliance_checked', 'failed', 'unavailable'] as const).map(async (s) => {
        const { count } = await supabase
          .from('episode_log')
          .select('*', { count: 'exact', head: true })
          .eq('station_id', stationId)
          .eq('status', s)
        return [s, count ?? 0] as const
      })
    ),

    // 2. Quarter-specific status counts (include null air_date episodes by created_at)
    Promise.all(
      (['pending', 'transcribed', 'summarized', 'compliance_checked', 'failed', 'unavailable'] as const).map(async (s) => {
        const { count } = await supabase
          .from('episode_log')
          .select('*', { count: 'exact', head: true })
          .eq('station_id', stationId)
          .eq('status', s)
          .or(`and(air_date.gte.${qtr.start},air_date.lte.${qtr.end}),and(air_date.is.null,created_at.gte.${qtr.start}T00:00:00Z,created_at.lte.${qtr.end}T23:59:59Z)`)
        return [s, count ?? 0] as const
      })
    ),

    // 3. Recently updated episodes
    supabase
      .from('episode_log')
      .select('id, show_name, headline, status, updated_at, air_date, issue_category')
      .eq('station_id', stationId)
      .order('updated_at', { ascending: false })
      .limit(15),

    // 4. Recently processed (48h for day grouping)
    supabase
      .from('episode_log')
      .select('id, show_name, status, updated_at, headline, show_key')
      .eq('station_id', stationId)
      .gte('updated_at', new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString())
      .order('updated_at', { ascending: false })
      .limit(50),

    // 4b. Usage log for recent activity (duration/cost per episode)
    supabase
      .from('usage_log')
      .select('episode_id, operation, duration_seconds, estimated_cost')
      .eq('station_id', stationId)
      .gte('created_at', new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()),

    // 5. Usage/cost for this quarter (paged — a quarter is ~9k rows)
    pagedRows('quarter usage', (from, to) => supabase
      .from('usage_log')
      .select('episode_id, service, operation, estimated_cost')
      .eq('station_id', stationId)
      .gte('created_at', qtr.start)
      .lte('created_at', qtr.end + 'T23:59:59')
      .order('id')
      .range(from, to)),

    // 6. Daily costs for last 30 days
    pagedRows('daily usage', (from, to) => supabase
      .from('usage_log')
      .select('created_at, estimated_cost, service, operation')
      .eq('station_id', stationId)
      .gte('created_at', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString())
      .order('id')
      .range(from, to)),

    // 7. Issue category distribution (completed episodes this quarter)
    pagedRows('category breakdown', (from, to) => supabase
      .from('episode_log')
      .select('issue_category')
      .eq('station_id', stationId)
      .in('status', ['summarized', 'compliance_checked'])
      .or(`and(air_date.gte.${qtr.start},air_date.lte.${qtr.end}),and(air_date.is.null,created_at.gte.${qtr.start}T00:00:00Z,created_at.lte.${qtr.end}T23:59:59Z)`)
      .order('id')
      .range(from, to)),

    // 8. Show distribution (this quarter)
    pagedRows('show breakdown', (from, to) => supabase
      .from('episode_log')
      .select('show_name, show_key, status')
      .eq('station_id', stationId)
      .or(`and(air_date.gte.${qtr.start},air_date.lte.${qtr.end}),and(air_date.is.null,created_at.gte.${qtr.start}T00:00:00Z,created_at.lte.${qtr.end}T23:59:59Z)`)
      .order('id')
      .range(from, to)),

    // 9-12. Queue status
    getQueueCounts(ingestQueue),
    getQueueCounts(transcribeQueue),
    getQueueCounts(summarizeQueue),
    getQueueCounts(complianceQueue),

    // 13. Processing times (last 7 days)
    supabase
      .from('usage_log')
      .select('operation, duration_seconds, estimated_cost, created_at')
      .eq('station_id', stationId)
      .gte('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())
      .not('duration_seconds', 'is', null)
      .order('created_at', { ascending: false })
      .limit(200),

    // 14. Active shows (for coverage gaps)
    supabase
      .from('show_keys')
      .select('key, show_name, category, active')
      .eq('station_id', stationId)
      .eq('active', true),

    // 15. Active compliance flags — investigating + violation (scoped to
    // station via episode_log join)
    supabase
      .from('compliance_flags')
      .select('flag_type, severity, episode_log!inner(station_id)')
      .in('review_status', ACTIVE_REVIEW_STATUSES)
      .eq('episode_log.station_id', stationId),

    // 16. QIR drafts for current quarter
    supabase
      .from('qir_drafts')
      .select('id, status, version, curated_entries')
      .eq('station_id', stationId)
      .eq('year', qtr.year)
      .eq('quarter', qtr.quarter)
      .order('version', { ascending: false })
      .limit(1),

    // 17. Current month usage
    pagedRows('month usage', (from, to) => supabase
      .from('usage_log')
      .select('estimated_cost, service, operation')
      .eq('station_id', stationId)
      .gte('created_at', new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString())
      .order('id')
      .range(from, to)),

    // 18. Quality flags: episodes with very short transcripts but long duration
    supabase
      .from('episode_log')
      .select('id, show_name, headline, air_date, duration, status')
      .eq('station_id', stationId)
      .in('status', [...TRANSCRIBED_STATUSES])
      .gt('duration', 1800)
      .or(`and(air_date.gte.${qtr.start},air_date.lte.${qtr.end}),and(air_date.is.null,created_at.gte.${qtr.start}T00:00:00Z,created_at.lte.${qtr.end}T23:59:59Z)`),

    // 19. Last filed (finalized) QIR
    supabase
      .from('qir_drafts')
      .select('id, year, quarter, version, updated_at')
      .eq('station_id', stationId)
      .eq('status', 'final')
      .order('updated_at', { ascending: false })
      .limit(1),

    // 20. Last completed job timestamp per queue type
    supabase
      .from('usage_log')
      .select('operation, created_at')
      .eq('station_id', stationId)
      .in('operation', ['transcribe', 'summarize', 'compliance', 'ingest'])
      .order('created_at', { ascending: false })
      .limit(20),

    // 21. Flags that compliance blocking holds out of THIS quarter's report:
    // critical + not dismissed (unreviewed 'suggested' included) on the
    // quarter's report candidates — the same rule as workers/generate-qir.ts
    // (lib/compliance-blocking.ts). The ACTIVE_REVIEW_STATUSES counts above
    // leave out unreviewed flags, so on their own they can read "no active
    // flags" while episodes are being held out.
    // Paged: hosted PostgREST caps a response at 1000 rows (Q3 2026 alone
    // had 148 such flags; a busy quarter could pass the cap).
    pagedRows('blocking flags', (from, to) => supabase
      .from('compliance_flags')
      .select('id, episode_id, severity, review_status, episode_log!inner(station_id, status, issue_category)')
      .eq('severity', BLOCKING_SEVERITY)
      .neq('review_status', CLEARING_REVIEW_STATUS)
      .eq('episode_log.station_id', stationId)
      .in('episode_log.status', [...QIR_CANDIDATE_STATUSES])
      .or(quarterEpisodeOrFilter(qtr.start, qtr.end), { referencedTable: 'episode_log' })
      .order('id')
      .range(from, to)),

    isComplianceBlocking(),
  ])

  const blockedEpisodes = summarizeBlockedEpisodes(
    ((blockingFlagRows.data ?? []) as unknown as (BlockingFlagRow & { episode_log: { issue_category: string | null } })[])
      .filter((f) => isReportableCategory(f.episode_log.issue_category))
  )
  const complianceBlocking = {
    enabled: complianceBlockingOn,
    heldOut: blockedEpisodes.length,
    blockingFlags: blockedEpisodes.reduce((n, b) => n + b.blocking_flags, 0),
    unreviewed: blockedEpisodes.reduce((n, b) => n + b.unreviewed, 0),
  }

  // Aggregate status counts
  const allCounts = Object.fromEntries(statusCounts)
  const quarterCounts = Object.fromEntries(qtrStatusCounts)

  // Aggregate usage/cost
  const usage = { transcription: 0, openai: 0, total: 0, episodes: new Set<number>(), apiCalls: 0 }
  for (const row of usageThisQuarter.data ?? []) {
    const cost = Number(row.estimated_cost) || 0
    usage.total += cost
    if (usageBucket(row) === 'transcription') usage.transcription += cost
    else if (usageBucket(row) === 'text') usage.openai += cost
    if (row.episode_id) usage.episodes.add(row.episode_id)
    usage.apiCalls++
  }

  // Daily cost aggregation
  const dailyMap = new Map<string, { transcription: number; openai: number }>()
  for (const row of dailyCosts.data ?? []) {
    const day = row.created_at.slice(0, 10)
    const entry = dailyMap.get(day) ?? { transcription: 0, openai: 0 }
    const cost = Number(row.estimated_cost) || 0
    if (usageBucket(row) === 'transcription') entry.transcription += cost
    else if (usageBucket(row) === 'text') entry.openai += cost
    dailyMap.set(day, entry)
  }
  const dailyCostData = Array.from(dailyMap.entries())
    .map(([date, costs]) => ({ date, transcription: costs.transcription, openai: costs.openai, total: costs.transcription + costs.openai }))
    .sort((a, b) => a.date.localeCompare(b.date))

  // Category distribution
  const categories = new Map<string, number>()
  for (const row of categoryBreakdown.data ?? []) {
    const cat = row.issue_category ?? 'Uncategorized'
    categories.set(cat, (categories.get(cat) ?? 0) + 1)
  }
  const categoryData = Array.from(categories.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)

  // Show distribution
  const shows = new Map<string, { total: number; summarized: number }>()
  for (const row of showBreakdown.data ?? []) {
    const name = row.show_name ?? 'Unknown'
    const entry = shows.get(name) ?? { total: 0, summarized: 0 }
    entry.total++
    if (row.status === 'summarized' || row.status === 'compliance_checked') entry.summarized++
    shows.set(name, entry)
  }
  const showData = Array.from(shows.entries())
    .map(([name, data]) => ({ name, ...data }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 15)

  // Activity timeline with duration/cost from usage_log
  const activityUsageMap = new Map<number, { duration_seconds: number | null; cost: number | null; operation: string | null }>()
  for (const row of activityUsage.data ?? []) {
    if (row.episode_id && !activityUsageMap.has(row.episode_id)) {
      activityUsageMap.set(row.episode_id, {
        duration_seconds: row.duration_seconds,
        cost: row.estimated_cost ? Number(row.estimated_cost) : null,
        operation: row.operation,
      })
    }
  }

  const activityData = (recentActivity.data ?? []).map((ep) => {
    const usageInfo = activityUsageMap.get(ep.id)
    return {
      id: ep.id,
      show_name: ep.show_name,
      headline: ep.headline,
      status: ep.status,
      show_key: ep.show_key,
      time: ep.updated_at,
      duration_seconds: usageInfo?.duration_seconds ?? null,
      // Cost/spend is super-admin-only; omit for everyone else.
      cost: isSuperAdmin ? (usageInfo?.cost ?? null) : null,
    }
  })

  // Processing time averages
  const procTimes: Record<string, { total: number; count: number }> = {}
  for (const row of processingTimes.data ?? []) {
    const op = row.operation
    if (!procTimes[op]) procTimes[op] = { total: 0, count: 0 }
    procTimes[op].total += Number(row.duration_seconds) || 0
    procTimes[op].count++
  }
  const avgProcessingTimes = Object.fromEntries(
    Object.entries(procTimes).map(([op, data]) => [op, data.count > 0 ? data.total / data.count : 0])
  )

  // Coverage gaps — exclude the station's non-issue formats (music/etc.) so the
  // gap list stays meaningful. Honor the per-station excluded_categories setting,
  // including an EXPLICIT empty list (= "include every category, Español too") —
  // only a station that has never configured the setting (null) falls back to
  // the standard set. getSetting (not getExcludedCategories) so unset and
  // explicitly-empty stay distinguishable.
  const configuredExclusions = await getSetting<string[]>('excluded_categories', stationId)
  const excludedShowCategories = configuredExclusions ?? ['Music', 'Español']
  const activeShowsList = (activeShows.data ?? []).filter(
    (s) => !excludedShowCategories.some((exc) => s.category?.includes(exc))
  )
  const showsWithEpisodes = new Set(
    (showBreakdown.data ?? [])
      .filter((ep) => ep.status === 'summarized' || ep.status === 'compliance_checked')
      .map((ep) => ep.show_key)
  )
  const coverageGaps = activeShowsList
    .filter((s) => !showsWithEpisodes.has(s.key))
    .map((s) => s.show_name)
    .sort()

  // QIR readiness
  const coveredCategories = new Set(
    (categoryBreakdown.data ?? [])
      .map((r) => r.issue_category)
      .filter(Boolean)
  )
  const allIssueCategories = await getIssueCategories(stationId)

  // Compliance summary
  const complianceFlagCounts: Record<string, { count: number; critical: number }> = {}
  for (const flag of complianceFlags.data ?? []) {
    if (!complianceFlagCounts[flag.flag_type]) {
      complianceFlagCounts[flag.flag_type] = { count: 0, critical: 0 }
    }
    complianceFlagCounts[flag.flag_type].count++
    if (flag.severity === 'critical') complianceFlagCounts[flag.flag_type].critical++
  }

  // QIR status
  const latestDraft = qirDrafts.data?.[0] ?? null
  const qirStatus = latestDraft
    ? { status: latestDraft.status, version: latestDraft.version, entryCount: (latestDraft.curated_entries as unknown[])?.length ?? 0 }
    : null

  // Monthly cost
  let monthTranscription = 0, monthOpenai = 0, monthTotal = 0
  for (const row of monthlyUsage.data ?? []) {
    const cost = Number(row.estimated_cost) || 0
    monthTotal += cost
    if (usageBucket(row) === 'transcription') monthTranscription += cost
    else if (usageBucket(row) === 'text') monthOpenai += cost
  }

  // Quality flags: filter episodes that might have transcript issues
  // We'll check transcript length for candidates with long duration
  const qualityCandidates = qualityFlagEpisodes.data ?? []
  let qualityFlags: Array<{ id: number; show_name: string | null; headline: string | null; air_date: string | null; reason: string }> = []
  if (qualityCandidates.length > 0) {
    const candidateIds = qualityCandidates.map((e) => e.id)
    const { data: transcripts } = await supabase
      .from('transcripts')
      .select('episode_id, transcript, episode_log!inner(station_id)')
      .eq('episode_log.station_id', stationId)
      .in('episode_id', candidateIds)
    const transcriptLengths = new Map<number, number>()
    for (const t of transcripts ?? []) {
      transcriptLengths.set(t.episode_id, (t.transcript ?? '').length)
    }
    qualityFlags = qualityCandidates
      .filter((e) => {
        const len = transcriptLengths.get(e.id) ?? 0
        return len < 500
      })
      .map((e) => ({
        id: e.id,
        show_name: e.show_name,
        headline: e.headline,
        air_date: e.air_date,
        reason: 'Short transcript for long episode',
      }))
  }

  // Last filed QIR
  const lastFiled = lastFiledQir.data?.[0] ?? null

  // Last completed job per queue type
  const lastJobTimestamps: Record<string, string> = {}
  for (const row of lastCompletedJobs.data ?? []) {
    if (!lastJobTimestamps[row.operation]) {
      lastJobTimestamps[row.operation] = row.created_at
    }
  }

  // Time estimates
  const pendingCount = quarterCounts.pending ?? 0
  const transcribedCount = quarterCounts.transcribed ?? 0
  const summarizedCount = quarterCounts.summarized ?? 0
  const avgTranscribe = avgProcessingTimes.transcribe ?? 180
  const avgSummarize = avgProcessingTimes.summarize ?? 15

  const timeEstimates = {
    transcription: pendingCount > 0 ? { count: pendingCount, avgSeconds: avgTranscribe, totalMinutes: Math.ceil((pendingCount * avgTranscribe) / 60) } : null,
    summarization: transcribedCount > 0 ? { count: transcribedCount, avgSeconds: avgSummarize, totalMinutes: Math.ceil((transcribedCount * avgSummarize) / 60) } : null,
    compliance: summarizedCount > 0 ? { count: summarizedCount, totalMinutes: Math.ceil(summarizedCount * 0.5) } : null,
  }

  return NextResponse.json({
    quarter: qtr,
    counts: {
      all: allCounts,
      quarter: quarterCounts,
    },
    queues: {
      ingest: ingestCounts,
      transcribe: transcribeCounts,
      summarize: summarizeCounts,
      compliance: complianceCounts,
    },
    // Cost/spend metrics are super-admin-only — omit the entire block otherwise.
    ...(isSuperAdmin ? {
      cost: {
        quarter: { transcription: usage.transcription, openai: usage.openai, total: usage.total, episodeCount: usage.episodes.size, apiCalls: usage.apiCalls },
        daily: dailyCostData,
        month: { transcription: monthTranscription, openai: monthOpenai, total: monthTotal },
      },
    } : {}),
    categories: categoryData,
    shows: showData,
    recentEpisodes: (recentEpisodes.data ?? []).slice(0, 15),
    activity24h: activityData,
    avgProcessingTimes,
    timeEstimates,
    qirReadiness: {
      coveredCategories: Array.from(coveredCategories),
      totalCategories: allIssueCategories.length,
      missingCategories: allIssueCategories.filter(c => !coveredCategories.has(c)),
    },
    coverageGaps,
    complianceSummary: complianceFlagCounts,
    complianceBlocking,
    qirStatus,
    qualityFlags,
    lastFiledQir: lastFiled,
    lastCompletedJobs: lastJobTimestamps,
    // Effective pause = global kill switch OR this station's own flag; both
    // are reported so the Home page can say which one is on.
    ...(await (async () => {
      const [g, st] = await Promise.all([isPipelinePaused(), isStationPaused(stationId)])
      const [transcriptionStall, aiStatus, inBatch] = await Promise.all([
        getTranscriptionStall(supabase, stationId, g || st),
        getAiStatus(supabase, stationId),
        // Backlog episodes waiting on a Groq half-price batch (workers/transcribe-batch.ts).
        supabase
          .from('transcription_batches')
          .select('episode_ids, submitted_at')
          .eq('station_id', stationId)
          .in('status', ['submitting', 'submitted'])
          .order('submitted_at', { ascending: true })
          .then(({ data }) => {
            const rows = data ?? []
            const count = rows.reduce((n, r) => n + ((r.episode_ids as number[] | null)?.length ?? 0), 0)
            return count ? { count, since: rows[0].submitted_at as string } : null
          }, () => null),
      ])
      return { pipelinePaused: g || st, pipelinePausedGlobal: g, pipelinePausedStation: st, transcriptionStall, aiStatus, transcriptionBatch: inBatch }
    })()),
  })
}
