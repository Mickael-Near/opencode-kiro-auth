import type Libsql from 'libsql'

type Database = Libsql.Database

export function runMigrations(db: Database): void {
  migrateRealEmailColumn(db)
  migrateUsageTable(db)
  migrateStartUrlColumn(db)
  migrateOidcRegionColumn(db)
  migrateDropLegacyRefreshTokenIndex(db)
  migrateUsageSyncedAtColumn(db)
  migrateUsageDetailColumns(db)
}

function migrateRealEmailColumn(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(accounts)').all() as any[]
  const names = new Set(columns.map((c) => c.name))
  if (names.has('real_email')) {
    db.exec('BEGIN TRANSACTION')
    try {
      db.exec(
        "UPDATE accounts SET email = real_email WHERE real_email IS NOT NULL AND real_email != '' AND email LIKE 'builder-id@aws.amazon.com%'"
      )
      db.exec(`
          CREATE TABLE accounts_new (
            id TEXT PRIMARY KEY, email TEXT NOT NULL, auth_method TEXT NOT NULL,
            region TEXT NOT NULL, oidc_region TEXT, client_id TEXT, client_secret TEXT, profile_arn TEXT,
            start_url TEXT,
            refresh_token TEXT NOT NULL, access_token TEXT NOT NULL, expires_at INTEGER NOT NULL,
            rate_limit_reset INTEGER DEFAULT 0, is_healthy INTEGER DEFAULT 1, unhealthy_reason TEXT,
            recovery_time INTEGER, fail_count INTEGER DEFAULT 0, last_used INTEGER DEFAULT 0,
            used_count INTEGER DEFAULT 0, limit_count INTEGER DEFAULT 0, last_sync INTEGER DEFAULT 0
          )
        `)
      db.exec(`
          INSERT INTO accounts_new (id, email, auth_method, region, oidc_region, client_id, client_secret, profile_arn, start_url, refresh_token, access_token, expires_at, rate_limit_reset, is_healthy, unhealthy_reason, recovery_time, fail_count, last_used, used_count, limit_count, last_sync)
          SELECT id, email, auth_method, region, NULL, client_id, client_secret, profile_arn, NULL, refresh_token, access_token, expires_at, COALESCE(rate_limit_reset, 0), COALESCE(is_healthy, 1), unhealthy_reason, recovery_time, COALESCE(fail_count, 0), COALESCE(last_used, 0), 0, 0, 0 FROM accounts
        `)
      db.exec('DROP TABLE accounts')
      db.exec('ALTER TABLE accounts_new RENAME TO accounts')
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
    }
  } else {
    const needed: Record<string, string> = {
      fail_count: 'INTEGER DEFAULT 0',
      used_count: 'INTEGER DEFAULT 0',
      limit_count: 'INTEGER DEFAULT 0',
      last_sync: 'INTEGER DEFAULT 0'
    }
    for (const [n, d] of Object.entries(needed)) {
      if (!names.has(n)) db.exec(`ALTER TABLE accounts ADD COLUMN ${n} ${d}`)
    }
  }
}

function migrateUsageTable(db: Database): void {
  const hasUsageTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage'")
    .get()
  if (hasUsageTable) {
    db.exec(`
        UPDATE accounts SET 
          used_count = COALESCE((SELECT used_count FROM usage WHERE usage.account_id = accounts.id), used_count),
          limit_count = COALESCE((SELECT limit_count FROM usage WHERE usage.account_id = accounts.id), limit_count),
          last_sync = COALESCE((SELECT last_sync FROM usage WHERE usage.account_id = accounts.id), last_sync)
      `)
    db.exec('DROP TABLE usage')
  }
}

function migrateStartUrlColumn(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(accounts)').all() as any[]
  const names = new Set(columns.map((c) => c.name))
  if (!names.has('start_url')) {
    db.exec('ALTER TABLE accounts ADD COLUMN start_url TEXT')
  }
}

function migrateOidcRegionColumn(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(accounts)').all() as any[]
  const names = new Set(columns.map((c) => c.name))
  if (!names.has('oidc_region')) {
    db.exec('ALTER TABLE accounts ADD COLUMN oidc_region TEXT')
  }
  // Backfill: historically `region` was used for both service + OIDC.
  db.exec("UPDATE accounts SET oidc_region = region WHERE oidc_region IS NULL OR oidc_region = ''")
}

function migrateDropLegacyRefreshTokenIndex(db: Database): void {
  // Older builds kept a UNIQUE index on refresh_token to deduplicate their
  // account pool. Upserts now conflict on id, and the single-account cleanup
  // removes extra rows, so the index would only reject valid writes.
  db.exec('DROP INDEX IF EXISTS idx_refresh_token_unique')
}

function migrateUsageSyncedAtColumn(db: Database): void {
  // Rows written before this column hold a used_count inflated by a per-request
  // counter; 0 marks them as never reported, so the next Kiro report replaces them.
  const columns = db.prepare('PRAGMA table_info(accounts)').all() as any[]
  const names = new Set(columns.map((c) => c.name))
  if (!names.has('usage_synced_at')) {
    db.exec('ALTER TABLE accounts ADD COLUMN usage_synced_at INTEGER DEFAULT 0')
  }
}

function migrateUsageDetailColumns(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(accounts)').all() as any[]
  const names = new Set(columns.map((c) => c.name))
  if (!names.has('usage_reset_at')) {
    db.exec('ALTER TABLE accounts ADD COLUMN usage_reset_at INTEGER DEFAULT 0')
  }
  if (!names.has('subscription_title')) {
    db.exec('ALTER TABLE accounts ADD COLUMN subscription_title TEXT')
  }
}
