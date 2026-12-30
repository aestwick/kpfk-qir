import { Job } from 'bullmq'
import OpenAI from 'openai'
import { supabaseAdmin } from '../lib/supabase'
import { logCurationUsage } from '../lib/usage'
import { getSetting, getCurationPrompt, getCurationModel, isComplianceBlocking } from '../lib/settings'
import { getStation } from '../lib/stations'
import { resolveGroupDisplayName, showGroupKey } from '../lib/shows'
import {
  episodeToQirEntry,
  formatFullReport,
  formatCuratedReport,
  getQuarterDateRange,
  isReportableCategory,
  QIR_CANDIDATE_STATUSES,
  quarterEpisodeOrFilter,
  spreadCandidates,
  summarizeDateSpread,
  type QirEntry,
} from '../lib/qir-format'
import type { EpisodeLog } from '../lib/types'
import { logAuditEvent, AUDIT_ACTIONS } from '../lib/audit'
import { fetchBlockingFlags } from '../lib/compliance-blocking'
import { parseCurationResponse, selectionUserMessage, selectedIdsFor, rewriteUserMessage, rewriteFor, applyCuration, mapLimit, type CurationRewrite } from '../lib/qir-curation'

export interface GenerateQirOptions {
  year: number
  quarter: number
  /** Station this draft belongs to — scopes episodes and the stored draft. */
  stationId: string
  /** If provided, only include episodes from these show_keys */
  includedShows?: string[]
  /** Custom guidance text appended to the AI curation prompt */
  guidance?: string
}

export async function processGenerateQir(job: Job) {
  const { year, quarter, stationId, includedShows, guidance } = job.data as GenerateQirOptions
  if (!stationId) throw new Error('stationId is required to generate a QIR draft')
  const station = await getStation(stationId)
  if (!station) throw new Error(`[generate-qir] station ${stationId} not found`)
  console.log(`[generate-qir] starting Q${quarter} ${year} for ${station.slug}...`)
  if (includedShows?.length) console.log(`[generate-qir] filtering to ${includedShows.length} shows`)
  if (guidance) console.log(`[generate-qir] custom guidance provided`)

  const openaiKey = process.env.OPENAI_API_KEY
  if (!openaiKey) throw new Error('OPENAI_API_KEY not set')

  const openai = new OpenAI({ apiKey: openaiKey })
  const { start, end } = getQuarterDateRange(year, quarter)

  const curationSystemPrompt = await getCurationPrompt(stationId)
  const curationModel = await getCurationModel(stationId)
  const maxPerCategory =
    (await getSetting<number>('max_entries_per_category', stationId)) ?? 12
  const issueCategories =
    (await getSetting<string[]>('issue_categories', stationId)) ?? [
      'Civil Rights / Social Justice',
      'Immigration',
      'Economy / Labor',
      'Environment / Climate',
      'Government / Politics',
      'Health',
      'International Affairs / War & Peace',
      'Arts & Culture',
    ]

  // Get all completed episodes in this quarter (summarized or compliance_checked),
  // including those with null air_date created during this quarter. Paged:
  // PostgREST caps a response at 1000 rows, and a full quarter runs ~2000 — a
  // single select silently returned only the first ~7 weeks (KPFK Q3 2026's
  // draft never saw September).
  const PAGE = 1000
  const completed: EpisodeLog[] = []
  for (let from = 0; ; from += PAGE) {
    const { data: page, error } = await supabaseAdmin
      .from('episode_log')
      .select('*')
      .eq('station_id', stationId)
      .in('status', [...QIR_CANDIDATE_STATUSES])
      .or(quarterEpisodeOrFilter(start, end))
      .order('air_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`Failed to fetch episodes: ${error.message}`)
    completed.push(...((page ?? []) as EpisodeLog[]))
    if (!page || page.length < PAGE) break
  }
  console.log(`[generate-qir] ${completed.length} completed episodes in Q${quarter} ${year}`)

  if (!completed.length) {
    console.log('[generate-qir] no completed episodes for this quarter')
    return { drafted: false, reason: 'no episodes' }
  }

  // SKIP = "no community issue". Drop these before grouping: selection runs one
  // call per category, so SKIP would otherwise be curated as a category itself.
  const episodes = completed.filter((e) => isReportableCategory(e.issue_category))
  if (episodes.length < completed.length) {
    console.log(`[generate-qir] left out ${completed.length - episodes.length} episode(s) labelled SKIP`)
  }
  if (!episodes.length) {
    return { drafted: false, reason: 'all episodes skipped' }
  }

  // Compliance blocking gate (centralized, FCC safety). When on, hold back any
  // episode that has an unresolved CRITICAL flag — only a 'dismissed' (cleared)
  // critical flag lets it into the report. Warnings never block.
  let blockedCount = 0
  let gatedEpisodes = episodes
  if (await isComplianceBlocking()) {
    // Same query the report page uses to show what's held out (lib/compliance-blocking.ts).
    const criticalFlags = await fetchBlockingFlags(supabaseAdmin, episodes.map((e) => e.id))
    const blocked = new Set<number>(criticalFlags.map((f) => f.episode_id))
    if (blocked.size) {
      blockedCount = blocked.size
      gatedEpisodes = episodes.filter((e) => !blocked.has(e.id))
      console.log(`[generate-qir] blocking on — held back ${blockedCount} episode(s) with unresolved critical flags`)
    }
  }
  if (!gatedEpisodes.length) {
    console.log('[generate-qir] all candidate episodes blocked by unresolved critical flags')
    return { drafted: false, reason: 'all episodes blocked by compliance', blocked: blockedCount }
  }

  // Filter by included shows if specified
  const filteredEpisodes = includedShows?.length
    ? gatedEpisodes.filter(ep => includedShows.includes(ep.show_key))
    : gatedEpisodes

  if (!filteredEpisodes.length) {
    console.log('[generate-qir] no episodes match show filter')
    return { drafted: false, reason: 'no episodes match filter' }
  }

  // Resolve a single display name per logical show (group) so sibling feeds —
  // which can carry different name spellings — appear under one consistent name
  // in the report (the episode's show_name is a possibly-stale ingest snapshot).
  // Display-only; grouping/merging happens via the explicit show_group.
  const { data: showKeyRows } = await supabaseAdmin
    .from('show_keys')
    .select('key, show_name, feed_name, display_name, show_group')
    .eq('station_id', stationId)
  // Case-insensitive merge key so feeds whose group labels differ only by
  // capitalization still resolve to one logical show (showGroupKey).
  const feedsByGroup = new Map<string, typeof showKeyRows>()
  for (const r of showKeyRows ?? []) {
    const group = showGroupKey(r)
    const list = feedsByGroup.get(group) ?? []
    list.push(r)
    feedsByGroup.set(group, list)
  }
  const stripPrefixes = station.show_name_strip_prefixes ?? null
  const displayNameByKey = new Map<string, string>()
  for (const r of showKeyRows ?? []) {
    const group = showGroupKey(r)
    displayNameByKey.set(r.key, resolveGroupDisplayName(feedsByGroup.get(group) ?? [r], stripPrefixes))
  }

  // Convert to QIR entries, overriding the snapshot name with the resolved one.
  const allEntries = filteredEpisodes.map((ep) => {
    const entry = episodeToQirEntry(ep)
    const resolved = ep.show_key ? displayNameByKey.get(ep.show_key) : undefined
    return resolved ? { ...entry, show_name: resolved } : entry
  })

  // Group by category
  const grouped: Record<string, QirEntry[]> = {}
  for (const entry of allEntries) {
    const cat = entry.issue_category || 'Uncategorized'
    if (!grouped[cat]) grouped[cat] = []
    grouped[cat].push(entry)
  }

  // Build the full report text
  const fullText = formatFullReport(allEntries, year, quarter, station.name)

  // Build prompt for AI curation. A full quarter is far too many episodes to
  // send whole, and the model favours whatever comes first — so each category
  // gets a capped, week-spread candidate list (substantive episodes first
  // within each week), interleaved across the quarter.
  const candidateCap = Math.max(60, maxPerCategory * 5)
  const isoDateById = new Map(filteredEpisodes.map((ep) => [ep.id, ep.air_date]))
  const candidateScore = (e: QirEntry) =>
    (e.guest && e.guest.trim() && e.guest.toLowerCase() !== 'none' ? 2 : 0) +
    (e.summary && e.summary.length > 100 ? 1 : 0) +
    (e.headline ? 1 : 0)
  const quarterMonths = [0, 1, 2].map((i) =>
    new Date(Date.UTC(year, (quarter - 1) * 3 + i, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
  )

  // Pass 1: WHICH episodes — one call per category (lib/qir-curation.ts
  // selectionUserMessage: a single all-category call skipped whole categories).
  // Snippets are for CHOOSING only; nothing written in this pass is filed.
  const selectUsage = { input: 0, output: 0 }
  let promptRewrites = false
  const categoryPicks = await mapLimit(Object.entries(grouped), 4, async ([category, allInCategory]) => {
    const candidates = spreadCandidates(
      allInCategory,
      candidateCap,
      (e) => isoDateById.get(e.episode_id) ?? e.air_date,
      candidateScore
    )
    const res = await openai.chat.completions.create({
      model: curationModel,
      messages: [
        { role: 'system', content: curationSystemPrompt },
        { role: 'user', content: selectionUserMessage({ category, candidates, maxPerCategory, quarterMonths, guidance }) },
      ],
      temperature: 0.3,
      response_format: { type: 'json_object' },
    })
    selectUsage.input += res.usage?.prompt_tokens ?? 0
    selectUsage.output += res.usage?.completion_tokens ?? 0
    const content = res.choices[0]?.message?.content
    if (!content) throw new Error(`Empty curation response from OpenAI for "${category}"`)
    let parsed
    try {
      parsed = parseCurationResponse(JSON.parse(content))
    } catch {
      throw new Error(`Invalid curation JSON from OpenAI for "${category}": ${content.slice(0, 200)}`)
    }
    if (parsed.rewrites.size > 0) promptRewrites = true
    const ids = selectedIdsFor(parsed, candidates, maxPerCategory)
    if (ids.length === 0) console.warn(`[generate-qir] "${category}": no entries selected from ${candidates.length} candidates`)
    return ids
  })
  const curatedIds = new Set(categoryPicks.flat())

  // Fail loudly rather than store a useless 0-entry draft (the old silent failure).
  if (curatedIds.size === 0) {
    throw new Error('OpenAI curation selected no valid episode IDs in any category')
  }

  // Pass 2: rewrite each selected entry ON ITS OWN from its FULL summary,
  // under the same curation prompt (its rewrite rules). One episode per call,
  // so a description can't land on the wrong episode. An entry whose call fails
  // or comes back empty keeps its full stored summary, never pass 1's text.
  const selectedEntries = allEntries.filter((e) => curatedIds.has(e.episode_id))
  const rewriteById = new Map<number, CurationRewrite>()
  let rewriteFallbacks = 0
  const rewriteUsage = { input: 0, output: 0 }
  // A selection-only prompt (bare ids, e.g. the built-in default) asks for no
  // rewrite, so there's nothing to redo — entries keep their stored summary.
  await mapLimit(promptRewrites ? selectedEntries : [], 8, async (entry) => {
    try {
      const res = await openai.chat.completions.create({
        model: curationModel,
        messages: [
          { role: 'system', content: curationSystemPrompt },
          { role: 'user', content: rewriteUserMessage(entry) },
        ],
        temperature: 0.3,
        response_format: { type: 'json_object' },
      })
      rewriteUsage.input += res.usage?.prompt_tokens ?? 0
      rewriteUsage.output += res.usage?.completion_tokens ?? 0
      const rw = rewriteFor(entry, parseCurationResponse(JSON.parse(res.choices[0]?.message?.content ?? '{}')))
      if (rw) rewriteById.set(entry.episode_id, rw)
      else rewriteFallbacks++
    } catch (err) {
      console.warn(`[generate-qir] rewrite failed for episode ${entry.episode_id} — using its stored summary:`, err instanceof Error ? err.message : err)
      rewriteFallbacks++
    }
  })
  if (promptRewrites && rewriteFallbacks) console.warn(`[generate-qir] ${rewriteFallbacks} entr${rewriteFallbacks === 1 ? 'y' : 'ies'} kept the stored summary (no rewrite)`)

  const curatedEntries = selectedEntries.map((e) =>
    applyCuration(e, rewriteById.get(e.episode_id))
  )
  const spread = summarizeDateSpread(curatedEntries.map((e) => isoDateById.get(e.episode_id) ?? e.air_date))
  if (spread) console.log(`[generate-qir] curated ${curatedEntries.length} entries spanning ${spread.spanDays} days across ${spread.months} month(s)`)
  const curatedText = formatCuratedReport(curatedEntries, year, quarter, station.name)

  // Get the next version number for this quarter
  const { data: existingDrafts } = await supabaseAdmin
    .from('qir_drafts')
    .select('version')
    .eq('station_id', stationId)
    .eq('year', year)
    .eq('quarter', quarter)
    .order('version', { ascending: false })
    .limit(1)

  const nextVersion = (existingDrafts?.[0]?.version ?? 0) + 1

  // Store the draft. station_id is NOT NULL and has no default — every reader
  // scopes by it (and RLS depends on it), so the draft is tenant-owned. Omitting
  // it fails the insert with a not-null violation after all curation work is done.
  const { data: draft, error: insertErr } = await supabaseAdmin
    .from('qir_drafts')
    .insert({
      station_id: stationId,
      year,
      quarter,
      status: 'draft',
      curated_entries: curatedEntries.map((e) => ({
        episode_id: e.episode_id,
        show_name: e.show_name,
        host: e.host,
        air_date: e.air_date,
        start_time: e.start_time,
        duration: e.duration,
        headline: e.headline,
        guest: e.guest,
        summary: e.summary,
        issue_category: e.issue_category,
      })),
      settings_snapshot: {
        max_entries_per_category: maxPerCategory,
        issue_categories: issueCategories,
        included_shows: includedShows ?? null,
        guidance: guidance ?? null,
      },
      full_text: fullText,
      curated_text: curatedText,
      version: nextVersion,
    })
    .select()
    .single()

  if (insertErr) throw new Error(`Failed to store draft: ${insertErr.message}`)

  // Log usage
  if (selectUsage.input || selectUsage.output) {
    await logCurationUsage(stationId, selectUsage.input, selectUsage.output, curationModel, {
      year,
      quarter,
      draft_id: draft?.id,
      episodes_considered: allEntries.length,
      episodes_curated: curatedEntries.length,
      categories_considered: categoryPicks.length,
      categories_with_entries: categoryPicks.filter((ids) => ids.length > 0).length,
      pass: 'select',
    })
  }
  if (rewriteUsage.input || rewriteUsage.output) {
    await logCurationUsage(stationId, rewriteUsage.input, rewriteUsage.output, curationModel, {
      year,
      quarter,
      draft_id: draft?.id,
      pass: 'rewrite',
      entries_rewritten: rewriteById.size,
      rewrite_fallbacks: rewriteFallbacks,
    })
  }

  console.log(
    `[generate-qir] Q${quarter} ${year} draft v${nextVersion} created — ${curatedEntries.length} curated from ${allEntries.length} total`
  )

  void logAuditEvent({
    action: AUDIT_ACTIONS.QIR_GENERATE_COMPLETE,
    operation: 'insert',
    stationId,
    resourceType: 'qir_draft',
    resourceId: draft?.id,
    metadata: {
      year,
      quarter,
      version: nextVersion,
      totalEpisodes: allEntries.length,
      curatedEpisodes: curatedEntries.length,
    },
  })

  return {
    drafted: true,
    draft_id: draft?.id,
    version: nextVersion,
    total_episodes: allEntries.length,
    curated_episodes: curatedEntries.length,
    blocked_episodes: blockedCount,
  }
}
