import { kiroDb } from '../../plugin/storage/sqlite.js'
import type { ManagedAccount } from '../../plugin/types.js'

const CACHE_TTL_MS = 60_000

/**
 * Reads and writes the one Kiro account the plugin manages.
 *
 * The cache avoids hitting SQLite on every request while still letting another
 * plugin process persist a fresher token or quota report.
 */
export class AccountRepository {
  private cached: ManagedAccount | null | undefined
  private loadedAt = 0

  async load(): Promise<ManagedAccount | null> {
    if (this.cached !== undefined && Date.now() - this.loadedAt < CACHE_TTL_MS) {
      return this.cached
    }

    const account = kiroDb.getAccount()
    this.cached = account
    this.loadedAt = Date.now()
    return account
  }

  async save(account: ManagedAccount): Promise<void> {
    await kiroDb.upsertAccount(account)
    this.cached = account
    this.loadedAt = Date.now()
  }

  invalidateCache(): void {
    this.cached = undefined
    this.loadedAt = 0
  }
}
