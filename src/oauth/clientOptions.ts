/**
 * Per-client test options. They are set when a client is registered
 * (POST /oauth/clients, `options`), stored with the client, and also written
 * into the client_id so a Truto integration config shows them:
 *
 *   <name>[__<option>]...__<random suffix>
 *
 * Options:
 *
 *   ttl-N                  access token life in seconds (default 300, 1..31536000)
 *   fail-refresh-after-N   the refresh grant works N times per authorization,
 *                          then answers invalid_grant (N >= 0)
 *   token-429 / token-500  every token endpoint call by this client answers
 *                          that status
 *   token-429-every-N /    every Nth token endpoint call by this client
 *   token-500-every-N      (calls N, 2N, 3N, ...) answers that status
 *   reuse-revokes          replaying a rotated refresh token revokes the
 *                          whole authorization (RFC 9700 4.14.2)
 */

export const DEFAULT_TTL_SECONDS = 300
const MAX_TTL_SECONDS = 31536000
const MAX_OPTIONS = 8

export interface TokenFault {
  status: 429 | 500
  // 1 = every call
  every: number
}

export interface ClientOptions {
  ttlSeconds: number
  failRefreshAfter: number | null
  tokenFault: TokenFault | null
  reuseRevokes: boolean
}

export type ParseResult =
  | { ok: true; options: ClientOptions }
  | { ok: false; error: string }

function parseCount(value: string): number | null {
  if (!/^\d{1,9}$/.test(value)) return null
  return Number(value)
}

export function parseOptionList(parts: string[]): ParseResult {
  if (parts.length > MAX_OPTIONS) {
    return { ok: false, error: `At most ${MAX_OPTIONS} options are allowed` }
  }
  const options: ClientOptions = {
    ttlSeconds: DEFAULT_TTL_SECONDS,
    failRefreshAfter: null,
    tokenFault: null,
    reuseRevokes: false,
  }
  const seen = new Set<string>()

  for (const part of parts) {
    if (typeof part !== 'string') {
      return { ok: false, error: 'Each option must be a string' }
    }
    let key: string
    let match: RegExpMatchArray | null

    if ((match = part.match(/^ttl-(.+)$/))) {
      key = 'ttl'
      const n = parseCount(match[1])
      if (n === null || n < 1 || n > MAX_TTL_SECONDS) {
        return {
          ok: false,
          error: `Option "${part}": ttl must be 1..${MAX_TTL_SECONDS} seconds`,
        }
      }
      options.ttlSeconds = n
    } else if ((match = part.match(/^fail-refresh-after-(.+)$/))) {
      key = 'fail-refresh-after'
      const n = parseCount(match[1])
      if (n === null) {
        return {
          ok: false,
          error: `Option "${part}": N must be a whole number`,
        }
      }
      options.failRefreshAfter = n
    } else if ((match = part.match(/^token-(429|500)(?:-every-(.+))?$/))) {
      key = 'token-fault'
      let every = 1
      if (match[2] !== undefined) {
        const n = parseCount(match[2])
        if (n === null || n < 1) {
          return { ok: false, error: `Option "${part}": N must be 1 or more` }
        }
        every = n
      }
      options.tokenFault = { status: Number(match[1]) as 429 | 500, every }
    } else if (part === 'reuse-revokes') {
      key = 'reuse-revokes'
      options.reuseRevokes = true
    } else {
      return {
        ok: false,
        error: `Option "${part.slice(0, 60)}" is not known`,
      }
    }

    if (seen.has(key)) {
      return { ok: false, error: `Option "${key}" is set more than once` }
    }
    seen.add(key)
  }

  return { ok: true, options }
}

// Stored form: the option strings joined with `__`.
export function parseStoredOptions(stored: string): ParseResult {
  return parseOptionList(stored ? stored.split('__') : [])
}
