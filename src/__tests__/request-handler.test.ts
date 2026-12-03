import { describe, expect, test } from 'bun:test'
import { RequestHandler } from '../core/request/request-handler.js'

describe('RequestHandler concurrency', () => {
  function handlerWithLimit(limit: number): RequestHandler {
    return new RequestHandler(
      {} as any,
      {
        max_concurrent_requests: limit,
        effort: undefined,
        auto_effort_mapping: true
      } as any,
      {} as any
    )
  }

  test('caps in-flight Kiro requests at the configured limit', async () => {
    const handler = handlerWithLimit(2)
    let active = 0
    let peak = 0

    const run = () =>
      (handler as any).withRequestSlot(async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active -= 1
      })

    await Promise.all(Array.from({ length: 6 }, run))

    expect(peak).toBe(2)
    expect(active).toBe(0)
  })

  test('releases the slot when a request throws', async () => {
    const handler = handlerWithLimit(1)

    await expect(
      (handler as any).withRequestSlot(async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')

    await expect((handler as any).withRequestSlot(async () => 'ok')).resolves.toBe('ok')
  })
})
