import { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { ContentfulStatusCode } from 'hono/utils/http-status'

// A stand-in vendor for load tests of a Truto deployment (sync jobs with many
// pages at the same moment, refusals with slow bodies, webhook deliveries).
// It replaces a mock behind a Cloudflare quick tunnel, whose name is sometimes
// not published. Test data only, kept in memory, gone after RUN_TTL_MS.
//
//   POST   /load-vendor/runs                 a new run: { data: { id } }
//   GET    /load-vendor/runs/<run>/items     ?item=I&page=P&mode=M
//                                            page 1: 100 rows, page 2: 50, then none
//   GET    /load-vendor/runs/<run>/items/<I> ?mode=M, one row
//   GET    /load-vendor/runs/<run>/stats     what the run saw
//   DELETE /load-vendor/runs/<run>
//   POST   /load-vendor/runs/<run>/hooks/<tag>  records a Truto webhook
//
// Every call takes an API key except the webhook: Truto's webhooks cannot send
// one, so the run's id (random, known only to its maker) is what lets it in.
// None of these calls count toward the API key's rate limit: load is the point.
//
// mode=clean: every answer is a 200, sent in 4 parts with short pauses.
// mode=err:   by the item's last digit: 3 = 403 at once, 6 = 403 whose 64 KB
//             body takes about 3 s to send, 9 = 403 with an HTML body.
// mode=limit: as clean, but an item ending in 5 answers its first call for
//             page 1 with a 429 and Retry-After: 1.

export const MAX_RUNS = 5
export const MAX_TAGS = 60
export const MAX_ROW_IDS = 500_000
export const RUN_TTL_MS = 2 * 60 * 60 * 1000
const MAX_HOOK_BYTES = 10 * 1024 * 1024
const PAD = 'x'.repeat(400)
const MODES = ['clean', 'err', 'limit']

type Tag = {
  hooks: number
  events: Record<string, number>
  rows: number
  ids: Set<string>
}
type Run = {
  id: string
  createdAt: number
  calls: number
  open: number
  maxOpen: number
  closedEarly: number
  byStatus: Record<string, number>
  tags: Map<string, Tag>
  rowIds: number
  limited: Set<string>
}

const runs = new Map<string, Run>()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function isLoadVendorPath(path: string) {
  return path === '/load-vendor' || path.startsWith('/load-vendor/')
}

export function isLoadVendorHook(method: string, path: string) {
  return (
    method === 'POST' && /^\/load-vendor\/runs\/[^/]+\/hooks\/[^/]+$/.test(path)
  )
}

function dropOldRuns(now = Date.now()) {
  for (const [id, run] of runs) {
    if (now - run.createdAt > RUN_TTL_MS) runs.delete(id)
  }
}

function getRun(c: Context): Run {
  dropOldRuns()
  const run = runs.get(c.req.param('run') as string)
  if (!run) throw new HTTPException(404, { message: 'No such run' })
  return run
}

// Sends text in parts, so the caller reads a body that is still arriving.
function inParts(
  c: Context,
  run: Run,
  status: ContentfulStatusCode,
  text: string,
  {
    parts = 4,
    everyMs = 30,
    type = 'application/json',
    headers = {} as Record<string, string>,
  } = {},
) {
  run.byStatus[status] = (run.byStatus[status] || 0) + 1
  const bytes = new TextEncoder().encode(text)
  const size = Math.ceil(bytes.length / parts)
  let part = 0
  let over = false
  const end = (early: boolean) => {
    if (over) return
    over = true
    run.open--
    if (early) run.closedEarly++
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (part > 0) await sleep(everyMs)
      if (over) return
      controller.enqueue(bytes.subarray(part * size, (part + 1) * size))
      part++
      if (part >= parts) {
        controller.close()
        end(false)
      }
    },
    cancel() {
      end(true)
    },
  })
  return c.body(body, status, { 'content-type': type, ...headers })
}

const row = (item: string, n: number) => ({
  id: `${item}-${n}`,
  item,
  name: `Row ${n}`,
  notes: PAD,
})

async function answer(c: Context, item: string, single: boolean) {
  const run = getRun(c)
  const mode = c.req.query('mode') || 'clean'
  if (!MODES.includes(mode)) {
    throw new HTTPException(400, {
      message: `mode must be one of ${MODES.join(', ')}`,
    })
  }
  if (!/^\d{1,9}$/.test(item)) {
    throw new HTTPException(400, { message: 'item must be a number' })
  }
  const page = Number(c.req.query('page') || 1)
  if (!Number.isInteger(page) || page < 1) {
    throw new HTTPException(400, { message: 'page must be 1 or more' })
  }
  run.calls++
  run.open++
  run.maxOpen = Math.max(run.maxOpen, run.open)
  await sleep(100)
  const digit = Number(item) % 10
  if (mode === 'err' && digit === 3) {
    return inParts(c, run, 403, '{"error":"forbidden"}', { parts: 1 })
  }
  if (mode === 'err' && digit === 6) {
    const text = JSON.stringify({
      error: 'forbidden',
      detail: 'y'.repeat(64 * 1024),
    })
    return inParts(c, run, 403, text, { parts: 12, everyMs: 250 })
  }
  if (mode === 'err' && digit === 9) {
    const text = `<html>${'z'.repeat(8 * 1024)}</html>`
    return inParts(c, run, 403, text, { parts: 2, type: 'text/html' })
  }
  if (single)
    return inParts(c, run, 200, JSON.stringify({ data: row(item, 1) }))
  if (mode === 'limit' && digit === 5 && page === 1 && !run.limited.has(item)) {
    run.limited.add(item)
    return inParts(c, run, 429, '{"error":"slow down"}', {
      parts: 1,
      headers: { 'retry-after': '1' },
    })
  }
  const count = page === 1 ? 100 : page === 2 ? 50 : 0
  const data = Array.from({ length: count }, (_, i) =>
    row(item, (page - 1) * 100 + i + 1),
  )
  return inParts(c, run, 200, JSON.stringify({ data }))
}

const router = new Hono()

router.post('/runs', (c) => {
  dropOldRuns()
  if (runs.size >= MAX_RUNS) {
    throw new HTTPException(429, {
      message: `At most ${MAX_RUNS} runs at once; delete one first`,
    })
  }
  const id = crypto.randomUUID()
  runs.set(id, {
    id,
    createdAt: Date.now(),
    calls: 0,
    open: 0,
    maxOpen: 0,
    closedEarly: 0,
    byStatus: {},
    tags: new Map(),
    rowIds: 0,
    limited: new Set(),
  })
  return c.json({ data: { id } }, 201)
})

router.get('/runs/:run/items', (c) =>
  answer(c, c.req.query('item') || '0', false),
)
router.get('/runs/:run/items/:item', (c) =>
  answer(c, c.req.param('item'), true),
)

router.get('/runs/:run/stats', (c) => {
  const run = getRun(c)
  const tags: Record<string, unknown> = {}
  for (const [name, t] of run.tags) {
    tags[name] = {
      hooks: t.hooks,
      events: t.events,
      rows: t.rows,
      unique: t.ids.size,
    }
  }
  return c.json({
    data: {
      calls: run.calls,
      open: run.open,
      max_open: run.maxOpen,
      closed_early: run.closedEarly,
      by_status: run.byStatus,
      tags,
    },
  })
})

router.delete('/runs/:run', (c) => {
  runs.delete(getRun(c).id)
  return c.body(null, 204)
})

router.post(
  '/runs/:run/hooks/:tag',
  bodyLimit({
    maxSize: MAX_HOOK_BYTES,
    onError: () => {
      throw new HTTPException(413, { message: 'The webhook is too large' })
    },
  }),
  async (c) => {
    const run = getRun(c)
    const name = c.req.param('tag')
    let event: any
    try {
      event = await c.req.json()
    } catch {
      throw new HTTPException(400, { message: 'The body is not JSON' })
    }
    let tag = run.tags.get(name)
    if (!tag) {
      if (run.tags.size >= MAX_TAGS) {
        throw new HTTPException(400, { message: `At most ${MAX_TAGS} tags` })
      }
      tag = { hooks: 0, events: {}, rows: 0, ids: new Set() }
      run.tags.set(name, tag)
    }
    const type = String(event?.event || event?.event_type || '?').slice(0, 100)
    tag.hooks++
    if (type in tag.events || Object.keys(tag.events).length < 50) {
      tag.events[type] = (tag.events[type] || 0) + 1
    }
    const records = Array.isArray(event?.payload?.records)
      ? event.payload.records
      : []
    tag.rows += records.length
    for (const r of records) {
      const id = String(r?.id ?? '').slice(0, 100)
      if (!id || tag.ids.has(id)) continue
      if (run.rowIds >= MAX_ROW_IDS) {
        throw new HTTPException(400, {
          message: `At most ${MAX_ROW_IDS} different rows`,
        })
      }
      tag.ids.add(id)
      run.rowIds++
    }
    return c.json({ ok: true })
  },
)

export default router
