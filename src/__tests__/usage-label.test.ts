import { describe, expect, test } from 'bun:test'
import type { ManagedAccount } from '../plugin/types.js'
import { formatUsageDetail, formatUsageLabel, isUsageWarning } from '../plugin/usage-label.js'
import { usageSnapshot } from '../plugin/usage.js'

function makeAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'acc-1',
    email: 'test@example.com',
    authMethod: 'idc',
    region: 'us-east-1',
    refreshToken: 'r',
    accessToken: 'a',
    expiresAt: 0,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    ...overrides
  }
}

describe('usageSnapshot', () => {
  test('reports the account credits', () => {
    expect(usageSnapshot(makeAccount({ usedCount: 100.456, limitCount: 2000 }))).toEqual({
      used: 100.46,
      limit: 2000,
      pct: 5,
      connected: true
    })
  })

  test('reports an unknown allowance as zero rather than guessing one', () => {
    expect(usageSnapshot(makeAccount({ usedCount: 12 }))).toEqual({
      used: 12,
      limit: 0,
      pct: 0,
      connected: true
    })
  })

  test('reports no account when the plugin has no credentials', () => {
    expect(usageSnapshot(null)).toEqual({ used: 0, limit: 0, pct: 0, connected: false })
  })

  test('carries the reset date and plan when the account has them', () => {
    expect(
      usageSnapshot(
        makeAccount({
          usedCount: 100,
          limitCount: 1000,
          usageResetAt: 1234,
          subscriptionTitle: 'KIRO PRO'
        })
      )
    ).toEqual({
      used: 100,
      limit: 1000,
      pct: 10,
      connected: true,
      resetAt: 1234,
      plan: 'KIRO PRO'
    })
  })
})

describe('formatUsageLabel', () => {
  test('renders used, allowance, and percentage', () => {
    expect(formatUsageLabel({ used: 1474.3, limit: 2000, pct: 74, connected: true })).toBe(
      'Kiro 1474.3/2000 (74%)'
    )
  })

  test('drops the ratio when Kiro has not reported an allowance', () => {
    expect(formatUsageLabel({ used: 12, limit: 0, pct: 0, connected: true })).toBe('Kiro 12')
  })

  test('appends the reset marker when Kiro reports one', () => {
    const resetAt = Date.now() + 10 * 86_400_000 + 12 * 3_600_000

    expect(formatUsageLabel({ used: 100, limit: 1000, pct: 10, connected: true, resetAt })).toBe(
      'Kiro 100/1000 (10%) · 11d'
    )
  })

  // An empty label is how the footer renders no indicator at all.
  test('renders nothing without a snapshot, an account, or any consumption', () => {
    expect(formatUsageLabel(undefined)).toBe('')
    expect(formatUsageLabel({ used: 0, limit: 0, pct: 0, connected: false })).toBe('')
    expect(formatUsageLabel({ used: 0, limit: 0, pct: 0, connected: true })).toBe('')
  })
})

describe('formatUsageDetail', () => {
  test('renders the plan, credits, and reset date', () => {
    const resetAt = Date.now() + 10 * 86_400_000 + 12 * 3_600_000

    expect(
      formatUsageDetail({
        used: 629.69,
        limit: 1000,
        pct: 63,
        connected: true,
        plan: 'KIRO PRO',
        resetAt
      })
    ).toBe('KIRO PRO · 629.69/1000 credits · resets in 11 days')
  })

  test('omits missing details without leaving separators', () => {
    expect(formatUsageDetail({ used: 12, limit: 0, pct: 0, connected: true })).toBe('12 credits')
    expect(formatUsageDetail({ used: 0, limit: 0, pct: 0, connected: false })).toBe('')
  })
})

describe('isUsageWarning', () => {
  test('warns from 90% of the allowance', () => {
    expect(isUsageWarning({ used: 1800, limit: 2000, pct: 90, connected: true })).toBe(true)
    expect(isUsageWarning({ used: 1780, limit: 2000, pct: 89, connected: true })).toBe(false)
  })

  test('never warns on an unknown allowance, where the percentage is meaningless', () => {
    expect(isUsageWarning({ used: 5000, limit: 0, pct: 0, connected: true })).toBe(false)
    expect(isUsageWarning(undefined)).toBe(false)
  })
})
