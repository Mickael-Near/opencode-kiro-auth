import Database from 'libsql'
import { existsSync } from 'node:fs'
import { extractRegionFromArn, normalizeRegion } from '../../constants'
import { createDeterministicAccountId } from '../account'
import * as logger from '../logger'
import { kiroDb } from '../storage/sqlite'
import type { KiroAuthMethod, KiroRegion, ManagedAccount } from '../types'
import { fetchUsageLimits } from '../usage'
import {
  findClientCredsRecursive,
  getCliDbPath,
  makePlaceholderEmail,
  normalizeExpiresAt,
  safeJsonParse
} from './kiro-cli-parser'
import { readActiveProfileArnFromKiroCli } from './kiro-cli-profile'

interface CliCandidate {
  authMethod: KiroAuthMethod
  profileArn?: string
  startUrl?: string
  accessToken: string
  refreshToken: string
  clientId?: string
  clientSecret?: string
  expiresAt: number
  region: KiroRegion
  oidcRegion: KiroRegion
}

function sameIdentity(account: ManagedAccount, candidate: CliCandidate): boolean {
  return (
    account.authMethod === candidate.authMethod &&
    ((!!candidate.profileArn && candidate.profileArn === account.profileArn) ||
      (!!candidate.clientId && candidate.clientId === account.clientId))
  )
}

function chooseCandidate(
  candidates: CliCandidate[],
  current: ManagedAccount | null,
  activeProfileArn?: string
): CliCandidate {
  const matchingCurrent = current
    ? candidates.find((candidate) => sameIdentity(current, candidate))
    : undefined
  if (matchingCurrent) return matchingCurrent

  const matchingProfile = activeProfileArn
    ? candidates.find((candidate) => candidate.profileArn === activeProfileArn)
    : undefined
  if (matchingProfile) return matchingProfile

  // Kiro CLI refreshes the active login, so the token that expires last is the
  // best remaining signal when no profile ARN identifies the session.
  return candidates.toSorted((a, b) => b.expiresAt - a.expiresAt)[0]!
}

export async function syncFromKiroCli(): Promise<string[]> {
  const dbPath = getCliDbPath()
  if (!existsSync(dbPath)) return []
  try {
    const cliDb = new Database(dbPath, { readonly: true })
    cliDb.pragma('busy_timeout = 5000')
    const rows = cliDb.prepare('SELECT key, value FROM auth_kv').all() as any[]
    let activeProfileArn: string | undefined
    try {
      const stateRow = cliDb
        .prepare('SELECT value FROM state WHERE key = ?')
        .get('api.codewhisperer.profile') as any
      const parsed = safeJsonParse(stateRow?.value)
      const arn = parsed?.arn || parsed?.profileArn || parsed?.profile_arn
      if (typeof arn === 'string' && arn.trim()) activeProfileArn = arn.trim()
    } catch {
      // Ignore state read failures; token import can proceed.
    }

    const deviceRegRow = rows.find(
      (r) => typeof r?.key === 'string' && r.key.includes('device-registration')
    )
    const deviceReg = safeJsonParse(deviceRegRow?.value)
    const regCreds = deviceReg ? findClientCredsRecursive(deviceReg) : {}

    const candidates: CliCandidate[] = []
    const cliAuthMethods = new Set<KiroAuthMethod>()
    for (const row of rows) {
      if (!row.key.includes(':token')) continue
      const isIdc = row.key.includes('odic')
      const authMethod: KiroAuthMethod = isIdc ? 'idc' : 'desktop'
      // Record the method before parsing: a malformed token still proves the
      // login exists and must not cause its account to be forgotten.
      cliAuthMethods.add(authMethod)

      const data = safeJsonParse(row.value)
      if (!data) continue

      let profileArn: string | undefined = data.profile_arn || data.profileArn
      if (!profileArn && isIdc) profileArn = activeProfileArn || readActiveProfileArnFromKiroCli()
      // serviceRegion wins over data.region: kiro-cli stores data.region as the
      // OIDC region (often us-east-1) regardless of where the account actually lives.
      const region = extractRegionFromArn(profileArn) || normalizeRegion(data.region)

      const refreshToken = data.refresh_token || data.refreshToken
      if (!refreshToken) continue

      const clientId = data.client_id || data.clientId || (isIdc ? regCreds.clientId : undefined)
      const clientSecret =
        data.client_secret || data.clientSecret || (isIdc ? regCreds.clientSecret : undefined)
      if (isIdc && (!clientId || !clientSecret)) {
        logger.warn('Kiro CLI sync: missing IDC device credentials; skipping token import')
        continue
      }

      candidates.push({
        authMethod,
        profileArn,
        startUrl:
          typeof data.start_url === 'string'
            ? data.start_url
            : typeof data.startUrl === 'string'
              ? data.startUrl
              : undefined,
        accessToken: data.access_token || data.accessToken || '',
        refreshToken,
        clientId,
        clientSecret,
        expiresAt: normalizeExpiresAt(data.expires_at ?? data.expiresAt) || Date.now() + 3600000,
        region,
        oidcRegion: region
      })
    }

    if (candidates.length === 0) {
      const removed = await removeLoggedOutAccount(cliAuthMethods)
      cliDb.close()
      return removed
    }

    const current = kiroDb.getAccount()
    const chosen = chooseCandidate(candidates, current, activeProfileArn)

    let usedCount = 0
    let limitCount = 0
    let usageSyncedAt = 0
    let usageResetAt: number | undefined
    let subscriptionTitle: string | undefined
    let email: string | undefined
    try {
      const usage = await fetchUsageLimits({
        refresh: '',
        access: chosen.accessToken,
        expires: chosen.expiresAt,
        authMethod: chosen.authMethod,
        region: chosen.region,
        profileArn: chosen.profileArn,
        clientId: chosen.clientId,
        clientSecret: chosen.clientSecret,
        email: ''
      })
      usedCount = usage.usedCount || 0
      limitCount = usage.limitCount || 0
      usageResetAt = usage.resetAt
      subscriptionTitle = usage.plan
      usageSyncedAt = Date.now()
      if (typeof usage.email === 'string' && usage.email) email = usage.email
    } catch (e) {
      logger.warn('Kiro CLI sync: failed to fetch usage/email; falling back', {
        authMethod: chosen.authMethod,
        serviceRegion: chosen.region,
        oidcRegion: chosen.oidcRegion
      })
      logger.debug('Kiro CLI sync: usage fetch error', e)
    }

    if (!email && current && sameIdentity(current, chosen)) email = current.email
    if (!email) {
      email = makePlaceholderEmail(
        chosen.authMethod,
        chosen.region,
        chosen.clientId,
        chosen.profileArn
      )
    }

    const id = createDeterministicAccountId(
      email,
      chosen.authMethod,
      chosen.clientId,
      chosen.profileArn
    )
    if (
      current &&
      current.id === id &&
      current.isHealthy &&
      current.expiresAt > chosen.expiresAt &&
      current.expiresAt > Date.now()
    ) {
      cliDb.close()
      return []
    }

    await kiroDb.upsertAccount({
      id,
      email,
      authMethod: chosen.authMethod,
      region: chosen.region,
      oidcRegion: chosen.oidcRegion,
      clientId: chosen.clientId,
      clientSecret: chosen.clientSecret,
      profileArn: chosen.profileArn,
      startUrl: chosen.startUrl,
      refreshToken: chosen.refreshToken,
      accessToken: chosen.accessToken,
      expiresAt: chosen.expiresAt,
      rateLimitResetTime: 0,
      isHealthy: true,
      failCount: 0,
      usedCount,
      limitCount,
      usageResetAt,
      subscriptionTitle,
      usageSyncedAt,
      lastSync: Date.now()
    })

    const removed = await removeLoggedOutAccount(cliAuthMethods)
    cliDb.close()
    return removed
  } catch (e) {
    logger.error('Sync failed', e)
    return []
  }
}

/**
 * A CLI-imported account whose sign-in method Kiro CLI no longer holds is stale.
 * Accounts added through `/connect` carry lastSync 0 and are left alone.
 */
async function removeLoggedOutAccount(
  cliAuthMethods: ReadonlySet<KiroAuthMethod>
): Promise<string[]> {
  const stored = kiroDb.getAccount()
  if (!stored || (stored.lastSync || 0) <= 0 || cliAuthMethods.has(stored.authMethod)) {
    return []
  }

  await kiroDb.clearAccount()
  logger.log('Kiro CLI sync: removed account signed out of Kiro CLI', {
    email: stored.email,
    authMethod: stored.authMethod
  })
  return [stored.id]
}

export async function writeToKiroCli(acc: any) {
  const dbPath = getCliDbPath()
  if (!existsSync(dbPath)) return
  try {
    const cliDb = new Database(dbPath)
    cliDb.pragma('busy_timeout = 5000')
    const rows = cliDb.prepare('SELECT key, value FROM auth_kv').all() as any[]
    const targetKey = acc.authMethod === 'idc' ? 'kirocli:odic:token' : 'kirocli:social:token'
    const row = rows.find((r) => r.key === targetKey || r.key.endsWith(targetKey))
    if (row) {
      const data = JSON.parse(row.value)
      data.access_token = acc.accessToken
      data.refresh_token = acc.refreshToken
      data.expires_at = new Date(acc.expiresAt).toISOString()
      cliDb.prepare('UPDATE auth_kv SET value = ? WHERE key = ?').run(JSON.stringify(data), row.key)
    }
    cliDb.close()
  } catch (e) {
    logger.warn('Write back failed', e)
  }
}
