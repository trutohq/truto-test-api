import { Context, Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import db from '../config/database'
import { RateLimit } from '../types'
import { UsersService } from '../users/usersService'
import { ApiKeyService } from '../apiKeys/apiKeyService'
import { OAuthService } from '../oauth/oauthService'
import { accessTokenProblem, bearerToken } from '../oauth/oauthRouter'
import {
  isLoadVendorHook,
  isLoadVendorPath,
} from '../load-vendor/loadVendorRouter'
import { isVendorCall } from '../load-vendor/vendorRouter'

// Rate limiting configuration
const RATE_LIMIT = 5 // requests per second
const usersService = new UsersService(db)
const apiKeyService = new ApiKeyService(db)
const oauthService = new OAuthService(db)

// The mock OAuth provider authenticates its own callers (client credentials,
// codes, tokens) and rate limits them itself. Client registration
// (/oauth/clients) is the exception: it takes an API key like the sandbox API.
function isOAuthPath(path: string) {
  if (path === '/oauth/clients' || path.startsWith('/oauth/clients/')) {
    return false
  }
  return path === '/oauth' || path.startsWith('/oauth/')
}

// Rate limit for a caller that sent a Bearer access token from the mock OAuth
// provider instead of an API key: the same limit, counted per token.
function bearerRateLimit(c: Context, token: string) {
  const hit = oauthService.hitRateLimit(`bearer:${token}`, RATE_LIMIT)
  if (!hit) {
    throw new HTTPException(429, { message: 'Rate limit exceeded' })
  }
  c.header('x-ratelimit-limit', RATE_LIMIT.toString())
  c.header('x-ratelimit-remaining', (RATE_LIMIT - hit.count).toString())
  c.header('x-ratelimit-reset', hit.resetTime.toString())
}

export async function rateLimit(c: Context, next: Next) {
  if (
    c.req.path === '/' ||
    isOAuthPath(c.req.path) ||
    isLoadVendorPath(c.req.path)
  ) {
    await next()
    return
  }
  const apiKey = c.req.header('x-api-key')
  if (!apiKey) {
    const token = c.get('oauthAccessToken') as string | undefined
    if (token) {
      bearerRateLimit(c, token)
      await next()
      return
    }
    throw new HTTPException(401, { message: 'API key is required' })
  }

  const now = Date.now()

  // Get or create rate limit record
  let rateLimit = db
    .query('SELECT * FROM rate_limits WHERE api_key = ?')
    .get(apiKey) as RateLimit | undefined

  if (!rateLimit) {
    // Create new rate limit record
    db.query(
      `
      INSERT INTO rate_limits (api_key, count, reset_time)
      VALUES (?, 1, ?)
    `,
    ).run(apiKey, now + 1000)

    rateLimit = {
      api_key: apiKey,
      count: 1,
      reset_time: now + 1000,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
  } else if (now > rateLimit.reset_time) {
    // Reset if time has passed
    db.query(
      `
      UPDATE rate_limits 
      SET count = 1, reset_time = ?, updated_at = CURRENT_TIMESTAMP
      WHERE api_key = ?
    `,
    ).run(now + 1000, apiKey)

    rateLimit.count = 1
    rateLimit.reset_time = now + 1000
  } else if (rateLimit.count >= RATE_LIMIT) {
    throw new HTTPException(429, { message: 'Rate limit exceeded' })
  } else {
    // Increment count
    db.query(
      `
      UPDATE rate_limits 
      SET count = count + 1, updated_at = CURRENT_TIMESTAMP
      WHERE api_key = ?
    `,
    ).run(apiKey)

    rateLimit.count++
  }

  // Set rate limit headers
  c.header('x-ratelimit-limit', RATE_LIMIT.toString())
  c.header('x-ratelimit-remaining', (RATE_LIMIT - rateLimit.count).toString())
  c.header('x-ratelimit-reset', rateLimit.reset_time.toString())

  await next()
}

export async function authenticate(c: Context, next: Next) {
  if (
    c.req.path === '/' ||
    isOAuthPath(c.req.path) ||
    isLoadVendorHook(c.req.method, c.req.path) ||
    isVendorCall(c.req.path)
  ) {
    await next()
    return
  }
  const apiKey = c.req.header('x-api-key')
  if (!apiKey) {
    // No API key: accept an access token from the mock OAuth provider
    // (src/oauth), resolved to the sandbox user it was issued for.
    const token = bearerToken(c.req.header('authorization'))
    if (!token) {
      throw new HTTPException(401, { message: 'API key is required' })
    }
    const check = oauthService.checkAccessToken(token)
    if (check.status !== 'valid') {
      throw new HTTPException(401, {
        message: accessTokenProblem(check.status),
      })
    }
    const user = await usersService.getById(check.grant.user_id)
    if (!user) {
      throw new HTTPException(401, { message: 'User not found' })
    }
    c.set('user', user)
    c.set('oauthAccessToken', token)
    await next()
    return
  }

  // Find user by API key
  const userId = await apiKeyService.getUserIdByKey(apiKey)
  if (!userId) {
    throw new HTTPException(401, { message: 'Invalid API key' })
  }

  // Get user details
  const user = await usersService.getById(userId)
  if (!user) {
    throw new HTTPException(401, { message: 'User not found' })
  }

  // Set user in context
  c.set('user', user)

  await next()
}

export async function errorHandler(err: Error, c: Context) {
  if (err instanceof HTTPException) {
    return c.json(
      {
        code: 'HTTP_ERROR',
        message: err.message,
      },
      err.status,
    )
  }

  console.error(err)

  return c.json(
    {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred',
    },
    500,
  )
}
