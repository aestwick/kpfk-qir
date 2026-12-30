// In-memory stand-in for the slice of the Supabase/PostgREST query builder the
// corrections backfill uses (old and new), for tests. Rows live in plain arrays;
// every query is logged so a test can assert what was read and written, and a
// test can inject a failure (statement timeout, 5xx, …) or mutate the data
// between queries (a rule saved mid-run).
//
// Supported: select (column list, `episode_log!inner(...)` embed joined on
// episode_id, {count, head}), eq, is, in, gt, filter(match|imatch), order,
// range, limit, maybeSingle, update/delete/insert/upsert, and `.select()`
// after a mutation to return the affected rows. Postgres regex for
// match/imatch is approximated with JS (\y → \b).

import type { SupabaseClient } from '@supabase/supabase-js'

export type Row = Record<string, unknown>

export interface Filter {
  col: string
  op: 'eq' | 'is' | 'in' | 'gt' | 'match' | 'imatch'
  value: unknown
}

export interface QueryLog {
  n: number
  table: string
  op: 'select' | 'update' | 'insert' | 'delete' | 'upsert'
  select: string | null
  filters: Filter[]
  /** Rows returned (select) or affected (mutations). */
  rows: number
}

export interface FakeError {
  message: string
  code?: string
  status?: number
}

export interface FakeDb {
  tables: Record<string, Row[]>
  log: QueryLog[]
  /** Return an error to fail this query (it is logged with rows = 0). */
  failOn: ((q: Omit<QueryLog, 'rows'>) => FakeError | null) | null
  /** Runs before each query executes — mutate `tables` here to simulate
   *  concurrent writes. */
  beforeQuery: ((q: Omit<QueryLog, 'rows'>) => void) | null
  client: SupabaseClient
}

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

function splitTop(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      out.push(cur.trim())
      cur = ''
    } else cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

interface Projection {
  cols: string[] | '*'
  embed: { table: string; inner: boolean; cols: string[] } | null
}

function parseSelect(select: string | null): Projection {
  if (!select || select.trim() === '*') return { cols: '*', embed: null }
  const cols: string[] = []
  let embed: Projection['embed'] = null
  for (const part of splitTop(select)) {
    const m = part.match(/^([a-z_]+)(!inner)?\((.*)\)$/)
    if (m) embed = { table: m[1], inner: !!m[2], cols: splitTop(m[3]) }
    else cols.push(part)
  }
  return { cols, embed }
}

function pgRegex(pattern: string, insensitive: boolean): RegExp {
  return new RegExp(pattern.replace(/\\y/g, '\\b'), insensitive ? 'i' : '')
}

export function createFakeDb(tables: Record<string, Row[]>): FakeDb {
  let counter = 0
  const db: FakeDb = { tables, log: [], failOn: null, beforeQuery: null, client: null as unknown as SupabaseClient }

  const joined = (row: Row, embedTable: string): Row | null => {
    if (embedTable !== 'episode_log') return null
    return (db.tables.episode_log ?? []).find((e) => e.id === row.episode_id) ?? null
  }

  const valueOf = (row: Row, col: string, embedTable: string | null): unknown => {
    if (col.includes('.')) {
      const [t, c] = col.split('.')
      const j = embedTable === t ? joined(row, t) : null
      return j ? j[c] : undefined
    }
    return row[col]
  }

  const matches = (row: Row, filters: Filter[], embedTable: string | null): boolean =>
    filters.every((f) => {
      const v = valueOf(row, f.col, embedTable)
      switch (f.op) {
        case 'eq':
          return v === f.value
        case 'is':
          return f.value === null ? v === null || v === undefined : v === f.value
        case 'in':
          return (f.value as unknown[]).includes(v)
        case 'gt':
          return (v as number) > (f.value as number)
        case 'match':
        case 'imatch':
          return typeof v === 'string' && pgRegex(String(f.value), f.op === 'imatch').test(v)
      }
    })

  const project = (row: Row, p: Projection): Row => {
    const out: Row = {}
    if (p.cols === '*') Object.assign(out, row)
    else for (const c of p.cols) out[c] = row[c]
    if (p.embed) {
      const j = joined(row, p.embed.table)
      if (j) {
        const sub: Row = {}
        for (const c of p.embed.cols) sub[c] = j[c]
        out[p.embed.table] = sub
      } else out[p.embed.table] = null
    }
    return clone(out)
  }

  db.client = {
    from(table: string) {
      let op: QueryLog['op'] = 'select'
      let select: string | null = null
      let returning = false
      let head = false
      let count = false
      let payload: unknown = null
      let onConflict: string | null = null
      const filters: Filter[] = []
      let order: { col: string; asc: boolean } | null = null
      let range: [number, number] | null = null
      let limit: number | null = null

      const run = () => {
        const q = { n: ++counter, table, op, select, filters: [...filters] }
        db.beforeQuery?.(q)
        const fail = db.failOn?.(q)
        if (fail) {
          db.log.push({ ...q, rows: 0 })
          return { data: null, error: { message: fail.message, code: fail.code ?? null }, status: fail.status ?? 500, count: null }
        }
        const rows = (db.tables[table] ??= [])
        const proj = parseSelect(select)
        const embedTable = proj.embed?.table ?? (filters.some((f) => f.col.includes('.')) ? filters.find((f) => f.col.includes('.'))!.col.split('.')[0] : null)

        if (op === 'insert') {
          const list = Array.isArray(payload) ? payload : [payload]
          for (const r of list) rows.push(clone(r as Row))
          db.log.push({ ...q, rows: list.length })
          return { data: returning ? clone(list) : null, error: null, status: 201, count: null }
        }
        if (op === 'upsert') {
          const list = (Array.isArray(payload) ? payload : [payload]) as Row[]
          const keys = (onConflict ?? 'id').split(',').map((k) => k.trim())
          for (const r of list) {
            const i = rows.findIndex((x) => keys.every((k) => x[k] === r[k]))
            if (i >= 0) rows[i] = { ...rows[i], ...clone(r) }
            else rows.push(clone(r))
          }
          db.log.push({ ...q, rows: list.length })
          return { data: null, error: null, status: 201, count: null }
        }

        let hit = rows.filter((r) => {
          if (proj.embed?.inner && !joined(r, proj.embed.table)) return false
          return matches(r, filters, embedTable)
        })
        if (op === 'update') {
          for (const r of hit) Object.assign(r, clone(payload as Row))
          db.log.push({ ...q, rows: hit.length })
          return { data: returning ? hit.map((r) => project(r, parseSelect(select))) : null, error: null, status: 200, count: null }
        }
        if (op === 'delete') {
          db.tables[table] = rows.filter((r) => !hit.includes(r))
          db.log.push({ ...q, rows: hit.length })
          return { data: null, error: null, status: 200, count: null }
        }
        if (order) {
          const { col, asc } = order
          hit = [...hit].sort((a, b) => ((a[col] as number) - (b[col] as number)) * (asc ? 1 : -1))
        }
        const total = hit.length
        if (range) hit = hit.slice(range[0], range[1] + 1)
        if (limit != null) hit = hit.slice(0, limit)
        db.log.push({ ...q, rows: head ? 0 : hit.length })
        if (head) return { data: null, error: null, status: 200, count: count ? total : null }
        return { data: hit.map((r) => project(r, proj)), error: null, status: 200, count: count ? total : null }
      }

      const builder: Record<string, unknown> = {
        select(cols?: string, opts?: { count?: string; head?: boolean }) {
          if (op === 'select') select = cols ?? '*'
          else {
            returning = true
            select = cols ?? '*'
          }
          head = !!opts?.head
          count = !!opts?.count
          return builder
        },
        eq: (col: string, value: unknown) => (filters.push({ col, op: 'eq', value }), builder),
        is: (col: string, value: unknown) => (filters.push({ col, op: 'is', value }), builder),
        in: (col: string, value: unknown[]) => (filters.push({ col, op: 'in', value }), builder),
        gt: (col: string, value: unknown) => (filters.push({ col, op: 'gt', value }), builder),
        filter: (col: string, fop: string, value: unknown) => (filters.push({ col, op: fop as Filter['op'], value }), builder),
        order: (col: string, o?: { ascending?: boolean }) => ((order = { col, asc: o?.ascending !== false }), builder),
        range: (from: number, to: number) => ((range = [from, to]), builder),
        limit: (n: number) => ((limit = n), builder),
        update: (p: unknown) => ((op = 'update'), (payload = p), builder),
        delete: () => ((op = 'delete'), builder),
        insert: (p: unknown) => ((op = 'insert'), (payload = p), builder),
        upsert: (p: unknown, o?: { onConflict?: string }) => ((op = 'upsert'), (payload = p), (onConflict = o?.onConflict ?? null), builder),
        async maybeSingle() {
          const res = run()
          if (res.error) return res
          const data = res.data as Row[] | null
          return { ...res, data: data && data.length ? data[0] : null }
        },
        then(ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) {
          return Promise.resolve().then(run).then(ok, fail)
        },
      }
      return builder
    },
  } as unknown as SupabaseClient

  return db
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

export const STATION = 'station-1'
export const OTHER_STATION = 'station-2'

export interface RuleInput {
  id: number
  wrong: string
  correct: string
  is_regex?: boolean
  case_sensitive?: boolean
  show_key?: string | null
  episode_id?: number | null
  backfilled_at?: string | null
  active?: boolean
  station_id?: string
}

export function rule(r: RuleInput): Row {
  return {
    station_id: STATION,
    is_regex: false,
    case_sensitive: false,
    show_key: null,
    episode_id: null,
    backfilled_at: null,
    active: true,
    ...r,
  }
}

export function vttOf(lines: string[]): string {
  return (
    'WEBVTT\n\n' +
    lines
      .map((text, i) => {
        const s = String(i).padStart(2, '0')
        return `${i + 1}\n00:00:${s}.000 --> 00:00:${s}.900\n${text}`
      })
      .join('\n\n') +
    '\n'
  )
}

/** Episodes 1..n on `show` (or a show per id via showOf), each with a transcript
 *  built from `text(id)` and a matching single-cue VTT. */
export function episodes(
  ids: number[],
  text: (id: number) => string,
  showOf: (id: number) => string = () => 'bradcast',
  stationOf: (id: number) => string = () => STATION,
): { episode_log: Row[]; transcripts: Row[] } {
  return {
    episode_log: ids.map((id) => ({ id, station_id: stationOf(id), show_key: showOf(id), updated_at: null })),
    transcripts: ids.map((id) => ({
      episode_id: id,
      transcript: text(id),
      vtt: vttOf([text(id)]),
      english_transcript: 'cached english',
      english_vtt: 'cached english vtt',
    })),
  }
}
