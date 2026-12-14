/**
 * Per-client test options, carried in the client_id itself so a Truto
 * integration's config alone can select them.
 *
 *   <name>[__<option>]...
 *
 * `__` (two underscores) separates the name from the options. Options:
 *
 *   ttl-N                  access token life in seconds (default 300, 1..31536000)
 *   fail-refresh-after-N   the refresh grant works N times per authorization,
 *                          then answers invalid_grant (N >= 0)
 *   token-429 / token-500  every token endpoint call by this client answers
 *                          that status
 *   token-429-every-N /    every Nth token endpoint call by this client
 *   token-500-every-N      (calls N, 2N, 3N, ...) answers that status
 *
 * Example: `myapp__ttl-120__fail-refresh-after-3`.
 */

export const DEFAULT_TTL_SECONDS = 300
const MAX_TTL_SECONDS = 31536000
const MAX_CLIENT_ID_LENGTH = 200

export interface TokenFault {
  status: 429 | 500
  // 1 = every call
  every: number
}

export interface ClientOptions {
  ttlSeconds: number
  failRefreshAfter: number | null
  tokenFault: TokenFault | null
}

export type ParseResult =
  | { ok: true; options: ClientOptions }
  | { ok: false; error: string }

function parseCount(value: string): number | null {
  if (!/^\d{1,9}$/.test(value)) return null
  return Number(value)
}

export function parseClientOptions(clientId: string): ParseResult {
  if (!clientId) return { ok: false, error: 'client_id is required' }
  if (clientId.length > MAX_CLIENT_ID_LENGTH) {
    return { ok: false, error: 'client_id is too long' }
  }
  if (!/^[\x21-\x7e]+$/.test(clientId)) {
    return { ok: false, error: 'client_id has characters that are not allowed' }
  }

  const [name, ...parts] = clientId.split('__')
  if (!name) return { ok: false, error: 'client_id has no name before "__"' }

  const options: ClientOptions = {
    ttlSeconds: DEFAULT_TTL_SECONDS,
    failRefreshAfter: null,
    tokenFault: null,
  }
  const seen = new Set<string>()

  for (const part of parts) {
    let key: string
    let match: RegExpMatchArray | null

    if ((match = part.match(/^ttl-(.+)$/))) {
      key = 'ttl'
      const n = parseCount(match[1])
      if (n === null || n < 1 || n > MAX_TTL_SECONDS) {
        return {
          ok: false,
          error: `client_id option "${part}": ttl must be 1..${MAX_TTL_SECONDS} seconds`,
        }
      }
      options.ttlSeconds = n
    } else if ((match = part.match(/^fail-refresh-after-(.+)$/))) {
      key = 'fail-refresh-after'
      const n = parseCount(match[1])
      if (n === null) {
        return {
          ok: false,
          error: `client_id option "${part}": N must be a whole number`,
        }
      }
      options.failRefreshAfter = n
    } else if ((match = part.match(/^token-(429|500)(?:-every-(.+))?$/))) {
      key = 'token-fault'
      let every = 1
      if (match[2] !== undefined) {
        const n = parseCount(match[2])
        if (n === null || n < 1) {
          return {
            ok: false,
            error: `client_id option "${part}": N must be 1 or more`,
          }
        }
        every = n
      }
      options.tokenFault = {
        status: Number(match[1]) as 429 | 500,
        every,
      }
    } else {
      return { ok: false, error: `client_id option "${part}" is not known` }
    }

    if (seen.has(key)) {
      return { ok: false, error: `client_id sets "${key}" more than once` }
    }
    seen.add(key)
  }

  return { ok: true, options }
}
