import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { kiroDb } from '../plugin/storage/sqlite.js'
import type { ManagedAccount } from '../plugin/types.js'

let stored: ManagedAccount | null = null
let cleanupCalls = 0
let writeCliCalls = 0

const cleanupSpy = spyOn(kiroDb, 'cleanupToSingleAccount').mockImplementation(async () => {
  cleanupCalls++
  return 0
})
const getSpy = spyOn(kiroDb, 'getAccount').mockImplementation(() => (stored ? { ...stored } : null))
const upsertSpy = spyOn(kiroDb, 'upsertAccount').mockImplementation(async (account) => {
  stored = { ...account }
})

mock.module('../plugin/sync/kiro-cli.js', () => ({
  syncFromKiroCli: async () => {},
  writeToKiroCli: async () => {
    writeCliCalls++
  }
}))
mock.module('../kiro/auth.js', () => ({
  decodeRefreshToken: (token: string) => ({ refreshToken: token }),
  encodeRefreshToken: (parts: any) => parts.refreshToken,
  accessTokenExpired: () => false
}))

const { AccountManager } = await import('../plugin/account.js')

function makeAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'account-1',
    email: 'test@example.com',
    authMethod: 'idc',
    region: 'us-east-1',
    refreshToken: 'refresh',
    accessToken: 'access',
    expiresAt: Date.now() + 3_600_000,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    ...overrides
  }
}

beforeEach(() => {
  stored = null
  cleanupCalls = 0
  writeCliCalls = 0
})

afterAll(() => {
  cleanupSpy.mockRestore()
  getSpy.mockRestore()
  upsertSpy.mockRestore()
})

describe('AccountManager', () => {
  test('loads one account from disk and cleans up old rows', async () => {
    stored = makeAccount()

    const manager = await AccountManager.loadFromDisk()

    expect(cleanupCalls).toBe(1)
    expect(manager.getAccount()?.id).toBe('account-1')
  })

  test('reports no account when the database is empty', async () => {
    const manager = await AccountManager.loadFromDisk()

    expect(manager.getAccount()).toBeNull()
  })

  test('replaces the current account instead of collecting accounts', () => {
    const manager = new AccountManager(makeAccount())
    const replacement = makeAccount({ id: 'account-2', email: 'other@example.com' })

    manager.setAccount(replacement)

    expect(manager.getAccount()?.id).toBe('account-2')
    expect(stored?.id).toBe('account-2')
  })

  test('updates credentials from a token refresh and writes back to the CLI', () => {
    const manager = new AccountManager(makeAccount())

    manager.updateFromAuth({
      refresh: 'new-refresh',
      access: 'new-access',
      expires: 12345,
      authMethod: 'idc',
      region: 'us-east-1',
      email: 'new@example.com'
    })

    expect(manager.getAccount()?.accessToken).toBe('new-access')
    expect(manager.getAccount()?.email).toBe('new@example.com')
    expect(writeCliCalls).toBe(1)
  })

  test('tracks rate-limit cooldown', () => {
    const manager = new AccountManager(makeAccount())

    manager.markRateLimited(30_000)

    expect(manager.getRateLimitWait()).toBeGreaterThan(0)
    expect(manager.getRateLimitWait()).toBeLessThanOrEqual(30_000)
  })

  test('recovers a temporary unhealthy state after its cooldown', () => {
    const account = makeAccount({
      isHealthy: false,
      failCount: 10,
      unhealthyReason: 'Server Error',
      recoveryTime: Date.now() - 1
    })
    const manager = new AccountManager(account)

    expect(manager.recoverIfPossible()).toBe(account)
    expect(account.isHealthy).toBe(true)
  })

  test('does not recover a permanent failure', () => {
    const manager = new AccountManager(
      makeAccount({
        isHealthy: false,
        failCount: 10,
        unhealthyReason: 'Account Suspended'
      })
    )

    expect(manager.isPermanentlyUnhealthy()).toBe(true)
    expect(manager.recoverIfPossible()).toBeNull()
  })

  test('updates usage and reloads a newer report from disk', async () => {
    const account = makeAccount({ usedCount: 1, limitCount: 10 })
    const manager = new AccountManager(account)

    await manager.updateUsage({ usedCount: 2, limitCount: 10, email: 'new@example.com' })
    expect(account.usedCount).toBe(2)
    expect(account.email).toBe('new@example.com')

    stored = makeAccount({
      usedCount: 5,
      limitCount: 10,
      usageSyncedAt: (account.usageSyncedAt || 0) + 1
    })
    expect(manager.reloadUsage()).toBe(true)
    expect(account.usedCount).toBe(5)
  })
})
