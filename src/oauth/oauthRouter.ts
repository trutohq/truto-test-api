import { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { createHash } from 'node:crypto'
import db from '../config/database'
import { User } from '../types'
import { nowMs } from './clock'
import {
  ClientOptions,
  parseOptionList,
  parseStoredOptions,
} from './clientOptions'
import { OAuthClient, OAuthService } from './oauthService'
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
 * Mock OAuth 2.0 authorization server, mounted at /oauth.
 *
 *   POST/GET /oauth/clients, DELETE /oauth/clients/<client_id>   (x-api-key)
 *   /oauth/<profile>/authorize|token|revoke|userinfo
 *   /oauth/<profile>/<tenant>/authorize|token|revoke|userinfo   (microsoft)
 *
 * Every client is registered against the organization of an API key. Only
 * users of that organization can be signed in through it.
 */

const router = new Hono<{ Variables: { user: User } }>()
const service = new OAuthService(db)

function positiveIntEnv(name: string, fallback: number): number {
  const n = Number(process.env[name])
  return Number.isInteger(n) && n > 0 ? n : fallback
}

// Per client_id (or per token for userinfo), per second.
const OAUTH_RATE_LIMIT = positiveIntEnv('OAUTH_RATE_LIMIT_PER_SECOND', 20)
// Per caller IP, per second, over every /oauth route.
const OAUTH_IP_RATE_LIMIT = positiveIntEnv('OAUTH_IP_RATE_LIMIT_PER_SECOND', 50)
const MAX_BODY_BYTES = 64 * 1024

const MAX_CLIENT_ID_LENGTH = 200
const MAX_CLIENTS_PER_ORGANIZATION = 100
const MAX_REDIRECT_URIS = 20
const CLIENT_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,49}$/
const PKCE_VALUE = /^[A-Za-z0-9\-._~]{43,128}$/
const TENANT = /^[A-Za-z0-9._-]{1,100}$/
const CONSENT_PAGE_USER_LIMIT = 200

type Resolved = { profile: OAuthProfile; tenant: string | null }

function plainError(
  c: Context,
  status: 400 | 404 | 413 | 429,
  description: string,
) {
  const error =
    status === 404
      ? 'not_found'
      : status === 429
        ? 'rate_limited'
        : 'invalid_request'
  if (status === 429) c.header('Retry-After', '1')
  return c.json({ error, error_description: description }, status)
}

function rateLimited(key: string, limit = OAUTH_RATE_LIMIT): boolean {
  return service.hitRateLimit(key, limit) === null
}

// The caller's IP: Cloudflare's cf-connecting-ip, else the socket address
// (Bun passes its server as the Hono env).
function callerIp(c: Context): string {
  const cf = c.req.header('cf-connecting-ip')
  if (cf) return cf.trim().slice(0, 64)
  try {
    const env = c.env as
      | { requestIP?: (req: Request) => { address: string } | null }
      | undefined
    const address = env?.requestIP?.(c.req.raw)?.address
    if (address) return address
  } catch {
    // No socket address available (for example in tests).
  }
  return 'unknown'
}

// Body size cap and per-IP rate limit for every /oauth route.
router.use(
  '*',
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => plainError(c, 413, 'The request body is too large'),
  }),
)
router.use('*', async (c, next) => {
  if (rateLimited(`oauth:ip:${callerIp(c)}`, OAUTH_IP_RATE_LIMIT)) {
    return plainError(c, 429, 'Rate limit exceeded')
  }
  await next()
})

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

// Looks up a registered client. Checks the length before the id is used as a
// database key.
function findClient(clientId: string | undefined): OAuthClient | undefined {
  if (!clientId || clientId.length > MAX_CLIENT_ID_LENGTH) return undefined
  return service.getClient(clientId)
}

function clientOptions(client: OAuthClient): ClientOptions {
  const parsed = parseStoredOptions(client.options)
  // Options are checked at registration, so this only fails on a hand-edited row.
  if (!parsed.ok) throw new Error(`Stored client options: ${parsed.error}`)
  return parsed.options
}

function allowedRedirectUris(client: OAuthClient): string[] {
  try {
    const list = JSON.parse(client.redirect_uris)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

// Any https:// URL, or http:// on localhost / 127.0.0.1. No fragments.
export function validateRedirectUri(raw: string | undefined): string | null {
  if (!raw) return 'redirect_uri is required'
  if (raw.length > 2000) return 'redirect_uri is too long'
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

// ------------------------------------------------------ client registration

function publicClient(client: OAuthClient) {
  return {
    client_id: client.client_id,
    name: client.name,
    options: client.options ? client.options.split('__') : [],
    redirect_uris: allowedRedirectUris(client),
    organization_id: client.organization_id,
    user_id: client.user_id,
    created_at: client.created_at,
  }
}

// These routes go through the global authenticate and rateLimit middleware
// (see isOAuthPath in src/middleware). Only an API key may manage clients.
function apiKeyUser(c: Context<{ Variables: { user: User } }>): User {
  if (!c.req.header('x-api-key')) {
    throw new HTTPException(403, {
      message: 'OAuth clients are managed with an API key (x-api-key)',
    })
  }
  return c.get('user')
}

router.post('/clients', async (c) => {
  const user = apiKeyUser(c)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: 'The body must be JSON' })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HTTPException(400, { message: 'The body must be a JSON object' })
  }

  const name = body.name
  if (typeof name !== 'string' || !CLIENT_NAME.test(name)) {
    throw new HTTPException(400, {
      message:
        'name is required: 1 to 50 letters, digits, "." or "-", starting with a letter or digit',
    })
  }

  let options: string[] = []
  if (typeof body.options === 'string') {
    options = body.options === '' ? [] : body.options.split('__')
  } else if (Array.isArray(body.options)) {
    options = body.options
  } else if (body.options !== undefined && body.options !== null) {
    throw new HTTPException(400, {
      message:
        'options must be a list of strings, or one string joined with "__"',
    })
  }
  const parsed = parseOptionList(options)
  if (!parsed.ok) throw new HTTPException(400, { message: parsed.error })

  let redirectUris: string[] = []
  if (body.redirect_uris !== undefined && body.redirect_uris !== null) {
    if (
      !Array.isArray(body.redirect_uris) ||
      body.redirect_uris.length > MAX_REDIRECT_URIS ||
      body.redirect_uris.some((u: unknown) => typeof u !== 'string')
    ) {
      throw new HTTPException(400, {
        message: `redirect_uris must be a list of at most ${MAX_REDIRECT_URIS} URLs`,
      })
    }
    for (const uri of body.redirect_uris as string[]) {
      const problem = validateRedirectUri(uri)
      if (problem) {
        throw new HTTPException(400, {
          message: `${problem}: ${uri.slice(0, 200)}`,
        })
      }
    }
    redirectUris = body.redirect_uris
  }

  if (
    service.countClientsOfOrganization(user.organization_id) >=
    MAX_CLIENTS_PER_ORGANIZATION
  ) {
    throw new HTTPException(400, {
      message: `An organization can have at most ${MAX_CLIENTS_PER_ORGANIZATION} OAuth clients. Delete one first.`,
    })
  }

  const { client, clientSecret } = service.createClient({
    name,
    options,
    redirectUris,
    organizationId: user.organization_id,
    userId: user.id,
  })
  return c.json({ ...publicClient(client), client_secret: clientSecret }, 201)
})

// The clients this API key's user registered. Secrets are never shown again.
router.get('/clients', (c) => {
  const user = apiKeyUser(c)
  return c.json({ data: service.listClientsOfUser(user.id).map(publicClient) })
})

router.delete('/clients/:clientId', (c) => {
  const user = apiKeyUser(c)
  const client = findClient(c.req.param('clientId'))
  if (!client || client.user_id !== user.id) {
    throw new HTTPException(404, { message: 'OAuth client not found' })
  }
  service.deleteClient(client.client_id)
  return c.body(null, 204)
})

// ---------------------------------------------------------------- authorize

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
  access_type?: string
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
  'access_type',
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
  client: OAuthClient
  params: AuthorizeParams & { client_id: string; redirect_uri: string }
  codeChallenge: string | null
  codeChallengeMethod: string | null
}

/**
 * Checks an authorize request. An unregistered client_id or a redirect_uri
 * the client may not use gets a 400 and no redirect; the other problems are
 * sent back to the (allowed) redirect_uri as `error=...` (RFC 6749 4.1.2.1).
 */
function validateAuthorize(
  c: Context,
  params: AuthorizeParams,
): ValidAuthorize | Response {
  if (!params.client_id) return plainError(c, 400, 'client_id is required')
  const client = findClient(params.client_id)
  if (!client) {
    return plainError(
      c,
      400,
      'client_id is not registered. Register a client with POST /oauth/clients.',
    )
  }

  const redirectError = validateRedirectUri(params.redirect_uri)
  if (redirectError) return plainError(c, 400, redirectError)
  const redirectUri = params.redirect_uri as string
  const allowed = allowedRedirectUris(client)
  if (allowed.length > 0 && !allowed.includes(redirectUri)) {
    return plainError(
      c,
      400,
      'redirect_uri is not one of the redirect_uris registered for this client',
    )
  }

  if (rateLimited(`oauth:authorize:${client.client_id}`)) {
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
    client,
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
    clientId: valid.client.client_id,
    userId: user.id,
    scope: valid.params.scope ?? '',
  })
  const code = service.createCode({
    grantId: grant.id,
    redirectUri: valid.params.redirect_uri,
    codeChallenge: valid.codeChallenge,
    codeChallengeMethod: valid.codeChallengeMethod,
    promptConsent: promptsConsent(valid.params.prompt),
    accessTypeOffline: valid.params.access_type === 'offline',
  })
  return redirectWith(valid.params.redirect_uri, {
    code,
    state: valid.params.state,
    ...(resolved.profile.callbackParams?.(user) ?? {}),
  })
}

/**
 * The user to sign in as, always from the client's organization: the
 * `login_hint` user (refused when not in that organization), else the user
 * who registered the client.
 */
function hintedOrDefaultUser(
  client: OAuthClient,
  loginHint: string | undefined,
): TokenUser | string {
  if (loginHint) {
    return (
      service.getOrganizationUserByEmail(client.organization_id, loginHint) ??
      "login_hint does not match a user of this client's organization"
    )
  }
  return (
    service.getOrganizationUser(client.organization_id, client.user_id) ??
    'The user who registered this client no longer exists'
  )
}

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
          `${u.name} <${u.email}>`,
        )}</option>`,
    )
    .join('\n          ')
  const redirect = new URL(valid.params.redirect_uri)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize ${escapeHtml(valid.client.name)}</title>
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
    <dt>Client</dt><dd>${escapeHtml(valid.client.client_id)}</dd>
    <dt>Organization</dt><dd>${escapeHtml(selected.organization_name)}</dd>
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

  const user = hintedOrDefaultUser(valid.client, valid.params.login_hint)
  if (typeof user === 'string') return plainError(c, 400, user)

  // auto_approve needs a registered client, so it only ever signs in a user
  // of the client's own organization.
  if (query.auto_approve === '1' || query.auto_approve === 'true') {
    return approve(resolved, valid, user)
  }

  const users = service.listOrganizationUsers(
    valid.client.organization_id,
    CONSENT_PAGE_USER_LIMIT,
  )
  if (!users.some((u) => u.id === user.id)) users.unshift(user)
  c.header('Cache-Control', 'no-store')
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  )
  c.header('X-Frame-Options', 'DENY')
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

  let user: TokenUser | string
  if (typeof form.user_id === 'string' && form.user_id !== '') {
    if (!/^\d{1,12}$/.test(form.user_id)) {
      return plainError(c, 400, 'user_id is not valid')
    }
    user =
      service.getOrganizationUser(
        valid.client.organization_id,
        Number(form.user_id),
      ) ?? "user_id is not a user of this client's organization"
  } else {
    user = hintedOrDefaultUser(valid.client, valid.params.login_hint)
  }
  if (typeof user === 'string') return plainError(c, 400, user)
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
    const decoded = Buffer.from(
      header.replace(/^basic\s+/i, '').trim(),
      'base64',
    ).toString('utf8')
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

type AuthenticatedClient = {
  client: OAuthClient
  clientId: string
  clientSecret: string
  options: ClientOptions
}

/**
 * Shared start of the token and revoke endpoints: body, credentials, a
 * registered client, rate limit, secret check.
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
  const client = findClient(credentials.clientId)
  if (!client) {
    return oauthError(
      c,
      profile,
      'invalid_client',
      'client_id is not registered',
    )
  }
  if (rateLimited(`oauth:client:${client.client_id}`)) {
    return send(
      c,
      profile,
      429,
      formatError(profile, 'rate_limited', 'Rate limit exceeded'),
    )
  }
  if (!service.checkClientSecret(client, credentials.clientSecret)) {
    return oauthError(c, profile, 'invalid_client', 'client_secret is wrong')
  }
  return {
    body,
    client: {
      client,
      clientId: client.client_id,
      clientSecret: credentials.clientSecret,
      options: clientOptions(client),
    },
  }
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

  let giveRefresh = true
  if (profile.refreshNeedsOfflineAccess && code.access_type_offline !== 1) {
    giveRefresh = false
  } else if (profile.refreshOnlyOnFirstConsent) {
    giveRefresh =
      code.prompt_consent === 1 ||
      !service.hasLiveRefreshToken(profile.name, client.clientId, user.id)
  }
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
  if (grant.revoked_at_ms !== null) {
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      'The refresh token was revoked',
    )
  }
  if (token.revoked_at_ms !== null) {
    // A rotated refresh token played again. With reuse-revokes, treat it as
    // stolen and end the whole authorization (RFC 9700 4.14.2).
    if (client.options.reuseRevokes) {
      service.revokeGrant(grant.id)
      return oauthError(
        c,
        profile,
        'invalid_refresh_token',
        'The refresh token was already used; the authorization is revoked (reuse-revokes)',
      )
    }
    return oauthError(
      c,
      profile,
      'invalid_refresh_token',
      'The refresh token was already used or revoked',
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
          `Scope "${s.slice(0, 100)}" was not granted`,
        )
      }
    }
    scope = body.scope
  }

  const limit = client.options.failRefreshAfter
  const limitReached = () =>
    oauthError(
      c,
      profile,
      'invalid_refresh_token',
      `This authorization reached its refresh limit (fail-refresh-after-${limit})`,
    )
  if (limit !== null && grant.refresh_count >= limit) return limitReached()

  // Rotate first: of several concurrent refreshes with one rotating token,
  // only the one that rotates it goes on to count against the limit.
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

  if (!service.countRefresh(grant.id, limit)) {
    if (refreshToken && refreshToken !== token.token) {
      service.revokeToken(refreshToken)
    }
    return limitReached()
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

// client_credentials acts as the user whose API key registered the client.
function clientCredentialsGrant(
  c: Context,
  resolved: Resolved,
  client: AuthenticatedClient,
  body: Body,
): Response {
  const user = service.getOrganizationUser(
    client.client.organization_id,
    client.client.user_id,
  )
  if (!user) {
    return oauthError(
      c,
      resolved.profile,
      'invalid_request',
      'The user who registered this client no longer exists',
    )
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
        `Forced by the client option token-${fault.status} (call ${calls})`,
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
        `grant_type "${body.grant_type.slice(0, 50)}" is not supported`,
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
  const match = header.match(/^bearer\s+(\S{1,500})\s*$/i)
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

  // Salesforce's identity URL names the organization and user.
  const orgParam = c.req.param('organizationId')
  const userParam = c.req.param('userId')
  if (
    orgParam !== undefined &&
    (orgParam !== String(user.organization_id) || userParam !== String(user.id))
  ) {
    return plainError(c, 404, "This identity URL is not the token's user")
  }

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

function route(handler: Handler, fixedProfile?: string) {
  return (c: Context) => {
    const resolved = resolveProfile(
      c,
      fixedProfile ?? (c.req.param('profile') as string),
      c.req.param('tenant') ?? null,
    )
    if (resolved instanceof Response) return resolved
    return handler(c, resolved)
  }
}

// Salesforce's identity URL (the `id` in its token response). Only on the
// salesforce profile.
router.get(
  '/salesforce/id/:organizationId/:userId',
  route(userinfo, 'salesforce'),
)

for (const prefix of ['/:profile', '/:profile/:tenant']) {
  router.get(`${prefix}/authorize`, route(authorizeGet))
  router.post(`${prefix}/authorize`, route(authorizePost))
  router.post(`${prefix}/token`, route(token))
  router.post(`${prefix}/revoke`, route(revoke))
  router.get(`${prefix}/userinfo`, route(userinfo))
}

export default router
