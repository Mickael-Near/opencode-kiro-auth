import { describe, expect, test } from 'bun:test'
import {
  buildHistory,
  collapseAgenticLoops
} from '../infrastructure/transformers/history-builder.js'
import { transformToSdkRequest } from '../plugin/request.js'
import type { CodeWhispererMessage } from '../plugin/types'

const MODEL = 'claude-opus-5.5'
const ORIGIN = 'AI_EDITOR'
const INTERMEDIATE = '[system: tool calling continues]'

const auth: any = {
  access: 'access-token',
  refresh: 'refresh-token',
  expires: Date.now() + 60_000,
  authMethod: 'idc',
  region: 'us-east-1'
}

const user = (content: string): CodeWhispererMessage => ({
  userInputMessage: { content, modelId: MODEL, origin: ORIGIN }
})

const toolCall = (content: string, toolUseId: string): CodeWhispererMessage => ({
  assistantResponseMessage: {
    content,
    toolUses: [{ input: {}, name: 'read_file', toolUseId }]
  }
})

const toolResult = (toolUseId: string): CodeWhispererMessage => ({
  userInputMessage: {
    content: 'Tool results provided.',
    modelId: MODEL,
    origin: ORIGIN,
    userInputMessageContext: {
      toolResults: [{ toolUseId, content: [{ text: 'body' }], status: 'success' }]
    }
  }
})

describe('collapseAgenticLoops', () => {
  test('renders later tool-call narration before its tool result arrives', () => {
    const beforeResult = [
      user('task'),
      toolCall('first preamble', 't1'),
      toolResult('t1'),
      toolCall('second preamble', 't2')
    ]
    const afterResult = [...beforeResult, toolResult('t2'), toolCall('third preamble', 't3')]

    const before = collapseAgenticLoops(beforeResult)
    const after = collapseAgenticLoops(afterResult)

    // The second call is already in its final form in the earlier prompt.
    expect(before[1]?.assistantResponseMessage?.content).toBe('first preamble')
    expect(before[3]?.assistantResponseMessage?.content).toBe(INTERMEDIATE)
    expect(after[3]?.assistantResponseMessage?.content).toBe(INTERMEDIATE)
    expect(after[5]?.assistantResponseMessage?.content).toBe(INTERMEDIATE)
  })

  test('keeps the first tool-call narration of a new user turn', () => {
    const collapsed = collapseAgenticLoops([
      user('task'),
      toolCall('first preamble', 't1'),
      toolResult('t1'),
      user('new request'),
      toolCall('new preamble', 't2')
    ])

    expect(collapsed[4]?.assistantResponseMessage?.content).toBe('new preamble')
  })

  test('keeps every history entry stable across tool steps', () => {
    const messages: any[] = [{ role: 'user', content: 'task' }]
    const histories: CodeWhispererMessage[][] = []

    const snapshot = () => {
      const prepared: any = transformToSdkRequest({ messages }, MODEL, auth)
      histories.push(prepared.conversationState.history ?? [])
    }

    snapshot()
    for (let step = 1; step <= 4; step++) {
      messages.push({
        role: 'assistant',
        content: `preamble ${step}`,
        tool_calls: [
          {
            id: `t${step}`,
            type: 'function',
            function: { name: 'read_file', arguments: `{"path":"f${step}"}` }
          }
        ]
      })
      messages.push({ role: 'tool', tool_call_id: `t${step}`, content: `body ${step}` })
      snapshot()
    }

    for (let step = 1; step < histories.length; step++) {
      const previous = histories[step - 1]!
      const current = histories[step]!
      expect(current.slice(0, previous.length)).toEqual(previous)
    }
  })
})

describe('history image window', () => {
  const image = (data: string) => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data }
  })

  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'first' }, image('AAAA')] },
    { role: 'assistant', content: 'ok 1' },
    { role: 'user', content: [{ type: 'text', text: 'second' }, image('BBBB')] },
    { role: 'assistant', content: 'ok 2' },
    { role: 'user', content: [{ type: 'text', text: 'current' }, image('CCCC')] }
  ]

  const historyUsers = (history: CodeWhispererMessage[]) =>
    history.flatMap((entry) => (entry.userInputMessage ? [entry.userInputMessage] : []))

  test('keeps every image by default', () => {
    const users = historyUsers(buildHistory(messages, MODEL))

    expect(users[0]?.images).toHaveLength(1)
    expect(users[1]?.images).toHaveLength(1)
  })

  test('keeps images only for the configured recent turns', () => {
    const currentOnly = historyUsers(buildHistory(messages, MODEL, 1))
    expect(currentOnly[0]?.images).toBeUndefined()
    expect(currentOnly[1]?.images).toBeUndefined()
    expect(currentOnly[0]?.content).toContain('[1 image(s) omitted from history]')

    const currentAndPrevious = historyUsers(buildHistory(messages, MODEL, 2))
    expect(currentAndPrevious[0]?.images).toBeUndefined()
    expect(currentAndPrevious[1]?.images).toHaveLength(1)
  })

  test('is wired through transformToSdkRequest', () => {
    const prepared: any = transformToSdkRequest(
      { messages },
      MODEL,
      auth,
      { kind: 'default' },
      undefined,
      undefined,
      1
    )

    const users = historyUsers(prepared.conversationState.history ?? [])
    expect(users[0]?.images).toBeUndefined()
    expect(users[1]?.images).toBeUndefined()
  })
})
