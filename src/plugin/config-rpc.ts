import type { Rpc } from '@opencode/plugin'
import { z } from 'zod'
import type { KiroConfig } from './config/schema.js'

/** Number of recent user turns whose images or documents stay in replay. */
export const HistoryTurns = z.number().int().min(0).max(100)

export const ConfigSnapshot = z.object({
  historyImageTurns: HistoryTurns,
  historyDocumentTurns: HistoryTurns
})

export type ConfigSnapshot = z.infer<typeof ConfigSnapshot>

export const ConfigUpdate = ConfigSnapshot.partial()
export type ConfigUpdate = z.infer<typeof ConfigUpdate>

type HistoryConfig = Pick<KiroConfig, 'history_image_turns' | 'history_document_turns'>

/** Project the live server config onto the payload the desktop settings page reads. */
export function configSnapshot(config: HistoryConfig): ConfigSnapshot {
  return {
    historyImageTurns: config.history_image_turns,
    historyDocumentTurns: config.history_document_turns
  }
}

/**
 * Bridge between the desktop settings page and the server-side `kiro.json`.
 * The server owns the file and the live request config, so the GUI only sends
 * the two history windows.
 */
export const configRpc = {
  id: 'kiro.config',
  methods: {
    get: { input: z.object({}), output: ConfigSnapshot },
    set: { input: ConfigUpdate, output: ConfigSnapshot }
  },
  events: {}
} as const satisfies Rpc.PortableDefinition
