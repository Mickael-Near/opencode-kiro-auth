import { KIRO_CONSTANTS } from '../../constants.js'
import { convertDocumentsToKiroFormat, extractAllDocuments } from '../../plugin/document-handler.js'
import {
  convertImagesToKiroFormat,
  extractAllImages,
  extractTextFromParts
} from '../../plugin/image-handler.js'
import type { CodeWhispererMessage } from '../../plugin/types'
import { getContentText } from './message-transformer.js'
import { deduplicateToolResults } from './tool-transformer.js'

const INTERMEDIATE_TOOL_TEXT = '[system: tool calling continues]'

/**
 * Collapse agentic loop narration in the built history.
 *
 * Each agentic iteration re-derives its preamble (intent detection, greeting), so
 * later tool-call turns repeat text that confuses the model when replayed. Keep
 * only the first assistant text of each run and all tool_use/tool_result pairs.
 *
 * The replacement happens the first time a later tool-call turn is replayed, not
 * once its tool result arrives. Waiting for the result rewrites history that an
 * earlier request already sent, which breaks Kiro's content-prefix prompt cache
 * and re-bills the intervening tool output. Rendering the final form immediately
 * keeps the prefix byte-stable across steps.
 */
export function collapseAgenticLoops(history: CodeWhispererMessage[]): CodeWhispererMessage[] {
  if (history.length < 4) return history

  let seenToolCall = false
  let changed = false

  const result = history.map((entry) => {
    const user = entry.userInputMessage
    if (user && !user.userInputMessageContext?.toolResults) {
      // A real user turn starts a new agentic run, so its first tool-call
      // narration stays intact.
      seenToolCall = false
      return entry
    }

    const response = entry.assistantResponseMessage
    if (!response?.toolUses?.length) return entry
    if (!seenToolCall) {
      seenToolCall = true
      return entry
    }
    if (!response.content || response.content === INTERMEDIATE_TOOL_TEXT) return entry

    changed = true
    return {
      assistantResponseMessage: { ...response, content: INTERMEDIATE_TOOL_TEXT }
    }
  })

  return changed ? result : history
}

/**
 * Indices of the user messages whose attachments stay in history.
 * `turns` counts user turns from the end, the current turn included.
 * Zero keeps every attachment, preserving the historical behaviour.
 */
function recentUserTurns(msgs: any[], turns: number): Set<number> | null {
  if (turns <= 0) return null

  const userIndices: number[] = []
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]?.role === 'user') userIndices.push(i)
  }
  return new Set(userIndices.slice(Math.max(0, userIndices.length - turns)))
}

export function buildHistory(
  msgs: any[],
  resolved: string,
  historyImageTurns = 0,
  historyDocumentTurns = 0
): CodeWhispererMessage[] {
  const imageTurns = recentUserTurns(msgs, historyImageTurns)
  const documentTurns = recentUserTurns(msgs, historyDocumentTurns)
  let history: CodeWhispererMessage[] = []
  for (let i = 0; i < msgs.length - 1; i++) {
    const m = msgs[i]
    if (!m) continue
    if (m.role === 'user') {
      const uim: any = { content: '', modelId: resolved, origin: KIRO_CONSTANTS.ORIGIN_AI_EDITOR }
      const trs: any[] = []

      if (Array.isArray(m.content)) {
        uim.content = extractTextFromParts(m.content)

        for (const p of m.content) {
          if (p.type === 'tool_result') {
            trs.push({
              content: [{ text: getContentText(p.content || p) }],
              status: 'success',
              toolUseId: p.tool_use_id
            })
          }
        }

        const unifiedImages = extractAllImages(m.content)
        if (unifiedImages.length > 0) {
          if (imageTurns !== null && !imageTurns.has(i)) {
            uim.content += `\n\n[${unifiedImages.length} image(s) omitted from history]`
          } else {
            const { images, omitted } = convertImagesToKiroFormat(unifiedImages)
            uim.images = images
            if (omitted > 0) {
              uim.content += `\n\n[${omitted} image(s) omitted due to API limits]`
            }
          }
        }

        const unifiedDocuments = extractAllDocuments(m.content)
        if (unifiedDocuments.length > 0) {
          if (documentTurns !== null && !documentTurns.has(i)) {
            uim.content += `\n\n[${unifiedDocuments.length} document(s) omitted from history]`
          } else {
            const { documents, omitted } = convertDocumentsToKiroFormat(unifiedDocuments)
            uim.documents = documents
            if (omitted > 0) {
              uim.content += `\n\n[${omitted} document(s) omitted due to API limits]`
            }
          }
        }
      } else {
        uim.content = getContentText(m)
      }

      if (trs.length) uim.userInputMessageContext = { toolResults: deduplicateToolResults(trs) }
      const prev = history[history.length - 1]
      if (prev && prev.userInputMessage)
        history.push({ assistantResponseMessage: { content: '[system: conversation continues]' } })
      history.push({ userInputMessage: uim })
    } else if (m.role === 'tool') {
      const trs: any[] = []
      if (m.tool_results) {
        for (const tr of m.tool_results)
          trs.push({
            content: [{ text: getContentText(tr) }],
            status: 'success',
            toolUseId: tr.tool_call_id
          })
      } else {
        trs.push({
          content: [{ text: getContentText(m) }],
          status: 'success',
          toolUseId: m.tool_call_id
        })
      }
      const prev = history[history.length - 1]
      if (prev && prev.userInputMessage)
        history.push({ assistantResponseMessage: { content: '[system: conversation continues]' } })
      history.push({
        userInputMessage: {
          content: 'Tool results provided.',
          modelId: resolved,
          origin: KIRO_CONSTANTS.ORIGIN_AI_EDITOR,
          userInputMessageContext: { toolResults: deduplicateToolResults(trs) }
        }
      })
    } else if (m.role === 'assistant') {
      const arm: any = { content: '' }
      const tus: any[] = []
      let th = ''
      if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p.type === 'text') arm.content += p.text || ''
          else if (p.type === 'thinking') th += p.thinking || p.text || ''
          else if (p.type === 'tool_use')
            tus.push({ input: p.input, name: p.name, toolUseId: p.id })
        }
      } else arm.content = getContentText(m)
      if (m.tool_calls && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          tus.push({
            input:
              typeof tc.function?.arguments === 'string'
                ? JSON.parse(tc.function.arguments)
                : tc.function?.arguments,
            name: tc.function?.name,
            toolUseId: tc.id
          })
        }
      }
      if (th)
        arm.content = arm.content
          ? `<thinking>${th}</thinking>\n\n${arm.content}`
          : `<thinking>${th}</thinking>`
      if (tus.length) arm.toolUses = tus

      if (!arm.content && !arm.toolUses) {
        continue
      }

      const prevMsg = history[history.length - 1]
      if (prevMsg && prevMsg.assistantResponseMessage) {
        // Merge consecutive assistant messages instead of injecting synthetic user turn
        const prev = prevMsg.assistantResponseMessage
        if (arm.content) {
          prev.content = prev.content ? `${prev.content}\n\n${arm.content}` : arm.content
        }
        if (arm.toolUses) {
          prev.toolUses = [...(prev.toolUses || []), ...arm.toolUses]
        }
      } else {
        history.push({ assistantResponseMessage: arm })
      }
    }
  }
  return collapseAgenticLoops(history)
}

export function injectSystemPrompt(
  history: CodeWhispererMessage[],
  system: string | undefined,
  resolved: string
): CodeWhispererMessage[] {
  if (!system) return history
  const firstUserMsg = history.find((h) => !!h.userInputMessage)
  if (firstUserMsg && firstUserMsg.userInputMessage) {
    const oldContent = firstUserMsg.userInputMessage.content || ''
    firstUserMsg.userInputMessage.content = `${system}\n\n${oldContent}`
  } else {
    history.unshift({
      userInputMessage: {
        content: system,
        modelId: resolved,
        origin: KIRO_CONSTANTS.ORIGIN_AI_EDITOR
      }
    })
  }
  return history
}

export function historyHasToolCalling(history: CodeWhispererMessage[]): boolean {
  return history.some(
    (h) =>
      h.assistantResponseMessage?.toolUses ||
      h.userInputMessage?.userInputMessageContext?.toolResults
  )
}

export function extractToolNamesFromHistory(history: CodeWhispererMessage[]): Set<string> {
  const toolNames = new Set<string>()
  for (const h of history) {
    if (h.assistantResponseMessage?.toolUses) {
      for (const tu of h.assistantResponseMessage.toolUses) {
        if (tu.name) toolNames.add(tu.name)
      }
    }
  }
  return toolNames
}
