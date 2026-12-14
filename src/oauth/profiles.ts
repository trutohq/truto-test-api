import { createHash, createHmac } from 'node:crypto'

/**
 * OAuth provider profiles. Each profile is plain config plus a few small hooks
 * that shape the token response the way one vendor does. All the grant logic
 * (codes, PKCE, refresh, revoke) is shared in oauthRouter.ts / oauthService.ts.
 */

// Internal error kinds. A profile maps them to its own wire codes.
export type OAuthErrorKind =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_code'
  | 'invalid_refresh_token'
  | 'unsupported_grant_type'
  | 'invalid_scope'

const RFC_ERROR_CODES: Record<OAuthErrorKind, string> = {
  invalid_request: 'invalid_request',
  invalid_client: 'invalid_client',
  invalid_code: 'invalid_grant',
  invalid_refresh_token: 'invalid_grant',
  unsupported_grant_type: 'unsupported_grant_type',
  invalid_scope: 'invalid_scope',
}

export type GrantType =
  | 'authorization_code'
  | 'refresh_token'
  | 'client_credentials'

export interface TokenUser {
  id: number
  email: string
  name: string
  organization_id: number
  organization_name: string
}

export interface TokenContext {
  grantType: GrantType
  accessToken: string
  // Access token life in seconds (the client's `ttl-N`, default 300).
  ttlSeconds: number
  accessExpiresAtMs: number
  issuedAtMs: number
  // The refresh token to put in the response, or null to leave it out.
  refreshToken: string | null
  scope: string
  user: TokenUser
  clientId: string
  clientSecret: string
  // This server's public base URL, e.g. https://truto-test-api.truto.one
  baseUrl: string
  tenant: string | null
  // Slack only: the user token returned under `authed_user`.
  userAccessToken?: string | null
}

export type RefreshMode =
  // The refresh response returns the same refresh token again.
  | 'reuse'
  // Each refresh returns a new refresh token and the old one stops working.
  | 'rotate'
  // Each refresh returns a new refresh token; the old one keeps working.
  | 'reissue'
  // The refresh response has no refresh_token; the old one keeps working.
  | 'omit'

export interface OAuthProfile {
  name: string
  description: string
  // Microsoft-style `/oauth/<profile>/<tenant>/...` paths.
  tenantInPath?: boolean
  // How the token and revoke endpoints accept client credentials.
  clientAuth: 'any' | 'basic' | 'body'
  refresh: RefreshMode
  // Google: a refresh token only on the first consent for a client + user,
  // unless the authorize request had `prompt=consent`.
  refreshOnlyOnFirstConsent?: boolean
  // Google: no refresh token unless the authorize request had
  // `access_type=offline`.
  refreshNeedsOfflineAccess?: boolean
  // Life of a refresh token in seconds. Unset: refresh tokens never expire.
  refreshTokenTtlSeconds?: number
  // Slack: also issue a user token, returned under `authed_user`.
  userAccessToken?: boolean
  // Extra query parameters added to the authorize callback.
  callbackParams?: (user: TokenUser) => Record<string, string>
  // HTTP status of OAuth error responses (default: 401 for invalid_client,
  // 400 otherwise). Forced faults (token-429/token-500) keep their status.
  errorStatus?: number
  errorCodes?: Partial<Record<OAuthErrorKind, string>>
  formatError?: (code: string, description: string) => Record<string, unknown>
  formatToken: (ctx: TokenContext) => Record<string, unknown>
  // Response encoding of the token endpoint, from the request's Accept header.
  tokenEncoding?: (accept: string | undefined) => 'json' | 'form'
  formatRevoke?: () => Record<string, unknown> | null
}

function withRefresh(
  body: Record<string, unknown>,
  ctx: TokenContext,
): Record<string, unknown> {
  if (ctx.refreshToken) body.refresh_token = ctx.refreshToken
  return body
}

function standardToken(ctx: TokenContext): Record<string, unknown> {
  return withRefresh(
    {
      access_token: ctx.accessToken,
      token_type: 'Bearer',
      expires_in: ctx.ttlSeconds,
      scope: ctx.scope,
    },
    ctx,
  )
}

const QUICKBOOKS_REFRESH_TTL = 8726400 // 101 days, as Intuit documents
const GITHUB_REFRESH_TTL = 15897600 // ~6 months, as GitHub documents

export const PROFILES: Record<string, OAuthProfile> = {
  standard: {
    name: 'standard',
    description:
      'RFC 6749. JSON token response; refresh returns the same refresh token.',
    clientAuth: 'any',
    refresh: 'reuse',
    formatToken: standardToken,
  },

  rotating: {
    name: 'rotating',
    description:
      'Like standard, but each refresh returns a new refresh token and the old one stops working.',
    clientAuth: 'any',
    refresh: 'rotate',
    formatToken: standardToken,
  },

  google: {
    name: 'google',
    description:
      'refresh_token only with access_type=offline, and then only on the first consent for a client + user (or with prompt=consent); refresh responses never include one.',
    clientAuth: 'any',
    refresh: 'omit',
    refreshOnlyOnFirstConsent: true,
    refreshNeedsOfflineAccess: true,
    formatToken: (ctx) =>
      withRefresh(
        {
          access_token: ctx.accessToken,
          expires_in: ctx.ttlSeconds,
          scope: ctx.scope,
          token_type: 'Bearer',
        },
        ctx,
      ),
  },

  salesforce: {
    name: 'salesforce',
    description:
      'Adds instance_url (this server), id, issued_at and signature; no expires_in. Refresh responses have no refresh_token.',
    clientAuth: 'any',
    refresh: 'omit',
    formatToken: (ctx) => {
      const id = `${ctx.baseUrl}/oauth/salesforce/id/${ctx.user.organization_id}/${ctx.user.id}`
      const issuedAt = String(ctx.issuedAtMs)
      // Salesforce's own rule: base64 HMAC-SHA256 of id + issued_at, keyed
      // with the client secret.
      const signature = createHmac('sha256', ctx.clientSecret)
        .update(id + issuedAt)
        .digest('base64')
      return withRefresh(
        {
          access_token: ctx.accessToken,
          signature,
          scope: ctx.scope,
          instance_url: ctx.baseUrl,
          id,
          token_type: 'Bearer',
          issued_at: issuedAt,
        },
        ctx,
      )
    },
  },

  microsoft: {
    name: 'microsoft',
    description:
      'Tenant in the path (/oauth/microsoft/<tenant>/...); adds ext_expires_in; each refresh returns a new refresh token, the old one keeps working.',
    tenantInPath: true,
    clientAuth: 'any',
    refresh: 'reissue',
    formatToken: (ctx) =>
      withRefresh(
        {
          token_type: 'Bearer',
          scope: ctx.scope,
          expires_in: ctx.ttlSeconds,
          ext_expires_in: ctx.ttlSeconds,
          access_token: ctx.accessToken,
        },
        ctx,
      ),
  },

  quickbooks: {
    name: 'quickbooks',
    description:
      'Callback adds realmId; rotating refresh tokens; x_refresh_token_expires_in; client auth by HTTP Basic only.',
    clientAuth: 'basic',
    refresh: 'rotate',
    refreshTokenTtlSeconds: QUICKBOOKS_REFRESH_TTL,
    callbackParams: (user) => ({ realmId: String(user.organization_id) }),
    formatToken: (ctx) =>
      withRefresh(
        {
          token_type: 'bearer',
          expires_in: ctx.ttlSeconds,
          x_refresh_token_expires_in: QUICKBOOKS_REFRESH_TTL,
          access_token: ctx.accessToken,
        },
        ctx,
      ),
  },

  slack: {
    name: 'slack',
    description:
      'oauth.v2.access shape: ok, bot token, authed_user, team; errors are { ok: false, error } with HTTP 200. Rotating refresh tokens.',
    clientAuth: 'any',
    refresh: 'rotate',
    userAccessToken: true,
    errorStatus: 200,
    errorCodes: {
      invalid_client: 'invalid_client_id',
      invalid_code: 'invalid_code',
      invalid_refresh_token: 'invalid_refresh_token',
      unsupported_grant_type: 'invalid_grant_type',
    },
    formatError: (code) => ({ ok: false, error: code }),
    formatToken: (ctx) => {
      const body: Record<string, unknown> = {
        ok: true,
        app_id: `A${createHash('sha256').update(ctx.clientId).digest('hex').slice(0, 10).toUpperCase()}`,
        access_token: ctx.accessToken,
        token_type: 'bot',
        scope: ctx.scope,
        bot_user_id: `B${ctx.user.organization_id}`,
        expires_in: ctx.ttlSeconds,
        team: {
          id: `T${ctx.user.organization_id}`,
          name: ctx.user.organization_name,
        },
        enterprise: null,
        is_enterprise_install: false,
      }
      if (ctx.refreshToken) body.refresh_token = ctx.refreshToken
      if (ctx.grantType === 'authorization_code') {
        body.authed_user = {
          id: `U${ctx.user.id}`,
          scope: ctx.scope,
          access_token: ctx.userAccessToken ?? undefined,
          token_type: 'user',
        }
      }
      return body
    },
    formatRevoke: () => ({ ok: true, revoked: true }),
  },

  github: {
    name: 'github',
    description:
      'Token response is form-encoded unless Accept: application/json; errors come with HTTP 200; rotating refresh tokens with refresh_token_expires_in.',
    clientAuth: 'any',
    refresh: 'rotate',
    refreshTokenTtlSeconds: GITHUB_REFRESH_TTL,
    errorStatus: 200,
    errorCodes: {
      invalid_client: 'incorrect_client_credentials',
      invalid_code: 'bad_verification_code',
      invalid_refresh_token: 'bad_refresh_token',
    },
    tokenEncoding: (accept) =>
      accept && accept.toLowerCase().includes('application/json')
        ? 'json'
        : 'form',
    formatToken: (ctx) => {
      const body: Record<string, unknown> = {
        access_token: ctx.accessToken,
        expires_in: ctx.ttlSeconds,
        scope: ctx.scope,
        token_type: 'bearer',
      }
      if (ctx.refreshToken) {
        body.refresh_token = ctx.refreshToken
        body.refresh_token_expires_in = GITHUB_REFRESH_TTL
      }
      return body
    },
  },

  expires_at: {
    name: 'expires_at',
    description:
      'Returns an absolute expires_at (ISO 8601) instead of expires_in.',
    clientAuth: 'any',
    refresh: 'reuse',
    formatToken: (ctx) =>
      withRefresh(
        {
          access_token: ctx.accessToken,
          token_type: 'Bearer',
          expires_at: new Date(ctx.accessExpiresAtMs).toISOString(),
          scope: ctx.scope,
        },
        ctx,
      ),
  },
}

export function getProfile(name: string): OAuthProfile | undefined {
  return Object.prototype.hasOwnProperty.call(PROFILES, name)
    ? PROFILES[name]
    : undefined
}

export function errorCode(profile: OAuthProfile, kind: OAuthErrorKind) {
  return profile.errorCodes?.[kind] ?? RFC_ERROR_CODES[kind]
}

export function formatError(
  profile: OAuthProfile,
  code: string,
  description: string,
): Record<string, unknown> {
  return profile.formatError
    ? profile.formatError(code, description)
    : { error: code, error_description: description }
}
