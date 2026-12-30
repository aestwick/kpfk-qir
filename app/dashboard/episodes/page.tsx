'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { isIsoDate, formatAirDate, formatAirTime, broadcastDayHref } from '@/lib/broadcast-format'
import { authedFetch } from '@/lib/api-client'
import { useSearchParams, useRouter, usePathname } from 'next/navigation'
import { SkeletonTableRows } from '@/app/components/skeleton'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { getQuarterOptions, getCurrentQuarter } from '@/lib/quarters'
import { episodeHref, locationFrom } from '@/lib/nav'

interface Episode {
  id: number
  show_key: string
  show_name: string | null
  category: string | null
  status: string
  air_date: string | null
  air_start: string | null
  start_time: string | null
  host: string | null
  guest: string | null
  duration: number | null
  headline: string | null
  issue_category: string | null
  created_at: string
}

const statusColors: Record<string, string> = {
  pending: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300',
  transcribing: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/30 dark:text-indigo-300',
  batch_queued: 'bg-sky-100 text-sky-800 dark:bg-sky-900/30 dark:text-sky-300',
  transcribed: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
  summarizing: 'bg-violet-100 text-violet-800 dark:bg-violet-900/30 dark:text-violet-300',
  summarized: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300',
  compliance_checked: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300',
  failed: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
  transcript_missing: 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-300',
  unavailable: 'bg-gray-100 text-gray-600 dark:bg-warm-700 dark:text-warm-400',
  dead: 'bg-gray-100 text-gray-600 dark:bg-warm-700 dark:text-warm-400',
}

export default function EpisodesPage() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()

  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [issueCategories, setIssueCategories] = useState<string[]>([])
  const [programCategories, setProgramCategories] = useState<{ category: string; n: number }[]>([])

  // Inline category editing state
  const [editingCategoryId, setEditingCategoryId] = useState<number | null>(null)
  const [savingCategoryId, setSavingCategoryId] = useState<number | null>(null)
  const [savedCategoryId, setSavedCategoryId] = useState<number | null>(null)

  // Confirm dialog state
  const [confirmOpen, setConfirmOpen] = useState(false)


  // Read initial state from URL params
  const statusFilter = searchParams.get('status') ?? ''
  // The quarter filter defaults to the current quarter. An absent param means
  // "use the default"; the explicit `all` sentinel means "no quarter filter"
  // (so it survives updateParams stripping empty values).
  const quarterFilter = searchParams.get('quarter') ?? `${getCurrentQuarter().year}-Q${getCurrentQuarter().quarter}`
  const quarterApiValue = quarterFilter === 'all' ? '' : quarterFilter
  const showFilterParam = searchParams.get('show') ?? ''
  const categoryFilterParam = searchParams.get('category') ?? ''
  const programCategoryFilter = searchParams.get('program_category') ?? ''
  // One air date (station-local) and free text over show/host/guest/headline.
  const dayFilter = isIsoDate(searchParams.get('day')) ? searchParams.get('day')! : ''
  const textFilterParam = searchParams.get('q') ?? ''
  const sort = searchParams.get('sort') ?? 'created_at'
  const order = searchParams.get('order') ?? 'desc'
  const page = parseInt(searchParams.get('page') ?? '1', 10) || 1
  const limit = 50

  // Remember this filtered view so episode detail can link back to it exactly.
  const from = locationFrom(pathname, searchParams.toString())

  // Local state for text inputs (decoupled from URL for responsive typing)
  const [showFilterLocal, setShowFilterLocal] = useState(showFilterParam)

  // Sync local state when URL params change externally (e.g. browser back/forward)
  useEffect(() => { setShowFilterLocal(showFilterParam) }, [showFilterParam])

  // Use URL param values for API calls (these are the "committed" filter values)
  const showFilter = showFilterParam
  const categoryFilter = categoryFilterParam

  const updateParamsRef = useRef(searchParams)
  updateParamsRef.current = searchParams

  const updateParams = useCallback((updates: Record<string, string>) => {
    const params = new URLSearchParams(updateParamsRef.current.toString())
    for (const [key, value] of Object.entries(updates)) {
      if (value) {
        params.set(key, value)
      } else {
        params.delete(key)
      }
    }
    router.replace(`${pathname}?${params.toString()}`, { scroll: false })
  }, [router, pathname])

  function setStatusFilter(v: string) { updateParams({ status: v, page: '' }) }
  function setQuarterFilter(v: string) { updateParams({ quarter: v, page: '' }) }
  function setCategoryFilterValue(v: string) { updateParams({ category: v, page: '' }) }
  function setProgramCategoryFilter(v: string) { updateParams({ program_category: v, page: '' }) }
  function setPage(p: number) { updateParams({ page: p <= 1 ? '' : String(p) }) }
  // Picking a day sorts the list in air order (a broadcast log) by default.
  function setDayFilter(v: string) {
    updateParams(v ? { day: v, sort: 'air_date', order: 'asc', page: '' } : { day: '', page: '' })
  }

  const [textFilterLocal, setTextFilterLocal] = useState(textFilterParam)
  useEffect(() => setTextFilterLocal(textFilterParam), [textFilterParam])
  const textDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  function setTextFilter(v: string) {
    setTextFilterLocal(v)
    clearTimeout(textDebounceRef.current)
    textDebounceRef.current = setTimeout(() => updateParams({ q: v.trim(), page: '' }), 350)
  }

  // Debounce text filter updates to URL
  const showDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  function setShowFilter(v: string) {
    setShowFilterLocal(v)
    clearTimeout(showDebounceRef.current)
    showDebounceRef.current = setTimeout(() => {
      updateParams({ show: v, page: '' })
    }, 350)
  }

  // Fetch issue categories from settings
  useEffect(() => {
    async function fetchCategories() {
      try {
        const res = await authedFetch('/api/settings')
        if (res.ok) {
          const data = await res.json()
          const cats = data.settings?.issue_categories
          if (Array.isArray(cats)) {
            setIssueCategories(cats)
          } else {
            // Fallback defaults
            setIssueCategories([
              'Civil Rights / Social Justice',
              'Immigration',
              'Economy / Labor',
              'Environment / Climate',
              'Government / Politics',
              'Health',
              'International Affairs / War & Peace',
              'Arts & Culture',
            ])
          }
        }
      } catch {
        // Use fallback
      }
    }
    fetchCategories()
  }, [])

  // Fetch the station's program categories (genre) for the filter dropdown.
  useEffect(() => {
    async function fetchProgramCategories() {
      try {
        const res = await authedFetch('/api/episodes/categories')
        if (res.ok) {
          const data = await res.json()
          if (Array.isArray(data.categories)) setProgramCategories(data.categories)
        }
      } catch {
        // Non-fatal — the dropdown just shows no options.
      }
    }
    fetchProgramCategories()
  }, [])

  // One place that turns the URL filters into API params (list + CSV export).
  const filterParams = useCallback((base: Record<string, string>) => {
    const params = new URLSearchParams(base)
    if (statusFilter) params.set('status', statusFilter)
    // A specific day overrides the quarter filter.
    if (dayFilter) {
      params.set('from', dayFilter)
      params.set('to', dayFilter)
    } else if (quarterApiValue) params.set('quarter', quarterApiValue)
    if (showFilter) params.set('show', showFilter)
    if (textFilterParam) params.set('q', textFilterParam)
    if (categoryFilter) params.set('category', categoryFilter)
    if (programCategoryFilter) params.set('program_category', programCategoryFilter)
    return params
  }, [statusFilter, dayFilter, quarterApiValue, showFilter, textFilterParam, categoryFilter, programCategoryFilter])

  const fetchEpisodes = useCallback(async () => {
    setLoading(true)
    const params = filterParams({ page: String(page), limit: String(limit), sort, order })

    const res = await authedFetch(`/api/episodes?${params}`)
    if (res.ok) {
      const data = await res.json()
      setEpisodes(data.episodes ?? [])
      setTotal(data.total ?? 0)
    }
    setLoading(false)
  }, [page, filterParams, sort, order])

  useEffect(() => { fetchEpisodes() }, [fetchEpisodes])

  function handleSort(col: string) {
    if (sort === col) {
      updateParams({ order: order === 'asc' ? 'desc' : 'asc', page: '' })
    } else {
      updateParams({ sort: col, order: 'desc', page: '' })
    }
  }

  async function handleBulkRetry() {
    try {
      const res = await authedFetch('/api/episodes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'bulk-retry' }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        alert(data.error ?? 'Failed to retry episodes')
        return
      }
    } catch {
      alert('Network error: could not reach server')
      return
    }
    fetchEpisodes()
  }

  function handleExportCSV() {
    const params = filterParams({ format: 'csv', limit: '10000', page: '1', sort, order })
    window.open(`/api/episodes?${params}`, '_blank')
  }

  // Inline category save
  async function handleCategorySave(episodeId: number, newCategory: string) {
    setSavingCategoryId(episodeId)
    try {
      const res = await authedFetch(`/api/episodes/${episodeId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issue_category: newCategory }),
      })
      if (res.ok) {
        // Update local state optimistically
        setEpisodes((prev) =>
          prev.map((ep) =>
            ep.id === episodeId ? { ...ep, issue_category: newCategory } : ep
          )
        )
        // Show brief checkmark
        setSavedCategoryId(episodeId)
        setTimeout(() => setSavedCategoryId(null), 1500)
      }
    } catch {
      // Silently fail — user can retry
    } finally {
      setSavingCategoryId(null)
      setEditingCategoryId(null)
    }
  }

  const totalPages = Math.ceil(total / limit)

  // Quarter options back far enough to monitor historical backfills (e.g. WPFW
  // Q4 2020), never future quarters.
  const quarterOptions = getQuarterOptions(6).map((o) => ({
    label: o.label,
    value: `${o.year}-Q${o.quarter}`,
  }))

  const [selectedRow, setSelectedRow] = useState(-1)
  const showFilterRef = useRef<HTMLInputElement>(null)

  // Keyboard shortcuts: j/k navigate, Enter opens, / focuses search, Escape deselects/blurs, r retries
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement
      const isInput = target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA'

      if (e.key === 'Escape') {
        if (isInput) {
          (target as HTMLInputElement).blur()
        }
        setSelectedRow(-1)
        setEditingCategoryId(null)
        return
      }

      if (e.key === '/' && !isInput) {
        e.preventDefault()
        showFilterRef.current?.focus()
        return
      }

      if (isInput) return

      if (e.key === 'j') {
        setSelectedRow((r) => Math.min(r + 1, episodes.length - 1))
      } else if (e.key === 'k') {
        setSelectedRow((r) => Math.max(r - 1, 0))
      } else if (e.key === 'Enter' && selectedRow >= 0 && selectedRow < episodes.length) {
        router.push(episodeHref(episodes[selectedRow].id, from))
      } else if (e.key === 'r' && !e.metaKey && !e.ctrlKey) {
        setConfirmOpen(true)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [episodes, selectedRow, router, from])

  // Reset selected row when episodes change
  useEffect(() => { setSelectedRow(-1) }, [episodes])

  const SortIcon = ({ col }: { col: string }) => {
    if (sort !== col) return <span className="text-gray-300 dark:text-warm-600 ml-1">&#8597;</span>
    return <span className="ml-1">{order === 'asc' ? '↑' : '↓'}</span>
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-bold">Episodes</h2>
        <div className="flex gap-2">
          <a
            href={`/dashboard/search${quarterApiValue ? `?quarter=${encodeURIComponent(quarterApiValue)}` : ''}`}
            className="px-3 py-1.5 text-sm bg-gray-200 text-gray-700 rounded hover:bg-gray-300 dark:bg-warm-700 dark:text-warm-200"
            title="Search inside transcript text across shows"
          >
            &#9906; Search Transcripts
          </a>
          <button onClick={() => setConfirmOpen(true)} className="px-3 py-1.5 text-sm bg-red-600 text-white rounded hover:bg-red-700 dark:bg-red-700">
            Retry Failed
          </button>
<button onClick={handleExportCSV} className="px-3 py-1.5 text-sm bg-gray-200 text-gray-700 rounded hover:bg-gray-300 dark:bg-warm-700 dark:text-warm-200">
            Export CSV
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex gap-3 flex-wrap">
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="border rounded px-2 py-1.5 text-sm dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100">
          <option value="">All (non-archived)</option>
          {['pending', 'transcribing', 'transcribed', 'summarizing', 'summarized', 'compliance_checked', 'failed', 'transcript_missing', 'unavailable', 'dead', 'archived'].map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <input
          type="date"
          aria-label="Air date"
          title="Show one air date (station time)"
          value={dayFilter}
          onChange={(e) => setDayFilter(isIsoDate(e.target.value) ? e.target.value : '')}
          className="border rounded px-2 py-1.5 text-sm dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100"
        />
        <select value={quarterFilter} disabled={!!dayFilter} onChange={(e) => setQuarterFilter(e.target.value)} className="border rounded px-2 py-1.5 text-sm disabled:opacity-50 dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100">
          <option value="all">All Quarters</option>
          {quarterOptions.map((q) => (
            <option key={q.value} value={q.value}>{q.label}</option>
          ))}
        </select>
        <input
          ref={showFilterRef}
          type="text"
          placeholder="Filter by show name... (press /)"
          value={showFilterLocal}
          onChange={(e) => setShowFilter(e.target.value)}
          className="border rounded px-2 py-1.5 text-sm w-full sm:w-48 dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100"
        />
        <input
          type="search"
          aria-label="Host, guest or headline"
          placeholder="Host, guest or headline…"
          value={textFilterLocal}
          onChange={(e) => setTextFilter(e.target.value)}
          className="border rounded px-2 py-1.5 text-sm w-full sm:w-56 dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100"
        />
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilterValue(e.target.value)}
          className="border rounded px-2 py-1.5 text-sm dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100"
          title="Filter by FCC issue category"
        >
          <option value="">All Issues</option>
          {categoryFilter && !issueCategories.includes(categoryFilter) && (
            <option value={categoryFilter}>{categoryFilter}</option>
          )}
          {issueCategories.map((cat) => (
            <option key={cat} value={cat}>{cat}</option>
          ))}
        </select>
        <select
          value={programCategoryFilter}
          onChange={(e) => setProgramCategoryFilter(e.target.value)}
          className="border rounded px-2 py-1.5 text-sm dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100"
          title="Filter by program category (genre)"
        >
          <option value="">All Genres</option>
          {programCategories.map((c) => (
            <option key={c.category} value={c.category}>{c.category} ({c.n})</option>
          ))}
        </select>
      </div>

      {dayFilter && (
        <p className="text-sm">
          <a href={broadcastDayHref(dayFilter)} className="text-blue-700 dark:text-blue-400 hover:underline">
            See {formatAirDate(dayFilter)} as a broadcast log →
          </a>
        </p>
      )}

      {/* Table */}
      <div className="bg-white rounded-lg shadow overflow-x-auto dark:bg-surface-raised dark:shadow-card-dark">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b dark:bg-warm-700 dark:border-warm-600">
            <tr>
              <th className="text-left px-4 py-3 font-medium cursor-pointer" onClick={() => handleSort('show_name')}>
                Show <SortIcon col="show_name" />
              </th>
              <th className="text-left px-4 py-3 font-medium cursor-pointer" onClick={() => handleSort('air_date')}>
                Air Date <SortIcon col="air_date" />
              </th>
              <th className="text-left px-4 py-3 font-medium">Duration</th>
              <th className="text-left px-4 py-3 font-medium cursor-pointer" onClick={() => handleSort('status')}>
                Status <SortIcon col="status" />
              </th>
              <th className="text-left px-4 py-3 font-medium">Headline</th>
              <th className="text-left px-4 py-3 font-medium cursor-pointer" onClick={() => handleSort('issue_category')}>
                Category <SortIcon col="issue_category" />
              </th>
            </tr>
          </thead>
          <tbody className="divide-y dark:divide-warm-700">
            {loading ? (
              <SkeletonTableRows rows={8} />
            ) : episodes.length === 0 ? (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-500 dark:text-warm-400">No episodes found</td></tr>
            ) : episodes.map((ep, i) => (
              <tr
                key={ep.id}
                className={`hover:bg-gray-50 dark:hover:bg-warm-700/50 cursor-pointer ${i === selectedRow ? 'bg-blue-50 ring-1 ring-blue-300 dark:bg-blue-900/30 dark:ring-blue-700' : ''}`}
                onClick={(e) => {
                  // Don't navigate if clicking on the category cell editing area
                  const target = e.target as HTMLElement
                  if (target.closest('[data-category-cell]')) return
                  router.push(episodeHref(ep.id, from))
                }}
              >
                <td className="px-4 py-3 max-w-[200px] truncate">
                  <a
                    href={`/dashboard/shows/${encodeURIComponent(ep.show_key)}`}
                    onClick={(e) => e.stopPropagation()}
                    className="hover:text-blue-600 hover:underline"
                  >
                    {ep.show_name ?? ep.id}
                  </a>
                </td>
                <td className="px-4 py-3 whitespace-nowrap">
                  {ep.air_date ?? '—'}
                  {ep.air_start && <span className="ml-1 text-xs text-gray-500 dark:text-warm-400">{formatAirTime(ep.air_start)}</span>}
                </td>
                <td className="px-4 py-3 whitespace-nowrap">{ep.duration ? `${ep.duration}m` : '—'}</td>
                <td className="px-4 py-3">
                  <span className={`text-xs px-2 py-0.5 rounded-full ${statusColors[ep.status] ?? 'bg-gray-100 dark:bg-warm-700'}`}>{ep.status}</span>
                </td>
                <td className="px-4 py-3 max-w-[250px] truncate">{ep.headline ?? '—'}</td>
                <td className="px-4 py-3 max-w-[180px]" data-category-cell>
                  {editingCategoryId === ep.id ? (
                    <select
                      autoFocus
                      className="border rounded px-1.5 py-0.5 text-sm w-full bg-white dark:bg-warm-800 dark:border-warm-600 dark:text-warm-100"
                      defaultValue={ep.issue_category ?? ''}
                      onChange={(e) => handleCategorySave(ep.id, e.target.value)}
                      onBlur={() => setEditingCategoryId(null)}
                      disabled={savingCategoryId === ep.id}
                    >
                      <option value="">—</option>
                      {issueCategories.map((cat) => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                    </select>
                  ) : (
                    <span
                      className="inline-flex items-center gap-1 group"
                      onClick={(e) => {
                        e.stopPropagation()
                        setEditingCategoryId(ep.id)
                      }}
                    >
                      <span className="truncate">{ep.issue_category ?? '—'}</span>
                      {savedCategoryId === ep.id ? (
                        <span className="text-green-600 dark:text-green-400 text-xs font-medium">&#10003;</span>
                      ) : (
                        <span className="text-gray-300 group-hover:text-gray-500 dark:text-warm-600 dark:group-hover:text-warm-400 text-xs opacity-0 group-hover:opacity-100 transition-opacity">&#9998;</span>
                      )}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Keyboard hints */}
      <p className="text-[10px] text-gray-400 dark:text-warm-500">
        Shortcuts: <kbd className="px-1 bg-gray-100 dark:bg-warm-700 rounded">j</kbd>/<kbd className="px-1 bg-gray-100 dark:bg-warm-700 rounded">k</kbd> navigate &middot; <kbd className="px-1 bg-gray-100 dark:bg-warm-700 rounded">Enter</kbd> open &middot; <kbd className="px-1 bg-gray-100 dark:bg-warm-700 rounded">/</kbd> search &middot; <kbd className="px-1 bg-gray-100 dark:bg-warm-700 rounded">Esc</kbd> deselect &middot; <kbd className="px-1 bg-gray-100 dark:bg-warm-700 rounded">r</kbd> retry failed
      </p>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-gray-500 dark:text-warm-400">{total} episodes total</p>
          <div className="flex gap-2">
            <button
              onClick={() => setPage(Math.max(1, page - 1))}
              disabled={page === 1}
              className="px-3 py-1.5 text-sm border rounded disabled:opacity-50 dark:border-warm-600 dark:text-warm-300"
            >
              Previous
            </button>
            <span className="px-3 py-1.5 text-sm">Page {page} of {totalPages}</span>
            <button
              onClick={() => setPage(Math.min(totalPages, page + 1))}
              disabled={page === totalPages}
              className="px-3 py-1.5 text-sm border rounded disabled:opacity-50 dark:border-warm-600 dark:text-warm-300"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* Confirm Dialog for Retry */}
      <ConfirmDialog
        open={confirmOpen}
        title="Retry Failed Episodes"
        message="This will reset all failed episodes back to pending for re-processing. Continue?"
        confirmLabel="Retry All"
        confirmVariant="danger"
        onConfirm={() => {
          setConfirmOpen(false)
          handleBulkRetry()
        }}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  )
}
