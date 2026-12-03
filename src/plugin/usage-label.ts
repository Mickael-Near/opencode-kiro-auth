import type { UsageSnapshot } from './usage-rpc.js'

/** Credit usage at or above this percentage is worth highlighting. */
export const USAGE_WARNING_PCT = 90

const DAY_MS = 86_400_000

/** Compact reset marker for the footer, e.g. `31d` or `resets today`. */
function resetSuffix(resetAt: number | undefined, now = Date.now()): string {
  if (!resetAt || !Number.isFinite(resetAt)) return ''
  const days = Math.ceil((resetAt - now) / DAY_MS)
  if (days <= 0) return 'resets today'
  return `${days}d`
}

/** Long-form reset line for the settings page. */
function resetDetail(resetAt: number | undefined, now = Date.now()): string {
  if (!resetAt || !Number.isFinite(resetAt)) return ''
  const days = Math.ceil((resetAt - now) / DAY_MS)
  if (days <= 0) return 'resets today'
  if (days === 1) return 'resets tomorrow'
  return `resets in ${days} days`
}

/**
 * One-line credit summary for the terminal footer.
 *
 * Returns an empty string when there is nothing meaningful to show, which the
 * footer renders as no indicator at all: no account yet, or a snapshot that has
 * not arrived. An account with consumption but no reported allowance shows the
 * bare credit count rather than a misleading `x/0 (0%)`.
 */
export function formatUsageLabel(snapshot: UsageSnapshot | undefined): string {
  if (!snapshot || !snapshot.connected) return ''
  const base =
    snapshot.limit <= 0
      ? snapshot.used > 0
        ? `Kiro ${snapshot.used}`
        : ''
      : `Kiro ${snapshot.used}/${snapshot.limit} (${snapshot.pct}%)`
  if (!base) return ''

  const reset = resetSuffix(snapshot.resetAt)
  return reset ? `${base} · ${reset}` : base
}

/**
 * Detailed quota line for the settings page: plan, credits and reset date.
 * Returns an empty string when no account is connected or no figures exist.
 */
export function formatUsageDetail(snapshot: UsageSnapshot | undefined): string {
  if (!snapshot || !snapshot.connected) return ''

  const credits =
    snapshot.limit > 0
      ? `${snapshot.used}/${snapshot.limit} credits`
      : snapshot.used > 0
        ? `${snapshot.used} credits`
        : ''
  const parts = [snapshot.plan, credits, resetDetail(snapshot.resetAt)].filter(
    (part): part is string => !!part
  )

  return parts.join(' · ')
}

export function isUsageWarning(snapshot: UsageSnapshot | undefined): boolean {
  return snapshot !== undefined && snapshot.limit > 0 && snapshot.pct >= USAGE_WARNING_PCT
}
