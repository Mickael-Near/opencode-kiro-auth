import { GenerateAssistantResponseCommand } from '@aws/codewhisperer-streaming-client'
import type { AccountRepository } from '../../infrastructure/database/account-repository'
import type { AccountManager } from '../../plugin/account'
import type { KiroConfig } from '../../plugin/config'
import { parseThinkingRequest } from '../../plugin/effort'
import { isPermanentError } from '../../plugin/health'
import * as logger from '../../plugin/logger'
import { measurePayload } from '../../plugin/payload-stats'
import { transformToSdkRequest } from '../../plugin/request'
import { createSdkClient } from '../../plugin/sdk-client'
import { syncFromKiroCli } from '../../plugin/sync/kiro-cli'
import type {
  KiroAuthDetails,
  ManagedAccount,
  SdkPreparedRequest,
  ThinkingRequest
} from '../../plugin/types'
import { UsageTracker } from '../account/usage-tracker'
import { TokenRefresher } from '../auth/token-refresher'
import { ErrorHandler } from './error-handler'
import { ResponseHandler } from './response-handler'
import { RetryStrategy } from './retry-strategy'

type ToastFunction = (message: string, variant: 'info' | 'warning' | 'success' | 'error') => void

const KIRO_API_PATTERN = /^(https?:\/\/)?q\.[a-z0-9-]+\.amazonaws\.com/
const REAUTH_FAILURE_COOLDOWN_MS = 60000

export class RequestHandler {
  private tokenRefresher: TokenRefresher
  private errorHandler: ErrorHandler
  private responseHandler: ResponseHandler
  private usageTracker: UsageTracker
  private retryStrategy: RetryStrategy
  private reauthInFlight: Promise<boolean> | null = null
  private lastFailedReauthAt = 0
  private triedEmptySync = false
  private activeRequests = 0
  private requestWaiters: Array<() => void> = []

  constructor(
    private accountManager: AccountManager,
    private config: KiroConfig,
    private repository: AccountRepository,
    private reauthenticate?: () => Promise<void>
  ) {
    this.tokenRefresher = new TokenRefresher(config, accountManager, syncFromKiroCli, repository)
    this.errorHandler = new ErrorHandler(config, accountManager)
    this.responseHandler = new ResponseHandler()
    this.usageTracker = new UsageTracker(config, accountManager)
    this.retryStrategy = new RetryStrategy(config)
  }

  /** Notified after a request refreshes the credit quota of an account. */
  onUsageChange(listener: () => void): void {
    this.usageTracker.onSynced(listener)
  }

  async handle(input: any, init: any, showToast: ToastFunction): Promise<Response> {
    const url = typeof input === 'string' ? input : input.url

    if (!KIRO_API_PATTERN.test(url)) {
      return fetch(input, init)
    }

    return this.withRequestSlot(() => this.handleKiroRequest(url, init, showToast))
  }

  /**
   * Bounds concurrent Kiro requests while still letting parallel subagents run.
   * The slot is released once response headers arrive, before the stream body is
   * consumed, so active streams do not block one another.
   */
  private async withRequestSlot<T>(run: () => Promise<T>): Promise<T> {
    const limit = this.config.max_concurrent_requests ?? 1

    while (this.activeRequests >= limit) {
      await new Promise<void>((resolve) => this.requestWaiters.push(resolve))
    }

    this.activeRequests += 1
    try {
      return await run()
    } finally {
      this.activeRequests -= 1
      this.requestWaiters.shift()?.()
    }
  }

  private async handleKiroRequest(
    url: string,
    init: any,
    showToast: ToastFunction
  ): Promise<Response> {
    const body = init?.body ? JSON.parse(init.body) : {}
    const model = this.extractModel(url) || body.model || 'claude-sonnet-4-5'
    const thinking = parseThinkingRequest(model, body)

    let retry = 0
    let bearerRetried = false
    const retryContext = this.retryStrategy.createContext()

    while (true) {
      const check = this.retryStrategy.shouldContinue(retryContext)
      if (!check.canContinue) {
        throw new Error(check.error)
      }

      let acc = await this.ensureAccount()
      if (acc && !acc.isHealthy) {
        acc = this.accountManager.recoverIfPossible()
      }

      if (!acc || this.accountManager.isPermanentlyUnhealthy()) {
        const reauthed = await this.triggerReauth(showToast)
        if (!reauthed) {
          throw new Error('No usable Kiro account. Please re-authenticate.')
        }
        continue
      }

      const wait = this.accountManager.getRateLimitWait()
      if (wait > 0) {
        if (wait >= 30000) {
          throw new Error(
            `Kiro account is rate-limited for another ${Math.ceil(wait / 1000)}s. Try again later.`
          )
        }
        showToast(`Kiro account rate-limited. Waiting ${Math.ceil(wait / 1000)}s...`, 'warning')
        await this.sleep(wait)
        continue
      }

      const tokenResult = await this.tokenRefresher.refreshIfNeeded(
        acc,
        this.accountManager.toAuthDetails(acc),
        showToast
      )
      if (tokenResult.shouldContinue) {
        acc = tokenResult.account
        await this.sleep(500)
        continue
      }

      // Re-read after a possible refresh so the request uses the new token.
      const auth = this.accountManager.toAuthDetails(acc)

      const sdkPrep = this.prepareSdkRequest(
        init?.body,
        model,
        auth,
        thinking,
        showToast,
        this.config.history_image_turns,
        this.config.history_document_turns
      )

      const apiTimestamp = this.config.enable_log_api_request ? logger.getTimestamp() : null
      if (apiTimestamp) {
        this.logSdkRequest(sdkPrep, acc, apiTimestamp)
      }
      try {
        const client = createSdkClient(auth, sdkPrep.region, sdkPrep.modelRequestFields)
        const command = new GenerateAssistantResponseCommand({
          conversationState: sdkPrep.conversationState as any,
          profileArn: sdkPrep.profileArn
        })

        const streamAbort = new AbortController()
        const sdkResponse = await client.send(command, { abortSignal: streamAbort.signal })

        if (apiTimestamp) {
          this.logSdkResponse(sdkPrep, apiTimestamp)
        }

        this.handleSuccessfulRequest(acc)
        this.usageTracker.syncUsage(acc, auth)

        return await this.responseHandler.handleSdkSuccess(
          sdkResponse,
          model,
          sdkPrep.conversationId,
          sdkPrep.toolNameMap,
          {
            idleTimeoutMs: this.config.stream_idle_timeout_ms,
            onStall: () => streamAbort.abort()
          }
        )
      } catch (e: any) {
        const httpStatus = e?.$metadata?.httpStatusCode

        if (httpStatus && apiTimestamp) {
          this.logSdkError(sdkPrep, e, acc, apiTimestamp)
        }

        if (httpStatus === 403 && !bearerRetried) {
          const msg = e?.message || ''
          if (
            msg.includes('bearer token included in the request is invalid') ||
            msg.includes('The bearer token included in the request is invalid')
          ) {
            bearerRetried = true
            logger.warn('403 bearer invalid on first attempt, forcing token refresh and retrying')
            await this.tokenRefresher.forceRefresh(acc, this.accountManager.toAuthDetails(acc))
            continue
          }
        }

        if (httpStatus) {
          const mockResponse = new Response(
            JSON.stringify({ message: e.message, __type: e.name }),
            {
              status: httpStatus,
              statusText: e.name || 'Error',
              headers: { 'Content-Type': 'application/json' }
            }
          )

          const errorResult = await this.errorHandler.handle(
            e,
            mockResponse,
            acc,
            { retry, bearerRetried },
            showToast
          )

          if (errorResult.shouldRetry) {
            if (errorResult.newContext) {
              retry = errorResult.newContext.retry
              bearerRetried = errorResult.newContext.bearerRetried ?? bearerRetried
            }
            if (errorResult.forceRefresh) {
              await this.tokenRefresher.forceRefresh(acc, this.accountManager.toAuthDetails(acc))
            }
            continue
          }

          const errMsg = e?.message || `Kiro Error: ${httpStatus}`
          if (/input is too long/i.test(errMsg)) {
            logger.warn('Kiro rejected the input as too long', {
              model: sdkPrep.effectiveModel,
              ...measurePayload(sdkPrep.conversationState)
            })
            return new Response(
              JSON.stringify({
                error: {
                  message: 'input is too long for requested model',
                  type: 'invalid_request_error',
                  code: 'context_length_exceeded'
                }
              }),
              {
                status: 400,
                headers: { 'Content-Type': 'application/json' }
              }
            )
          }
          throw new Error(`Kiro Error: ${httpStatus}`)
        }

        const networkResult = await this.errorHandler.handleNetworkError(e, { retry }, showToast)

        if (networkResult.shouldRetry) {
          if (networkResult.newContext) {
            retry = networkResult.newContext.retry
          }
          continue
        }

        throw e
      }
    }
  }

  private extractModel(url: string): string | null {
    return url.match(/models\/([^/:]+)/)?.[1] || null
  }

  /** Load the current account, syncing Kiro CLI once when the DB is empty. */
  private async ensureAccount(): Promise<ManagedAccount | null> {
    const current = this.accountManager.getAccount()
    if (current || !this.config.auto_sync_kiro_cli || this.triedEmptySync) return current

    this.triedEmptySync = true
    try {
      await syncFromKiroCli()
      this.repository.invalidateCache()
      const loaded = await this.repository.load()
      if (loaded) this.accountManager.setAccount(loaded)
      else this.accountManager.clearAccount()
    } catch (e) {
      logger.warn('Kiro CLI sync failed while looking for an account', {
        error: e instanceof Error ? e.message : String(e)
      })
    }
    return this.accountManager.getAccount()
  }

  private prepareSdkRequest(
    body: any,
    model: string,
    auth: KiroAuthDetails,
    thinking: ThinkingRequest,
    showToast?: (message: string, variant: 'info' | 'warning' | 'success' | 'error') => void,
    historyImageTurns = 0,
    historyDocumentTurns = 0
  ): SdkPreparedRequest {
    return transformToSdkRequest(
      body,
      model,
      auth,
      thinking,
      showToast,
      {
        effort: this.config.effort,
        autoEffortMapping: this.config.auto_effort_mapping
      },
      historyImageTurns,
      historyDocumentTurns
    )
  }

  private handleSuccessfulRequest(acc: ManagedAccount): void {
    if (acc.failCount && acc.failCount > 0) {
      if (!isPermanentError(acc.unhealthyReason)) {
        acc.failCount = 0
        acc.isHealthy = true
        delete acc.unhealthyReason
        delete acc.recoveryTime
        this.repository.save(acc).catch(() => {})
      }
    }
  }

  private logSdkRequest(prep: SdkPreparedRequest, acc: ManagedAccount, timestamp: string): void {
    // Mirrors what the sdk-client middleware injects, so logs reflect the wire body.
    const additionalModelRequestFields = prep.modelRequestFields

    logger.logApiRequest(
      {
        url: `https://q.${prep.region}.amazonaws.com/generateAssistantResponse`,
        method: 'POST',
        headers: { 'x-amzn-kiro-agent-mode': 'vibe' },
        body: {
          conversationState: {
            chatTriggerType: prep.conversationState.chatTriggerType,
            conversationId: prep.conversationState.conversationId,
            historyLength: (prep.conversationState as any).history?.length || 0,
            currentMessage: prep.conversationState.currentMessage
          },
          profileArn: prep.profileArn,
          ...(additionalModelRequestFields ? { additionalModelRequestFields } : {})
        },
        conversationId: prep.conversationId,
        model: prep.effectiveModel,
        email: acc.email
      },
      timestamp
    )
  }

  private logSdkResponse(prep: SdkPreparedRequest, timestamp: string): void {
    logger.logApiResponse(
      {
        status: 200,
        statusText: 'OK',
        headers: {},
        conversationId: prep.conversationId,
        model: prep.effectiveModel
      },
      timestamp
    )
  }

  private logSdkError(
    prep: SdkPreparedRequest,
    error: any,
    acc: ManagedAccount,
    apiTimestamp: string
  ): void {
    const status = error?.$metadata?.httpStatusCode || 0
    const rData = {
      status,
      statusText: error?.name || 'Error',
      headers: {},
      error: `Kiro Error: ${status} - ${error?.message || 'Unknown'}`,
      conversationId: prep.conversationId,
      model: prep.effectiveModel
    }
    if (!this.config.enable_log_api_request) {
      logger.logApiError(
        {
          url: `https://q.${prep.region}.amazonaws.com/generateAssistantResponse`,
          method: 'POST',
          headers: {},
          body: null,
          conversationId: prep.conversationId,
          model: prep.effectiveModel,
          email: acc.email
        },
        rData,
        logger.getTimestamp()
      )
    } else {
      logger.logApiResponse(rData, apiTimestamp)
    }
  }

  private async triggerReauth(showToast: ToastFunction): Promise<boolean> {
    if (!this.reauthenticate) return false

    const cooldownRemaining = REAUTH_FAILURE_COOLDOWN_MS - (Date.now() - this.lastFailedReauthAt)
    if (cooldownRemaining > 0) {
      showToast(
        'Recent re-authentication failed. Please complete authentication manually.',
        'error'
      )
      return false
    }

    if (this.reauthInFlight) {
      return this.reauthInFlight
    }

    this.reauthInFlight = this.performReauth(showToast)
    const success = await this.reauthInFlight.finally(() => {
      this.reauthInFlight = null
    })
    if (!success) this.lastFailedReauthAt = Date.now()
    return success
  }

  private async performReauth(showToast: ToastFunction): Promise<boolean> {
    try {
      showToast('Session expired. Re-authenticating...', 'warning')
      await this.reauthenticate!()

      this.repository.invalidateCache()
      const account = await this.repository.load()
      if (account) this.accountManager.setAccount(account)
      else this.accountManager.clearAccount()

      if (!account) {
        logger.warn('Re-auth completed but no usable Kiro account was found')
        showToast('Re-authentication completed but no usable Kiro account was found.', 'error')
        return false
      }

      showToast('Re-authentication successful.', 'success')
      return true
    } catch (e) {
      logger.error('Re-auth failed', e instanceof Error ? e : new Error(String(e)))
      return false
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
