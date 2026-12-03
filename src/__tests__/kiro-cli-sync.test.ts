import { describe, expect, test } from 'bun:test'
import { mergeAccount } from '../plugin/storage/locked-operations.js'
import type { ManagedAccount } from '../plugin/types.js'

function account(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'account-id',
    email: 'user@example.com',
    authMethod: 'idc',
    region: 'us-east-1',
    clientId: 'client-current',
    clientSecret: 'secret',
    profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/current',
    refreshToken: 'refresh',
    accessToken: 'access',
    expiresAt: Date.now() + 3600000,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    ...overrides
  }
}

describe('single-account merge', () => {
  test('healthy CLI credentials recover a previous permanent refresh error', () => {
    const existing = account({
      isHealthy: false,
      failCount: 10,
      unhealthyReason: 'Refresh failed: HTTP_401',
      recoveryTime: Date.now() + 3600000,
      accessToken: 'stale-access'
    })
    const incoming = account({
      accessToken: 'fresh-access',
      isHealthy: true,
      failCount: 0,
      unhealthyReason: undefined,
      recoveryTime: undefined
    })

    const merged = mergeAccount(existing, incoming)

    expect(merged.isHealthy).toBe(true)
    expect(merged.failCount).toBe(0)
    expect(merged.unhealthyReason).toBeUndefined()
    expect(merged.recoveryTime).toBeUndefined()
    expect(merged.accessToken).toBe('fresh-access')
  })

  test('keeps the most recent Kiro usage report, even when it is lower', () => {
    const existing = account({ usedCount: 3281.17, limitCount: 2000, usageSyncedAt: 0 })
    const incoming = account({ usedCount: 12.5, limitCount: 2000, usageSyncedAt: 5000 })

    const merged = mergeAccount(existing, incoming)

    expect(merged.usedCount).toBe(12.5)
    expect(merged.usageSyncedAt).toBe(5000)
  })

  test('keeps stored usage when the incoming write carries an older report', () => {
    const existing = account({ usedCount: 140, limitCount: 2000, usageSyncedAt: 5000 })
    const incoming = account({ usedCount: 120, limitCount: 2000, usageSyncedAt: 4000 })

    const merged = mergeAccount(existing, incoming)

    expect(merged.usedCount).toBe(140)
    expect(merged.usageSyncedAt).toBe(5000)
  })

  test('a different identity replaces the stored account', () => {
    const existing = account()
    const incoming = account({ id: 'new-id', email: 'new@example.com', profileArn: 'new-arn' })

    expect(mergeAccount(existing, incoming)).toBe(incoming)
  })
})
