import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeAccount } from '../plugin/storage/locked-operations.js'
import { KiroDatabase } from '../plugin/storage/sqlite.js'
import type { ManagedAccount } from '../plugin/types.js'

const paths: string[] = []
const databases: KiroDatabase[] = []

function makeDb(): KiroDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'kiro-db-'))
  paths.push(dir)
  const db = new KiroDatabase(join(dir, 'kiro.db'))
  databases.push(db)
  return db
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true })
})

function account(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'account-1',
    email: 'first@example.com',
    authMethod: 'idc',
    region: 'us-east-1',
    refreshToken: 'refresh',
    accessToken: 'access',
    expiresAt: Date.now() + 3_600_000,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    lastUsed: 100,
    usedCount: 10,
    limitCount: 100,
    ...overrides
  }
}

describe('single-account database', () => {
  test('a new identity replaces the stored row', async () => {
    const db = makeDb()

    await db.upsertAccount(account())
    await db.upsertAccount(account({ id: 'account-2', email: 'second@example.com' }))

    expect(db.getAccount()?.id).toBe('account-2')
    expect(db.getAccount()?.email).toBe('second@example.com')
  })

  test('cleanup keeps the healthiest recently used row and removes test rows', async () => {
    const db = makeDb()
    const internal = db as any

    internal.upsertAccountInternal(account({ id: 'old', lastUsed: 100 }))
    internal.upsertAccountInternal(account({ id: 'best', lastUsed: 500 }))
    internal.upsertAccountInternal(
      account({ id: 'test', email: 'test@example.com', lastUsed: 900 })
    )
    internal.upsertAccountInternal(
      account({
        id: 'unhealthy',
        email: 'sick@example.com',
        isHealthy: false,
        unhealthyReason: 'Account Suspended',
        lastUsed: 1000
      })
    )

    const removed = await db.cleanupToSingleAccount()

    expect(removed).toBe(3)
    expect(db.getAccount()?.id).toBe('best')
  })

  test('persists the reset date and subscription plan', async () => {
    const db = makeDb()
    const usageResetAt = Date.now() + 86_400_000

    await db.upsertAccount(account({ usageResetAt, subscriptionTitle: 'KIRO PRO' }))

    expect(db.getAccount()?.usageResetAt).toBe(usageResetAt)
    expect(db.getAccount()?.subscriptionTitle).toBe('KIRO PRO')
  })

  test('keeps known quota details when a partial report omits them', () => {
    const existing = account({
      usageResetAt: 1234,
      subscriptionTitle: 'KIRO PRO',
      usageSyncedAt: 10
    })
    const incoming = account({ usageSyncedAt: 20 })

    const merged = mergeAccount(existing, incoming)

    expect(merged.usageResetAt).toBe(1234)
    expect(merged.subscriptionTitle).toBe('KIRO PRO')
  })
})
