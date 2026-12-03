import { describe, expect, mock, test } from 'bun:test'
import { TokenRefresher } from '../core/auth/token-refresher.js'
import type { KiroAuthDetails, ManagedAccount } from '../plugin/types.js'

let refreshCalls = 0
let releaseRefresh!: () => void
const refreshGate = new Promise<void>((resolve) => {
  releaseRefresh = resolve
})

mock.module('../plugin/token.js', () => ({
  refreshAccessToken: async () => {
    refreshCalls += 1
    await refreshGate
    return {
      refresh: 'refresh',
      access: 'new-access',
      expires: Date.now() + 3_600_000,
      authMethod: 'idc',
      region: 'us-east-1'
    }
  }
}))

mock.module('../kiro/auth.js', () => ({
  accessTokenExpired: () => true
}))

const account: ManagedAccount = {
  id: 'account-1',
  email: 'test@example.com',
  authMethod: 'idc',
  region: 'us-east-1',
  refreshToken: 'refresh',
  accessToken: 'old-access',
  expiresAt: 0,
  rateLimitResetTime: 0,
  isHealthy: true,
  failCount: 0
}

const auth: KiroAuthDetails = {
  refresh: 'refresh',
  access: 'old-access',
  expires: 0,
  authMethod: 'idc',
  region: 'us-east-1'
}

describe('TokenRefresher', () => {
  test('shares one token refresh between concurrent requests', async () => {
    refreshCalls = 0
    const updateFromAuth = mock(() => {})
    const save = mock(async () => {})
    const refresher = new TokenRefresher(
      {
        token_expiry_buffer_ms: 300_000,
        auto_sync_kiro_cli: false,
        account_selection_strategy: 'sticky'
      },
      { updateFromAuth } as any,
      async () => {},
      { save } as any
    )

    const first = refresher.refreshIfNeeded(account, auth, () => {})
    const second = refresher.refreshIfNeeded(account, auth, () => {})

    releaseRefresh()
    const [a, b] = await Promise.all([first, second])

    expect(refreshCalls).toBe(1)
    expect(updateFromAuth).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(a.account).toBe(account)
    expect(b.account).toBe(account)
    expect(a.shouldContinue).toBe(false)
    expect(b.shouldContinue).toBe(false)
  })
})
