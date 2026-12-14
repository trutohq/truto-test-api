import { Database } from 'bun:sqlite'

// Initialize the database. DATABASE_PATH picks the file (tests use a
// temporary one); the default is ticketing.db in the working directory.
const db = new Database(process.env.DATABASE_PATH || 'ticketing.db')

// Enable foreign keys
db.exec('PRAGMA foreign_keys = ON')

// Enable WAL mode
db.exec('PRAGMA journal_mode = WAL')

export default db
