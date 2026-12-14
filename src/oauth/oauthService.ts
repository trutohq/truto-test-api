import { Database } from 'bun:sqlite'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { nowMs } from './clock'
import { TokenUser } from './profiles'

export const ACCESS_TOKEN_PREFIX = 'mockoauth_at_'
export const REFRESH_TOKEN_PREFIX = 'mockoauth_rt_'
export const CODE_PREFIX = 'mockoauth_code_'
export const CLIENT_SECRET_PREFIX = 'mockoauth_cs_'

export const CODE_TTL_MS = 5 * 60 * 1000

// Pruning: run once every PRUNE_EVERY writes. Codes go 1 hour after they
// expire; tokens 7 days after they expire or are revoked (a replayed rotated
// refresh token is still recognised for that long); rate limit rows 1 minute
// after their window.
const PRUNE_EVERY = 200
const CODE_RETENTION_MS = 60 * 60 * 1000
const TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const RATE_LIMIT_RETENTION_MS = 60 * 1000

export interface OAuthClient {
  client_id: string
  client_secret_hash: string
  name: string
  options: string
  redirect_uris: string
  organization_id: number
  user_id: number
  token_calls: number
  created_at: string
}

export interface OAuthGrant {
  id: number
  profile: string
  tenant: string | null
  client_id: string
  user_id: number
  scope: string
  refresh_count: number
  revoked_at_ms: number | null
}

export interface OAuthCode {
  code: string
  grant_id: number
  redirect_uri: string
  code_challenge: string | null
  code_challenge_method: string | null
  prompt_consent: number
  access_type_offline: number
  expires_at_ms: number
  used_at_ms: number | null
}

export interface OAuthToken {
  token: string
  kind: 'access' | 'refresh'
  grant_id: number
  expires_at_ms: number | null
  revoked_at_ms: number | null
}

export type AccessTokenCheck =
  | { status: 'valid'; token: OAuthToken; grant: OAuthGrant }
  | { status: 'expired' | 'revoked' | 'unknown' }

function randomToken(prefix: string): string {
  return prefix + randomBytes(32).toString('base64url')
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

const USER_COLUMNS = `u.id, u.email, u.name, u.organization_id, o.name AS organization_name`

export class OAuthService {
  private writes = 0

  constructor(private db: Database) {}

  // ---- clients ----

  createClient(input: {
    name: string
    options: string[]
    redirectUris: string[]
    organizationId: number
    userId: number
  }): { client: OAuthClient; clientSecret: string } {
    const suffix = randomBytes(9).toString('base64url').replace(/[_-]/g, 'x')
    const clientId = [input.name, ...input.options, suffix].join('__')
    const clientSecret = randomToken(CLIENT_SECRET_PREFIX)
    const client = this.db
      .query(
        `INSERT INTO oauth_clients
           (client_id, client_secret_hash, name, options, redirect_uris,
            organization_id, user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(
        clientId,
        sha256Hex(clientSecret),
        input.name,
        input.options.join('__'),
        JSON.stringify(input.redirectUris),
        input.organizationId,
        input.userId,
      ) as OAuthClient
    return { client, clientSecret }
  }

  getClient(clientId: string): OAuthClient | undefined {
    return (
      (this.db
        .query(`SELECT * FROM oauth_clients WHERE client_id = ?`)
        .get(clientId) as OAuthClient | null) ?? undefined
    )
  }

  checkClientSecret(client: OAuthClient, secret: string): boolean {
    const given = Buffer.from(sha256Hex(secret), 'hex')
    const stored = Buffer.from(client.client_secret_hash, 'hex')
    return given.length === stored.length && timingSafeEqual(given, stored)
  }

  listClientsOfUser(userId: number): OAuthClient[] {
    return this.db
      .query(
        `SELECT * FROM oauth_clients WHERE user_id = ? ORDER BY created_at, client_id`,
      )
      .all(userId) as OAuthClient[]
  }

  countClientsOfOrganization(organizationId: number): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS n FROM oauth_clients WHERE organization_id = ?`,
      )
      .get(organizationId) as { n: number }
    return row.n
  }

  // Deletes a client and revokes every authorization it holds.
  deleteClient(clientId: string) {
    const now = nowMs()
    this.db
      .query(
        `UPDATE oauth_tokens SET revoked_at_ms = ?, updated_at = CURRENT_TIMESTAMP
         WHERE revoked_at_ms IS NULL
           AND grant_id IN (SELECT id FROM oauth_grants WHERE client_id = ?)`,
      )
      .run(now, clientId)
    this.db
      .query(
        `UPDATE oauth_grants SET revoked_at_ms = ?, updated_at = CURRENT_TIMESTAMP
         WHERE client_id = ? AND revoked_at_ms IS NULL`,
      )
      .run(now, clientId)
    this.db.query(`DELETE FROM oauth_clients WHERE client_id = ?`).run(clientId)
  }

  // Counts one token endpoint call and returns the new total.
  countTokenCall(clientId: string): number {
    const row = this.db
      .query(
        `UPDATE oauth_clients
         SET token_calls = token_calls + 1, updated_at = CURRENT_TIMESTAMP
         WHERE client_id = ?
         RETURNING token_calls`,
      )
      .get(clientId) as { token_calls: number } | null
    return row?.token_calls ?? 0
  }

  // ---- users (always inside one organization) ----

  getTokenUser(userId: number): TokenUser | undefined {
    const row = this.db
      .query(
        `SELECT ${USER_COLUMNS}
         FROM users u JOIN organizations o ON o.id = u.organization_id
         WHERE u.id = ?`,
      )
      .get(userId) as TokenUser | null
    return row ?? undefined
  }

  getOrganizationUser(
    organizationId: number,
    userId: number,
  ): TokenUser | undefined {
    const user = this.getTokenUser(userId)
    return user && user.organization_id === organizationId ? user : undefined
  }

  getOrganizationUserByEmail(
    organizationId: number,
    email: string,
  ): TokenUser | undefined {
    const row = this.db
      .query(
        `SELECT ${USER_COLUMNS}
         FROM users u JOIN organizations o ON o.id = u.organization_id
         WHERE u.organization_id = ?
           AND (lower(u.email) = lower(?)
             OR u.id IN (SELECT user_id FROM user_emails WHERE lower(email) = lower(?)))
         ORDER BY u.id
         LIMIT 1`,
      )
      .get(organizationId, email, email) as TokenUser | null
    return row ?? undefined
  }

  listOrganizationUsers(organizationId: number, limit: number): TokenUser[] {
    return this.db
      .query(
        `SELECT ${USER_COLUMNS}
         FROM users u JOIN organizations o ON o.id = u.organization_id
         WHERE u.organization_id = ?
         ORDER BY u.id
         LIMIT ?`,
      )
      .all(organizationId, limit) as TokenUser[]
  }

  // ---- grants, codes, tokens ----

  createGrant(input: {
    profile: string
    tenant: string | null
    clientId: string
    userId: number
    scope: string
  }): OAuthGrant {
    this.afterWrite()
    return this.db
      .query(
        `INSERT INTO oauth_grants (profile, tenant, client_id, user_id, scope)
         VALUES (?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(
        input.profile,
        input.tenant,
        input.clientId,
        input.userId,
        input.scope,
      ) as OAuthGrant
  }

  getGrant(id: number): OAuthGrant | undefined {
    return (
      (this.db
        .query(`SELECT * FROM oauth_grants WHERE id = ?`)
        .get(id) as OAuthGrant | null) ?? undefined
    )
  }

  createCode(input: {
    grantId: number
    redirectUri: string
    codeChallenge: string | null
    codeChallengeMethod: string | null
    promptConsent: boolean
    accessTypeOffline: boolean
  }): string {
    const code = randomToken(CODE_PREFIX)
    this.db
      .query(
        `INSERT INTO oauth_codes
           (code, grant_id, redirect_uri, code_challenge, code_challenge_method,
            prompt_consent, access_type_offline, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        code,
        input.grantId,
        input.redirectUri,
        input.codeChallenge,
        input.codeChallengeMethod,
        input.promptConsent ? 1 : 0,
        input.accessTypeOffline ? 1 : 0,
        nowMs() + CODE_TTL_MS,
      )
    return code
  }

  getCode(code: string): OAuthCode | undefined {
    return (
      (this.db
        .query(`SELECT * FROM oauth_codes WHERE code = ?`)
        .get(code) as OAuthCode | null) ?? undefined
    )
  }

  // Marks a code used. Returns false when it was already used.
  consumeCode(code: string): boolean {
    const result = this.db
      .query(
        `UPDATE oauth_codes
         SET used_at_ms = ?, updated_at = CURRENT_TIMESTAMP
         WHERE code = ? AND used_at_ms IS NULL`,
      )
      .run(nowMs(), code)
    return result.changes === 1
  }

  issueToken(
    kind: 'access' | 'refresh',
    grantId: number,
    expiresAtMs: number | null,
  ): string {
    this.afterWrite()
    const token = randomToken(
      kind === 'access' ? ACCESS_TOKEN_PREFIX : REFRESH_TOKEN_PREFIX,
    )
    this.db
      .query(
        `INSERT INTO oauth_tokens (token, kind, grant_id, expires_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(token, kind, grantId, expiresAtMs)
    return token
  }

  getToken(token: string): OAuthToken | undefined {
    return (
      (this.db
        .query(`SELECT * FROM oauth_tokens WHERE token = ?`)
        .get(token) as OAuthToken | null) ?? undefined
    )
  }

  // Revokes one token. Returns false when it was already revoked.
  revokeToken(token: string): boolean {
    const result = this.db
      .query(
        `UPDATE oauth_tokens
         SET revoked_at_ms = ?, updated_at = CURRENT_TIMESTAMP
         WHERE token = ? AND revoked_at_ms IS NULL`,
      )
      .run(nowMs(), token)
    return result.changes === 1
  }

  // Revokes a grant and every token issued under it.
  revokeGrant(grantId: number) {
    const now = nowMs()
    this.db
      .query(
        `UPDATE oauth_grants
         SET revoked_at_ms = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND revoked_at_ms IS NULL`,
      )
      .run(now, grantId)
    this.db
      .query(
        `UPDATE oauth_tokens
         SET revoked_at_ms = ?, updated_at = CURRENT_TIMESTAMP
         WHERE grant_id = ? AND revoked_at_ms IS NULL`,
      )
      .run(now, grantId)
  }

  /**
   * Counts one refresh on a grant. With a limit, the count only goes up while
   * it is below the limit; returns false once the limit is reached.
   */
  countRefresh(grantId: number, limit: number | null): boolean {
    const result = this.db
      .query(
        `UPDATE oauth_grants
         SET refresh_count = refresh_count + 1, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND revoked_at_ms IS NULL
           AND (? IS NULL OR refresh_count < ?)`,
      )
      .run(grantId, limit, limit)
    return result.changes === 1
  }

  // Google: whether this client + user already holds a live refresh token.
  hasLiveRefreshToken(profile: string, clientId: string, userId: number) {
    const row = this.db
      .query(
        `SELECT 1 FROM oauth_tokens t
         JOIN oauth_grants g ON g.id = t.grant_id
         WHERE t.kind = 'refresh' AND t.revoked_at_ms IS NULL
           AND (t.expires_at_ms IS NULL OR t.expires_at_ms > ?)
           AND g.profile = ? AND g.client_id = ? AND g.user_id = ?
         LIMIT 1`,
      )
      .get(nowMs(), profile, clientId, userId)
    return !!row
  }

  checkAccessToken(token: string): AccessTokenCheck {
    const row = this.getToken(token)
    if (!row || row.kind !== 'access') return { status: 'unknown' }
    if (row.revoked_at_ms !== null) return { status: 'revoked' }
    if (row.expires_at_ms !== null && nowMs() >= row.expires_at_ms) {
      return { status: 'expired' }
    }
    const grant = this.getGrant(row.grant_id)
    if (!grant) return { status: 'unknown' }
    if (grant.revoked_at_ms !== null) return { status: 'revoked' }
    return { status: 'valid', token: row, grant }
  }

  // ---- rate limiting for callers without an API key ----

  /**
   * Fixed one-second window per key, the same rule the API key limiter uses.
   * The key is stored as a SHA-256 hash. Returns the count in the current
   * window, or null when over the limit.
   */
  hitRateLimit(
    rawKey: string,
    limit: number,
  ): { count: number; resetTime: number } | null {
    const key = sha256Hex(rawKey)
    const now = Date.now()
    const row = this.db
      .query(`SELECT count, reset_time FROM oauth_rate_limits WHERE key = ?`)
      .get(key) as { count: number; reset_time: number } | null

    if (!row || now > row.reset_time) {
      this.afterWrite()
      this.db
        .query(
          `INSERT INTO oauth_rate_limits (key, count, reset_time) VALUES (?, 1, ?)
           ON CONFLICT(key) DO UPDATE SET count = 1, reset_time = excluded.reset_time,
             updated_at = CURRENT_TIMESTAMP`,
        )
        .run(key, now + 1000)
      return { count: 1, resetTime: now + 1000 }
    }
    if (row.count >= limit) return null
    this.db
      .query(
        `UPDATE oauth_rate_limits SET count = count + 1, updated_at = CURRENT_TIMESTAMP
         WHERE key = ?`,
      )
      .run(key)
    return { count: row.count + 1, resetTime: row.reset_time }
  }

  // ---- pruning ----

  private afterWrite() {
    this.writes += 1
    if (this.writes % PRUNE_EVERY === 0) {
      try {
        this.prune()
      } catch (error) {
        console.error('oauth prune failed', error)
      }
    }
  }

  // Removes dead codes, tokens, grants and rate limit rows.
  prune(): {
    codes: number
    tokens: number
    grants: number
    rateLimits: number
  } {
    const now = nowMs()
    const codes = this.db
      .query(`DELETE FROM oauth_codes WHERE expires_at_ms < ?`)
      .run(now - CODE_RETENTION_MS).changes
    const tokens = this.db
      .query(
        `DELETE FROM oauth_tokens
         WHERE (expires_at_ms IS NOT NULL AND expires_at_ms < ?)
            OR (revoked_at_ms IS NOT NULL AND revoked_at_ms < ?)`,
      )
      .run(now - TOKEN_RETENTION_MS, now - TOKEN_RETENTION_MS).changes
    // A grant with no codes and no tokens left can never be used again.
    const grants = this.db
      .query(
        `DELETE FROM oauth_grants
         WHERE created_at < datetime('now', '-1 hour')
           AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id)
           AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.grant_id = oauth_grants.id)`,
      )
      .run().changes
    const rateLimits = this.db
      .query(`DELETE FROM oauth_rate_limits WHERE reset_time < ?`)
      .run(Date.now() - RATE_LIMIT_RETENTION_MS).changes
    return { codes, tokens, grants, rateLimits }
  }
}
