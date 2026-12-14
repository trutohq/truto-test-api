import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import server from '../../index'
import db from '../../config/database'
import { ApiKeyService } from '../../apiKeys/apiKeyService'
import { advanceClock, resetClock } from '../clock'

const BASE = 'http://localhost'
const REDIRECT = 'https://app.example.com/callback'

let seq = 0
// A fresh client_id per test, so per-client state never leaks between tests.
function clientId(options = '') {
  seq += 1
  return `client${seq}${options}`
}
const SECRET = 'secret-value'

let alice: { id: number; organization_id: number }
let bob: { id: number }
let carol: { id: number }
let apiKey: string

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
  apiKey = (await new ApiKeyService(db).createForUser(alice.id)).key
})

afterEach(() => resetClock())

function call(path: string, init?: RequestInit) {
  return server.fetch(new Request(BASE + path, init))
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

async function getCode(profile: string, params: Record<string, string>) {
  const callback = await authorize(profile, params)
  const code = callback.searchParams.get('code')
  expect(code).toBeTruthy()
  return code as string
}

type TokenOptions = {
  json?: boolean
  basic?: [string, string]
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

async function postToken(
  path: string,
  body: Record<string, string>,
  options: TokenOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (options.basic) {
    headers.authorization = basicHeader(...options.basic)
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

async function token(
  profile: string,
  body: Record<string, string>,
  options: TokenOptions = {},
) {
  return postToken(`/oauth/${profile}/token`, body, options)
}

async function exchange(
  profile: string,
  id: string,
  code: string,
  extra: Record<string, string> = {},
  options: TokenOptions = {},
) {
  return token(
    profile,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      ...(options.basic ? {} : { client_id: id, client_secret: SECRET }),
      ...extra,
    },
    options,
  )
}

async function refresh(
  profile: string,
  id: string,
  refreshToken: string,
  options: TokenOptions = {},
) {
  return token(
    profile,
    {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      ...(options.basic ? {} : { client_id: id, client_secret: SECRET }),
    },
    options,
  )
}

async function connect(profile: string, id: string) {
  const code = await getCode(profile, { client_id: id })
  const res = await exchange(profile, id, code)
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, any>
}

function userinfo(profile: string, accessToken: string) {
  return call(`/oauth/${profile}/userinfo`, {
    headers: { authorization: `Bearer ${accessToken}` },
  })
}

function revoke(
  profile: string,
  id: string,
  tokenValue: string,
): Promise<Response> {
  return postToken(`/oauth/${profile}/revoke`, {
    token: tokenValue,
    client_id: id,
    client_secret: SECRET,
  })
}

const verifier = 'v'.repeat(20) + 'A-._~' + 'x'.repeat(30)
const s256 = createHash('sha256').update(verifier).digest('base64url')

describe('authorize', () => {
  test('shows a consent page with the default user selected', async () => {
    const res = await call(authorizeUrl('standard', { client_id: clientId() }))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('value="approve"')
    expect(html).toContain('value="deny"')
    expect(html).toContain(`<option value="${alice.id}" selected>`)
  })

  test('login_hint selects that user on the page and with auto_approve', async () => {
    const id = clientId()
    const page = await call(
      authorizeUrl('standard', {
        client_id: id,
        login_hint: 'carol@globex.test',
      }),
    )
    expect(await page.text()).toContain(`<option value="${carol.id}" selected>`)

    const body = await exchange(
      'standard',
      id,
      await getCode('standard', {
        client_id: id,
        login_hint: 'carol@globex.test',
      }),
    ).then((r) => r.json())
    const info = await userinfo('standard', body.access_token).then((r) =>
      r.json(),
    )
    expect(info.email).toBe('carol@globex.test')
  })

  test('Approve redirects with code and state for the chosen user', async () => {
    const id = clientId()
    const form = new URLSearchParams({
      response_type: 'code',
      client_id: id,
      redirect_uri: REDIRECT,
      state: 'abc',
      scope: 'read',
      user_id: String(bob.id),
      decision: 'approve',
    })
    const res = await call('/oauth/standard/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    })
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location') as string)
    expect(location.origin + location.pathname).toBe(REDIRECT)
    expect(location.searchParams.get('state')).toBe('abc')
    const body = await exchange(
      'standard',
      id,
      location.searchParams.get('code') as string,
    ).then((r) => r.json())
    const info = await userinfo('standard', body.access_token).then((r) =>
      r.json(),
    )
    expect(info.user_id).toBe(bob.id)
  })

  test('Deny redirects with error=access_denied and the state', async () => {
    const form = new URLSearchParams({
      response_type: 'code',
      client_id: clientId(),
      redirect_uri: REDIRECT,
      state: 'xyz',
      decision: 'deny',
    })
    const res = await call('/oauth/standard/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    })
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location') as string)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('state')).toBe('xyz')
    expect(location.searchParams.get('code')).toBeNull()
  })

  test('refuses redirect URLs that are not https or local http', async () => {
    for (const bad of [
      'http://app.example.com/cb',
      'javascript:alert(1)',
      'ftp://example.com/cb',
      'https://app.example.com/cb#frag',
      'not a url',
      '',
    ]) {
      const res = await call(
        authorizeUrl('standard', { client_id: clientId(), redirect_uri: bad }),
      )
      expect(res.status).toBe(400)
      expect(res.headers.get('location')).toBeNull()
    }
    for (const good of [
      'http://localhost:8080/cb',
      'http://127.0.0.1/cb',
      'https://anything.example.org/x?y=1',
    ]) {
      const res = await call(
        authorizeUrl('standard', {
          client_id: clientId(),
          redirect_uri: good,
          auto_approve: '1',
        }),
      )
      expect(res.status).toBe(302)
      const location = new URL(res.headers.get('location') as string)
      expect(location.searchParams.get('code')).toBeTruthy()
      if (good.includes('y=1')) expect(location.searchParams.get('y')).toBe('1')
    }
  })

  test('unsupported response_type is sent back to the redirect URL', async () => {
    const res = await call(
      authorizeUrl('standard', {
        client_id: clientId(),
        response_type: 'token',
      }),
    )
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location') as string)
    expect(location.searchParams.get('error')).toBe('unsupported_response_type')
  })

  test('unknown profile is 404; unknown client_id option is 400', async () => {
    expect((await call(authorizeUrl('nope', { client_id: 'x' }))).status).toBe(
      404,
    )
    expect(
      (await call(authorizeUrl('standard', { client_id: 'x__bogus-1' })))
        .status,
    ).toBe(400)
  })
})

describe('authorization_code grant', () => {
  test('standard response shape', async () => {
    const id = clientId()
    const code = await getCode('standard', { client_id: id })
    const res = await exchange('standard', id, code)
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
    const id = clientId()
    const code = await getCode('standard', { client_id: id })
    const first = await exchange('standard', id, code).then((r) => r.json())
    expect((await userinfo('standard', first.access_token)).status).toBe(200)

    const second = await exchange('standard', id, code)
    expect(second.status).toBe(400)
    expect((await second.json()).error).toBe('invalid_grant')
    expect((await userinfo('standard', first.access_token)).status).toBe(401)
  })

  test('redirect_uri must match the authorize request', async () => {
    const id = clientId()
    const code = await getCode('standard', { client_id: id })
    const res = await exchange('standard', id, code, {
      redirect_uri: 'https://other.example.com/cb',
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
  })

  test('a code expires after 5 minutes', async () => {
    const id = clientId()
    const code = await getCode('standard', { client_id: id })
    advanceClock(5 * 60 * 1000 + 1000)
    const res = await exchange('standard', id, code)
    expect(res.status).toBe(400)
    expect((await res.json()).error_description).toContain('expired')
  })

  test('a code issued to one client cannot be used by another', async () => {
    const code = await getCode('standard', { client_id: clientId() })
    const res = await exchange('standard', clientId(), code)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
  })

  test('PKCE S256: the right verifier passes, a wrong or missing one fails', async () => {
    const id = clientId()
    const pkce = {
      client_id: id,
      code_challenge: s256,
      code_challenge_method: 'S256',
    }

    const ok = await exchange('standard', id, await getCode('standard', pkce), {
      code_verifier: verifier,
    })
    expect(ok.status).toBe(200)

    const wrong = await exchange(
      'standard',
      id,
      await getCode('standard', pkce),
      {
        code_verifier: 'w'.repeat(50),
      },
    )
    expect(wrong.status).toBe(400)
    expect((await wrong.json()).error).toBe('invalid_grant')

    const missing = await exchange(
      'standard',
      id,
      await getCode('standard', pkce),
    )
    expect(missing.status).toBe(400)
    expect((await missing.json()).error).toBe('invalid_grant')
  })

  test('PKCE plain passes with the same value', async () => {
    const id = clientId()
    const code = await getCode('standard', {
      client_id: id,
      code_challenge: verifier,
      code_challenge_method: 'plain',
    })
    expect(
      (await exchange('standard', id, code, { code_verifier: verifier }))
        .status,
    ).toBe(200)
  })

  test('PKCE with an unsupported method is sent back as invalid_request', async () => {
    const res = await call(
      authorizeUrl('standard', {
        client_id: clientId(),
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
    const id = clientId('__ttl-60')
    const basic = await exchange(
      'standard',
      id,
      await getCode('standard', { client_id: id }),
      {},
      { basic: [id, SECRET] },
    )
    expect(basic.status).toBe(200)
    const json = await exchange(
      'standard',
      id,
      await getCode('standard', { client_id: id }),
      {},
      { json: true },
    )
    expect(json.status).toBe(200)
    expect((await json.json()).expires_in).toBe(60)
  })

  test('the secret seen first must match afterwards', async () => {
    const id = clientId()
    await connect('standard', id)
    const res = await token('standard', {
      grant_type: 'client_credentials',
      client_id: id,
      client_secret: 'another-secret',
    })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('invalid_client')
  })

  test('a missing secret is invalid_client', async () => {
    const res = await token('standard', {
      grant_type: 'client_credentials',
      client_id: clientId(),
    })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('invalid_client')
  })

  test('quickbooks takes HTTP Basic only', async () => {
    const id = clientId()
    const code = await getCode('quickbooks', { client_id: id })
    const body = await exchange('quickbooks', id, code)
    expect(body.status).toBe(401)
    const basic = await exchange(
      'quickbooks',
      id,
      code,
      {},
      { basic: [id, SECRET] },
    )
    expect(basic.status).toBe(200)
  })

  test('unknown and missing grant types', async () => {
    const id = clientId()
    const unknown = await token('standard', {
      grant_type: 'password',
      client_id: id,
      client_secret: SECRET,
    })
    expect(unknown.status).toBe(400)
    expect((await unknown.json()).error).toBe('unsupported_grant_type')
    const missing = await token('standard', {
      client_id: id,
      client_secret: SECRET,
    })
    expect((await missing.json()).error).toBe('invalid_request')
  })
})

describe('refresh_token grant', () => {
  test('standard: refresh works and returns the same refresh token', async () => {
    const id = clientId()
    const first = await connect('standard', id)
    for (let i = 0; i < 2; i++) {
      const res = await refresh('standard', id, first.refresh_token)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.access_token).not.toBe(first.access_token)
      expect(body.refresh_token).toBe(first.refresh_token)
      expect((await userinfo('standard', body.access_token)).status).toBe(200)
    }
  })

  test('rotating: a new refresh token each time, the old one fails', async () => {
    const id = clientId()
    const first = await connect('rotating', id)
    const res = await refresh('rotating', id, first.refresh_token)
    expect(res.status).toBe(200)
    const second = await res.json()
    expect(second.refresh_token).toStartWith('mockoauth_rt_')
    expect(second.refresh_token).not.toBe(first.refresh_token)

    const reuse = await refresh('rotating', id, first.refresh_token)
    expect(reuse.status).toBe(400)
    expect((await reuse.json()).error).toBe('invalid_grant')

    expect((await refresh('rotating', id, second.refresh_token)).status).toBe(
      200,
    )
  })

  test('refresh with a token of another client is refused', async () => {
    const first = await connect('standard', clientId())
    const res = await refresh('standard', clientId(), first.refresh_token)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
  })

  test('a refresh may narrow scope but not widen it', async () => {
    const id = clientId()
    const first = await connect('standard', id)
    const narrow = await token('standard', {
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: id,
      client_secret: SECRET,
      scope: 'read',
    })
    expect((await narrow.json()).scope).toBe('read')
    const wide = await token('standard', {
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: id,
      client_secret: SECRET,
      scope: 'read admin',
    })
    expect((await wide.json()).error).toBe('invalid_scope')
  })
})

describe('client_credentials grant', () => {
  test('issues an access token for the default user, no refresh token', async () => {
    const res = await token('standard', {
      grant_type: 'client_credentials',
      client_id: clientId(),
      client_secret: SECRET,
      scope: 'admin',
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.refresh_token).toBeUndefined()
    expect(body.scope).toBe('admin')
    const info = await userinfo('standard', body.access_token).then((r) =>
      r.json(),
    )
    expect(info.user_id).toBe(alice.id)
  })
})

describe('profiles', () => {
  test('google: refresh token only on first consent unless prompt=consent', async () => {
    const id = clientId()
    const first = await connect('google', id)
    expect(first.refresh_token).toStartWith('mockoauth_rt_')
    expect(first.token_type).toBe('Bearer')
    expect(first.expires_in).toBe(300)
    expect(first.id_token).toBeUndefined()

    const second = await connect('google', id)
    expect(second.refresh_token).toBeUndefined()

    const forced = await exchange(
      'google',
      id,
      await getCode('google', { client_id: id, prompt: 'consent' }),
    ).then((r) => r.json())
    expect(forced.refresh_token).toStartWith('mockoauth_rt_')

    // Another user of the same client gets their own first refresh token.
    const bobs = await exchange(
      'google',
      id,
      await getCode('google', { client_id: id, login_hint: 'bob@acme.test' }),
    ).then((r) => r.json())
    expect(bobs.refresh_token).toStartWith('mockoauth_rt_')

    const refreshed = await refresh('google', id, first.refresh_token)
    expect(refreshed.status).toBe(200)
    const body = await refreshed.json()
    expect(body.refresh_token).toBeUndefined()
    expect(body.access_token).toStartWith('mockoauth_at_')
    // The refresh token keeps working.
    expect((await refresh('google', id, first.refresh_token)).status).toBe(200)
  })

  test('salesforce: instance_url, id, issued_at, signature, no expires_in', async () => {
    const id = clientId()
    const body = await connect('salesforce', id)
    expect(body.instance_url).toBe(BASE)
    expect(body.id).toBe(
      `${BASE}/oauth/salesforce/id/${alice.organization_id}/${alice.id}`,
    )
    expect(body.expires_in).toBeUndefined()
    expect(body.issued_at).toMatch(/^\d{13}$/)
    expect(body.signature).toBe(
      createHmac('sha256', SECRET)
        .update(body.id + body.issued_at)
        .digest('base64'),
    )
    expect(body.refresh_token).toStartWith('mockoauth_rt_')

    const identity = await call(new URL(body.id).pathname, {
      headers: { authorization: `Bearer ${body.access_token}` },
    })
    expect(identity.status).toBe(200)

    const refreshed = await refresh('salesforce', id, body.refresh_token).then(
      (r) => r.json(),
    )
    expect(refreshed.refresh_token).toBeUndefined()
    expect(refreshed.instance_url).toBe(BASE)
  })

  test('microsoft: tenant in the path, ext_expires_in, old refresh token still works', async () => {
    const id = clientId()
    expect(
      (await call(authorizeUrl('microsoft', { client_id: id }))).status,
    ).toBe(404)

    const code = await getCode('microsoft/contoso', { client_id: id })
    const wrongTenant = await exchange('microsoft/fabrikam', id, code)
    expect(wrongTenant.status).toBe(400)

    const code2 = await getCode('microsoft/contoso', { client_id: id })
    const body = await exchange('microsoft/contoso', id, code2).then((r) =>
      r.json(),
    )
    expect(body.ext_expires_in).toBe(300)
    expect(body.expires_in).toBe(300)
    expect(body.token_type).toBe('Bearer')

    const refreshed = await refresh(
      'microsoft/contoso',
      id,
      body.refresh_token,
    ).then((r) => r.json())
    expect(refreshed.refresh_token).not.toBe(body.refresh_token)
    expect(
      (await refresh('microsoft/contoso', id, body.refresh_token)).status,
    ).toBe(200)
    expect(
      (await userinfo('microsoft/contoso', refreshed.access_token)).status,
    ).toBe(200)
  })

  test('quickbooks: realmId on the callback, rotating, x_refresh_token_expires_in', async () => {
    const id = clientId()
    const callback = await authorize('quickbooks', { client_id: id })
    expect(callback.searchParams.get('realmId')).toBe(
      String(alice.organization_id),
    )
    const body = await exchange(
      'quickbooks',
      id,
      callback.searchParams.get('code') as string,
      {},
      { basic: [id, SECRET] },
    ).then((r) => r.json())
    expect(body.x_refresh_token_expires_in).toBe(8726400)
    expect(body.token_type).toBe('bearer')

    const next = await refresh('quickbooks', id, body.refresh_token, {
      basic: [id, SECRET],
    }).then((r) => r.json())
    expect(next.refresh_token).not.toBe(body.refresh_token)
    const old = await refresh('quickbooks', id, body.refresh_token, {
      basic: [id, SECRET],
    })
    expect((await old.json()).error).toBe('invalid_grant')
  })

  test('slack: ok, bot token, authed_user, team; errors are HTTP 200 ok:false', async () => {
    const id = clientId()
    const body = await connect('slack', id)
    expect(body.ok).toBe(true)
    expect(body.token_type).toBe('bot')
    expect(body.team).toEqual({ id: `T${alice.organization_id}`, name: 'Acme' })
    expect(body.authed_user.id).toBe(`U${alice.id}`)
    expect(body.authed_user.access_token).toStartWith('mockoauth_at_')
    expect(body.authed_user.access_token).not.toBe(body.access_token)
    expect(
      (await userinfo('slack', body.authed_user.access_token)).status,
    ).toBe(200)

    const bad = await exchange('slack', id, 'not-a-code')
    expect(bad.status).toBe(200)
    expect(await bad.json()).toEqual({ ok: false, error: 'invalid_code' })

    const refreshed = await refresh('slack', id, body.refresh_token).then((r) =>
      r.json(),
    )
    expect(refreshed.ok).toBe(true)
    expect(refreshed.refresh_token).not.toBe(body.refresh_token)
  })

  test('github: form-encoded unless Accept: application/json', async () => {
    const id = clientId()
    const form = await exchange(
      'github',
      id,
      await getCode('github', { client_id: id }),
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
      id,
      await getCode('github', { client_id: id }),
      {},
      { accept: 'application/json' },
    )
    expect(json.headers.get('content-type')).toBe('application/json')
    expect((await json.json()).refresh_token_expires_in).toBe(15897600)

    const bad = await exchange(
      'github',
      id,
      'nope',
      {},
      { accept: 'application/json' },
    )
    expect(bad.status).toBe(200)
    expect((await bad.json()).error).toBe('bad_verification_code')
  })

  test('expires_at: absolute ISO time instead of expires_in', async () => {
    const id = clientId('__ttl-600')
    const before = Date.now()
    const body = await connect('expires_at', id)
    expect(body.expires_in).toBeUndefined()
    const at = Date.parse(body.expires_at)
    expect(at).toBeGreaterThanOrEqual(before + 600_000)
    expect(at).toBeLessThan(Date.now() + 600_000 + 1000)
  })
})

describe('client_id options', () => {
  test('ttl-N sets the access token life', async () => {
    const id = clientId('__ttl-2')
    const body = await connect('standard', id)
    expect(body.expires_in).toBe(2)
    expect((await userinfo('standard', body.access_token)).status).toBe(200)
    advanceClock(2500)
    const res = await userinfo('standard', body.access_token)
    expect(res.status).toBe(401)
    expect((await res.json()).error_description).toContain('expired')
  })

  test('fail-refresh-after-N allows N refreshes, then invalid_grant', async () => {
    const id = clientId('__fail-refresh-after-2')
    const first = await connect('standard', id)
    expect((await refresh('standard', id, first.refresh_token)).status).toBe(
      200,
    )
    expect((await refresh('standard', id, first.refresh_token)).status).toBe(
      200,
    )
    const third = await refresh('standard', id, first.refresh_token)
    expect(third.status).toBe(400)
    const body = await third.json()
    expect(body.error).toBe('invalid_grant')
    expect(body.error_description).toContain('fail-refresh-after-2')
  })

  test('token-429 answers 429 on every call', async () => {
    const id = clientId('__token-429')
    const code = await getCode('standard', { client_id: id })
    for (let i = 0; i < 2; i++) {
      const res = await exchange('standard', id, code)
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toBe('1')
    }
  })

  test('token-500-every-2 fails every second call and does not use up the code', async () => {
    const id = clientId('__token-500-every-2')
    const first = await connect('standard', id) // call 1
    const failed = await refresh('standard', id, first.refresh_token) // call 2
    expect(failed.status).toBe(500)
    expect((await failed.json()).error).toBe('server_error')
    expect((await refresh('standard', id, first.refresh_token)).status).toBe(
      200,
    ) // 3

    const code = await getCode('standard', { client_id: id })
    expect((await exchange('standard', id, code)).status).toBe(500) // 4
    expect((await exchange('standard', id, code)).status).toBe(200) // 5
  })

  test('bad options are refused at the token endpoint', async () => {
    for (const bad of [
      'x__ttl-0',
      'x__ttl-abc',
      'x__token-404',
      'x__ttl-1__ttl-2',
    ]) {
      const res = await token('standard', {
        grant_type: 'client_credentials',
        client_id: bad,
        client_secret: SECRET,
      })
      expect(res.status).toBe(401)
      expect((await res.json()).error).toBe('invalid_client')
    }
  })
})

describe('revoke', () => {
  test('revoking an access token stops it; the refresh token still works', async () => {
    const id = clientId()
    const body = await connect('standard', id)
    const res = await revoke('standard', id, body.access_token)
    expect(res.status).toBe(200)
    const info = await userinfo('standard', body.access_token)
    expect(info.status).toBe(401)
    expect((await info.json()).error_description).toContain('revoked')
    expect((await refresh('standard', id, body.refresh_token)).status).toBe(200)
  })

  test('revoking a refresh token revokes the whole authorization', async () => {
    const id = clientId()
    const body = await connect('standard', id)
    expect((await revoke('standard', id, body.refresh_token)).status).toBe(200)
    expect((await refresh('standard', id, body.refresh_token)).status).toBe(400)
    expect((await userinfo('standard', body.access_token)).status).toBe(401)
  })

  test('unknown tokens and tokens of other clients get 200 and change nothing', async () => {
    const id = clientId()
    const body = await connect('standard', id)
    expect((await revoke('standard', id, 'unknown-token')).status).toBe(200)
    expect(
      (await revoke('standard', clientId(), body.access_token)).status,
    ).toBe(200)
    expect((await userinfo('standard', body.access_token)).status).toBe(200)
  })

  test('slack answers { ok: true, revoked: true }', async () => {
    const id = clientId()
    const body = await connect('slack', id)
    const res = await revoke('slack', id, body.access_token)
    expect(await res.json()).toEqual({ ok: true, revoked: true })
  })
})

describe('userinfo', () => {
  test('returns the mapped user for a valid token', async () => {
    const body = await connect('standard', clientId())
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

describe('sandbox API access', () => {
  test('a Bearer access token reaches /users/me as the mapped user', async () => {
    const body = await connect('standard', clientId('__ttl-2'))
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

  test('a revoked or unknown Bearer token is 401', async () => {
    const id = clientId()
    const body = await connect('standard', id)
    await revoke('standard', id, body.access_token)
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
