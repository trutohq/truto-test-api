import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { createGunzip } from 'node:zlib'
import { Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { User } from '../types'
import { MultipartPart, multipartReader } from './multipartReader'

// A stand-in for a whole third-party vendor, for end-to-end tests of a Truto
// deployment: a paged list, binary files, an OAuth token endpoint, a webhook
// receiver, an S3-like store, a Slack-like webhook, and endpoints that always
// refuse. It counts what it receives, so a test can check what was delivered.
// Test data only, kept in memory.
//
// With an API key (a run belongs to the key's organization):
//   POST   /load-vendor/vendors             a new run: { data: { id, vendor_key, ... } }
//          { name, total, delay_ms, file_bytes, large_file_bytes }, all optional
//   GET    /load-vendor/vendors             the organization's open runs (no keys)
//   GET    /load-vendor/vendors/<id>/stats  what the run saw
//   DELETE /load-vendor/vendors/<id>
//
// Without one, under /load-vendor/vendors/<id>/v (the vendor's base URL). The
// GETs marked * need the run's vendor_key as x-api-key, or a Bearer token its
// /oauth/token issued. For the rest, the run's random id is what lets a call
// in: webhooks and S3 clients cannot send an API key of ours.
//   GET  /contacts?page=&per_page=&total=&pad=  *  a page of contacts
//   GET  /contacts/<id>                         *
//   GET  /files/<id>                            *  the same bytes each time;
//                                                  ids from 100 are the large size
//   GET  /action/<tag>                          *  counted under the tag
//   POST /oauth/token                              refresh_token grant
//   POST /hook[/<tag>]                             a webhook, JSON or multipart
//   POST /hook500/<tag>                            always 500
//   POST, PUT /obs503/<tag>[/...]                  always 503, Retry-After: 1
//   PUT  /s3/<bucket>/<key>                        size, sha256, gzip lines
//   GET  /s3/<bucket>                              an empty bucket listing
//   POST /slack/<tag>                              keeps the last 10 posts
// `tag=<t>` on /contacts also counts the call under that tag.
//
// Nothing over a limit is dropped silently: the call gets a 400 or a 413.

export const MAX_VENDORS = 3
export const VENDOR_IDLE_MS = 2 * 60 * 60 * 1000
export const VENDOR_TTL_MS = 12 * 60 * 60 * 1000
export const MAX_BODY_BYTES = 32 * 1024 * 1024
// A gzip body is unpacked only to count its lines; past this, gz_lines is -1.
export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024
const MAX_FILE_BYTES = MAX_BODY_BYTES
const MAX_POST_BYTES = 64 * 1024

// Each cap is far above what the largest known caller makes in one run (its
// count is in the comment), so a caller meets one only when it has gone wrong.
export const MAX_PATHS = 20_000 // a load test asks for 400 different contacts
export const MAX_TAGS = 500 // an end-to-end test uses about 30
export const MAX_S3_KEYS = 10_000 // one per stored log object, under 100
export const MAX_NAMES = 2_000 // event names or runs under one counter, under 50
export const MAX_FILES = 2_000 // files received or served, under 20
export const MAX_TOKENS = 50_000 // one per token refresh, under 1,000
const MAX_NAME_LENGTH = 1_100 // an S3 key can have 1,024 characters

const LARGE_FILE_FROM = 100

type Counts = Record<string, number>
type ReceivedFile = {
  name: string
  filename: string
  bytes: number
  sha256: string
}
type Tag = {
  calls: number
  attempts: number
  hooks: number
  events: Counts
  records_by_run: Counts
  files: ReceivedFile[]
  posts: unknown[]
  times?: number[]
  first_records?: unknown[]
}
type HookShape = {
  content_type: string
  bytes: number
  parts?: string[]
  values?: Record<string, string>
}
type Stats = {
  list_calls: number
  get_calls: number
  unauthorized: number
  hooks: number
  hook_events: Counts
  records: number
  records_by_event?: Counts
  token_calls: number
  token_refused: number
  bearer_calls: number
  file_calls: number
  file_bytes: number
  file_sha256: Record<string, string>
  hook_files: ReceivedFile[]
  hook_shapes: HookShape[]
  hook_multipart?: Record<string, string>[]
  large_file_bytes: number
  paths: Counts
  tags: Record<string, Tag>
  s3: Record<string, unknown>
}
type Vendor = {
  id: string
  key: string
  name: string
  organizationId: number
  createdAt: number
  lastCallAt: number
  total: number
  delayMs: number
  tokens: Set<string>
  stats: Stats
  // How many names each of the run's lists holds (see claim).
  sizes: Map<object, number>
}

const vendors = new Map<string, Vendor>()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// No prototype: a tag named "constructor" is only a name.
const dict = <T>(): Record<string, T> => Object.create(null)
const sha256 = (data: Uint8Array) =>
  createHash('sha256').update(data).digest('hex')

// The vendor's own calls check their own key (see above), so the API key
// check of the rest of the server lets them through.
export function isVendorCall(path: string) {
  return /^\/load-vendor\/vendors\/[^/]+\/v\//.test(path)
}

function refuse(status: 400 | 404 | 413 | 429, message: string): never {
  throw new HTTPException(status, { message })
}

export function dropOldVendors(now = Date.now()) {
  for (const [id, v] of vendors) {
    if (
      now - v.lastCallAt > VENDOR_IDLE_MS ||
      now - v.createdAt > VENDOR_TTL_MS
    ) {
      vendors.delete(id)
    }
  }
}

// Makes room for a name in one of the run's lists, up to a cap.
function claim(
  v: Vendor,
  target: object,
  name: string,
  max: number,
  what: string,
) {
  if (Object.hasOwn(target, name)) return
  if (name.length > MAX_NAME_LENGTH) {
    refuse(400, `A name in ${what} is over ${MAX_NAME_LENGTH} characters`)
  }
  const size = v.sizes.get(target) ?? 0
  if (size >= max) refuse(400, `At most ${max} different ${what} in a run`)
  v.sizes.set(target, size + 1)
}

function count(
  v: Vendor,
  target: Counts,
  name: string,
  max: number,
  what: string,
  by = 1,
) {
  claim(v, target, name, max, what)
  target[name] = (target[name] ?? 0) + by
}

function tagOf(v: Vendor, name: string): Tag {
  claim(v, v.stats.tags, name, MAX_TAGS, 'tags')
  return (v.stats.tags[name] ??= {
    calls: 0,
    attempts: 0,
    hooks: 0,
    events: dict(),
    records_by_run: dict(),
    files: [],
    posts: [],
  })
}

function noteAttempt(v: Vendor, name: string) {
  const tag = tagOf(v, name)
  tag.attempts++
  tag.times = [...(tag.times ?? []), Date.now() / 1000].slice(-50)
}

// Reads the whole body before the answer (a sender may not read an early one)
// and hands each part to `onPart`, so a caller need not keep it.
async function readParts(
  c: Context,
  onPart: (part: Uint8Array) => unknown = () => {},
): Promise<number> {
  const tooLarge = () =>
    refuse(413, `A body can have at most ${MAX_BODY_BYTES} bytes`)
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) tooLarge()
  let bytes = 0
  const body = c.req.raw.body as AsyncIterable<Uint8Array> | null
  if (body) {
    for await (const part of body) {
      bytes += part.length
      if (bytes > MAX_BODY_BYTES) tooLarge()
      await onPart(part)
    }
  }
  return bytes
}

async function readBody(c: Context): Promise<Buffer> {
  const parts: Uint8Array[] = []
  await readParts(c, (part) => parts.push(part))
  return Buffer.concat(parts)
}

// Counts the lines with text in a gzip body as it arrives. Nothing unpacked is
// kept, and a body that unpacks past MAX_UNPACKED_BYTES is given up (-1).
function gzipLineCounter() {
  const gunzip = createGunzip()
  let lines = 0
  let hasText = false
  let unpacked = 0
  let failed = false
  const done = new Promise<void>((resolve) => {
    gunzip.once('end', resolve)
    gunzip.once('close', resolve)
    gunzip.once('error', () => {
      failed = true
      resolve()
    })
  })
  gunzip.on('data', (chunk: Buffer) => {
    if (failed) return
    unpacked += chunk.length
    if (unpacked > MAX_UNPACKED_BYTES) {
      failed = true
      gunzip.destroy()
      return
    }
    for (const byte of chunk) {
      if (byte === 10) {
        if (hasText) lines++
        hasText = false
      } else if (byte !== 32 && (byte < 9 || byte > 13)) hasText = true
    }
  })
  return {
    async write(part: Uint8Array) {
      if (failed || gunzip.write(part)) return
      await Promise.race([new Promise((r) => gunzip.once('drain', r)), done])
    },
    async end(): Promise<number> {
      if (!failed) gunzip.end()
      await done
      return failed ? -1 : lines + (hasText ? 1 : 0)
    },
    stop() {
      failed = true
      gunzip.destroy()
    },
  }
}

// The same bytes for the same id and size. The last few are kept, up to twice
// the largest size.
const files = new Map<string, { body: Buffer; sha256: string }>()
function fileFor(id: number, size: number) {
  const name = `${id}:${size}`
  let file = files.get(name)
  if (!file) {
    const key = createHash('sha256').update(`load-vendor-file-${id}`).digest()
    const body = createCipheriv('aes-256-ctr', key, Buffer.alloc(16)).update(
      Buffer.alloc(size),
    )
    file = { body, sha256: sha256(body) }
  }
  files.delete(name)
  files.set(name, file)
  let kept = 0
  for (const [n, f] of [...files].reverse()) {
    kept += f.body.length
    if (kept > 2 * MAX_FILE_BYTES) files.delete(n)
  }
  return file
}

const contact = (id: number, pad = 0) => ({
  id: String(id),
  name: `Contact ${id}`,
  email: `c${id}@example.test`,
  updated_at: '2026-10-23T00:00:00Z',
  ...(pad
    ? { notes: `n${id} `.repeat(Math.floor(pad / 2) + 1).slice(0, pad) }
    : {}),
})

function wholeNumber(
  value: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null) return fallback
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    refuse(400, `${name} must be a whole number from ${min} to ${max}`)
  }
  return n as number
}

// ---- the runs (API key needed) ----------------------------------------------

type ApiEnv = { Variables: { user: User } }

function ownVendor(c: Context<ApiEnv>): Vendor {
  dropOldVendors()
  const v = vendors.get(c.req.param('vendor') as string)
  if (!v || v.organizationId !== c.get('user').organization_id) {
    refuse(404, 'No such run')
  }
  return v as Vendor
}

const summary = (v: Vendor) => ({
  id: v.id,
  name: v.name,
  created_at: new Date(v.createdAt).toISOString(),
  last_call_at: new Date(v.lastCallAt).toISOString(),
})

const FIELDS = ['name', 'total', 'delay_ms', 'file_bytes', 'large_file_bytes']

const router = new Hono<ApiEnv>()

router.post('/', async (c) => {
  const text = (await readBody(c)).toString()
  let input: any
  try {
    input = text ? JSON.parse(text) : {}
  } catch {
    refuse(400, 'The body is not JSON')
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    refuse(400, 'The body must be a JSON object')
  }
  const unknown = Object.keys(input).find((k) => !FIELDS.includes(k))
  if (unknown !== undefined) {
    refuse(400, `Unknown field: ${unknown.slice(0, 100)}`)
  }
  const name = input.name ?? 'unnamed'
  if (typeof name !== 'string' || !name || name.length > 100) {
    refuse(400, 'name must be a text of 1 to 100 characters')
  }
  const total = wholeNumber(input.total, 'total', 120, 0, 1_000_000)
  const delayMs = wholeNumber(input.delay_ms, 'delay_ms', 0, 0, 10_000)
  const fileBytes = wholeNumber(
    input.file_bytes,
    'file_bytes',
    2 * 1024 * 1024,
    1,
    MAX_FILE_BYTES,
  )
  const largeFileBytes = wholeNumber(
    input.large_file_bytes,
    'large_file_bytes',
    20 * 1024 * 1024,
    1,
    MAX_FILE_BYTES,
  )
  dropOldVendors()
  if (vendors.size >= MAX_VENDORS) {
    refuse(
      429,
      `At most ${MAX_VENDORS} vendor runs at once; GET /load-vendor/vendors lists yours, DELETE /load-vendor/vendors/<id> ends one`,
    )
  }
  const now = Date.now()
  const v: Vendor = {
    id: crypto.randomUUID(),
    key: `vendor_${randomBytes(24).toString('hex')}`,
    name,
    organizationId: c.get('user').organization_id,
    createdAt: now,
    lastCallAt: now,
    total,
    delayMs,
    tokens: new Set(),
    sizes: new Map(),
    stats: {
      list_calls: 0,
      get_calls: 0,
      unauthorized: 0,
      hooks: 0,
      hook_events: dict(),
      records: 0,
      token_calls: 0,
      token_refused: 0,
      bearer_calls: 0,
      file_calls: 0,
      file_bytes: fileBytes,
      file_sha256: dict(),
      hook_files: [],
      hook_shapes: [],
      large_file_bytes: largeFileBytes,
      paths: dict(),
      tags: dict(),
      s3: dict(),
    },
  }
  vendors.set(v.id, v)
  return c.json({ data: { ...summary(v), vendor_key: v.key } }, 201)
})

router.get('/', (c) => {
  dropOldVendors()
  const own = [...vendors.values()].filter(
    (v) => v.organizationId === c.get('user').organization_id,
  )
  return c.json({ data: own.map(summary) })
})

router.get('/:vendor/stats', (c) => {
  const v = ownVendor(c)
  v.lastCallAt = Date.now()
  return c.json({ data: v.stats })
})

router.delete('/:vendor', (c) => {
  vendors.delete(ownVendor(c).id)
  return c.body(null, 204)
})

// ---- the vendor itself (no API key) -----------------------------------------

type VendorEnv = { Variables: { vendor: Vendor; path: string } }
const vendor = new Hono<VendorEnv>()

vendor.use('*', async (c, next) => {
  dropOldVendors()
  const v = vendors.get(c.req.param('vendor') as string)
  if (!v) return c.json({ code: 'HTTP_ERROR', message: 'No such run' }, 404)
  v.lastCallAt = Date.now()
  c.set('vendor', v)
  c.set(
    'path',
    c.req.path.replace(/^\/load-vendor\/vendors\/[^/]+\/v(?=\/)/, ''),
  )
  await next()
})

const countPath = (c: Context<VendorEnv>) =>
  count(
    c.get('vendor'),
    c.get('vendor').stats.paths,
    `${c.req.method} ${c.get('path')}`,
    MAX_PATHS,
    'paths',
  )

vendor.get('/s3/*', (c) => {
  countPath(c)
  return c.body(
    '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>',
    200,
    { 'content-type': 'application/xml' },
  )
})

vendor.get('*', async (c, next) => {
  const v = c.get('vendor')
  countPath(c)
  const auth = c.req.header('authorization') ?? ''
  const issued = /^bearer /i.test(auth) && v.tokens.has(auth.slice(7))
  if (issued) v.stats.bearer_calls++
  if (!issued && c.req.header('x-api-key') !== v.key) {
    v.stats.unauthorized++
    return c.json({ error: 'bad key' }, 401)
  }
  if (v.delayMs) await sleep(v.delayMs)
  const tag = c.req.query('tag')
  if (tag) tagOf(v, tag).calls++
  await next()
})

vendor.get('/action/:tag', (c) => {
  tagOf(c.get('vendor'), c.req.param('tag')).calls++
  return c.json({ data: { ok: true } })
})

vendor.get('/contacts', (c) => {
  const v = c.get('vendor')
  const q = c.req.query()
  const page = wholeNumber(q.page, 'page', 1, 1, 1_000_000)
  const asked = wholeNumber(q.per_page, 'per_page', 25, 1, 1_000_000)
  const per = Math.min(asked, 100)
  const total = wholeNumber(q.total, 'total', v.total, 0, 1_000_000)
  const pad = wholeNumber(q.pad, 'pad', 0, 0, 100_000)
  const start = (page - 1) * per
  const length = Math.max(0, Math.min(per, total - start))
  v.stats.list_calls++
  return c.json({
    data: Array.from({ length }, (_, i) => contact(start + i + 1, pad)),
    page,
  })
})

const idOf = (c: Context) =>
  wholeNumber(c.req.param('id'), 'id', 0, 0, 1_000_000_000)

vendor.get('/contacts/:id', (c) => {
  const id = idOf(c)
  c.get('vendor').stats.get_calls++
  return c.json({ data: contact(id) })
})

vendor.get('/files/:id', (c) => {
  const v = c.get('vendor')
  const id = idOf(c)
  claim(v, v.stats.file_sha256, String(id), MAX_FILES, 'files')
  const file = fileFor(
    id,
    id >= LARGE_FILE_FROM ? v.stats.large_file_bytes : v.stats.file_bytes,
  )
  v.stats.file_calls++
  v.stats.file_sha256[id] = file.sha256
  return c.body(file.body as unknown as ArrayBuffer, 200, {
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="file-${id}.bin"`,
    'content-length': String(file.body.length),
  })
})

const refused503 = async (c: Context<VendorEnv>) => {
  await readParts(c)
  countPath(c)
  noteAttempt(c.get('vendor'), c.req.param('tag') as string)
  return c.json({ error: 'unavailable' }, 503, { 'retry-after': '1' })
}
// An OTLP sender adds /v1/logs to the address it was given.
vendor.post('/obs503/:tag/*', refused503)
vendor.put('/obs503/:tag/*', refused503)

vendor.post('/hook500/:tag/*', async (c) => {
  await readParts(c)
  countPath(c)
  noteAttempt(c.get('vendor'), c.req.param('tag'))
  return c.json({ error: 'always 500' }, 500)
})

vendor.put('/s3/*', async (c) => {
  const v = c.get('vendor')
  const path = c.get('path')
  const sha = createHash('sha256')
  const md5 = createHash('md5')
  // The first two bytes say whether the body is gzip; they can come one by one.
  let head: Buffer | null = Buffer.alloc(0)
  const gzip: { lines?: ReturnType<typeof gzipLineCounter> } = {}
  let bytes: number
  try {
    bytes = await readParts(c, async (part) => {
      sha.update(part)
      md5.update(part)
      if (!head) return gzip.lines?.write(part)
      head = Buffer.concat([head, part])
      if (head.length < 2) return
      const start = head
      head = null
      if (start[0] !== 0x1f || start[1] !== 0x8b) return
      gzip.lines = gzipLineCounter()
      await gzip.lines.write(start)
    })
  } catch (err) {
    gzip.lines?.stop()
    throw err
  }
  const gzLines = gzip.lines ? await gzip.lines.end() : null
  countPath(c)
  claim(v, v.stats.s3, path, MAX_S3_KEYS, 'S3 keys')
  v.stats.s3[path] = {
    bytes,
    sha256: sha.digest('hex'),
    gz_lines: gzLines,
    content_length: c.req.header('content-length') ?? null,
    chunked:
      (c.req.header('transfer-encoding') ?? '').toLowerCase() === 'chunked',
  }
  return c.body(null, 200, { etag: `"${md5.digest('hex')}"` })
})

function parseJson(body: Buffer): any {
  try {
    return JSON.parse(body.toString() || '{}')
  } catch {
    return undefined
  }
}

vendor.post('/slack/:tag/*', async (c) => {
  const body = await readBody(c)
  countPath(c)
  const tag = tagOf(c.get('vendor'), c.req.param('tag'))
  const post = body.length > MAX_POST_BYTES ? undefined : parseJson(body)
  tag.posts = [
    ...tag.posts,
    post === undefined ? { unparsed_bytes: body.length } : post,
  ].slice(-10)
  return c.json({ ok: true })
})

function keepFiles(list: ReceivedFile[], received: ReceivedFile[]) {
  if (list.length + received.length > MAX_FILES) {
    refuse(400, `At most ${MAX_FILES} received files`)
  }
  list.push(...received)
}

function multipartHook(
  v: Vendor,
  tagName: string | undefined,
  shape: HookShape,
  read: ReturnType<ReturnType<typeof multipartReader>['end']>,
) {
  if ('tooMany' in read) refuse(400, `At most ${MAX_NAMES} form parts`)
  if ('problem' in read) {
    refuse(400, `The multipart body cannot be read: ${read.problem}`)
  }
  const { parts } = read as { parts: MultipartPart[] }
  const received: ReceivedFile[] = []
  const values: Record<string, string> = dict()
  for (const part of parts) {
    const name = part.name.slice(0, 200)
    if ('filename' in part) {
      received.push({ ...part, name, filename: part.filename.slice(0, 200) })
    } else if (part.value !== null) {
      values[name] = part.value // short text parts only (test data)
    }
  }
  shape.parts = parts.slice(0, 40).map((part) => part.name.slice(0, 200))
  shape.values = values
  const multipart = (v.stats.hook_multipart ??= [])
  if (multipart.length >= MAX_FILES) {
    refuse(400, `At most ${MAX_FILES} multipart webhooks`)
  }
  // A tagged delivery counts only under its tag.
  if (tagName) {
    const tag = tagOf(v, tagName)
    keepFiles(tag.files, received)
    tag.hooks++
  } else {
    keepFiles(v.stats.hook_files, received)
    count(v, v.stats.hook_events, 'multipart', MAX_NAMES, 'events')
    v.stats.hooks++
  }
  multipart.push(values)
}

function jsonHook(v: Vendor, tagName: string | undefined, body: Buffer) {
  const event = parseJson(body) ?? {}
  const name = String(event.event || event.event_type || '?').slice(0, 200)
  const payload =
    event.payload && typeof event.payload === 'object' ? event.payload : {}
  const records: any[] | null = Array.isArray(payload.records)
    ? payload.records
    : null
  if (!tagName) {
    count(v, v.stats.hook_events, name, MAX_NAMES, 'events')
    v.stats.hooks++
    if (records) {
      v.stats.records += records.length
      const by = (v.stats.records_by_event ??= dict<number>())
      count(v, by, name, MAX_NAMES, 'events', records.length)
    }
    return
  }
  const tag = tagOf(v, tagName)
  const run = payload.sync_job_run_id || payload.sync_job_run?.id || '-'
  count(v, tag.events, name, MAX_NAMES, 'events')
  count(
    v,
    tag.records_by_run,
    `${String(run).slice(0, 200)}:${name}`,
    MAX_NAMES,
    'sync job runs under a tag',
    records?.length ?? 0,
  )
  tag.hooks++
  // The last few payloads' first records (test data).
  if (records?.length) {
    const first =
      JSON.stringify(records[0]).length > MAX_POST_BYTES
        ? { id: String(records[0]?.id).slice(0, 200) }
        : records[0]
    tag.first_records = [...(tag.first_records ?? []), first].slice(-5)
  }
}

vendor.post('/hook/:tag?', async (c) => {
  const v = c.get('vendor')
  const type = c.req.header('content-type') ?? ''
  // A file part is hashed as it arrives; only a JSON webhook is kept whole.
  const form = type.toLowerCase().startsWith('multipart/')
    ? multipartReader(type, MAX_NAMES)
    : null
  const json: Uint8Array[] = []
  const bytes = await readParts(c, (part) =>
    form ? form.write(part) : json.push(part),
  )
  countPath(c)
  // The last 20 webhooks' shapes, to diagnose a delivery (no bodies).
  const shape: HookShape = {
    content_type: type.split(';')[0].slice(0, 200),
    bytes,
  }
  v.stats.hook_shapes = [...v.stats.hook_shapes, shape].slice(-20)
  const tag = c.req.param('tag')
  if (form) multipartHook(v, tag, shape, form.end())
  else jsonHook(v, tag, Buffer.concat(json))
  return c.json({ ok: true })
})

vendor.post('/oauth/token', async (c) => {
  const v = c.get('vendor')
  const form = new URLSearchParams((await readBody(c)).toString())
  countPath(c)
  if (
    form.get('grant_type') !== 'refresh_token' ||
    !form.get('refresh_token')
  ) {
    v.stats.token_refused++
    return c.json({ error: 'invalid_grant' }, 400)
  }
  if (v.tokens.size >= MAX_TOKENS) refuse(400, `At most ${MAX_TOKENS} tokens`)
  const token = `mock-at-${randomBytes(12).toString('hex')}`
  v.tokens.add(token)
  v.stats.token_calls++
  return c.json({
    access_token: token,
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: `mock-rt-${randomBytes(12).toString('hex')}`,
  })
})

vendor.all('*', async (c) => {
  // A GET was counted by the key check above.
  if (c.req.method !== 'GET') {
    await readParts(c)
    countPath(c)
  }
  return c.json({ error: 'not found' }, 404)
})

router.route('/:vendor/v', vendor)

export default router
