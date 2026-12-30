import { NextRequest, NextResponse } from 'next/server'
import { getStationContext, stationErrorResponse } from '@/lib/auth'
import { fetchAllRows } from '@/lib/fetch-all'
import { getQuarterDateRange, isReportableCategory, QIR_CANDIDATE_STATUSES, quarterEpisodeOrFilter } from '@/lib/qir-format'
import { resolveGroupDisplayName, resolveShowGroup } from '@/lib/shows'

export const dynamic = 'force-dynamic'

/**
 * GET /api/qir/shows?year=2026&quarter=1
 * Returns shows that have summarized episodes in the given quarter,
 * with episode counts per show. Counts cover what can enter the report, so
 * episodes labelled SKIP are left out and reported separately as `skipped`.
 */
export async function GET(request: NextRequest) {
  try {
    const result = await getStationContext(request)
    if (result.error) return stationErrorResponse(result.error)
    const { supabase, stationId } = result.context

    const { searchParams } = new URL(request.url)
    const year = parseInt(searchParams.get('year') ?? '')
    const quarter = parseInt(searchParams.get('quarter') ?? '')

    if (!year || !quarter || quarter < 1 || quarter > 4) {
      return NextResponse.json({ error: 'Valid year and quarter (1-4) required' }, { status: 400 })
    }

    const { start, end } = getQuarterDateRange(year, quarter)

    // Paged: a full quarter runs ~2000 episodes and PostgREST caps a response at
    // 1000, which undercounted shows here and, when some shows were deselected,
    // dropped any show or feed missing from the first 1000 out of the report.
    const completed = await fetchAllRows<{ show_key: string | null; show_name: string | null; issue_category: string | null }>(
      'quarter episodes',
      (from, to) => supabase
        .from('episode_log')
        .select('show_key, show_name, issue_category')
        .eq('station_id', stationId)
        .in('status', [...QIR_CANDIDATE_STATUSES])
        .or(quarterEpisodeOrFilter(start, end))
        .order('id', { ascending: true })
        .range(from, to)
    )
    const episodes = completed.filter((e) => isReportableCategory(e.issue_category))

    // Look up this station's shows so we can resolve each episode's feed to its
    // logical-show identity (show_group) and display name. Grouping is by the
    // explicit group, never the name — names can differ across sibling feeds.
    // The station's strip prefixes tidy auto-derived names (e.g. drop "KPFK -").
    const [{ data: showKeyRows }, { data: station }] = await Promise.all([
      supabase
        .from('show_keys')
        .select('key, show_name, feed_name, display_name, show_group')
        .eq('station_id', stationId),
      supabase
        .from('stations')
        .select('show_name_strip_prefixes')
        .eq('id', stationId)
        .maybeSingle(),
    ])
    const stripPrefixes = station?.show_name_strip_prefixes ?? null

    const keyMap = new Map((showKeyRows ?? []).map((r) => [r.key, r]))

    // Aggregate by logical show (group). A single show can air on more than one
    // feed, each with its own show_key, so we collapse sibling feeds under their
    // shared group and combine counts. `show_keys` carries every underlying feed
    // so generation can filter on them.
    const showMap = new Map<
      string,
      { group: string; show_keys: string[]; episode_count: number; categories: Record<string, number> }
    >()
    for (const ep of episodes) {
      if (!ep.show_key) continue
      const row = keyMap.get(ep.show_key)
      const group = resolveShowGroup({ key: ep.show_key, show_group: row?.show_group ?? null })
      const category = ep.issue_category || 'Uncategorized'
      const existing = showMap.get(group)
      if (existing) {
        existing.episode_count++
        existing.categories[category] = (existing.categories[category] ?? 0) + 1
        if (!existing.show_keys.includes(ep.show_key)) {
          existing.show_keys.push(ep.show_key)
        }
      } else {
        showMap.set(group, { group, show_keys: [ep.show_key], episode_count: 1, categories: { [category]: 1 } })
      }
    }

    // Resolve one canonical display name per group from its feeds (an override on
    // any feed wins for the whole logical show). Fall back to the key when a feed
    // has no show_keys row (e.g. legacy episodes).
    const shows = Array.from(showMap.values())
      .map((s) => {
        const feeds = s.show_keys.map((k) => keyMap.get(k)).filter(Boolean) as NonNullable<
          ReturnType<typeof keyMap.get>
        >[]
        const show_name = feeds.length
          ? resolveGroupDisplayName(feeds, stripPrefixes)
          : s.show_keys[0]
        return { group: s.group, show_name, show_keys: s.show_keys, episode_count: s.episode_count, categories: s.categories }
      })
      .sort((a, b) => a.show_name.localeCompare(b.show_name))

    return NextResponse.json({ shows, skipped: completed.length - episodes.length })
  } catch (err) {
    console.error('GET /api/qir/shows failed:', err)
    return NextResponse.json({ error: 'Failed to fetch shows' }, { status: 500 })
  }
}
