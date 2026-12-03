import { existsSync, promises as fs } from 'node:fs'
import lockfile from 'proper-lockfile'
import { isPermanentError } from '../health'
import type { ManagedAccount } from '../types'

const LOCK_OPTIONS = {
  stale: 10000,
  retries: {
    retries: 5,
    minTimeout: 100,
    maxTimeout: 1000,
    factor: 2
  },
  realpath: false
}

export async function withDatabaseLock<T>(dbPath: string, fn: () => Promise<T>): Promise<T> {
  if (!existsSync(dbPath)) {
    const dir = dbPath.substring(0, dbPath.lastIndexOf('/'))
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(dbPath, '')
  }

  let release: (() => Promise<void>) | null = null
  try {
    release = await lockfile.lock(dbPath, LOCK_OPTIONS)
    return await fn()
  } finally {
    if (release) {
      try {
        await release()
      } catch (e) {
        console.warn('Failed to release lock:', e)
      }
    }
  }
}

/**
 * Merge a write for the current account with the row already on disk.
 *
 * Several plugin processes share the same database, some with figures read long
 * ago, so the latest Kiro report wins: credits drop back at the monthly reset.
 * A write for a different account replaces the row instead of merging.
 */
export function mergeAccount(existing: ManagedAccount, incoming: ManagedAccount): ManagedAccount {
  if (existing.id !== incoming.id) return incoming

  const incomingHasPermanentError = isPermanentError(incoming.unhealthyReason)
  const hasPermanentError = isPermanentError(existing.unhealthyReason) || incomingHasPermanentError
  const incomingRecovered = incoming.isHealthy && !incomingHasPermanentError
  const usageSource =
    (incoming.usageSyncedAt || 0) > (existing.usageSyncedAt || 0) ? incoming : existing

  return {
    ...existing,
    ...incoming,
    lastUsed: Math.max(existing.lastUsed || 0, incoming.lastUsed || 0),
    usedCount: usageSource.usedCount,
    limitCount: usageSource.limitCount,
    usageResetAt: usageSource.usageResetAt || existing.usageResetAt,
    subscriptionTitle: usageSource.subscriptionTitle || existing.subscriptionTitle,
    usageSyncedAt: usageSource.usageSyncedAt,
    rateLimitResetTime: Math.max(
      existing.rateLimitResetTime || 0,
      incoming.rateLimitResetTime || 0
    ),
    isHealthy: incomingRecovered
      ? true
      : hasPermanentError
        ? false
        : existing.isHealthy || incoming.isHealthy,
    unhealthyReason: incomingRecovered
      ? undefined
      : incoming.unhealthyReason || existing.unhealthyReason,
    recoveryTime: incomingRecovered ? undefined : incoming.recoveryTime || existing.recoveryTime,
    failCount: incomingRecovered
      ? incoming.failCount || 0
      : Math.max(existing.failCount || 0, incoming.failCount || 0),
    lastSync: Math.max(existing.lastSync || 0, incoming.lastSync || 0)
  }
}
