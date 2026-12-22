import { beforeAll, describe, expect, test } from 'bun:test'
import server from '../../index'
import db from '../../config/database'
import { ApiKeyService } from '../../apiKeys/apiKeyService'
import { MAX_RUNS } from '../loadVendorRouter'

const BASE = 'http://localhost/load-vendor'
let key: string

beforeAll(async () => {
  const org = db
    .query(
      `INSERT INTO organizations (name, slug) VALUES ('Load', 'load') RETURNING id`,
    )
    .get() as { id: number }
  const user = db
    .query(
      `INSERT INTO users (email, name, organization_id, role) VALUES ('load@load.test', 'Load', ?, 'admin') RETURNING id`,
    )
    .get(org.id) as { id: number }
  key = (await new ApiKeyService(db).createForUser(user.id)).key
})

function call(method: string, path: string, body?: unknown, withKey = true) {
  return server.fetch(
    new Request(BASE + path, {
      method,
      headers: {
        ...(withKey ? { 'x-api-key': key } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body:
        body === undefined
          ? undefined
          : typeof body === 'string'
            ? body
            : JSON.stringify(body),
    }),
  )
}

async function newRun() {
  const res = await call('POST', '/runs')
  expect(res.status).toBe(201)
  return ((await res.json()) as any).data.id as string
}
const stats = async (run: string) =>
  ((await (await call('GET', `/runs/${run}/stats`)).json()) as any).data

describe('load vendor', () => {
  test('needs an API key everywhere but on the webhook', async () => {
    const run = await newRun()
    for (const [method, path] of [
      ['POST', '/runs'],
      ['GET', `/runs/${run}/items?item=1`],
      ['GET', `/runs/${run}/items/1`],
      ['GET', `/runs/${run}/stats`],
      ['DELETE', `/runs/${run}`],
      ['GET', `/runs/${run}/hooks/a`],
      ['POST', `/runs/${run}/hooks/a/b`],
    ]) {
      expect((await call(method, path, undefined, false)).status).toBe(401)
    }
    const hook = await call('POST', `/runs/${run}/hooks/a`, {}, false)
    expect(hook.status).toBe(200)
    const unknown = await call('POST', '/runs/nope/hooks/a', {}, false)
    expect(unknown.status).toBe(404)
    await call('DELETE', `/runs/${run}`)
  })

  test('serves 100, 50 and 0 rows, 40 calls at once with no rate limit', async () => {
    const run = await newRun()
    const pages = await Promise.all(
      [1, 2, 3].map(
        async (p) =>
          (
            (await (
              await call('GET', `/runs/${run}/items?item=7&page=${p}`)
            ).json()) as any
          ).data,
      ),
    )
    expect(pages.map((d) => d.length)).toEqual([100, 50, 0])
    expect(new Set(pages.flat().map((r: any) => r.id)).size).toBe(150)

    const many = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const res = await call('GET', `/runs/${run}/items/${i + 1}`)
        return [res.status, ((await res.json()) as any).data.id]
      }),
    )
    expect(many).toEqual(
      Array.from({ length: 40 }, (_, i) => [200, `${i + 1}-1`]),
    )
    const s = await stats(run)
    expect(s.calls).toBe(43)
    expect(s.open).toBe(0)
    expect(s.max_open).toBeGreaterThanOrEqual(40)
    expect(s.by_status).toEqual({ 200: 43 })
    await call('DELETE', `/runs/${run}`)
    expect((await call('GET', `/runs/${run}/stats`)).status).toBe(404)
  })

  test('mode=err refuses items ending in 3, 6 and 9, and counts a caller that leaves', async () => {
    const run = await newRun()
    const get = (i: number) => call('GET', `/runs/${run}/items/${i}?mode=err`)
    const fast = await get(3)
    expect([fast.status, await fast.json()]).toEqual([
      403,
      { error: 'forbidden' },
    ])
    const html = await get(9)
    expect(html.status).toBe(403)
    expect(html.headers.get('content-type')).toBe('text/html')
    expect((await html.text()).length).toBe(8 * 1024 + 13)
    expect((await get(4)).status).toBe(200)

    const started = Date.now()
    const slow = await get(6)
    expect(slow.status).toBe(403)
    expect((await slow.text()).length).toBeGreaterThan(64 * 1024)
    expect(Date.now() - started).toBeGreaterThan(2500)

    const left = await get(16)
    await left.body!.cancel()
    expect((await stats(run)).closed_early).toBe(1)
    await call('DELETE', `/runs/${run}`)
  })

  test('mode=limit answers an item ending in 5 with one 429, then 200', async () => {
    const run = await newRun()
    const get = () => call('GET', `/runs/${run}/items?item=5&mode=limit`)
    const first = await get()
    expect([first.status, first.headers.get('retry-after')]).toEqual([429, '1'])
    expect((await get()).status).toBe(200)
    await call('DELETE', `/runs/${run}`)
  })

  test('counts webhook rows once per id', async () => {
    const run = await newRun()
    const send = (ids: string[]) =>
      call(
        'POST',
        `/runs/${run}/hooks/a`,
        {
          event: 'sync_job_run:record',
          payload: { records: ids.map((id) => ({ id })) },
        },
        false,
      )
    await send(['1', '2'])
    await send(['2', '3'])
    expect((await stats(run)).tags.a).toEqual({
      hooks: 2,
      events: { 'sync_job_run:record': 2 },
      rows: 4,
      unique: 3,
    })
    const bad = await call('POST', `/runs/${run}/hooks/a`, 'not json', false)
    expect(bad.status).toBe(400)
    await call('DELETE', `/runs/${run}`)
  })

  test('refuses bad input and a run past the limit', async () => {
    const ids: string[] = []
    for (let i = 0; i < MAX_RUNS; i++) ids.push(await newRun())
    expect((await call('POST', '/runs')).status).toBe(429)
    for (const q of ['item=1&mode=nope', 'item=x', 'item=1&page=0']) {
      const res = await call('GET', `/runs/${ids[0]}/items?${q}`)
      expect(res.status).toBe(400)
    }
    for (const id of ids) await call('DELETE', `/runs/${id}`)
    await call('DELETE', `/runs/${await newRun()}`)
  })
})
