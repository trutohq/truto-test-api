import db from './database'

/**
 * Additive columns layered onto the pre-existing `users` table so it can serve
 * as a User Directory fixture (GWS/M365-style) in addition to a ticketing agent
 * record. These are applied with guarded `ALTER TABLE ... ADD COLUMN` so an
 * already-populated database (e.g. production) keeps every existing row — the
 * new columns simply default to NULL / 'active'.
 */
const USER_DIRECTORY_COLUMNS: Array<{ name: string; definition: string }> = [
  { name: 'first_name', definition: 'TEXT' },
  { name: 'last_name', definition: 'TEXT' },
  { name: 'username', definition: 'TEXT' },
  { name: 'title', definition: 'TEXT' },
  // Directory status. Intentionally has no CHECK constraint (SQLite can't add
  // one via ALTER, and the enum may grow) — it is validated at the app layer.
  // Unified values: active | inactive | deleted | invited.
  { name: 'status', definition: "TEXT NOT NULL DEFAULT 'active'" },
  { name: 'is_2fa_enabled', definition: 'INTEGER NOT NULL DEFAULT 0' },
]

function tableExists(table: string): boolean {
  const row = db
    .query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table)
  return !!row
}

function tableColumns(table: string): Set<string> {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string
  }>
  return new Set(rows.map((r) => r.name))
}

function addColumnIfMissing(table: string, column: string, definition: string) {
  if (!tableExists(table)) return
  if (!tableColumns(table).has(column)) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

/**
 * Idempotent schema setup. Safe to run on every boot and via the migrate CLI:
 * `CREATE TABLE IF NOT EXISTS` for tables and guarded `ADD COLUMN` for the
 * directory fields mean existing data is always preserved.
 */
export function runMigrations() {
  // Create organizations table
  db.run(`
    CREATE TABLE IF NOT EXISTS organizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `)

  // Create users table
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      organization_id INTEGER NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'agent')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
    )
  `)

  // Layer directory-user columns onto the users table (guarded, additive).
  for (const column of USER_DIRECTORY_COLUMNS) {
    addColumnIfMissing('users', column.name, column.definition)
  }

  // Create user_emails table (a user can expose multiple emails, mirroring
  // contact_emails). The primary email also lives on users.email for the
  // existing ticketing/auth paths.
  db.run(`
    CREATE TABLE IF NOT EXISTS user_emails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      type TEXT,
      is_primary BOOLEAN NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(email, user_id)
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_user_emails_user_id ON user_emails(user_id)`,
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_user_emails_email ON user_emails(email)`,
  )

  // Create user_phones table (multiple phones per user).
  db.run(`
    CREATE TABLE IF NOT EXISTS user_phones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      phone TEXT NOT NULL,
      type TEXT,
      is_primary BOOLEAN NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(phone, user_id)
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_user_phones_user_id ON user_phones(user_id)`,
  )

  // Create api_keys table
  db.run(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      last_used_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `)

  // Create index on api_keys.key
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(key)
  `)

  // Create rate limits table
  db.run(`
    CREATE TABLE IF NOT EXISTS rate_limits (
      api_key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      reset_time INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (api_key) REFERENCES api_keys(key) ON DELETE CASCADE
    )
  `)

  // Create teams table (also surfaced as directory "groups")
  db.run(`
    CREATE TABLE IF NOT EXISTS teams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      organization_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
      UNIQUE(name, organization_id)
    )
  `)

  // Create team_members table (user <-> team/group membership)
  db.run(`
    CREATE TABLE IF NOT EXISTS team_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(team_id, user_id)
    )
  `)

  // Create index on team_members
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_team_members_team_id ON team_members(team_id)
  `)

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_team_members_user_id ON team_members(user_id)
  `)

  // Create sso_apps table. Each row is one third-party OAuth app authorization a
  // directory user has granted (the synthetic equivalent of a Google Admin SDK
  // token). `scopes` is a JSON-encoded array of scope strings; `is_native` /
  // `is_anonymous` are 0/1 flags (coerced to booleans at the app layer). The
  // UNIQUE(user_id, client_id) pair means a user authorizes a given app once.
  db.run(`
    CREATE TABLE IF NOT EXISTS sso_apps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      client_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      scopes TEXT NOT NULL DEFAULT '[]',
      is_native INTEGER NOT NULL DEFAULT 0,
      is_anonymous INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(user_id, client_id)
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_sso_apps_organization_id ON sso_apps(organization_id)`,
  )
  db.run(`CREATE INDEX IF NOT EXISTS idx_sso_apps_user_id ON sso_apps(user_id)`)
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_sso_apps_client_id ON sso_apps(client_id)`,
  )

  // Create contacts table
  db.run(`
    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      organization_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
    )
  `)

  // Create contact_emails table
  db.run(`
    CREATE TABLE IF NOT EXISTS contact_emails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      is_primary BOOLEAN NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE,
      UNIQUE(email, contact_id)
    )
  `)

  // Create index on contact_emails.email for smart merge lookups
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_contact_emails_email ON contact_emails(email)
  `)

  // Create contact_phones table
  db.run(`
    CREATE TABLE IF NOT EXISTS contact_phones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER NOT NULL,
      phone TEXT NOT NULL,
      is_primary BOOLEAN NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE,
      UNIQUE(phone, contact_id)
    )
  `)

  // Create index on contact_phones.phone for smart merge lookups
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_contact_phones_phone ON contact_phones(phone)
  `)

  // Create tickets table
  db.run(`
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL CHECK(status IN ('open', 'closed')) DEFAULT 'open',
      priority TEXT NOT NULL CHECK(priority IN ('low', 'normal', 'high')) DEFAULT 'normal',
      assignee_id INTEGER,
      contact_id INTEGER,
      organization_id INTEGER NOT NULL,
      closed_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE SET NULL,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
    )
  `)

  // Create attachments table
  db.run(`
    CREATE TABLE IF NOT EXISTS attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_name TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      organization_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
    )
  `)

  // Create comments table
  db.run(`
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      body TEXT NOT NULL,
      body_html TEXT NOT NULL,
      is_private BOOLEAN NOT NULL DEFAULT 0,
      author_type TEXT NOT NULL CHECK(author_type IN ('user', 'contact')),
      author_id INTEGER NOT NULL,
      organization_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
    )
  `)

  // Create ticket_attachments junction table
  db.run(`
    CREATE TABLE IF NOT EXISTS ticket_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      attachment_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
      FOREIGN KEY (attachment_id) REFERENCES attachments(id) ON DELETE CASCADE,
      UNIQUE(ticket_id, attachment_id)
    )
  `)

  // Create comment_attachments junction table
  db.run(`
    CREATE TABLE IF NOT EXISTS comment_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id INTEGER NOT NULL,
      attachment_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE,
      FOREIGN KEY (attachment_id) REFERENCES attachments(id) ON DELETE CASCADE,
      UNIQUE(comment_id, attachment_id)
    )
  `)

  // Create indexes
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_tickets_organization_id ON tickets(organization_id)`,
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_tickets_assignee_id ON tickets(assignee_id)`,
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_tickets_contact_id ON tickets(contact_id)`,
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_comments_ticket_id ON comments(ticket_id)`,
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_comments_organization_id ON comments(organization_id)`,
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_attachments_organization_id ON attachments(organization_id)`,
  )

  runOAuthMigrations()
}

/**
 * Tables of the mock OAuth 2.0 provider (src/oauth). Times the provider
 * compares (`*_at_ms`) are epoch milliseconds, so expiry checks are plain
 * integer comparisons.
 */
function runOAuthMigrations() {
  // The first version of this table (commit 9b0f88c, never deployed) kept
  // unregistered clients pinned by their first secret. Those clients are not
  // valid any more, so a table of that shape is replaced.
  if (
    tableExists('oauth_clients') &&
    !tableColumns('oauth_clients').has('organization_id')
  ) {
    db.run(`DROP TABLE oauth_clients`)
  }

  // Clients are registered with POST /oauth/clients (x-api-key) and belong to
  // the organization and user of that key. Only a hash of the secret is kept.
  // `options` holds the client options joined with "__"; `redirect_uris` is
  // a JSON array (empty: any https:// or local http:// URL).
  db.run(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_secret_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      options TEXT NOT NULL DEFAULT '',
      redirect_uris TEXT NOT NULL DEFAULT '[]',
      organization_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      token_calls INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_oauth_clients_user_id ON oauth_clients(user_id)`,
  )

  // One grant per approved consent (or client_credentials call). Refresh
  // counting and revocation work per grant.
  db.run(`
    CREATE TABLE IF NOT EXISTS oauth_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile TEXT NOT NULL,
      tenant TEXT,
      client_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      refresh_count INTEGER NOT NULL DEFAULT 0,
      revoked_at_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `)

  db.run(`
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code TEXT PRIMARY KEY,
      grant_id INTEGER NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT,
      code_challenge_method TEXT,
      prompt_consent INTEGER NOT NULL DEFAULT 0,
      access_type_offline INTEGER NOT NULL DEFAULT 0,
      expires_at_ms INTEGER NOT NULL,
      used_at_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (grant_id) REFERENCES oauth_grants(id) ON DELETE CASCADE
    )
  `)

  addColumnIfMissing(
    'oauth_codes',
    'access_type_offline',
    'INTEGER NOT NULL DEFAULT 0',
  )

  // Access and refresh tokens. `kind` is 'access' or 'refresh'.
  db.run(`
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('access', 'refresh')),
      grant_id INTEGER NOT NULL,
      expires_at_ms INTEGER,
      revoked_at_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (grant_id) REFERENCES oauth_grants(id) ON DELETE CASCADE
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant_id ON oauth_tokens(grant_id)`,
  )
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_oauth_grants_client_user ON oauth_grants(client_id, user_id)`,
  )

  // Rate limit counters for callers without an API key (OAuth endpoints and
  // Bearer access). Separate from rate_limits, whose key must be an API key.
  // `key` is a SHA-256 hash of the caller's key, so its size is fixed.
  db.run(`
    CREATE TABLE IF NOT EXISTS oauth_rate_limits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      reset_time INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `)
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_oauth_rate_limits_reset_time ON oauth_rate_limits(reset_time)`,
  )
}

export default runMigrations
