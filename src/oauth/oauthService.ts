import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { nowMs } from './clock'
import { TokenUser } from './profiles'

export const ACCESS_TOKEN_PREFIX = 'mockoauth_at_'
export const REFRESH_TOKEN_PREFIX = 'mockoauth_rt_'
export const CODE_PREFIX = 'mockoauth_code_'

export const CODE_TTL_MS = 5 * 60 * 1000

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

export class OAuthService {
  constructor(private db: Database) {}

  // ---- clients ----

  /**
   * Remembers the secret on the first call for a client_id and checks it on
   * every later call. Returns false when the secret does not match.
   */
  authenticateClient(clientId: string, clientSecret: string): boolean {
    this.db
      .query(
        `INSERT INTO oauth_clients (client_id, client_secret) VALUES (?, ?)
         ON CONFLICT(client_id) DO NOTHING`,
      )
      .run(clientId, clientSecret)
    const row = this.db
      .query(`SELECT client_secret FROM oauth_clients WHERE client_id = ?`)
      .get(clientId) as { client_secret: string } | null
    return !!row && row.client_secret === clientSecret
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

  // ---- users ----

  getTokenUser(userId: number): TokenUser | undefined {
    const row = this.db
      .query(
        `SELECT u.id, u.email, u.name, u.organization_id, o.name AS organization_name
         FROM users u JOIN organizations o ON o.id = u.organization_id
         WHERE u.id = ?`,
      )
      .get(userId) as TokenUser | null
    return row ?? undefined
  }

  // The first user of the first organization.
  getDefaultUser(): TokenUser | undefined {
    const row = this.db
      .query(
        `SELECT u.id, u.email, u.name, u.organization_id, o.name AS organization_name
         FROM users u JOIN organizations o ON o.id = u.organization_id
         ORDER BY o.id, u.id
         LIMIT 1`,
      )
      .get() as TokenUser | null
    return row ?? undefined
  }

  getUserByEmail(email: string): TokenUser | undefined {
    const row = this.db
      .query(
        `SELECT u.id, u.email, u.name, u.organization_id, o.name AS organization_name
         FROM users u JOIN organizations o ON o.id = u.organization_id
         WHERE lower(u.email) = lower(?)
            OR u.id IN (SELECT user_id FROM user_emails WHERE lower(email) = lower(?))
         ORDER BY u.id
         LIMIT 1`,
      )
      .get(email, email) as TokenUser | null
    return row ?? undefined
  }

  listUsers(limit: number): TokenUser[] {
    return this.db
      .query(
        `SELECT u.id, u.email, u.name, u.organization_id, o.name AS organization_name
         FROM users u JOIN organizations o ON o.id = u.organization_id
         ORDER BY o.id, u.id
         LIMIT ?`,
      )
      .all(limit) as TokenUser[]
  }

  // ---- grants, codes, tokens ----

  createGrant(input: {
    profile: string
    tenant: string | null
    clientId: string
    userId: number
    scope: string
  }): OAuthGrant {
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
  }): string {
    const code = randomToken(CODE_PREFIX)
    this.db
      .query(
        `INSERT INTO oauth_codes
           (code, grant_id, redirect_uri, code_challenge, code_challenge_method,
            prompt_consent, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        code,
        input.grantId,
        input.redirectUri,
        input.codeChallenge,
        input.codeChallengeMethod,
        input.promptConsent ? 1 : 0,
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
   * Returns the count in the current window, or null when over the limit.
   */
  hitRateLimit(
    key: string,
    limit: number,
  ): { count: number; resetTime: number } | null {
    const now = Date.now()
    const row = this.db
      .query(`SELECT count, reset_time FROM oauth_rate_limits WHERE key = ?`)
      .get(key) as { count: number; reset_time: number } | null

    if (!row || now > row.reset_time) {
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
}
