import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { describe, expect, test } from 'bun:test'
import { transformSdkStream } from '../plugin/streaming/sdk-stream-transformer.js'

const MODEL = 'claude-opus-5.5'

function streamOf(events: any[]) {
  return {
    generateAssistantResponseResponse: (async function* () {
      for (const event of events) yield event
    })()
  }
}

async function collect(events: any[]) {
  const chunks: any[] = []
  for await (const chunk of transformSdkStream(streamOf(events), MODEL, 'conversation-1')) {
    chunks.push(chunk)
  }
  return chunks
}

describe('cache usage reporting', () => {
  // Kiro's metadata event can carry exact token counts, including the cache
  // split. The plugin used to force the cache fields to zero, hiding reads.
  test('maps Kiro token usage and cache reads onto the OpenAI usage chunk', async () => {
    const chunks = await collect([
      { assistantResponseEvent: { content: 'Answer.' } },
      {
        metadataEvent: {
          tokenUsage: {
            uncachedInputTokens: 100,
            outputTokens: 10,
            totalTokens: 130,
            cacheReadInputTokens: 20,
            cacheWriteInputTokens: 10,
            contextUsagePercentage: 5
          }
        }
      }
    ])

    const usage = chunks.find((chunk) => chunk.usage)?.usage
    expect(usage.prompt_tokens).toBe(130)
    expect(usage.completion_tokens).toBe(10)
    expect(usage.prompt_tokens_details.cached_tokens).toBe(20)
    expect(usage.prompt_tokens_details.cache_write_tokens).toBe(10)
  })

  // Locks the shape to what @ai-sdk/openai-compatible physically reads: the
  // plugin's cache count must come out as inputTokens.cacheRead downstream.
  test('the OpenAI-compatible SDK turns the cache count into a cache read', async () => {
    const chunks = await collect([
      { assistantResponseEvent: { content: 'Answer.' } },
      {
        metadataEvent: {
          tokenUsage: {
            uncachedInputTokens: 100,
            outputTokens: 10,
            cacheReadInputTokens: 20
          }
        }
      }
    ])

    const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')
    const provider = createOpenAICompatible({
      name: 'kiro',
      baseURL: 'https://example.invalid/v1',
      apiKey: '',
      fetch: (async () =>
        new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })) as unknown as typeof fetch
    })
    const model = provider.chatModel(MODEL) as any
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
    })

    const parts: any[] = []
    for await (const part of stream) parts.push(part)
    const finish = parts.find((part) => part.type === 'finish')

    expect(finish?.usage.inputTokens.cacheRead).toBe(20)
    expect(finish?.usage.inputTokens.total).toBe(120)
  })
})
