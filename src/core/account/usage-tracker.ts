import type { AccountManager } from '../../plugin/account'
import * as logger from '../../plugin/logger'
import type { KiroAuthDetails, ManagedAccount } from '../../plugin/types'
import { fetchUsageLimits, updateAccountQuota } from '../../plugin/usage'

interface UsageTrackerConfig {
  usage_tracking_enabled: boolean
  usage_sync_max_retries: number
  usage_sync_cooldown_ms?: number
}

export class UsageTracker {
  private lastSync = { accountId: '', at: 0 }
  private readonly cooldownMs: number
  private readonly listeners: Array<() => void> = []

  constructor(
    private config: UsageTrackerConfig,
    private accountManager: AccountManager
  ) {
    this.cooldownMs = config.usage_sync_cooldown_ms ?? 60000
  }

  /** Called after a sync persists new quota figures, so readers can be notified. */
  onSynced(listener: () => void): void {
    this.listeners.push(listener)
  }

  async syncUsage(account: ManagedAccount, auth: KiroAuthDetails): Promise<void> {
    if (!this.config.usage_tracking_enabled) return

    const last = this.lastSync
    if (last.accountId === account.id && Date.now() - last.at < this.cooldownMs) return

    this.lastSync = { accountId: account.id, at: Date.now() }
    this.syncWithRetry(account, auth, 0).catch((e) => {
      logger.warn('Usage sync failed after all retries', {
        accountId: account.id,
        error: e instanceof Error ? e.message : String(e)
      })
    })
  }

  // Fetch usage once and persist it, bypassing the cooldown/retry loop. Used by
  // the startup refresh, where the caller handles token refresh and fallback.
  async syncNow(account: ManagedAccount, auth: KiroAuthDetails): Promise<void> {
    const u = await fetchUsageLimits(auth)
    updateAccountQuota(account, u)
    await this.accountManager.updateUsage({
      usedCount: account.usedCount ?? 0,
      limitCount: account.limitCount ?? 0,
      email: account.email,
      resetAt: account.usageResetAt,
      plan: account.subscriptionTitle
    })
    this.lastSync = { accountId: account.id, at: Date.now() }
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (e) {
        logger.warn('Usage listener failed', {
          error: e instanceof Error ? e.message : String(e)
        })
      }
    }
  }

  private async syncWithRetry(
    account: ManagedAccount,
    auth: KiroAuthDetails,
    attempt: number
  ): Promise<void> {
    try {
      await this.syncNow(account, auth)
    } catch (e: any) {
      const msg = e?.message || ''

      // Don't retry rate-limit errors — that just amplifies the problem.
      const isRateLimit =
        msg.includes('429') ||
        msg.includes('ThrottlingException') ||
        msg.includes('TooManyRequests')

      if (!isRateLimit && attempt < this.config.usage_sync_max_retries) {
        await this.sleep(1000 * Math.pow(2, attempt))
        return this.syncWithRetry(account, auth, attempt + 1)
      }

      if (msg.includes('FEATURE_NOT_SUPPORTED')) {
        // Some IDC profiles don't expose getUsageLimits — not an error.
        return
      }

      if (isRateLimit) {
        // Don't penalize the account; the request flow has its own 429 handler.
        logger.warn('Usage sync rate-limited; skipping until next cooldown', {
          accountId: account.id
        })
        return
      }

      if (msg.includes('403') || msg.includes('invalid') || msg.includes('bearer token')) {
        this.accountManager.markUnhealthy(msg)
      }

      throw e
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }
}
