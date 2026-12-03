import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSnapshot } from '../plugin/config-rpc.js'
import { saveUserConfig } from '../plugin/config/index.js'

let dir: string
let previousXdg: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kiro-config-'))
  previousXdg = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = dir
})

afterEach(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = previousXdg
  rmSync(dir, { recursive: true, force: true })
})

function configPath(): string {
  return join(dir, 'opencode', 'kiro.json')
}

describe('saveUserConfig', () => {
  test('writes the history windows and keeps unknown keys', () => {
    mkdirSync(join(dir, 'opencode'), { recursive: true })
    writeFileSync(
      configPath(),
      JSON.stringify({ default_region: 'us-east-1', account_selection_strategy: 'lowest-usage' })
    )

    const saved = saveUserConfig({ history_image_turns: 1, history_document_turns: 2 })

    expect(saved).toEqual({ history_image_turns: 1, history_document_turns: 2 })
    const raw = JSON.parse(readFileSync(configPath(), 'utf-8'))
    expect(raw.default_region).toBe('us-east-1')
    expect(raw.account_selection_strategy).toBe('lowest-usage')
    expect(raw.history_image_turns).toBe(1)
    expect(raw.history_document_turns).toBe(2)
  })

  test('creates the file with defaults when it does not exist', () => {
    const saved = saveUserConfig({ history_image_turns: 3 })

    expect(saved).toEqual({ history_image_turns: 3, history_document_turns: 0 })
    const raw = JSON.parse(readFileSync(configPath(), 'utf-8'))
    expect(raw.history_document_turns).toBe(0)
  })

  test('rejects an invalid window without touching the file', () => {
    mkdirSync(join(dir, 'opencode'), { recursive: true })
    const before = JSON.stringify({ default_region: 'us-east-1' })
    writeFileSync(configPath(), before)

    expect(() => saveUserConfig({ history_image_turns: 101 })).toThrow(/0 and 100/)
    expect(readFileSync(configPath(), 'utf-8')).toBe(before)
  })
})

describe('configSnapshot', () => {
  test('maps the live config to the RPC payload', () => {
    expect(configSnapshot({ history_image_turns: 1, history_document_turns: 2 })).toEqual({
      historyImageTurns: 1,
      historyDocumentTurns: 2
    })
  })
})
