// The desktop app loads this folder as plain CommonJS, so it cannot import the
// TypeScript in src/. formatUsageLabel and isUsageWarning mirror
// src/plugin/usage-label.ts; src/__tests__/gui.test.ts keeps them in step.

const USAGE_WARNING_PCT = 90
const DAY_MS = 86400000
const TURN_PRESETS = [0, 1, 2, 3, 5, 10]

function resetSuffix(resetAt, now) {
  if (!resetAt || !Number.isFinite(resetAt)) return ''
  const days = Math.ceil((resetAt - now) / DAY_MS)
  if (days <= 0) return 'resets today'
  return `${days}d`
}

function formatUsageLabel(snapshot, now = Date.now()) {
  if (!snapshot || !snapshot.connected) return ''
  const base =
    snapshot.limit <= 0
      ? snapshot.used > 0
        ? `Kiro ${snapshot.used}`
        : ''
      : `Kiro ${snapshot.used}/${snapshot.limit} (${snapshot.pct}%)`
  if (!base) return ''

  const reset = resetSuffix(snapshot.resetAt, now)
  return reset ? `${base} · ${reset}` : base
}

function isUsageWarning(snapshot) {
  return !!snapshot && snapshot.limit > 0 && snapshot.pct >= USAGE_WARNING_PCT
}

/** Whole days until the allowance resets, or null when Kiro has not said. */
function resetDays(snapshot, now = Date.now()) {
  if (!snapshot || !snapshot.resetAt || !Number.isFinite(snapshot.resetAt)) return null
  return Math.ceil((snapshot.resetAt - now) / DAY_MS)
}

/** The turn counts the history selects offer, including a custom saved value. */
function turnOptions(current) {
  const values = TURN_PRESETS.slice()
  if (!values.includes(current)) values.push(current)
  return values.sort((a, b) => a - b)
}

module.exports = { formatUsageLabel, isUsageWarning, resetDays, turnOptions }
