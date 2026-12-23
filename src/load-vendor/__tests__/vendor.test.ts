import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import server from '../../index'
import db from '../../config/database'
import { ApiKeyService } from '../../apiKeys/apiKeyService'
import {
  dropOldVendors,
  MAX_BODY_BYTES,
  MAX_TAGS,
  MAX_UNPACKED_BYTES,
  MAX_VENDORS,
  VENDOR_IDLE_MS,
  VENDOR_TTL_MS,
} from '../vendorRouter'

const BASE = 'http://localhost/load-vendor/vendors'
let key: string
let otherKey: string

async function newKey(slug: string) {
  const org = db
    .query(`INSERT INTO organizations (name, slug) VALUES (?, ?) RETURNING id`)
    .get(slug, slug) as { id: number }
  const user = db
    .query(
      `INSERT INTO users (email, name, organization_id, role) VALUES (?, 'V', ?, 'admin') RETURNING id`,
    )
    .get(`${slug}@vendor.test`, org.id) as { id: number }
  return (await new ApiKeyService(db).createForUser(user.id)).key
}

beforeAll(async () => {
  key = await newKey('vendor-a')
  otherKey = await newKey('vendor-b')
})

type Init = {
  method?: string
  headers?: Record<string, string>
  body?: BodyInit
}
const send = (path: string, init: Init = {}) =>
  server.fetch(new Request(BASE + path, init as RequestInit))
const manage = (method: string, path = '', body?: unknown, k = key) =>
  send(path, {
    method,
    headers: { 'x-api-key': k },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const opened: string[] = []
async function open(body?: unknown) {
  const res = await manage('POST', '', body)
  expect(res.status).toBe(201)
  const { data } = (await res.json()) as any
  opened.push(data.id)
  return {
    id: data.id as string,
    v: (path: string, init: Init = {}) =>
      send(`/${data.id}/v${path}`, {
        ...init,
        headers: { 'x-api-key': data.vendor_key, ...init.headers },
      }),
    noKey: (path: string, init: Init = {}) =>
      send(`/${data.id}/v${path}`, init),
    stats: async () =>
      ((await (await manage('GET', `/${data.id}/stats`)).json()) as any).data,
  }
}
afterEach(async () => {
  for (const id of opened.splice(0)) await manage('DELETE', `/${id}`)
})

describe('vendor runs', () => {
  test('making, listing, reading and ending one need an API key', async () => {
    const run = await open({ name: 'mine' })
    for (const [method, path] of [
      ['POST', ''],
      ['GET', ''],
      ['GET', `/${run.id}/stats`],
      ['DELETE', `/${run.id}`],
      ['GET', `/${run.id}/v`],
    ]) {
      expect((await send(path, { method })).status).toBe(401)
    }
    const list = await manage('GET')
    const { data } = (await list.json()) as any
    expect(data).toHaveLength(1)
    expect(Object.keys(data[0]).sort()).toEqual([
      'created_at',
      'id',
      'last_call_at',
      'name',
    ])
    expect(data[0].name).toBe('mine')
  })

  test('another organization cannot see, read or end a run', async () => {
    const run = await open()
    const list = await manage('GET', '', undefined, otherKey)
    expect(await list.json()).toEqual({ data: [] })
    for (const [method, path] of [
      ['GET', `/${run.id}/stats`],
      ['DELETE', `/${run.id}`],
    ]) {
      expect((await manage(method, path, undefined, otherKey)).status).toBe(404)
    }
    expect((await run.v('/contacts')).status).toBe(200)
  })

  test('a run too many gets a 429 and ends no other run', async () => {
    for (let i = 0; i < MAX_VENDORS; i++) await open()
    expect((await manage('POST')).status).toBe(429)
    const { data } = (await (await manage('GET')).json()) as any
    expect(data).toHaveLength(MAX_VENDORS)
  })

  test('a run ends 2 idle hours after its last call', async () => {
    const now = Date.now()
    const idle = await open()
    dropOldVendors(now + VENDOR_IDLE_MS - 1000)
    expect((await idle.v('/contacts')).status).toBe(200)
    dropOldVendors(Date.now() + VENDOR_IDLE_MS + 1000)
    expect((await idle.v('/contacts')).status).toBe(404)
    expect((await manage('GET', `/${idle.id}/stats`)).status).toBe(404)
  })

  test('a run in use still ends 12 hours after its start', async () => {
    const run = await open()
    const start = Date.now()
    const clock = Date.now
    try {
      for (let h = 1; h <= 11; h++) {
        Date.now = () => start + h * 60 * 60 * 1000
        expect((await run.v('/contacts')).status).toBe(200)
      }
      Date.now = () => start + VENDOR_TTL_MS + 1000
      expect((await run.v('/contacts')).status).toBe(404)
    } finally {
      Date.now = clock
    }
  })

  test('refuses unknown and invalid settings', async () => {
    for (const body of [
      { totl: 5 },
      { total: -1 },
      { total: '5x' },
      { delay_ms: 1e9 },
      { file_bytes: MAX_BODY_BYTES + 1 },
      { name: '' },
      [],
    ]) {
      expect((await manage('POST', '', body)).status).toBe(400)
    }
  })
})

describe('the vendor', () => {
  test('its GETs need its own key or a token it issued', async () => {
    const run = await open()
    for (const path of ['/contacts', '/contacts/1', '/files/1', '/action/a']) {
      expect((await run.noKey(path)).status).toBe(401)
      const wrong = await run.noKey(path, { headers: { 'x-api-key': key } })
      expect(wrong.status).toBe(401)
      expect((await run.v(path)).status).toBe(200)
    }
    const bad = await run.noKey('/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'password' }),
    })
    expect(bad.status).toBe(400)
    const res = await run.noKey('/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'r',
      }),
    })
    const token = ((await res.json()) as any).access_token
    const headers = { authorization: `Bearer ${token}` }
    expect((await run.noKey('/contacts', { headers })).status).toBe(200)
    // Not on another run.
    const other = await open()
    expect((await other.noKey('/contacts', { headers })).status).toBe(401)
    const s = await run.stats()
    expect([s.unauthorized, s.bearer_calls]).toEqual([8, 1])
    expect([s.token_calls, s.token_refused]).toEqual([1, 1])
  })

  test('pages contacts and refuses a page it cannot read', async () => {
    const run = await open({ total: 7 })
    const page = async (q: string) =>
      (await (await run.v(`/contacts${q}`)).json()) as any
    const ids = (p: any) => p.data.map((r: any) => r.id)
    expect(ids(await page('?page=2&per_page=5'))).toEqual(['6', '7'])
    expect(ids(await page('?page=3&per_page=5'))).toEqual([])
    expect((await page('?total=200&per_page=500')).data).toHaveLength(100)
    expect((await page('?pad=900')).data[0].notes).toHaveLength(900)
    expect((await run.v('/contacts?page=x')).status).toBe(400)
    expect((await run.v('/contacts/x')).status).toBe(400)
  })

  test('hashes uploads as they stream and counts gzip lines', async () => {
    const run = await open()
    const put = (path: string, body: BodyInit) =>
      run.noKey(`/s3${path}`, { method: 'PUT', body })
    const text = new TextEncoder().encode('hello')
    await put('/b/plain', text)
    const gz = gzipSync('{"a":1}\n\n{"a":2}\n  \n{"a":3}')
    await put(
      '/b/one-byte-parts.gz',
      new ReadableStream({
        start(c) {
          for (const byte of gz) c.enqueue(new Uint8Array([byte]))
          c.close()
        },
      }),
    )
    await put('/b/broken.gz', new Uint8Array(gz.subarray(0, 20)))
    const { s3 } = await run.stats()
    expect(s3['/s3/b/plain']).toMatchObject({
      bytes: 5,
      sha256: createHash('sha256').update(text).digest('hex'),
      gz_lines: null,
    })
    expect(s3['/s3/b/one-byte-parts.gz']).toMatchObject({
      bytes: gz.length,
      sha256: createHash('sha256').update(gz).digest('hex'),
      gz_lines: 3,
    })
    expect(s3['/s3/b/broken.gz'].gz_lines).toBe(-1)
  })

  test('gives up on a small gzip body that unpacks past the limit', async () => {
    const run = await open()
    const big = Buffer.alloc(MAX_UNPACKED_BYTES + 1024 * 1024, 'a\n')
    const bomb = gzipSync(big)
    expect(bomb.length).toBeLessThan(1024 * 1024)
    const ok = gzipSync(big.subarray(0, 1024 * 1024))
    for (const [name, body] of [
      ['bomb', bomb],
      ['ok', ok],
    ] as const) {
      const res = await run.noKey(`/s3/b/${name}`, {
        method: 'PUT',
        body: new Uint8Array(body),
      })
      expect(res.status).toBe(200)
    }
    const { s3 } = await run.stats()
    expect(s3['/s3/b/bomb'].gz_lines).toBe(-1)
    expect(s3['/s3/b/bomb'].bytes).toBe(bomb.length)
    expect(s3['/s3/b/ok'].gz_lines).toBe(512 * 1024)
  })

  test('refuses a body over the limit, also one with no length', async () => {
    const run = await open()
    const part = new Uint8Array(1024 * 1024)
    const endless = () => {
      let sent = 0
      return new ReadableStream({
        pull(c) {
          if (sent++ > MAX_BODY_BYTES / part.length) c.close()
          else c.enqueue(part)
        },
      })
    }
    for (const [method, path] of [
      ['PUT', '/s3/b/k'],
      ['POST', '/hook'],
      ['POST', '/hook500/a'],
    ]) {
      const res = await run.noKey(path, { method, body: endless() })
      expect(res.status).toBe(413)
    }
    expect((await run.stats()).hooks).toBe(0)
  })

  test('refuses and counts a call below a refusing address too', async () => {
    const run = await open()
    // An OTLP sender posts to <address>/v1/logs.
    for (const [path, method, status] of [
      ['/obs503/a', 'POST', 503],
      ['/obs503/a/v1/logs', 'POST', 503],
      ['/obs503/a/bucket/key.gz', 'PUT', 503],
      ['/hook500/b', 'POST', 500],
      ['/hook500/b/c', 'POST', 500],
      ['/slack/s/x', 'POST', 200],
    ] as const) {
      const res = await run.noKey(path, { method, body: '{}' })
      expect([path, res.status]).toEqual([path, status])
    }
    const { tags } = await run.stats()
    expect(tags.a.attempts).toBe(3)
    expect(tags.b.attempts).toBe(2)
    expect(tags.s.posts).toHaveLength(1)
  })

  test('says so when a run has too many tags, and still counts the known ones', async () => {
    const run = await open()
    const hook = (tag: string) =>
      run.noKey(`/hook/${tag}`, { method: 'POST', body: '{}' })
    expect((await hook('constructor')).status).toBe(200)
    for (let i = 1; i < MAX_TAGS; i++) await hook(`t${i}`)
    expect((await hook('one-too-many')).status).toBe(400)
    expect((await hook('constructor')).status).toBe(200)
    const { tags } = await run.stats()
    expect(Object.keys(tags)).toHaveLength(MAX_TAGS)
    expect(tags.constructor.hooks).toBe(2)
  })

  test('counts webhooks by event, tag and sync job run', async () => {
    const run = await open()
    const event = (n: number) =>
      JSON.stringify({
        event: 'sync_job_run:record',
        payload: {
          sync_job_run: { id: 'r1' },
          records: Array.from({ length: n }, (_, i) => ({ id: i })),
        },
      })
    await run.noKey('/hook', { method: 'POST', body: event(2) })
    await run.noKey('/hook/t', { method: 'POST', body: event(3) })
    await run.noKey('/hook/t', { method: 'POST', body: event(4) })
    const form = new FormData()
    form.set('size', '3')
    form.set('file', new File(['abc'], 'a.bin'))
    await run.noKey('/hook', { method: 'POST', body: form })
    const s = await run.stats()
    expect(s.hooks).toBe(2)
    expect(s.records_by_event).toEqual({ 'sync_job_run:record': 2 })
    expect(s.hook_events).toEqual({ 'sync_job_run:record': 1, multipart: 1 })
    expect(s.tags.t.records_by_run).toEqual({ 'r1:sync_job_run:record': 7 })
    expect(s.hook_files).toEqual([
      {
        name: 'file',
        filename: 'a.bin',
        bytes: 3,
        sha256: createHash('sha256').update('abc').digest('hex'),
      },
    ])
    expect(s.hook_shapes.at(-1)).toMatchObject({
      content_type: 'multipart/form-data',
      parts: ['size', 'file'],
      values: { size: '3' },
    })
  })
})
