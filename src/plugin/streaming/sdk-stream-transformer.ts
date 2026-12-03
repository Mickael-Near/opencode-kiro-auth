import { parseBracketToolCalls } from '../../infrastructure/transformers/tool-call-parser.js'
import { restoreToolName } from '../../infrastructure/transformers/tool-transformer.js'
import { getContextWindowSize } from '../models.js'
import { estimateTokens } from '../response.js'
import type { ToolNameMap } from '../types.js'
import { convertToOpenAI } from './openai-converter.js'
import { findRealTag } from './stream-parser.js'
import { createTextDeltaEvents, createThinkingDeltaEvents, stopBlock } from './stream-state.js'
import { StreamState, THINKING_END_TAG, THINKING_START_TAG, ToolCallState } from './types.js'

interface PendingToolCall {
  toolUseId: string
  name?: string
  input: string
}

export interface StreamTransformOptions {
  /** Abort the upstream request after this many milliseconds without an event. */
  idleTimeoutMs?: number
  /** Called when the idle timeout fires, so the caller can abort the SDK request. */
  onStall?: () => void
}

const STREAM_STALLED = Symbol('kiro-stream-stalled')

type TimedNext = { kind: 'event'; result: IteratorResult<any> } | { kind: 'timeout' }

async function nextEventOrTimeout(
  iterator: AsyncIterator<any>,
  timeoutMs: number | undefined
): Promise<TimedNext> {
  if (!timeoutMs || timeoutMs <= 0) {
    return { kind: 'event', result: await iterator.next() }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<TimedNext>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
  })

  try {
    return await Promise.race([
      iterator.next().then((result) => ({ kind: 'event' as const, result })),
      timeout
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Yield the upstream events, but turn a silent stream into one sentinel event
 * instead of waiting forever. The caller aborts the SDK request when it sees it.
 */
async function* iterateWithIdleTimeout(
  eventStream: AsyncIterable<any>,
  timeoutMs: number | undefined,
  onStall?: () => void
): AsyncGenerator<any> {
  const iterator = eventStream[Symbol.asyncIterator]()

  while (true) {
    const next = await nextEventOrTimeout(iterator, timeoutMs)
    if (next.kind === 'timeout') {
      onStall?.()
      void iterator.return?.().catch(() => {})
      yield STREAM_STALLED
      return
    }
    if (next.result.done) return
    yield next.result.value
  }
}

/** Tool arguments are JSON; an empty payload means a tool with no arguments. */
function normalizeToolInput(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return '{}'

  try {
    return JSON.stringify(JSON.parse(trimmed))
  } catch {
    return null
  }
}

/** Subset of Kiro's `TokenUsage` that drives OpenAI's usage report. */
interface KiroTokenUsage {
  uncachedInputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadInputTokens?: number
  cacheWriteInputTokens?: number
  contextUsagePercentage?: number
}

/**
 * OpenAI-compatible error chunk. `@ai-sdk/openai-compatible` accepts this shape
 * on the SSE stream and turns it into a provider error event carrying `message`,
 * which OpenCode records on the assistant message. Throwing from the generator
 * instead would be replaced by the SDK's generic "Failed to process successful
 * response" wrapper, losing the diagnostic.
 */
function errorChunk(message: string, code = 'kiro_stream_error'): any {
  return { error: { message, type: code, code } }
}

function countTokens(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export async function* transformSdkStream(
  sdkResponse: any,
  model: string,
  conversationId: string,
  toolNameMap?: ToolNameMap,
  options: StreamTransformOptions = {}
): AsyncGenerator<any> {
  const thinkingRequested = true
  const startedAt = Date.now()

  const streamState: StreamState = {
    thinkingRequested,
    buffer: '',
    inThinking: false,
    thinkingExtracted: false,
    thinkingBlockIndex: null,
    textBlockIndex: null,
    nextBlockIndex: 0,
    stoppedBlocks: new Set()
  }

  // Set when the API returns native reasoning via reasoningContentEvent. The
  // <thinking> tag scraper below stays as a fallback for responses that only
  // carry reasoning inline in the assistant text.
  let sawNativeReasoning = false

  // A tool-use delta without a usable ID cannot be replayed, and usually means
  // the stream was cut before the tool block was complete.
  let sawMalformedToolUse = false

  let totalContent = ''
  let textOnlyContent = ''
  let outputTokens = 0
  let inputTokens = 0
  let cacheReadInputTokens = 0
  let cacheWriteInputTokens = 0
  let contextUsagePercentage: number | null = null
  // Kiro reports exact counts in the terminal metadata event when available.
  // They include the cache split, which the character estimate cannot see.
  let tokenUsage: KiroTokenUsage | null = null
  const toolCallFragments = new Map<string, PendingToolCall>()
  const toolCallOrder: string[] = []

  const eventStream = sdkResponse.generateAssistantResponseResponse
  if (!eventStream) {
    throw new Error('SDK response has no event stream')
  }

  try {
    for await (const event of iterateWithIdleTimeout(
      eventStream,
      options.idleTimeoutMs,
      options.onStall
    )) {
      if (event === STREAM_STALLED) {
        const seconds = Math.round((options.idleTimeoutMs ?? 0) / 1000)
        yield errorChunk(
          `Kiro stream stalled for ${seconds}s without data; the upstream response was cut off. Retry, or lower the effort level if this repeats.`,
          'kiro_stream_stalled'
        )
        return
      }

      if (event.reasoningContentEvent) {
        // Native reasoning stream. redactedContent is encrypted by the provider
        // and has no readable form, so only text is surfaced.
        const reasoning = event.reasoningContentEvent.text
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          sawNativeReasoning = true
          for (const ev of createThinkingDeltaEvents(reasoning, streamState)) {
            const chunk = convertToOpenAI(ev, conversationId, model)
            if (chunk !== null) yield chunk
          }
        }
      } else if (event.assistantResponseEvent?.content) {
        const text = event.assistantResponseEvent.content
        totalContent += text
        textOnlyContent += text

        // Native reasoning already streamed, so close that block and route the
        // remaining content straight to text instead of scraping for tags.
        if (sawNativeReasoning && !streamState.thinkingExtracted) {
          streamState.thinkingExtracted = true
          for (const ev of stopBlock(streamState.thinkingBlockIndex, streamState)) {
            const chunk = convertToOpenAI(ev, conversationId, model)
            if (chunk !== null) yield chunk
          }
        }

        if (!thinkingRequested) {
          for (const ev of createTextDeltaEvents(text, streamState)) {
            {
              const _c = convertToOpenAI(ev, conversationId, model)
              if (_c !== null) yield _c
            }
          }
          continue
        }

        streamState.buffer += text
        const deltaEvents: any[] = []

        while (streamState.buffer.length > 0) {
          if (!streamState.inThinking && !streamState.thinkingExtracted) {
            const startPos = findRealTag(streamState.buffer, THINKING_START_TAG)
            if (startPos !== -1) {
              const before = streamState.buffer.slice(0, startPos)
              if (before) {
                deltaEvents.push(...createTextDeltaEvents(before, streamState))
              }
              streamState.buffer = streamState.buffer.slice(startPos + THINKING_START_TAG.length)
              streamState.inThinking = true
              continue
            }

            const safeLen = Math.max(0, streamState.buffer.length - THINKING_START_TAG.length)
            if (safeLen > 0) {
              const safeText = streamState.buffer.slice(0, safeLen)
              if (safeText) {
                deltaEvents.push(...createTextDeltaEvents(safeText, streamState))
              }
              streamState.buffer = streamState.buffer.slice(safeLen)
            }
            break
          }

          if (streamState.inThinking) {
            const endPos = findRealTag(streamState.buffer, THINKING_END_TAG)
            if (endPos !== -1) {
              const thinkingPart = streamState.buffer.slice(0, endPos)
              if (thinkingPart) {
                deltaEvents.push(...createThinkingDeltaEvents(thinkingPart, streamState))
              }
              streamState.buffer = streamState.buffer.slice(endPos + THINKING_END_TAG.length)
              streamState.inThinking = false
              streamState.thinkingExtracted = true
              deltaEvents.push(...createThinkingDeltaEvents('', streamState))
              deltaEvents.push(...stopBlock(streamState.thinkingBlockIndex, streamState))
              if (streamState.buffer.startsWith('\n\n')) {
                streamState.buffer = streamState.buffer.slice(2)
              }
              continue
            }

            const safeLen = Math.max(0, streamState.buffer.length - THINKING_END_TAG.length)
            if (safeLen > 0) {
              const safeThinking = streamState.buffer.slice(0, safeLen)
              if (safeThinking) {
                deltaEvents.push(...createThinkingDeltaEvents(safeThinking, streamState))
              }
              streamState.buffer = streamState.buffer.slice(safeLen)
            }
            break
          }

          if (streamState.thinkingExtracted) {
            const rest = streamState.buffer
            streamState.buffer = ''
            if (rest) {
              deltaEvents.push(...createTextDeltaEvents(rest, streamState))
            }
            break
          }
        }

        for (const ev of deltaEvents) {
          const chunk = convertToOpenAI(ev, conversationId, model)
          if (chunk !== null) yield chunk
        }
      } else if (event.toolUseEvent) {
        const tc = event.toolUseEvent
        if (tc.name) totalContent += tc.name
        if (tc.input) totalContent += tc.input

        const toolUseId = tc.toolUseId
        if (typeof toolUseId === 'string' && toolUseId.length > 0) {
          let accumulated = toolCallFragments.get(toolUseId)
          if (!accumulated) {
            accumulated = { toolUseId, input: '' }
            toolCallFragments.set(toolUseId, accumulated)
            toolCallOrder.push(toolUseId)
          }
          if (typeof tc.name === 'string' && tc.name.length > 0) {
            accumulated.name = restoreToolName(tc.name, toolNameMap)
          }
          if (tc.input !== undefined) {
            accumulated.input +=
              typeof tc.input === 'string' ? tc.input : (JSON.stringify(tc.input) ?? '')
          }
        } else if (tc.name || tc.input !== undefined) {
          sawMalformedToolUse = true
        }
      } else if (event.error) {
        // In-band service errors (InternalServerException, throttling, model
        // temporarily unavailable) used to be dropped, which let a cut response
        // pass as a normal end_turn. Surface the message instead.
        const detail = event.error.message || event.error.name || 'the service reported a failure'
        yield errorChunk(`Kiro error: ${detail}`)
        return
      } else if (event.invalidStateEvent) {
        const invalid = event.invalidStateEvent
        yield errorChunk(
          `Kiro error: ${invalid.message || invalid.reason || 'the service rejected the request mid-stream'}`
        )
        return
      } else if (event.metadataEvent) {
        if (event.metadataEvent.tokenUsage) {
          tokenUsage = event.metadataEvent.tokenUsage
        }
        if (event.metadataEvent.contextUsagePercentage) {
          contextUsagePercentage = event.metadataEvent.contextUsagePercentage
        }
      } else if ((event as any).contextUsageEvent) {
        const cue = (event as any).contextUsageEvent
        if (cue.contextUsagePercentage) {
          contextUsagePercentage = cue.contextUsagePercentage
        }
      }
    }

    const toolCalls = toolCallOrder
      .map((toolUseId) => toolCallFragments.get(toolUseId))
      .filter((toolCall): toolCall is ToolCallState => typeof toolCall?.name === 'string')

    if (thinkingRequested && streamState.buffer) {
      if (streamState.inThinking) {
        for (const ev of createThinkingDeltaEvents(streamState.buffer, streamState)) {
          const _c = convertToOpenAI(ev, conversationId, model)
          if (_c !== null) yield _c
        }
        streamState.buffer = ''
        for (const ev of createThinkingDeltaEvents('', streamState)) {
          const _c = convertToOpenAI(ev, conversationId, model)
          if (_c !== null) yield _c
        }
        for (const ev of stopBlock(streamState.thinkingBlockIndex, streamState)) {
          const _c = convertToOpenAI(ev, conversationId, model)
          if (_c !== null) yield _c
        }
      } else {
        for (const ev of createTextDeltaEvents(streamState.buffer, streamState)) {
          const _c = convertToOpenAI(ev, conversationId, model)
          if (_c !== null) yield _c
        }
        streamState.buffer = ''
      }
    }

    for (const ev of stopBlock(streamState.textBlockIndex, streamState)) {
      const _c = convertToOpenAI(ev, conversationId, model)
      if (_c !== null) yield _c
    }

    const bracketToolCalls = parseBracketToolCalls(totalContent)
    if (bracketToolCalls.length > 0) {
      for (const btc of bracketToolCalls) {
        toolCalls.push({
          toolUseId: btc.toolUseId,
          name: restoreToolName(btc.name, toolNameMap),
          input: typeof btc.input === 'string' ? btc.input : JSON.stringify(btc.input)
        })
      }
    }

    // A tool call without a name or with truncated arguments cannot be replayed.
    // Kiro CLI reports this instead of handing a broken tool call to the agent.
    const fragments = [...toolCallFragments.values()]
    if (sawMalformedToolUse || fragments.some((fragment) => !fragment.name)) {
      yield errorChunk(
        'Kiro stream ended before the tool call was complete. Retry, or split the work into smaller steps.',
        'kiro_incomplete_tool_use'
      )
      return
    }

    const normalizedInputs: string[] = []
    for (const toolCall of toolCalls) {
      const normalized = normalizeToolInput(toolCall.input)
      if (normalized === null) {
        yield errorChunk(
          'Kiro stream ended with an incomplete tool call: its arguments are not valid JSON. Retry, or split the work into smaller steps.',
          'kiro_incomplete_tool_use'
        )
        return
      }
      normalizedInputs.push(normalized)
    }

    // A stream that ends without text, reasoning, or a tool call is not an
    // answer. Reporting end_turn here stores a silent, contentless turn.
    if (
      streamState.thinkingBlockIndex === null &&
      streamState.textBlockIndex === null &&
      toolCalls.length === 0
    ) {
      yield errorChunk(
        'Kiro returned an empty response (no text, reasoning, or tool call). Retry.',
        'kiro_empty_response'
      )
      return
    }

    // A stream that ends after reasoning with no text and no tool call is a
    // truncated response, not an answer. Observed with long Opus 5.5 reasoning:
    // the upstream stream is cut (the event-stream reader treats a severed
    // connection as a clean end), and reporting end_turn here used to store a
    // silent, contentless turn in OpenCode.
    if (
      streamState.thinkingBlockIndex !== null &&
      streamState.textBlockIndex === null &&
      toolCalls.length === 0
    ) {
      const seconds = Math.round((Date.now() - startedAt) / 1000)
      yield errorChunk(
        `Kiro stream ended after ${seconds}s of reasoning with no answer or tool call; the upstream response was cut off. Retry, or lower the effort level if this repeats.`,
        'kiro_stream_truncated'
      )
      return
    }

    if (toolCalls.length > 0) {
      const baseIndex = streamState.nextBlockIndex
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i]
        if (!tc) continue
        const blockIndex = baseIndex + i

        {
          const _c = convertToOpenAI(
            {
              type: 'content_block_start',
              index: blockIndex,
              content_block: {
                type: 'tool_use',
                id: tc.toolUseId,
                name: tc.name,
                input: {}
              }
            },
            conversationId,
            model
          )
          if (_c !== null) yield _c
        }

        const inputJson = normalizedInputs[i]!

        {
          const _c = convertToOpenAI(
            {
              type: 'content_block_delta',
              index: blockIndex,
              delta: {
                type: 'input_json_delta',
                partial_json: inputJson
              }
            },
            conversationId,
            model
          )
          if (_c !== null) yield _c
        }

        {
          const _c = convertToOpenAI(
            { type: 'content_block_stop', index: blockIndex },
            conversationId,
            model
          )
          if (_c !== null) yield _c
        }
      }
    }

    outputTokens = estimateTokens(textOnlyContent)

    if (tokenUsage) {
      cacheReadInputTokens = countTokens(tokenUsage.cacheReadInputTokens) ?? 0
      cacheWriteInputTokens = countTokens(tokenUsage.cacheWriteInputTokens) ?? 0

      const reportedOutput = countTokens(tokenUsage.outputTokens)
      if (reportedOutput !== null) outputTokens = reportedOutput

      const uncachedInputTokens = countTokens(tokenUsage.uncachedInputTokens)
      const totalInputTokens = countTokens(tokenUsage.totalTokens)
      if (uncachedInputTokens !== null) {
        // Prompt tokens are the whole input, cached and newly written included.
        inputTokens = uncachedInputTokens + cacheReadInputTokens + cacheWriteInputTokens
      } else if (totalInputTokens !== null) {
        inputTokens = totalInputTokens
      }

      const reportedPercentage = countTokens(tokenUsage.contextUsagePercentage)
      if (reportedPercentage !== null) contextUsagePercentage = reportedPercentage
    }

    if (inputTokens === 0 && contextUsagePercentage !== null && contextUsagePercentage > 0) {
      const contextWindow = getContextWindowSize(model)
      const totalTokens = Math.round((contextWindow * contextUsagePercentage) / 100)
      inputTokens = Math.max(0, totalTokens - outputTokens)
    }

    {
      const _c = convertToOpenAI(
        {
          type: 'message_delta',
          delta: { stop_reason: toolCalls.length > 0 ? 'tool_use' : 'end_turn' },
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_creation_input_tokens: cacheWriteInputTokens,
            cache_read_input_tokens: cacheReadInputTokens
          }
        },
        conversationId,
        model
      )
      if (_c !== null) yield _c
    }

    {
      const _c = convertToOpenAI({ type: 'message_stop' }, conversationId, model)
      if (_c !== null) yield _c
    }
  } catch (e) {
    throw e
  }
}
