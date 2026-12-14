import { Context, Hono } from 'hono'
import { createHash } from 'node:crypto'
import db from '../config/database'
import { nowMs } from './clock'
import { ClientOptions, parseClientOptions } from './clientOptions'
import { OAuthService } from './oauthService'
import {
  errorCode,
  formatError,
  getProfile,
  OAuthErrorKind,
  OAuthProfile,
  TokenContext,
  TokenUser,
} from './profiles'

/**
 * Mock OAuth 2.0 authorization server. Mounted at /oauth and exempt from the
 * x-api-key middleware: callers prove themselves with client credentials,
 * codes and tokens instead.
 *
 *   /oauth/<profile>/authorize|token|revoke|userinfo
 *   /oauth/<profile>/<tenant>/authorize|token|revoke|userinfo   (microsoft)
 */

const router = new Hono()
const service = new OAuthService(db)

// Per client_id (or per token for userinfo), per second.
const OAUTH_RATE_LIMIT = (() => {
  const n = Number(process.env.OAUTH_RATE_LIMIT_PER_SECOND)
  return Number.isInteger(n) && n > 0 ? n : 20
})()

const PKCE_VALUE = /^[A-Za-z0-9\-._~]{43,128}$/
const TENANT = /^[A-Za-z0-9._-]{1,100}$/
const CONSENT_PAGE_USER_LIMIT = 200

type Resolved = { profile: OAuthProfile; tenant: string | null }

function plainError(c: Context, status: 400 | 404 | 429, description: string) {
  const error =
    status === 404
      ? 'not_found'
      : status === 429
        ? 'rate_limited'
        : 'invalid_request'
  if (status === 429) c.header('Retry-After', '1')
  return c.json({ error, error_description: description }, status)
}

function resolveProfile(
  c: Context,
  profileName: string,
  tenant: string | null,
): Resolved | Response {
  const profile = getProfile(profileName)
  if (!profile) {
    return plainError(c, 404, `Unknown OAuth profile "${profileName}"`)
  }
  if (profile.tenantInPath && tenant === null) {
    return plainError(
      c,
      404,
      `The ${profile.name} profile takes a tenant in the path: /oauth/${profile.name}/<tenant>/...`,
    )
  }
  if (!profile.tenantInPath && tenant !== null) {
    return plainError(
      c,
      404,
      `The ${profile.name} profile takes no tenant in the path`,
    )
  }
  if (tenant !== null && !TENANT.test(tenant)) {
    return plainError(c, 400, 'tenant has characters that are not allowed')
  }
  return { profile, tenant }
}

function baseUrl(c: Context): string {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')
  }
  const url = new URL(c.req.url)
  const proto =
    c.req.header('x-forwarded-proto')?.split(',')[0].trim() ||
    url.protocol.replace(':', '')
  const host =
    c.req.header('x-forwarded-host')?.split(',')[0].trim() ||
    c.req.header('host') ||
    url.host
  return `${proto}://${host}`
}

function rateLimited(key: string): boolean {
  return service.hitRateLimit(key, OAUTH_RATE_LIMIT) === null
}

// ---------------------------------------------------------------- authorize

// Any https:// URL, or http:// on localhost / 127.0.0.1. No fragments.
export function validateRedirectUri(raw: string | undefined): string | null {
  if (!raw) return 'redirect_uri is required'
  if (raw.includes('#')) return 'redirect_uri must not have a fragment'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'redirect_uri is not an absolute URL'
  }
  if (url.protocol === 'https:' && url.hostname) return null
  if (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  ) {
    return null
  }
  return 'redirect_uri must be https://, or http:// on localhost or 127.0.0.1'
}

interface AuthorizeParams {
  response_type?: string
  client_id?: string
  redirect_uri?: string
  state?: string
  scope?: string
  code_challenge?: string
  code_challenge_method?: string
  prompt?: string
  login_hint?: string
}

const AUTHORIZE_FIELDS: Array<keyof AuthorizeParams> = [
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'scope',
  'code_challenge',
  'code_challenge_method',
  'prompt',
  'login_hint',
]

function pickAuthorizeParams(source: Record<string, unknown>): AuthorizeParams {
  const params: AuthorizeParams = {}
  for (const field of AUTHORIZE_FIELDS) {
    const value = source[field]
    if (typeof value === 'string') params[field] = value
  }
  return params
}

function redirectWith(
  redirectUri: string,
  params: Record<string, string | undefined>,
): Response {
  const url = new URL(redirectUri)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value)
  }
  return new Response(null, {
    status: 302,
    headers: { Location: url.toString(), 'Cache-Control': 'no-store' },
  })
}

type ValidAuthorize = {
  params: AuthorizeParams & { client_id: string; redirect_uri: string }
  codeChallenge: string | null
  codeChallengeMethod: string | null
}

/**
 * Checks an authorize request. Problems with client_id or redirect_uri get a
 * 400 (never a redirect to an untrusted URL); the rest are sent back to the
 * redirect_uri as `error=...`, as RFC 6749 4.1.2.1 says.
 */
function validateAuthorize(
  c: Context,
  params: AuthorizeParams,
): ValidAuthorize | Response {
  if (!params.client_id) return plainError(c, 400, 'client_id is required')
  const parsed = parseClientOptions(params.client_id)
  if (!parsed.ok) return plainError(c, 400, parsed.error)

  const redirectError = validateRedirectUri(params.redirect_uri)
  if (redirectError) return plainError(c, 400, redirectError)
  const redirectUri = params.redirect_uri as string

  if (rateLimited(`oauth:authorize:${params.client_id}`)) {
    return plainError(c, 429, 'Rate limit exceeded')
  }

  const fail = (error: string, description: string) =>
    redirectWith(redirectUri, {
      error,
      error_description: description,
      state: params.state,
    })

  if (params.response_type !== 'code') {
    return fail(
      'unsupported_response_type',
      'Only response_type=code is supported',
    )
  }

  let codeChallenge: string | null = null
  let codeChallengeMethod: string | null = null
  if (params.code_challenge !== undefined) {
    codeChallengeMethod = params.code_challenge_method ?? 'plain'
    if (codeChallengeMethod !== 'S256' && codeChallengeMethod !== 'plain') {
      return fail(
        'invalid_request',
        'code_challenge_method must be S256 or plain',
      )
    }
    if (!PKCE_VALUE.test(params.code_challenge)) {
      return fail('invalid_request', 'code_challenge is not valid')
    }
    codeChallenge = params.code_challenge
  } else if (params.code_challenge_method !== undefined) {
    return fail(
      'invalid_request',
      'code_challenge_method was sent without code_challenge',
    )
  }

  return {
    params: {
      ...params,
      client_id: params.client_id,
      redirect_uri: redirectUri,
    },
    codeChallenge,
    codeChallengeMethod,
  }
}

function promptsConsent(prompt: string | undefined): boolean {
  return !!prompt && prompt.split(/\s+/).includes('consent')
}

function approve(
  resolved: Resolved,
  valid: ValidAuthorize,
  user: TokenUser,
): Response {
  const grant = service.createGrant({
    profile: resolved.profile.name,
    tenant: resolved.tenant,
    clientId: valid.params.client_id,
    userId: user.id,
    scope: valid.params.scope ?? '',
  })
  const code = service.createCode({
    grantId: grant.id,
    redirectUri: valid.params.redirect_uri,
    codeChallenge: valid.codeChallenge,
    codeChallengeMethod: valid.codeChallengeMethod,
    promptConsent: promptsConsent(valid.params.prompt),
  })
  return redirectWith(valid.params.redirect_uri, {
    code,
    state: valid.params.state,
    ...(resolved.profile.callbackParams?.(user) ?? {}),
  })
}

function hintedOrDefaultUser(loginHint: string | undefined) {
  return (
    (loginHint ? service.getUserByEmail(loginHint) : undefined) ??
    service.getDefaultUser()
  )
}

const NO_USERS =
  'There are no sandbox users to sign in as. Create an organization first (bun run create-org).'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function consentPage(
  resolved: Resolved,
  valid: ValidAuthorize,
  users: TokenUser[],
  selected: TokenUser,
): string {
  const hidden = AUTHORIZE_FIELDS.map((field) => {
    const value = valid.params[field]
    return value === undefined
      ? ''
      : `<input type="hidden" name="${field}" value="${escapeHtml(value)}">`
  }).join('\n      ')
  const options = users
    .map(
      (u) =>
        `<option value="${u.id}"${u.id === selected.id ? ' selected' : ''}>${escapeHtml(
          `${u.name} <${u.email}> (${u.organization_name})`,
        )}</option>`,
    )
    .join('\n          ')
  const redirect = new URL(valid.params.redirect_uri)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize ${escapeHtml(valid.params.client_id)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #222; }
    dt { font-weight: 600; margin-top: .5rem; }
    dd { margin: 0; word-break: break-all; }
    select, button { font-size: 1rem; padding: .4rem .8rem; }
    select { width: 100%; margin: .5rem 0 1rem; }
    .row { display: flex; gap: .5rem; }
  </style>
</head>
<body>
  <h1>Mock OAuth: ${escapeHtml(resolved.profile.name)}</h1>
  <p>This is the Truto test API's fake OAuth provider. No real account is involved.</p>
  <dl>
    <dt>Client</dt><dd>${escapeHtml(valid.params.client_id)}</dd>
    <dt>Scope</dt><dd>${escapeHtml(valid.params.scope || '(none)')}</dd>
    <dt>Redirects to</dt><dd>${escapeHtml(redirect.origin + redirect.pathname)}</dd>
    ${resolved.tenant ? `<dt>Tenant</dt><dd>${escapeHtml(resolved.tenant)}</dd>` : ''}
  </dl>
  <form method="post">
      ${hidden}
      <label for="user_id">Sign in as</label>
      <select id="user_id" name="user_id">
          ${options}
      </select>
      <div class="row">
        <button type="submit" name="decision" value="approve">Approve</button>
        <button type="submit" name="decision" value="deny">Deny</button>
      </div>
  </form>
</body>
</html>`
}

async function authorizeGet(c: Context, resolved: Resolved) {
  const query = c.req.query()
  const valid = validateAuthorize(c, pickAuthorizeParams(query))
  if (valid instanceof Response) return valid

  const user = hintedOrDefaultUser(valid.params.login_hint)
  if (!user) return plainError(c, 400, NO_USERS)

  if (query.auto_approve === '1' || query.auto_approve === 'true') {
    return approve(resolved, valid, user)
  }

  const users = service.listUsers(CONSENT_PAGE_USER_LIMIT)
  if (!users.some((u) => u.id === user.id)) users.unshift(user)
  c.header('Cache-Control', 'no-store')
  return c.html(consentPage(resolved, valid, users, user))
}

async function authorizePost(c: Context, resolved: Resolved) {
  let form: Record<string, unknown>
  try {
    form = await c.req.parseBody()
  } catch {
    return plainError(c, 400, 'The consent form could not be read')
  }
  const valid = validateAuthorize(c, pickAuthorizeParams(form))
  if (valid instanceof Response) return valid

  if (form.decision === 'deny') {
    return redirectWith(valid.params.redirect_uri, {
      error: 'access_denied',
      error_description: 'The user denied the request',
      state: valid.params.state,
    })
  }
  if (form.decision !== 'approve') {
    return plainError(c, 400, 'decision must be approve or deny')
  }

  let user: TokenUser | undefined
  if (typeof form.user_id === 'string' && form.user_id !== '') {
    if (!/^\d+$/.test(form.user_id)) {
      return plainError(c, 400, 'user_id is not valid')
    }
    user = service.getTokenUser(Number(form.user_id))
    if (!user) return plainError(c, 400, 'user_id does not exist')
  } else {
    user = hintedOrDefaultUser(valid.params.login_hint)
    if (!user) return plainError(c, 400, NO_USERS)
  }
  return approve(resolved, valid, user)
}

// ------------------------------------------------------- token and revoke

type Body = Record<string, string>

async function readBody(c: Context): Promise<Body | null> {
  const contentType = (c.req.header('content-type') ?? '').toLowerCase()
  const out: Body = {}
  try {
    if (contentType.includes('application/json')) {
      const json = await c.req.json()
      if (!json || typeof json !== 'object' || Array.isArray(json)) return null
      for (const [key, value] of Object.entries(json)) {
        if (typeof value === 'string') out[key] = value
        else if (typeof value === 'number' || typeof value === 'boolean') {
          out[key] = String(value)
        }
      }
      return out
    }
    const form = await c.req.parseBody()
    for (const [key, value] of Object.entries(form)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  } catch {
    return null
  }
}

function send(
  c: Context,
  profile: OAuthProfile,
  status: number,
  body: Record<string, unknown>,
): Response {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  }
  const encoding = profile.tokenEncoding?.(c.req.header('accept')) ?? 'json'
  if (encoding === 'form') {
    const form = new URLSearchParams()
    for (const [key, value] of Object.entries(body)) {
      if (value === null || value === undefined || typeof value === 'object')
        continue
      form.set(key, String(value))
    }
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    return new Response(form.toString(), { status, headers })
  }
  headers['Content-Type'] = 'application/json'
  return new Response(JSON.stringify(body), { status, headers })
}

function oauthError(
  c: Context,
  profile: OAuthProfile,
  kind: OAuthErrorKind,
  description: string,
): Response {
  const status = profile.errorStatus ?? (kind === 'invalid_client' ? 401 : 400)
  const response = send(
    c,
    profile,
    status,
    formatError(profile, errorCode(profile, kind), description),
  )
  if (status === 401) {
    response.headers.set('WWW-Authenticate', 'Basic realm="mock-oauth"')
  }
  return response
}

function decodeFormComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

type Credentials = { clientId: string; clientSecret: string }

/**
 * Reads client credentials from HTTP Basic (RFC 6749 2.3.1: both parts
 * form-encoded) and/or the body, as the profile allows. When both are sent
 * they must agree.
 */
function readCredentials(
  c: Context,
  profile: OAuthProfile,
  body: Body,
): Credentials | string {
  let basic: Credentials | null = null
  const header = c.req.header('authorization')
  if (header && /^basic\s+/i.test(header)) {
    let decoded: string
    try {
      decoded = Buffer.from(
        header.replace(/^basic\s+/i, '').trim(),
        'base64',
      ).toString('utf8')
    } catch {
      return 'The Basic authorization header is not valid'
    }
    const colon = decoded.indexOf(':')
    if (colon < 0) return 'The Basic authorization header is not valid'
    basic = {
      clientId: decodeFormComponent(decoded.slice(0, colon)),
      clientSecret: decodeFormComponent(decoded.slice(colon + 1)),
    }
  }

  const bodyId = body.client_id
  const bodySecret = body.client_secret

  if (profile.clientAuth === 'basic' && !basic) {
    return `The ${profile.name} profile takes client credentials by HTTP Basic only`
  }
  if (profile.clientAuth === 'body' && basic) {
    return `The ${profile.name} profile takes client credentials in the request body only`
  }
  if (basic) {
    if (bodyId !== undefined && bodyId !== basic.clientId) {
      return 'client_id in the body does not match the Basic authorization header'
    }
    if (bodySecret !== undefined && bodySecret !== basic.clientSecret) {
      return 'client_secret in the body does not match the Basic authorization header'
    }
    if (!basic.clientId || !basic.clientSecret) {
      return 'client_id and client_secret are required'
    }
    return basic
  }
  if (!bodyId || !bodySecret) return 'client_id and client_secret are required'
  return { clientId: bodyId, clientSecret: bodySecret }
}

type AuthenticatedClient = Credentials & { options: ClientOptions }

/**
 * Shared start of the token and revoke endpoints: body, credentials, rate
 * limit, client_id options, secret check.
 */
async function authenticate(
  c: Context,
  profile: OAuthProfile,
): Promise<{ body: Body; client: AuthenticatedClient } | Response> {
  const body = await readBody(c)
  if (!body) {
    return oauthError(
      c,
      profile,
      'invalid_request',
      'The body could not be read',
    )
  }
  const credentials = readCredentials(c, profile, body)
  if (typeof credentials === 'string') {
    return oauthError(c, profile, 'invalid_client', credentials)
  }
  if (rateLimited(`oauth:client:${credentials.clientId}`)) {
    return send(
      c,
      profile,
      429,
      formatError(profile, 'rate_limited', 'Rate limit exceeded'),
    )
  }
  const parsed = parseClientOptions(credentials.clientId)
  if (!parsed.ok) {
    return oauthError(c, profile, 'invalid_client', parsed.error)
  }
  if (
    !service.authenticateClient(credentials.clientId, credentials.clientSecret)
  ) {
    return oauthError(
      c,
      profile,
      'invalid_client',
      'client_secret does not match the one first used with this client_id',
    )
  }
  return { body, client: { ...credentials, options: parsed.options } }
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

function scopeSet(scope: string): Set<string> {
  return new Set(scope.split(/[\s,]+/).filter(Boolean))
}

function issueResponse(
  c: Context,
  resolved: Resolved,
  client: AuthenticatedClient,
  input: {
    grantType: TokenContext['grantType']
    grantId: number
    user: TokenUser
    scope: string
    refreshToken: string | null
    userAccessToken?: boolean
  },
): Response {
  const issuedAtMs = nowMs()
  const ttlSeconds = client.options.ttlSeconds
  const accessExpiresAtMs = issuedAtMs + ttlSeconds * 1000
  const accessToken = service.issueToken(
    'access',
    input.grantId,
    accessExpiresAtMs,
  )
  const userAccessToken = input.userAccessToken
    ? service.issueToken('access', input.grantId, accessExpiresAtMs)
    : null
  const body = resolved.profile.formatToken({
    grantType: input.grantType,
    accessToken,
    ttlSeconds,
    accessExpiresAtMs,
    issuedAtMs,
    refreshToken: input.refreshToken,
    scope: input.scope,
    user: input.user,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    baseUrl: baseUrl(c),
    tenant: resolved.tenant,
    userAccessToken,
  })
  return send(c, resolved.profile, 200, body)
}

function refreshExpiry(profile: OAuthProfile): number | null {
  return profile.refreshTokenTtlSeconds
    ? nowMs() + profile.refreshTokenTtlSeconds * 1000
    : null
}

function authorizationCodeGrant(
  c: Context,
  resolved: Resolved,
  client: AuthenticatedClient,
  body: Body,
): Response {
  const { profile } = resolved
  if (!body.code) {
    return oauthError(c, profile, 'invalid_request', 'code is required')
  }
  const code = service.getCode(body.code)
  const grant = code ? service.getGrant(code.grant_id) : undefined
  if (
    !code ||
    !grant ||
    grant.profile !== profile.name ||
    grant.tenant !== resolved.tenant
  ) {
    return oauthError(c, profile, 'invalid_code', 'The code is not valid')
  }
  if (grant.client_id !== client.clientId) {
    return oauthError(
      c,
      profile,
      'invalid_code',
      'The code was issued to another client',
    )
  }
  // Single use. A second use revokes what the first one issued (RFC 6749
  // 4.1.2). Any failed check below also uses the code up.
  if (!service.consumeCode(code.code)) {
    service.revokeGrant(grant.id)
    return oauthError(
      c,
      profile,
      'invalid_code',
      'The code was already used; the tokens issued from it are revoked',
    )
  }
  if (nowMs() >= code.expires_at_ms) {
    return oauthError(c, profile, 'invalid_code', 'The code has expired')
  }
  if (body.redirect_uri !== code.redirect_uri) {
    return oauthError(
      c,
      profile,
      'invalid_code',
      'redirect_uri does not match the one in the authorize request',
    )
  }
  if (code.code_challenge) {
    const verifier = body.code_verifier
    if (!verifier || !PKCE_VALUE.test(verifier)) {
      return oauthError(
        c,
        profile,
        'invalid_code',
        'code_verifier is missing or not valid',
      )
    }
    const computed =
      code.code_challenge_method === 'S256'
        ? sha256Base64Url(verifier)
        : verifier
    if (computed !== code.code_challenge) {
      return oauthError(
        c,
        profile,
        'invalid_code',
        'code_verifier does not match the code_challenge',
      )
    }
  }
  if (grant.revoked_at_ms !== null) {
    return oauthError(c, profile, 'invalid_code', 'The code was revoked')
  }
  const user = service.getTokenUser(grant.user_id)
  if (!user) {
    return oauthError(
      c,
      profile,
      'invalid_code',
      'The user of this code no longer exists',
    )
  }

  const giveRefresh = profile.refreshOnlyOnFirstConsent
    ? code.prompt_consent === 1 ||
      !service.hasLiveRefreshToken(profile.name, client.clientId, user.id)
    : true
  const refreshToken = giveRefresh
    ? service.issueToken('refresh', grant.id, refreshExpiry(profile))
    : null

  return issueResponse(c, resolved, client, {
    grantType: 'authorization_code',
    grantId: grant.id,
    user,
    scope: grant.scope,
    refreshToken,
    userAccessToken: profile.userAccessToken,
  })
}

function refreshTokenGrant(
  c: Context,
  resolved: Resolved,
  client: AuthenticatedClient,
  body: Body,
): Response {
  const { profile } = resolved
  if (!body.refresh_token) {
    return oauthError(
      c,
      profile,
      'invalid_request',
      'refresh_token is required',
    )
  }
  const token = service.getToken(body.refresh_token)
  const grant = token ? service.getGrant(token.grant_id) : undefined
  if (
    !token ||
    token.kind !== 'refresh' ||
    !grant ||
    grant.profile !== profile.name ||
    grant.tenant !== resolved.tenant
  ) {
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      'The refresh token is not valid',
    )
  }
  if (grant.client_id !== client.clientId) {
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      'The refresh token was issued to another client',
    )
  }
  if (token.revoked_at_ms !== null || grant.revoked_at_ms !== null) {
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      profile.refresh === 'rotate' && grant.revoked_at_ms === null
        ? 'The refresh token was already used or revoked'
        : 'The refresh token was revoked',
    )
  }
  if (token.expires_at_ms !== null && nowMs() >= token.expires_at_ms) {
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      'The refresh token has expired',
    )
  }

  let scope = grant.scope
  if (body.scope !== undefined && body.scope !== '') {
    const granted = scopeSet(grant.scope)
    for (const s of scopeSet(body.scope)) {
      if (!granted.has(s)) {
        return oauthError(
          c,
          profile,
          'invalid_scope',
          `Scope "${s}" was not granted`,
        )
      }
    }
    scope = body.scope
  }

  const limit = client.options.failRefreshAfter
  if (!service.countRefresh(grant.id, limit)) {
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      `This authorization reached its refresh limit (fail-refresh-after-${limit})`,
    )
  }

  let refreshToken: string | null
  switch (profile.refresh) {
    case 'rotate':
      if (!service.revokeToken(token.token)) {
        return oauthError(
          c,
          profile,
          'invalid_refresh_token',
          'The refresh token was already used or revoked',
        )
      }
      refreshToken = service.issueToken(
        'refresh',
        grant.id,
        refreshExpiry(profile),
      )
      break
    case 'reissue':
      refreshToken = service.issueToken(
        'refresh',
        grant.id,
        refreshExpiry(profile),
      )
      break
    case 'reuse':
      refreshToken = token.token
      break
    case 'omit':
      refreshToken = null
      break
  }

  const user = service.getTokenUser(grant.user_id)
  if (!user) {
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      'The user of this refresh token no longer exists',
    )
  }
  return issueResponse(c, resolved, client, {
    grantType: 'refresh_token',
    grantId: grant.id,
    user,
    scope,
    refreshToken,
  })
}

function clientCredentialsGrant(
  c: Context,
  resolved: Resolved,
  client: AuthenticatedClient,
  body: Body,
): Response {
  const user = service.getDefaultUser()
  if (!user) {
    return oauthError(c, resolved.profile, 'invalid_request', NO_USERS)
  }
  const grant = service.createGrant({
    profile: resolved.profile.name,
    tenant: resolved.tenant,
    clientId: client.clientId,
    userId: user.id,
    scope: body.scope ?? '',
  })
  return issueResponse(c, resolved, client, {
    grantType: 'client_credentials',
    grantId: grant.id,
    user,
    scope: grant.scope,
    refreshToken: null,
  })
}

async function token(c: Context, resolved: Resolved) {
  const { profile } = resolved
  const auth = await authenticate(c, profile)
  if (auth instanceof Response) return auth
  const { body, client } = auth

  // Forced faults: counted per client, after authentication, before the
  // grant is looked at, so a failed call never uses up a code or token.
  const calls = service.countTokenCall(client.clientId)
  const fault = client.options.tokenFault
  if (fault && calls % fault.every === 0) {
    const response = send(
      c,
      profile,
      fault.status,
      formatError(
        profile,
        fault.status === 429 ? 'rate_limited' : 'server_error',
        `Forced by the client_id option token-${fault.status} (call ${calls})`,
      ),
    )
    if (fault.status === 429) response.headers.set('Retry-After', '1')
    return response
  }

  switch (body.grant_type) {
    case 'authorization_code':
      return authorizationCodeGrant(c, resolved, client, body)
    case 'refresh_token':
      return refreshTokenGrant(c, resolved, client, body)
    case 'client_credentials':
      return clientCredentialsGrant(c, resolved, client, body)
    case undefined:
    case '':
      return oauthError(c, profile, 'invalid_request', 'grant_type is required')
    default:
      return oauthError(
        c,
        profile,
        'unsupported_grant_type',
        `grant_type "${body.grant_type}" is not supported`,
      )
  }
}

// RFC 7009. Revoking a refresh token revokes the whole authorization;
// revoking an access token revokes only that token. Unknown tokens, and
// tokens of other clients, get the same 200 and nothing changes.
async function revoke(c: Context, resolved: Resolved) {
  const { profile } = resolved
  const auth = await authenticate(c, profile)
  if (auth instanceof Response) return auth
  const { body, client } = auth

  if (!body.token) {
    return oauthError(c, profile, 'invalid_request', 'token is required')
  }
  const row = service.getToken(body.token)
  const grant = row ? service.getGrant(row.grant_id) : undefined
  if (
    row &&
    grant &&
    grant.client_id === client.clientId &&
    grant.profile === profile.name &&
    grant.tenant === resolved.tenant
  ) {
    if (row.kind === 'refresh') service.revokeGrant(grant.id)
    else service.revokeToken(row.token)
  }
  const result = profile.formatRevoke?.()
  return result
    ? c.json(result, 200)
    : new Response(null, {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
      })
}

// ---------------------------------------------------------------- userinfo

export function bearerToken(header: string | undefined): string | null {
  if (!header) return null
  const match = header.match(/^bearer\s+(\S+)\s*$/i)
  return match ? match[1] : null
}

const ACCESS_TOKEN_PROBLEMS = {
  expired: 'The access token has expired',
  revoked: 'The access token was revoked',
  unknown: 'The access token is not valid',
} as const

export function accessTokenProblem(
  status: 'expired' | 'revoked' | 'unknown',
): string {
  return ACCESS_TOKEN_PROBLEMS[status]
}

async function userinfo(c: Context, resolved: Resolved) {
  const unauthorized = (description: string) => {
    c.header(
      'WWW-Authenticate',
      `Bearer error="invalid_token", error_description="${description}"`,
    )
    return c.json(
      { error: 'invalid_token', error_description: description },
      401,
    )
  }
  const tokenValue = bearerToken(c.req.header('authorization'))
  if (!tokenValue) return unauthorized('A Bearer access token is required')
  if (rateLimited(`bearer:${tokenValue}`)) {
    return plainError(c, 429, 'Rate limit exceeded')
  }
  const check = service.checkAccessToken(tokenValue)
  if (check.status !== 'valid') {
    return unauthorized(accessTokenProblem(check.status))
  }
  if (
    check.grant.profile !== resolved.profile.name ||
    check.grant.tenant !== resolved.tenant
  ) {
    return unauthorized('The access token was issued by another profile')
  }
  const user = service.getTokenUser(check.grant.user_id)
  if (!user) return unauthorized('The user of this token no longer exists')

  const [givenName, ...rest] = user.name.split(' ')
  return c.json({
    sub: String(user.id),
    user_id: user.id,
    email: user.email,
    email_verified: true,
    name: user.name,
    given_name: givenName,
    family_name: rest.join(' '),
    preferred_username: user.email,
    organization_id: user.organization_id,
    organization_name: user.organization_name,
    scope: check.grant.scope,
    client_id: check.grant.client_id,
  })
}

// ------------------------------------------------------------------ routes

type Handler = (c: Context, resolved: Resolved) => Promise<Response>

function route(handler: Handler) {
  return (c: Context) => {
    const resolved = resolveProfile(
      c,
      c.req.param('profile') as string,
      c.req.param('tenant') ?? null,
    )
    if (resolved instanceof Response) return resolved
    return handler(c, resolved)
  }
}

for (const prefix of ['/:profile', '/:profile/:tenant']) {
  router.get(`${prefix}/authorize`, route(authorizeGet))
  router.post(`${prefix}/authorize`, route(authorizePost))
  router.post(`${prefix}/token`, route(token))
  router.post(`${prefix}/revoke`, route(revoke))
  router.get(`${prefix}/userinfo`, route(userinfo))
}
// Salesforce's identity URL (the `id` in its token response).
router.get('/:profile/id/:organizationId/:userId', route(userinfo))

export default router
