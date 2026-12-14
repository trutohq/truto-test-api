import { afterAll } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Every `bun test` run gets its own temporary SQLite database, removed after
// the last test.
const dbPath = join(tmpdir(), `truto-test-api-${process.pid}-${Date.now()}.db`)
process.env.DATABASE_PATH = dbPath
// Every test request comes from one address; lift the per-IP OAuth limit.
process.env.OAUTH_IP_RATE_LIMIT_PER_SECOND = '100000'

afterAll(async () => {
  const { default: db } = await import('./config/database')
  db.close()
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(dbPath + suffix, { force: true })
  }
})
