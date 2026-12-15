import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({}) }))
vi.mock('@/lib/sheets', () => ({
  fetchBothSheetTabsWithFormatting: vi.fn(), parseCourseDetails: vi.fn(),
  getArea: vi.fn(), detailKey: vi.fn(),
}))
vi.mock('@/lib/diff', () => ({ diffSheetData: vi.fn() }))
vi.mock('@/lib/notify', () => ({ notifyAffectedUsers: vi.fn() }))
vi.mock('@/lib/gcal', () => ({ syncGoogleCalendarForUsers: vi.fn() }))

import { deleteStale } from '@/app/api/sync/route'

// A Supabase stub holding `rows`, supporting exactly the chain deleteStale uses:
//   from('courses').select('id').eq(...).lt(...).limit(n)   → the stale page
//   from('courses').delete().in('id', ids)                  → removes them
function stubClient(rows: { id: string; source_key: string; last_synced_at: string }[], opts: {
  selectError?: string; deleteError?: string; maxDeletePerCall?: number
} = {}) {
  const calls = { selects: 0, deletes: 0, deletedIds: [] as string[] }
  const client = {
    from() {
      let mode: 'select' | 'delete' = 'select'
      const f: Record<string, unknown> = {}
      const filters: { source_key?: string; before?: string } = {}
      let lim = 1000
      const b = {
        select: () => { mode = 'select'; return b },
        delete: () => { mode = 'delete'; return b },
        eq: (col: string, v: string) => { if (col === 'source_key') filters.source_key = v; return b },
        lt: (_c: string, v: string) => { filters.before = v; return b },
        limit: (n: number) => { lim = n; return b },
        in: (_c: string, ids: string[]) => {
          calls.deletes++
          if (opts.deleteError) return Promise.resolve({ error: { message: opts.deleteError } })
          const take = ids.slice(0, opts.maxDeletePerCall ?? ids.length)
          for (const id of take) {
            const i = rows.findIndex((r) => r.id === id)
            if (i >= 0) { rows.splice(i, 1); calls.deletedIds.push(id) }
          }
          return Promise.resolve({ error: null })
        },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          if (mode !== 'select') return resolve({ data: null, error: null })
          calls.selects++
          if (opts.selectError) return resolve({ data: null, error: { message: opts.selectError } })
          const page = rows
            .filter((r) => r.source_key === filters.source_key && r.last_synced_at < filters.before!)
            .slice(0, lim)
            .map((r) => ({ id: r.id }))
          return resolve({ data: page, error: null })
        },
      }
      return Object.assign(f, b)
    },
  }
  return { client, calls }
}

const OLD = '2026-12-15T12:00:30.703Z'
const NEW = '2026-12-15T12:08:33.781Z'

const makeRows = (n: number, source: string, stamp: string, prefix = '') =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${source}-${i}`, source_key: source, last_synced_at: stamp }))

describe('deleteStale — the term-rollover reconcile', () => {
  it('removes every row older than the cutoff, in chunks', async () => {
    const rows = [...makeRows(450, 'y2', OLD), ...makeRows(20, 'y2', NEW, 'new-')]
    const { client, calls } = stubClient(rows)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await deleteStale(client as any, 'y2', NEW)

    expect(res).toEqual({ deleted: 450, done: true })
    expect(rows).toHaveLength(20)
    expect(rows.every((r) => r.last_synced_at === NEW)).toBe(true)
    // 450 rows at CHUNK=200 → 3 delete round-trips, never one giant statement. That is the whole
    // point: the unchunked DELETE timed out against the unindexed attendance/notes cascade.
    expect(calls.deletes).toBe(3)
  })

  it('never touches another source — a broken 2nd-year sync cannot wipe the 1st year', async () => {
    const rows = [...makeRows(10, 'y2', OLD), ...makeRows(10, 'y1-AH', OLD)]
    const { client } = stubClient(rows)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await deleteStale(client as any, 'y2', NEW)

    expect(rows).toHaveLength(10)
    expect(rows.every((r) => r.source_key === 'y1-AH')).toBe(true)
  })

  it('deletes nothing when only one generation is present (safe to re-run)', async () => {
    const rows = makeRows(30, 'y2', NEW)
    const { client, calls } = stubClient(rows)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await deleteStale(client as any, 'y2', NEW)

    expect(res).toEqual({ deleted: 0, done: true })
    expect(rows).toHaveLength(30)
    expect(calls.deletes).toBe(0)
  })

  // The regression that cost a production rollover: the old code ignored the delete's error, so
  // a timed-out cascade still reported a clean sync while both terms stayed in the table.
  it('throws instead of silently leaving stale rows when the delete fails', async () => {
    const rows = makeRows(10, 'y2', OLD)
    const { client } = stubClient(rows, { deleteError: 'canceling statement due to statement timeout' })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(deleteStale(client as any, 'y2', NEW)).rejects.toThrow(/statement timeout/)
  })

  it('throws when the stale-row lookup fails', async () => {
    const { client } = stubClient(makeRows(5, 'y2', OLD), { selectError: 'boom' })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(deleteStale(client as any, 'y2', NEW)).rejects.toThrow(/reconcile select \(y2\): boom/)
  })

  it('stops inside its time budget and reports done:false rather than overrunning', async () => {
    const rows = makeRows(2000, 'y2', OLD)
    const { client } = stubClient(rows)
    // budgetMs 0 → yields after the first chunk.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await deleteStale(client as any, 'y2', NEW, 0)

    expect(res.done).toBe(false)
    expect(res.deleted).toBe(200)
    expect(rows).toHaveLength(1800) // the rest is left for ?reconcile=1 to finish
  })
})
