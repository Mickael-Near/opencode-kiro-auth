import { createHash } from 'node:crypto'
import { decodeRefreshToken, encodeRefreshToken } from '../kiro/auth'
import { isPermanentError } from './health'
import * as logger from './logger'
import { kiroDb } from './storage/sqlite'
import { writeToKiroCli } from './sync/kiro-cli'
import type { KiroAuthDetails, ManagedAccount, RefreshParts } from './types'

export function createDeterministicAccountId(
  email: string,
  method: string,
  clientId?: string,
  profileArn?: string
): string {
  // IDC clientId rotates on re-auth; profileArn + email is the stable identity.
  const key =
    method === 'idc'
      ? `${email}:${method}:${profileArn || ''}`
      : `${email}:${method}:${clientId || ''}:${profileArn || ''}`
  return createHash('sha256').update(key).digest('hex')
}

/**
 * Owns the single Kiro account the plugin uses. There is no account pool and no
 * selection strategy: a new login replaces the current account.
 */
export class AccountManager {
  private account: ManagedAccount | null

  constructor(account: ManagedAccount | null = null) {
    this.account = account
  }

  static async loadFromDisk(): Promise<AccountManager> {
    try {
      const removed = await kiroDb.cleanupToSingleAccount()
      if (removed > 0) {
        logger.log(`Account: removed ${removed} stale row(s); keeping one account`)
      }
    } catch (e) {
      logger.debug(
        `Account: single-account cleanup failed (non-fatal): ${
          e instanceof Error ? e.message : String(e)
        }`
      )
    }
    return new AccountManager(kiroDb.getAccount())
  }

  getAccount(): ManagedAccount | null {
    return this.account
  }

  /** The current account, marking it as used by a billable call. */
  useAccount(): ManagedAccount | null {
    if (this.account) this.account.lastUsed = Date.now()
    return this.account
  }

  /** Milliseconds until a rate-limited account can be tried again. */
  getRateLimitWait(): number {
    const reset = this.account?.rateLimitResetTime || 0
    return reset > Date.now() ? reset - Date.now() : 0
  }

  isPermanentlyUnhealthy(): boolean {
    return (
      !!this.account && !this.account.isHealthy && isPermanentError(this.account.unhealthyReason)
    )
  }

  /** Recover an account whose temporary cooldown has elapsed. */
  recoverIfPossible(): ManagedAccount | null {
    if (!this.account) return null
    if (this.account.isHealthy) return this.account

    const recoverable =
      !isPermanentError(this.account.unhealthyReason) &&
      !!this.account.recoveryTime &&
      Date.now() >= this.account.recoveryTime
    if (!recoverable) return null

    this.account.isHealthy = true
    this.account.failCount = 0
    delete this.account.unhealthyReason
    delete this.account.recoveryTime
    this.persist(this.account, 'recoverIfPossible')
    return this.account
  }

  setAccount(account: ManagedAccount): void {
    this.account = account
    this.persist(account, 'setAccount')
  }

  /** Drop the in-memory account after the database row was removed. */
  clearAccount(): void {
    this.account = null
  }

  async updateUsage(meta: {
    usedCount: number
    limitCount: number
    email?: string
    resetAt?: number
    plan?: string
  }): Promise<void> {
    if (!this.account) return
    this.account.usedCount = meta.usedCount
    this.account.limitCount = meta.limitCount
    this.account.usageSyncedAt = Date.now()
    if (meta.email) this.account.email = meta.email
    if (meta.resetAt) this.account.usageResetAt = meta.resetAt
    if (meta.plan) this.account.subscriptionTitle = meta.plan
    if (!isPermanentError(this.account.unhealthyReason)) {
      this.account.failCount = 0
      this.account.isHealthy = true
      delete this.account.unhealthyReason
      delete this.account.recoveryTime
    }
    await this.persistNow(this.account, 'updateUsage')
  }

  /**
   * Adopt quota figures another plugin instance stored after this one read them.
   * Returns whether the figures changed.
   */
  reloadUsage(): boolean {
    if (!this.account) return false
    let row: ManagedAccount | null
    try {
      row = kiroDb.getAccount()
    } catch (e) {
      logger.warn('DB read failed', {
        method: 'reloadUsage',
        error: e instanceof Error ? e.message : String(e)
      })
      return false
    }

    if (!row) return false
    if (row.id !== this.account.id) {
      // Another plugin window replaced the account; adopt the database row.
      this.account = row
      return true
    }
    if ((row.usageSyncedAt || 0) <= (this.account.usageSyncedAt || 0)) {
      return false
    }

    this.account.usedCount = row.usedCount
    this.account.limitCount = row.limitCount
    this.account.usageResetAt = row.usageResetAt
    this.account.subscriptionTitle = row.subscriptionTitle
    this.account.usageSyncedAt = row.usageSyncedAt
    return true
  }

  updateFromAuth(auth: KiroAuthDetails): void {
    const acc = this.account
    if (!acc) return

    acc.accessToken = auth.access
    acc.expiresAt = auth.expires
    acc.lastUsed = Date.now()
    if (auth.email) acc.email = auth.email
    const p = decodeRefreshToken(auth.refresh)
    acc.refreshToken = p.refreshToken
    if (p.profileArn) acc.profileArn = p.profileArn
    if (p.clientId) acc.clientId = p.clientId
    acc.failCount = 0
    acc.isHealthy = true
    delete acc.unhealthyReason
    delete acc.recoveryTime
    this.persist(acc, 'updateFromAuth')
    writeToKiroCli(acc).catch((e) =>
      logger.warn('CLI write failed', {
        method: 'updateFromAuth',
        email: acc.email,
        error: e instanceof Error ? e.message : String(e)
      })
    )
  }

  markRateLimited(ms: number): void {
    if (!this.account) return
    this.account.rateLimitResetTime = Date.now() + ms
    this.persist(this.account, 'markRateLimited')
  }

  markUnhealthy(reason: string, recovery?: number): void {
    const acc = this.account
    if (!acc) return

    if (isPermanentError(reason)) {
      logger.warn('Account marked as permanently unhealthy', {
        email: acc.email,
        reason,
        accountId: acc.id
      })
      acc.failCount = 10
      acc.isHealthy = false
      acc.unhealthyReason = reason
      delete acc.recoveryTime
    } else {
      acc.failCount = (acc.failCount || 0) + 1
      acc.unhealthyReason = reason
      acc.lastUsed = Date.now()
      if (acc.failCount >= 10) {
        acc.isHealthy = false
        acc.recoveryTime = recovery || Date.now() + 3600000
      }
    }

    this.persist(acc, 'markUnhealthy')
  }

  toAuthDetails(a: ManagedAccount): KiroAuthDetails {
    const p: RefreshParts = {
      refreshToken: a.refreshToken,
      profileArn: a.profileArn,
      clientId: a.clientId,
      clientSecret: a.clientSecret,
      authMethod: a.authMethod
    }
    return {
      refresh: encodeRefreshToken(p),
      access: a.accessToken,
      expires: a.expiresAt,
      authMethod: a.authMethod,
      region: a.region,
      oidcRegion: a.oidcRegion,
      profileArn: a.profileArn,
      clientId: a.clientId,
      clientSecret: a.clientSecret,
      email: a.email
    }
  }

  private persist(account: ManagedAccount, method: string): void {
    void this.persistNow(account, method)
  }

  private async persistNow(account: ManagedAccount, method: string): Promise<void> {
    try {
      await kiroDb.upsertAccount(account)
    } catch (e) {
      logger.warn('DB write failed', {
        method,
        email: account.email,
        error: e instanceof Error ? e.message : String(e)
      })
    }
  }
}
