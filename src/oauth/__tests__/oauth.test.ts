import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import server from '../../index'
import db from '../../config/database'
import { ApiKeyService } from '../../apiKeys/apiKeyService'
import { advanceClock, resetClock } from '../clock'
import { OAuthService } from '../oauthService'

const BASE = 'http://localhost'
const REDIRECT = 'https://app.example.com/callback'

type Client = { id: string; secret: string }

let alice: { id: number; organization_id: number }
let bob: { id: number }
let carol: { id: number; organization_id: number }
let apiKey: string
const apiKeys = new ApiKeyService(db)

beforeAll(async () => {
  const org1 = db
    .query(
      `INSERT INTO organizations (name, slug) VALUES ('Acme', 'acme') RETURNING id`,
    )
    .get() as { id: number }
  const org2 = db
    .query(
      `INSERT INTO organizations (name, slug) VALUES ('Globex', 'globex') RETURNING id`,
    )
    .get() as { id: number }
  const insertUser = db.query(
    `INSERT INTO users (email, name, organization_id, role) VALUES (?, ?, ?, 'admin') RETURNING id, organization_id`,
  )
  alice = insertUser.get('alice@acme.test', 'Alice Doe', org1.id) as any
  bob = insertUser.get('bob@acme.test', 'Bob Roe', org1.id) as any
  carol = insertUser.get('carol@globex.test', 'Carol Poe', org2.id) as any
  apiKey = (await apiKeys.createForUser(alice.id)).key
})

afterEach(() => resetClock())

function call(path: string, init?: RequestInit) {
  return server.fetch(new Request(BASE + path, init))
}

// A fresh API key per call, so the API key rate limit (5 a second) never
// trips while the tests register many clients.
async function newApiKey(userId: number) {
  return (await apiKeys.createForUser(userId)).key
}

async function registerRaw(
  body: Record<string, unknown>,
  userId = alice.id,
): Promise<Response> {
  return call('/oauth/clients', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': await newApiKey(userId),
    },
    body: JSON.stringify(body),
  })
}

let seq = 0
async function register(
  options: string[] = [],
  extra: { userId?: number; redirect_uris?: string[] } = {},
): Promise<Client> {
  seq += 1
  const res = await registerRaw(
    { name: `app${seq}`, options, redirect_uris: extra.redirect_uris },
    extra.userId ?? alice.id,
  )
  expect(res.status).toBe(201)
  const body = await res.json()
  return { id: body.client_id, secret: body.client_secret }
}

function authorizeUrl(profile: string, params: Record<string, string>): string {
  const query = new URLSearchParams({
    response_type: 'code',
    redirect_uri: REDIRECT,
    state: 'st-1',
    scope: 'read write',
    ...params,
  })
  return `/oauth/${profile}/authorize?${query}`
}

// Runs the authorize step with auto_approve and returns the callback URL.
async function authorize(
  profile: string,
  params: Record<string, string>,
): Promise<URL> {
  const res = await call(
    authorizeUrl(profile, { auto_approve: '1', ...params }),
  )
  expect(res.status).toBe(302)
  return new URL(res.headers.get('location') as string)
}

async function getCode(
  profile: string,
  client: Client,
  params: Record<string, string> = {},
) {
  const callback = await authorize(profile, { client_id: client.id, ...params })
  const code = callback.searchParams.get('code')
  expect(code).toBeTruthy()
  return code as string
}

type TokenOptions = {
  json?: boolean
  basic?: boolean
  accept?: string
}

function basicHeader(id: string, secret: string) {
  return (
    'Basic ' +
    Buffer.from(
      `${encodeURIComponent(id)}:${encodeURIComponent(secret)}`,
    ).toString('base64')
  )
}

async function postForm(
  path: string,
  body: Record<string, string>,
  options: TokenOptions & { client?: Client } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (options.basic && options.client) {
    headers.authorization = basicHeader(
      options.client.id,
      options.client.secret,
    )
  }
  if (options.accept) headers.accept = options.accept
  let payload: string
  if (options.json) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  } else {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    payload = new URLSearchParams(body).toString()
  }
  return call(path, { method: 'POST', headers, body: payload })
}

// Token endpoint call with the client's credentials (body, or Basic).
function token(
  profile: string,
  client: Client,
  body: Record<string, string>,
  options: TokenOptions = {},
) {
  const credentials = options.basic
    ? {}
    : { client_id: client.id, client_secret: client.secret }
  return postForm(
    `/oauth/${profile}/token`,
    { ...credentials, ...body },
    { ...options, client },
  )
}

function exchange(
  profile: string,
  client: Client,
  code: string,
  extra: Record<string, string> = {},
  options: TokenOptions = {},
) {
  return token(
    profile,
    client,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      ...extra,
    },
    options,
  )
}

function refresh(
  profile: string,
  client: Client,
  refreshToken: string,
  options: TokenOptions = {},
) {
  return token(
    profile,
    client,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    options,
  )
}

async function connect(
  profile: string,
  client: Client,
  params: Record<string, string> = {},
) {
  const code = await getCode(profile, client, params)
  const res = await exchange(profile, client, code)
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, any>
}

function userinfo(profile: string, accessToken: string) {
  return call(`/oauth/${profile}/userinfo`, {
    headers: { authorization: `Bearer ${accessToken}` },
  })
}

function revoke(profile: string, client: Client, tokenValue: string) {
  return postForm(`/oauth/${profile}/revoke`, {
    token: tokenValue,
    client_id: client.id,
    client_secret: client.secret,
  })
}

function postConsent(profile: string, fields: Record<string, string>) {
  return call(`/oauth/${profile}/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code',
      redirect_uri: REDIRECT,
      ...fields,
    }).toString(),
  })
}

const verifier = 'v'.repeat(20) + 'A-._~' + 'x'.repeat(30)
const s256 = createHash('sha256').update(verifier).digest('base64url')

describe('client registration', () => {
  test('returns client_id with the options, a secret, and the redirect list', async () => {
    const res = await registerRaw({
      name: 'truto-staging',
      options: ['ttl-120', 'fail-refresh-after-3'],
      redirect_uris: ['https://app.example.com/callback'],
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.client_id).toMatch(
      /^truto-staging__ttl-120__fail-refresh-after-3__[A-Za-z0-9]{12}$/,
    )
    expect(body.client_secret).toStartWith('mockoauth_cs_')
    expect(body.redirect_uris).toEqual(['https://app.example.com/callback'])
    expect(body.organization_id).toBe(alice.organization_id)
    expect(body.user_id).toBe(alice.id)
  })

  test('options may also be one string joined with "__"', async () => {
    const res = await registerRaw({ name: 'x', options: 'ttl-30__token-500' })
    expect(res.status).toBe(201)
    expect((await res.json()).options).toEqual(['ttl-30', 'token-500'])
  })

  test('refuses bad names, options and redirect URLs', async () => {
    for (const body of [
      {},
      { name: 'has__double' },
      { name: '<b>' },
      { name: 'ok', options: ['bogus-1'] },
      { name: 'ok', options: ['ttl-0'] },
      { name: 'ok', options: ['ttl-1', 'ttl-2'] },
      { name: 'ok', redirect_uris: ['http://evil.example.com/cb'] },
      { name: 'ok', redirect_uris: 'https://a.example.com' },
    ]) {
      const res = await registerRaw(body)
      expect(res.status).toBe(400)
    }
  })

  test('needs an API key; a Bearer token cannot register clients', async () => {
    const none = await call('/oauth/clients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    })
    expect(none.status).toBe(401)

    const body = await connect('standard', await register())
    const bearer = await call('/oauth/clients', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${body.access_token}`,
      },
      body: JSON.stringify({ name: 'x' }),
    })
    expect(bearer.status).toBe(403)
  })

  test("list shows the key user's clients without secrets; delete revokes", async () => {
    const key = await newApiKey(bob.id)
    const client = await register([], { userId: bob.id })
    const list = await call('/oauth/clients', { headers: { 'x-api-key': key } })
    const data = (await list.json()).data
    const listed = data.find((c: any) => c.client_id === client.id)
    expect(listed).toBeTruthy()
    expect(listed.client_secret).toBeUndefined()

    const tokens = await connect('standard', client)
    const otherUser = await call(`/oauth/clients/${client.id}`, {
      method: 'DELETE',
      headers: { 'x-api-key': await newApiKey(alice.id) },
    })
    expect(otherUser.status).toBe(404)

    const deleted = await call(`/oauth/clients/${client.id}`, {
      method: 'DELETE',
      headers: { 'x-api-key': await newApiKey(bob.id) },
    })
    expect(deleted.status).toBe(204)
    expect((await userinfo('standard', tokens.access_token)).status).toBe(401)
    const after = await refresh('standard', client, tokens.refresh_token)
    expect(after.status).toBe(401)
    expect((await after.json()).error).toBe('invalid_client')
  })
})

describe('unregistered clients', () => {
  test('authorize answers 400 with no redirect', async () => {
    for (const id of ['never-registered', 'x__ttl-5', 'a'.repeat(5000)]) {
      const res = await call(
        authorizeUrl('standard', { client_id: id, auto_approve: '1' }),
      )
      expect(res.status).toBe(400)
      expect(res.headers.get('location')).toBeNull()
    }
  })

  test('token and revoke answer invalid_client', async () => {
    const fake = { id: 'never-registered', secret: 'whatever' }
    const res = await token('standard', fake, {
      grant_type: 'client_credentials',
    })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('invalid_client')
    expect((await revoke('standard', fake, 'x')).status).toBe(401)
  })

  test('a wrong secret is invalid_client', async () => {
    const client = await register()
    const res = await token(
      'standard',
      { id: client.id, secret: 'wrong' },
      { grant_type: 'client_credentials' },
    )
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('invalid_client')
  })
})

describe('authorize', () => {
  test("consent page lists only the client organization's users, preselects the registering user", async () => {
    const res = await call(
      authorizeUrl('standard', { client_id: (await register()).id }),
    )
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('value="approve"')
    expect(html).toContain('value="deny"')
    expect(html).toContain(`<option value="${alice.id}" selected>`)
    expect(html).toContain(`<option value="${bob.id}"`)
    expect(html).not.toContain('carol@globex.test')
    expect(res.headers.get('content-security-policy')).toContain(
      "frame-ancestors 'none'",
    )
    expect(res.headers.get('x-frame-options')).toBe('DENY')
  })

  test('escapes HTML in state and scope on the consent page', async () => {
    const res = await call(
      authorizeUrl('standard', {
        client_id: (await register()).id,
        state: '"><script>alert(1)</script>',
        scope: '<img src=x onerror=alert(2)>',
      }),
    )
    const html = await res.text()
    expect(html).not.toContain('<script>alert(1)')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;')
  })

  test('login_hint picks a user of the same organization', async () => {
    const client = await register()
    const page = await call(
      authorizeUrl('standard', {
        client_id: client.id,
        login_hint: 'bob@acme.test',
      }),
    )
    expect(await page.text()).toContain(`<option value="${bob.id}" selected>`)

    const body = await connect('standard', client, {
      login_hint: 'bob@acme.test',
    })
    const info = await userinfo('standard', body.access_token).then((r) =>
      r.json(),
    )
    expect(info.user_id).toBe(bob.id)
  })

  test('login_hint and user_id from another organization are refused', async () => {
    const client = await register()
    for (const extra of [{}, { auto_approve: '1' }]) {
      const res = await call(
        authorizeUrl('standard', {
          client_id: client.id,
          login_hint: 'carol@globex.test',
          ...extra,
        }),
      )
      expect(res.status).toBe(400)
      expect(res.headers.get('location')).toBeNull()
    }

    const posted = await postConsent('standard', {
      client_id: client.id,
      user_id: String(carol.id),
      decision: 'approve',
    })
    expect(posted.status).toBe(400)
    expect(posted.headers.get('location')).toBeNull()
  })

  test('Approve redirects with code and state for the chosen user', async () => {
    const client = await register()
    const res = await postConsent('standard', {
      client_id: client.id,
      state: 'abc',
      scope: 'read',
      user_id: String(bob.id),
      decision: 'approve',
    })
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location') as string)
    expect(location.origin + location.pathname).toBe(REDIRECT)
    expect(location.searchParams.get('state')).toBe('abc')
    const body = await exchange(
      'standard',
      client,
      location.searchParams.get('code') as string,
    ).then((r) => r.json())
    const info = await userinfo('standard', body.access_token).then((r) =>
      r.json(),
    )
    expect(info.user_id).toBe(bob.id)
  })

  test('Deny redirects with error=access_denied and the state', async () => {
    const res = await postConsent('standard', {
      client_id: (await register()).id,
      state: 'xyz',
      decision: 'deny',
    })
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location') as string)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('state')).toBe('xyz')
    expect(location.searchParams.get('code')).toBeNull()
  })

  test('without a redirect list: refuses URLs that are not https or local http', async () => {
    const client = await register()
    for (const bad of [
      'http://app.example.com/cb',
      'javascript:alert(1)',
      'ftp://example.com/cb',
      'https://app.example.com/cb#frag',
      'not a url',
      '',
    ]) {
      const res = await call(
        authorizeUrl('standard', { client_id: client.id, redirect_uri: bad }),
      )
      expect(res.status).toBe(400)
      expect(res.headers.get('location')).toBeNull()
    }
    for (const good of [
      'http://localhost:8080/cb',
      'http://127.0.0.1/cb',
      'https://anything.example.org/x?y=1',
    ]) {
      const location = await authorize('standard', {
        client_id: client.id,
        redirect_uri: good,
      })
      expect(location.searchParams.get('code')).toBeTruthy()
      if (good.includes('y=1')) expect(location.searchParams.get('y')).toBe('1')
    }
  })

  test('with a redirect list: only those URLs, and errors go only there', async () => {
    const client = await register([], {
      redirect_uris: ['https://allowed.example.com/cb'],
    })
    const other = await call(
      authorizeUrl('standard', {
        client_id: client.id,
        redirect_uri: 'https://other.example.com/cb',
        response_type: 'token',
      }),
    )
    expect(other.status).toBe(400)
    expect(other.headers.get('location')).toBeNull()

    const allowed = await call(
      authorizeUrl('standard', {
        client_id: client.id,
        redirect_uri: 'https://allowed.example.com/cb',
        response_type: 'token',
      }),
    )
    expect(allowed.status).toBe(302)
    const location = new URL(allowed.headers.get('location') as string)
    expect(location.host).toBe('allowed.example.com')
    expect(location.searchParams.get('error')).toBe('unsupported_response_type')
  })

  test('unknown profile is 404', async () => {
    const res = await call(
      authorizeUrl('nope', { client_id: (await register()).id }),
    )
    expect(res.status).toBe(404)
  })
})

describe('authorization_code grant', () => {
  test('standard response shape', async () => {
    const client = await register()
    const res = await exchange(
      'standard',
      client,
      await getCode('standard', client),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body.access_token).toStartWith('mockoauth_at_')
    expect(body.refresh_token).toStartWith('mockoauth_rt_')
    expect(body.token_type).toBe('Bearer')
    expect(body.expires_in).toBe(300)
    expect(body.scope).toBe('read write')
  })

  test('a code works once; reuse is refused and revokes its tokens', async () => {
    const client = await register()
    const code = await getCode('standard', client)
    const first = await exchange('standard', client, code).then((r) => r.json())
    expect((await userinfo('standard', first.access_token)).status).toBe(200)

    const second = await exchange('standard', client, code)
    expect(second.status).toBe(400)
    expect((await second.json()).error).toBe('invalid_grant')
    expect((await userinfo('standard', first.access_token)).status).toBe(401)
  })

  test('redirect_uri must match the authorize request', async () => {
    const client = await register()
    const res = await exchange(
      'standard',
      client,
      await getCode('standard', client),
      {
        redirect_uri: 'https://other.example.com/cb',
      },
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
  })

  test('a code expires after 5 minutes', async () => {
    const client = await register()
    const code = await getCode('standard', client)
    advanceClock(5 * 60 * 1000 + 1000)
    const res = await exchange('standard', client, code)
    expect(res.status).toBe(400)
    expect((await res.json()).error_description).toContain('expired')
  })

  test('a code issued to one client cannot be used by another', async () => {
    const code = await getCode('standard', await register())
    const res = await exchange('standard', await register(), code)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
  })

  test('PKCE S256: the right verifier passes, a wrong or missing one fails', async () => {
    const client = await register()
    const pkce = { code_challenge: s256, code_challenge_method: 'S256' }

    const ok = await exchange(
      'standard',
      client,
      await getCode('standard', client, pkce),
      {
        code_verifier: verifier,
      },
    )
    expect(ok.status).toBe(200)

    const wrong = await exchange(
      'standard',
      client,
      await getCode('standard', client, pkce),
      { code_verifier: 'w'.repeat(50) },
    )
    expect(wrong.status).toBe(400)
    expect((await wrong.json()).error).toBe('invalid_grant')

    const missing = await exchange(
      'standard',
      client,
      await getCode('standard', client, pkce),
    )
    expect(missing.status).toBe(400)
    expect((await missing.json()).error).toBe('invalid_grant')
  })

  test('PKCE plain passes with the same value', async () => {
    const client = await register()
    const code = await getCode('standard', client, {
      code_challenge: verifier,
      code_challenge_method: 'plain',
    })
    expect(
      (await exchange('standard', client, code, { code_verifier: verifier }))
        .status,
    ).toBe(200)
  })

  test('PKCE with an unsupported method is sent back as invalid_request', async () => {
    const res = await call(
      authorizeUrl('standard', {
        client_id: (await register()).id,
        code_challenge: s256,
        code_challenge_method: 'S512',
      }),
    )
    expect(res.status).toBe(302)
    expect(
      new URL(res.headers.get('location') as string).searchParams.get('error'),
    ).toBe('invalid_request')
  })
})

describe('client authentication', () => {
  test('HTTP Basic and JSON bodies both work', async () => {
    const client = await register(['ttl-60'])
    const basic = await exchange(
      'standard',
      client,
      await getCode('standard', client),
      {},
      { basic: true },
    )
    expect(basic.status).toBe(200)
    const json = await exchange(
      'standard',
      client,
      await getCode('standard', client),
      {},
      { json: true },
    )
    expect(json.status).toBe(200)
    expect((await json.json()).expires_in).toBe(60)
  })

  test('a missing secret is invalid_client', async () => {
    const client = await register()
    const res = await postForm('/oauth/standard/token', {
      grant_type: 'client_credentials',
      client_id: client.id,
    })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('invalid_client')
  })

  test('quickbooks takes HTTP Basic only', async () => {
    const client = await register()
    const code = await getCode('quickbooks', client)
    expect((await exchange('quickbooks', client, code)).status).toBe(401)
    const basic = await exchange(
      'quickbooks',
      client,
      code,
      {},
      { basic: true },
    )
    expect(basic.status).toBe(200)
  })

  test('unknown and missing grant types', async () => {
    const client = await register()
    const unknown = await token('standard', client, { grant_type: 'password' })
    expect(unknown.status).toBe(400)
    expect((await unknown.json()).error).toBe('unsupported_grant_type')
    const missing = await token('standard', client, {})
    expect((await missing.json()).error).toBe('invalid_request')
  })

  test('a body over 64 KB is refused with 413', async () => {
    const client = await register()
    const res = await token('standard', client, {
      grant_type: 'client_credentials',
      scope: 'x'.repeat(70 * 1024),
    })
    expect(res.status).toBe(413)
  })
})

describe('refresh_token grant', () => {
  test('standard: refresh works and returns the same refresh token', async () => {
    const client = await register()
    const first = await connect('standard', client)
    for (let i = 0; i < 2; i++) {
      const res = await refresh('standard', client, first.refresh_token)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.access_token).not.toBe(first.access_token)
      expect(body.refresh_token).toBe(first.refresh_token)
      expect((await userinfo('standard', body.access_token)).status).toBe(200)
    }
  })

  test('rotating: a new refresh token each time, the old one fails', async () => {
    const client = await register()
    const first = await connect('rotating', client)
    const res = await refresh('rotating', client, first.refresh_token)
    expect(res.status).toBe(200)
    const second = await res.json()
    expect(second.refresh_token).toStartWith('mockoauth_rt_')
    expect(second.refresh_token).not.toBe(first.refresh_token)

    const reuse = await refresh('rotating', client, first.refresh_token)
    expect(reuse.status).toBe(400)
    expect((await reuse.json()).error).toBe('invalid_grant')

    // Without reuse-revokes, the replay does not end the authorization.
    expect(
      (await refresh('rotating', client, second.refresh_token)).status,
    ).toBe(200)
  })

  test('reuse-revokes: replaying a rotated refresh token revokes the authorization', async () => {
    const client = await register(['reuse-revokes'])
    const first = await connect('rotating', client)
    const second = await refresh('rotating', client, first.refresh_token).then(
      (r) => r.json(),
    )
    const replay = await refresh('rotating', client, first.refresh_token)
    expect(replay.status).toBe(400)
    expect((await replay.json()).error_description).toContain('reuse-revokes')
    expect(
      (await refresh('rotating', client, second.refresh_token)).status,
    ).toBe(400)
    expect((await userinfo('rotating', second.access_token)).status).toBe(401)
  })

  test('refresh with a token of another client is refused', async () => {
    const first = await connect('standard', await register())
    const res = await refresh('standard', await register(), first.refresh_token)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
  })

  test('a refresh may narrow scope but not widen it', async () => {
    const client = await register()
    const first = await connect('standard', client)
    const narrow = await token('standard', client, {
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      scope: 'read',
    })
    expect((await narrow.json()).scope).toBe('read')
    const wide = await token('standard', client, {
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      scope: 'read admin',
    })
    expect((await wide.json()).error).toBe('invalid_scope')
  })

  test('quickbooks refresh tokens expire after 101 days', async () => {
    const client = await register()
    const body = await exchange(
      'quickbooks',
      client,
      await getCode('quickbooks', client),
      {},
      { basic: true },
    ).then((r) => r.json())
    advanceClock(8726400 * 1000 + 1000)
    const res = await refresh('quickbooks', client, body.refresh_token, {
      basic: true,
    })
    expect(res.status).toBe(400)
    const error = await res.json()
    expect(error.error).toBe('invalid_grant')
    expect(error.error_description).toContain('expired')
  })
})

describe('client_credentials grant', () => {
  test('acts as the user who registered the client, no refresh token', async () => {
    const client = await register([], { userId: bob.id })
    const res = await token('standard', client, {
      grant_type: 'client_credentials',
      scope: 'admin',
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.refresh_token).toBeUndefined()
    expect(body.scope).toBe('admin')
    const info = await userinfo('standard', body.access_token).then((r) =>
      r.json(),
    )
    expect(info.user_id).toBe(bob.id)
  })
})

describe('profiles', () => {
  test('google: refresh token needs access_type=offline', async () => {
    const body = await connect('google', await register())
    expect(body.refresh_token).toBeUndefined()
    expect(body.access_token).toStartWith('mockoauth_at_')
  })

  test('google: refresh token only on first consent unless prompt=consent', async () => {
    const client = await register()
    const offline = { access_type: 'offline' }
    const first = await connect('google', client, offline)
    expect(first.refresh_token).toStartWith('mockoauth_rt_')
    expect(first.token_type).toBe('Bearer')
    expect(first.expires_in).toBe(300)
    expect(first.id_token).toBeUndefined()

    const second = await connect('google', client, offline)
    expect(second.refresh_token).toBeUndefined()

    const forced = await connect('google', client, {
      ...offline,
      prompt: 'consent',
    })
    expect(forced.refresh_token).toStartWith('mockoauth_rt_')

    // Another user of the same client gets their own first refresh token.
    const bobs = await connect('google', client, {
      ...offline,
      login_hint: 'bob@acme.test',
    })
    expect(bobs.refresh_token).toStartWith('mockoauth_rt_')

    const refreshed = await refresh('google', client, first.refresh_token)
    expect(refreshed.status).toBe(200)
    const body = await refreshed.json()
    expect(body.refresh_token).toBeUndefined()
    expect(body.access_token).toStartWith('mockoauth_at_')
    // The refresh token keeps working.
    expect((await refresh('google', client, first.refresh_token)).status).toBe(
      200,
    )
  })

  test('salesforce: instance_url, id, issued_at, signature, no expires_in', async () => {
    const client = await register()
    const body = await connect('salesforce', client)
    expect(body.instance_url).toBe(BASE)
    expect(body.id).toBe(
      `${BASE}/oauth/salesforce/id/${alice.organization_id}/${alice.id}`,
    )
    expect(body.expires_in).toBeUndefined()
    expect(body.issued_at).toMatch(/^\d{13}$/)
    expect(body.signature).toBe(
      createHmac('sha256', client.secret)
        .update(body.id + body.issued_at)
        .digest('base64'),
    )
    expect(body.refresh_token).toStartWith('mockoauth_rt_')

    const auth = { headers: { authorization: `Bearer ${body.access_token}` } }
    expect((await call(new URL(body.id).pathname, auth)).status).toBe(200)
    // Another user's identity URL, and the route on another profile.
    expect(
      (
        await call(
          `/oauth/salesforce/id/${alice.organization_id}/${bob.id}`,
          auth,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await call(
          `/oauth/standard/id/${alice.organization_id}/${alice.id}`,
          auth,
        )
      ).status,
    ).toBe(404)

    const refreshed = await refresh(
      'salesforce',
      client,
      body.refresh_token,
    ).then((r) => r.json())
    expect(refreshed.refresh_token).toBeUndefined()
    expect(refreshed.instance_url).toBe(BASE)
  })

  test('microsoft: tenant in the path, ext_expires_in, old refresh token still works', async () => {
    const client = await register()
    expect(
      (await call(authorizeUrl('microsoft', { client_id: client.id }))).status,
    ).toBe(404)

    const code = await getCode('microsoft/contoso', client)
    expect((await exchange('microsoft/fabrikam', client, code)).status).toBe(
      400,
    )

    const body = await connect('microsoft/contoso', client)
    expect(body.ext_expires_in).toBe(300)
    expect(body.expires_in).toBe(300)
    expect(body.token_type).toBe('Bearer')

    const refreshed = await refresh(
      'microsoft/contoso',
      client,
      body.refresh_token,
    ).then((r) => r.json())
    expect(refreshed.refresh_token).not.toBe(body.refresh_token)
    expect(
      (await refresh('microsoft/contoso', client, body.refresh_token)).status,
    ).toBe(200)
    expect(
      (await userinfo('microsoft/contoso', refreshed.access_token)).status,
    ).toBe(200)
  })

  test('quickbooks: realmId on the callback, rotating, x_refresh_token_expires_in', async () => {
    const client = await register()
    const callback = await authorize('quickbooks', { client_id: client.id })
    expect(callback.searchParams.get('realmId')).toBe(
      String(alice.organization_id),
    )
    const body = await exchange(
      'quickbooks',
      client,
      callback.searchParams.get('code') as string,
      {},
      { basic: true },
    ).then((r) => r.json())
    expect(body.x_refresh_token_expires_in).toBe(8726400)
    expect(body.token_type).toBe('bearer')

    const next = await refresh('quickbooks', client, body.refresh_token, {
      basic: true,
    }).then((r) => r.json())
    expect(next.refresh_token).not.toBe(body.refresh_token)
    const old = await refresh('quickbooks', client, body.refresh_token, {
      basic: true,
    })
    expect((await old.json()).error).toBe('invalid_grant')
  })

  test('slack: ok, bot token, authed_user, team; errors are HTTP 200 ok:false', async () => {
    const client = await register()
    const body = await connect('slack', client)
    expect(body.ok).toBe(true)
    expect(body.token_type).toBe('bot')
    expect(body.team).toEqual({ id: `T${alice.organization_id}`, name: 'Acme' })
    expect(body.authed_user.id).toBe(`U${alice.id}`)
    expect(body.authed_user.access_token).toStartWith('mockoauth_at_')
    expect(body.authed_user.access_token).not.toBe(body.access_token)
    expect(
      (await userinfo('slack', body.authed_user.access_token)).status,
    ).toBe(200)

    const bad = await exchange('slack', client, 'not-a-code')
    expect(bad.status).toBe(200)
    expect(await bad.json()).toEqual({ ok: false, error: 'invalid_code' })

    const refreshed = await refresh('slack', client, body.refresh_token).then(
      (r) => r.json(),
    )
    expect(refreshed.ok).toBe(true)
    expect(refreshed.refresh_token).not.toBe(body.refresh_token)
  })

  test('github: form-encoded unless Accept: application/json', async () => {
    const client = await register()
    const form = await exchange(
      'github',
      client,
      await getCode('github', client),
    )
    expect(form.headers.get('content-type')).toBe(
      'application/x-www-form-urlencoded',
    )
    const parsed = new URLSearchParams(await form.text())
    expect(parsed.get('access_token')).toStartWith('mockoauth_at_')
    expect(parsed.get('token_type')).toBe('bearer')
    expect(parsed.get('refresh_token')).toStartWith('mockoauth_rt_')

    const json = await exchange(
      'github',
      client,
      await getCode('github', client),
      {},
      { accept: 'application/json' },
    )
    expect(json.headers.get('content-type')).toBe('application/json')
    expect((await json.json()).refresh_token_expires_in).toBe(15897600)

    const bad = await exchange(
      'github',
      client,
      'nope',
      {},
      { accept: 'application/json' },
    )
    expect(bad.status).toBe(200)
    expect((await bad.json()).error).toBe('bad_verification_code')
  })

  test('expires_at: absolute ISO time instead of expires_in', async () => {
    const client = await register(['ttl-600'])
    const before = Date.now()
    const body = await connect('expires_at', client)
    expect(body.expires_in).toBeUndefined()
    const at = Date.parse(body.expires_at)
    expect(at).toBeGreaterThanOrEqual(before + 600_000)
    expect(at).toBeLessThan(Date.now() + 600_000 + 1000)
  })
})

describe('client options', () => {
  test('ttl-N sets the access token life', async () => {
    const body = await connect('standard', await register(['ttl-2']))
    expect(body.expires_in).toBe(2)
    expect((await userinfo('standard', body.access_token)).status).toBe(200)
    advanceClock(2500)
    const res = await userinfo('standard', body.access_token)
    expect(res.status).toBe(401)
    expect((await res.json()).error_description).toContain('expired')
  })

  test('fail-refresh-after-N allows N refreshes, then invalid_grant', async () => {
    const client = await register(['fail-refresh-after-2'])
    const first = await connect('standard', client)
    expect(
      (await refresh('standard', client, first.refresh_token)).status,
    ).toBe(200)
    expect(
      (await refresh('standard', client, first.refresh_token)).status,
    ).toBe(200)
    const third = await refresh('standard', client, first.refresh_token)
    expect(third.status).toBe(400)
    const body = await third.json()
    expect(body.error).toBe('invalid_grant')
    expect(body.error_description).toContain('fail-refresh-after-2')
  })

  test('fail-refresh-after-N with rotation counts only successful rotations', async () => {
    const client = await register(['fail-refresh-after-2'])
    let current = (await connect('rotating', client)).refresh_token
    const used = current
    for (let i = 0; i < 2; i++) {
      const res = await refresh('rotating', client, current)
      expect(res.status).toBe(200)
      current = (await res.json()).refresh_token
      // A replay of the first token is refused and is not counted.
      expect((await refresh('rotating', client, used)).status).toBe(400)
    }
    const third = await refresh('rotating', client, current)
    expect((await third.json()).error_description).toContain(
      'fail-refresh-after-2',
    )
  })

  test('token-429 answers 429 on every call', async () => {
    const client = await register(['token-429'])
    const code = await getCode('standard', client)
    for (let i = 0; i < 2; i++) {
      const res = await exchange('standard', client, code)
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toBe('1')
    }
  })

  test('token-500-every-2 fails every second call and does not use up the code', async () => {
    const client = await register(['token-500-every-2'])
    const first = await connect('standard', client) // call 1
    const failed = await refresh('standard', client, first.refresh_token) // call 2
    expect(failed.status).toBe(500)
    expect((await failed.json()).error).toBe('server_error')
    expect(
      (await refresh('standard', client, first.refresh_token)).status,
    ).toBe(200) // 3

    const code = await getCode('standard', client)
    expect((await exchange('standard', client, code)).status).toBe(500) // 4
    expect((await exchange('standard', client, code)).status).toBe(200) // 5
  })
})

describe('revoke', () => {
  test('revoking an access token stops it; the refresh token still works', async () => {
    const client = await register()
    const body = await connect('standard', client)
    expect((await revoke('standard', client, body.access_token)).status).toBe(
      200,
    )
    const info = await userinfo('standard', body.access_token)
    expect(info.status).toBe(401)
    expect((await info.json()).error_description).toContain('revoked')
    expect((await refresh('standard', client, body.refresh_token)).status).toBe(
      200,
    )
  })

  test('revoking a refresh token revokes the whole authorization', async () => {
    const client = await register()
    const body = await connect('standard', client)
    expect((await revoke('standard', client, body.refresh_token)).status).toBe(
      200,
    )
    expect((await refresh('standard', client, body.refresh_token)).status).toBe(
      400,
    )
    expect((await userinfo('standard', body.access_token)).status).toBe(401)
  })

  test('unknown tokens and tokens of other clients get 200 and change nothing', async () => {
    const client = await register()
    const body = await connect('standard', client)
    expect((await revoke('standard', client, 'unknown-token')).status).toBe(200)
    expect(
      (await revoke('standard', await register(), body.access_token)).status,
    ).toBe(200)
    expect((await userinfo('standard', body.access_token)).status).toBe(200)
  })

  test('slack answers { ok: true, revoked: true }', async () => {
    const client = await register()
    const body = await connect('slack', client)
    const res = await revoke('slack', client, body.access_token)
    expect(await res.json()).toEqual({ ok: true, revoked: true })
  })
})

describe('userinfo', () => {
  test('returns the mapped user for a valid token', async () => {
    const body = await connect('standard', await register())
    const res = await userinfo('standard', body.access_token)
    expect(res.status).toBe(200)
    const info = await res.json()
    expect(info.sub).toBe(String(alice.id))
    expect(info.email).toBe('alice@acme.test')
    expect(info.given_name).toBe('Alice')
  })

  test('401 without a Bearer token or with an unknown one', async () => {
    expect((await call('/oauth/standard/userinfo')).status).toBe(401)
    const res = await userinfo('standard', 'mockoauth_at_nope')
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('invalid_token')
  })
})

describe('pruning', () => {
  test('removes tokens a week after they expire, and expired codes', async () => {
    const client = await register(['ttl-1'])
    const code = await getCode('standard', client)
    const body = await connect('standard', client)
    advanceClock(8 * 24 * 60 * 60 * 1000)
    const removed = new OAuthService(db).prune()
    expect(removed.tokens).toBeGreaterThan(0)
    expect(removed.codes).toBeGreaterThan(0)
    const left = db
      .query(`SELECT COUNT(*) AS n FROM oauth_tokens WHERE token = ?`)
      .get(body.access_token) as { n: number }
    expect(left.n).toBe(0)
    const codeLeft = db
      .query(`SELECT COUNT(*) AS n FROM oauth_codes WHERE code = ?`)
      .get(code) as { n: number }
    expect(codeLeft.n).toBe(0)
    // The refresh token has no expiry and is not revoked, so it stays.
    const refreshLeft = db
      .query(`SELECT COUNT(*) AS n FROM oauth_tokens WHERE token = ?`)
      .get(body.refresh_token) as { n: number }
    expect(refreshLeft.n).toBe(1)
  })
})

describe('sandbox API access', () => {
  test('a Bearer access token reaches /users/me as the mapped user', async () => {
    const body = await connect('standard', await register(['ttl-2']))
    const ok = await call('/users/me', {
      headers: { authorization: `Bearer ${body.access_token}` },
    })
    expect(ok.status).toBe(200)
    expect((await ok.json()).id).toBe(alice.id)

    advanceClock(3000)
    const expired = await call('/users/me', {
      headers: { authorization: `Bearer ${body.access_token}` },
    })
    expect(expired.status).toBe(401)
    expect((await expired.json()).message).toBe('The access token has expired')
  })

  test("a Bearer token cannot read another organization's data", async () => {
    const carolsClient = await register([], { userId: carol.id })
    const body = await connect('standard', carolsClient)
    const auth = { headers: { authorization: `Bearer ${body.access_token}` } }
    const me = await call('/users/me', auth)
    expect((await me.json()).id).toBe(carol.id)
    expect((await call(`/users/${alice.id}`, auth)).status).toBe(403)
    const list = await call('/users', auth).then((r) => r.json())
    expect(list.data.map((u: any) => u.id)).toEqual([carol.id])
  })

  test('a revoked or unknown Bearer token is 401', async () => {
    const client = await register()
    const body = await connect('standard', client)
    await revoke('standard', client, body.access_token)
    const revoked = await call('/users/me', {
      headers: { authorization: `Bearer ${body.access_token}` },
    })
    expect(revoked.status).toBe(401)
    expect((await revoked.json()).message).toBe('The access token was revoked')

    const unknown = await call('/users/me', {
      headers: { authorization: 'Bearer garbage' },
    })
    expect(unknown.status).toBe(401)
  })

  test('Bearer access is rate limited at 5 a second per token', async () => {
    const body = await connect('standard', await register())
    const auth = { headers: { authorization: `Bearer ${body.access_token}` } }
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      statuses.push((await call('/users/me', auth)).status)
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429])
  })

  test('x-api-key wins when both x-api-key and a Bearer token are sent', async () => {
    const carols = await connect(
      'standard',
      await register([], { userId: carol.id }),
    )
    const both = await call('/users/me', {
      headers: {
        'x-api-key': await newApiKey(alice.id),
        authorization: `Bearer ${carols.access_token}`,
      },
    })
    expect(both.status).toBe(200)
    expect((await both.json()).id).toBe(alice.id)

    const badKey = await call('/users/me', {
      headers: {
        'x-api-key': 'nope',
        authorization: `Bearer ${carols.access_token}`,
      },
    })
    expect(badKey.status).toBe(401)
    expect((await badKey.json()).message).toBe('Invalid API key')
  })

  test('x-api-key still works and is still required without a Bearer token', async () => {
    const ok = await call('/users/me', { headers: { 'x-api-key': apiKey } })
    expect(ok.status).toBe(200)
    expect((await ok.json()).id).toBe(alice.id)
    expect(ok.headers.get('x-ratelimit-limit')).toBe('5')

    const none = await call('/users/me')
    expect(none.status).toBe(401)
    expect((await none.json()).message).toBe('API key is required')

    const wrong = await call('/users/me', { headers: { 'x-api-key': 'nope' } })
    expect(wrong.status).toBe(401)
    expect((await wrong.json()).message).toBe('Invalid API key')
  })
})
