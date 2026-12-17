import { plugin } from 'bun'
import { describe, expect, mock, test } from 'bun:test'
import { formatUsageLabel, isUsageWarning } from '../plugin/usage-label.js'
import type { UsageSnapshot } from '../plugin/usage-rpc.js'

// gui/ is plain CommonJS that OpenCode Desktop loads as is. The host provides
// `@opencode/plugin`, `@opencode/ui` and the `task` global; these stand-ins
// record what the plugin contributes without drawing anything. They are
// virtual modules because the npm `@opencode/plugin` has no `require` export.
const UI_KINDS = ['row', 'col', 'box', 'text', 'pill', 'metric', 'badge', 'button', 'switch']
const UI_NODES = ['select', 'settingsRow', 'settingsList', ...UI_KINDS]
plugin({
  name: 'opencode-desktop-host',
  setup(build) {
    build.module('@opencode/plugin', () => ({
      loader: 'object',
      exports: { defineWindow: (setup: unknown) => setup }
    }))
    build.module('@opencode/ui', () => ({
      loader: 'object',
      exports: Object.fromEntries(
        UI_NODES.map((kind) => [kind, (...args: unknown[]) => ({ kind, args })])
      )
    }))
  }
})

const pending: Promise<unknown>[] = []
const delayed: Array<() => Promise<unknown>> = []
;(globalThis as any).task = {
  spawn: (callback: () => Promise<unknown>) => {
    pending.push(callback())
    return { cancel: () => {} }
  },
  delay: (_seconds: number, callback: () => Promise<unknown>) => {
    delayed.push(callback)
    return { cancel: () => {} }
  }
}

const settle = () => Promise.all(pending.splice(0))

/** Runs the retries `task.delay` scheduled, as if their delay had passed. */
async function runDelayed() {
  const due = delayed.splice(0)
  await Promise.all(due.map((callback) => callback()))
}

// A computed path keeps tsc from looking for declarations of the plain JS files.
const GUI_DIR = '../../gui/'
const { default: setupWindow } = (await import(`${GUI_DIR}init.js`)) as {
  default: (ctx: unknown) => void
}
const { default: format } = (await import(`${GUI_DIR}format.js`)) as {
  default: { formatUsageLabel: typeof formatUsageLabel; isUsageWarning: typeof isUsageWarning }
}

const SNAPSHOT: UsageSnapshot = { used: 1691.37, limit: 2000, pct: 85, connected: true }
const WARNING_SNAPSHOT: UsageSnapshot = { used: 1900, limit: 2000, pct: 95, connected: true }
const CONFIG = { historyImageTurns: 0, historyDocumentTurns: 0 }
const SESSION = { id: 'ses_1', serverId: 'wsl', directory: '/workspace' }

type Prefs = { composer: boolean; titlebar: boolean; bottom: boolean }
type Rpc = (id: string, method: string, input: unknown, options: unknown) => Promise<unknown>

function signal() {
  const listeners: Array<(...args: any[]) => void> = []
  return {
    Connect: (listener: (...args: any[]) => void) => {
      listeners.push(listener)
      return { Connected: true, Disconnect: () => {} }
    },
    fire: (...args: any[]) => listeners.forEach((listener) => listener(...args))
  }
}

async function setup(prefs: Prefs, rpc?: Rpc) {
  delayed.splice(0)
  const items = new Map<string, any>()
  const serverEvents = new Map<string, ReturnType<typeof signal>>()
  const onEvent = (prefix: string) => {
    if (!serverEvents.has(prefix)) serverEvents.set(prefix, signal())
    return serverEvents.get(prefix)!
  }
  const prefsChanged = signal()
  let value = prefs
  let version = 0

  const RpcAsync = mock<Rpc>(
    rpc ??
      (async (id) => ({ ok: true, json: { output: id === 'kiro.config' ? CONFIG : SNAPSHOT } }))
  )
  const OpenSettings = mock((_page: string) => {})

  const services: Record<string, unknown> = {
    Server: { RpcAsync, OnEvent: onEvent },
    Sessions: { Routed: () => SESSION, List: () => [SESSION], RoutedChanged: signal() },
    Store: {
      Value: () => ({
        Get: () => value,
        Set: (next: Prefs) => {
          value = next
          version++
          prefsChanged.fire(next)
        },
        Version: () => version,
        Changed: prefsChanged
      })
    },
    Layout: { OpenSettings },
    I18n: { T: (key: string) => key, Locale: () => ({ id: 'en' }) }
  }

  const add = (kind: string) => (spec: any) => {
    items.set(kind, spec)
    return { Withdraw: () => {}, Refresh: () => {} }
  }

  setupWindow({
    GetService: (name: string) => services[name],
    CreateSignal: () => {
      let fires = 0
      return { Fire: () => fires++, Version: () => fires, Connect: () => {} }
    },
    AddComposerPill: add('composer'),
    AddTitlebarItem: add('titlebar'),
    AddSlot: add('slot'),
    AddSettingsPage: add('settings')
  })
  await settle()

  return {
    items,
    RpcAsync,
    OpenSettings,
    setPrefs: (next: Prefs) => services.Store && (services.Store as any).Value().Set(next),
    push: (data: UsageSnapshot) =>
      onEvent('rpc.kiro.usage.updated').fire({
        type: 'rpc.kiro.usage.updated',
        serverId: SESSION.serverId,
        data
      }),
    reloadPlugin: async () => {
      onEvent('plugin.updated').fire({ type: 'plugin.updated', serverId: SESSION.serverId })
      await settle()
    }
  }
}

const composerView = (items: Map<string, any>) =>
  items.get('composer').show({ sessionId: SESSION.id, directory: SESSION.directory })
const titlebarView = (items: Map<string, any>) => items.get('titlebar').show()

const VIEW = {
  Memo: (_key: string, _version: unknown, build: () => unknown) => build(),
  Handler: (handler: unknown) => handler,
  dark: false
}

const renderSettings = (items: Map<string, any>) => items.get('settings').render(VIEW, {})

function find(node: any, match: (node: any) => boolean): any {
  if (!node || typeof node !== 'object') return undefined
  if (match(node)) return node
  for (const child of Object.values(node)) {
    const found = find(child, match)
    if (found) return found
  }
  return undefined
}

const historySelect = (items: Map<string, any>) =>
  find(
    renderSettings(items),
    (node) => node.kind === 'select' && node.args[0].label === 'history.image'
  )

describe('kiro GUI plugin', () => {
  test('contributes every placement and a settings page', async () => {
    const { items } = await setup({ composer: true, titlebar: false, bottom: false })

    expect([...items.keys()].sort()).toEqual(['composer', 'settings', 'slot', 'titlebar'])
  })

  test('indexes the image and PDF history settings in search', async () => {
    const { items } = await setup({ composer: true, titlebar: false, bottom: false })
    const entries = items.get('settings').entries as Array<{ id: string }>

    expect(entries.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['history-image-turns', 'history-document-turns'])
    )
  })

  test("asks the routed session's server for the quota at its directory", async () => {
    const { RpcAsync } = await setup({ composer: true, titlebar: false, bottom: false })

    expect(RpcAsync).toHaveBeenCalledWith(
      'kiro.usage',
      'get',
      {},
      {
        server: SESSION.serverId,
        directory: SESSION.directory
      }
    )
  })

  test('shows the quota only where the user enabled it', async () => {
    const { items } = await setup({ composer: true, titlebar: false, bottom: false })

    expect(composerView(items)).toMatchObject({ label: 'Kiro 1691.37/2000 (85%)' })
    expect(titlebarView(items)).toBeUndefined()
  })

  test('follows a placement switched on in the settings', async () => {
    const { items, setPrefs } = await setup({ composer: false, titlebar: false, bottom: false })

    setPrefs({ composer: false, titlebar: true, bottom: false })

    expect(composerView(items)).toBeUndefined()
    expect(titlebarView(items)).toMatchObject({ label: 'Kiro 1691.37/2000 (85%)' })
  })

  test('applies pushed updates and flags a nearly spent allowance', async () => {
    const { items, push } = await setup({ composer: true, titlebar: false, bottom: false })

    push(WARNING_SNAPSHOT)

    expect(composerView(items)).toMatchObject({ label: 'Kiro 1900/2000 (95%)', tone: 'warning' })
  })

  test('opens its settings page from the indicator', async () => {
    const { items, OpenSettings } = await setup({ composer: true, titlebar: false, bottom: false })

    items.get('composer').run()

    expect(OpenSettings).toHaveBeenCalledWith('kiro')
  })

  // Without the server plugin the RPC fails; the indicator must stay hidden.
  test('stays hidden while the server plugin is unavailable', async () => {
    const { items } = await setup({ composer: true, titlebar: true, bottom: true }, async () => ({
      ok: false,
      status: 400,
      json: { type: 'rpc.unavailable', message: 'RPC is unavailable: kiro.usage' },
      text: ''
    }))

    expect(composerView(items)).toBeUndefined()
    expect(titlebarView(items)).toBeUndefined()
  })

  // During a server reload the Kiro RPCs are briefly unregistered.
  test('retries until the server registers the Kiro RPCs', async () => {
    let ready = false
    const { items } = await setup({ composer: true, titlebar: false, bottom: false }, async (id) =>
      ready
        ? { ok: true, json: { output: id === 'kiro.config' ? CONFIG : SNAPSHOT } }
        : { ok: false, status: 400, json: { message: `RPC is unavailable: ${id}` }, text: '' }
    )
    expect(historySelect(items)).toBeUndefined()

    ready = true
    await runDelayed()

    expect(historySelect(items)).toBeDefined()
    expect(composerView(items)).toMatchObject({ label: 'Kiro 1691.37/2000 (85%)' })
  })

  test('reloads the settings when the server reloads its plugins', async () => {
    let ready = true
    const { reloadPlugin, items } = await setup(
      { composer: true, titlebar: false, bottom: false },
      async (id) =>
        ready
          ? { ok: true, json: { output: id === 'kiro.config' ? CONFIG : SNAPSHOT } }
          : { ok: false, status: 400, json: { message: `RPC is unavailable: ${id}` }, text: '' }
    )

    ready = false
    await reloadPlugin()
    expect(historySelect(items)).toBeUndefined()

    ready = true
    await reloadPlugin()
    expect(historySelect(items)).toBeDefined()
  })

  test('saves an edited history window through the config RPC', async () => {
    const { items, RpcAsync } = await setup({ composer: true, titlebar: false, bottom: false })

    historySelect(items).args[0].onChange({ value: '2' })
    const save = find(
      renderSettings(items),
      (node) => node.kind === 'button' && node.args[0].text === 'history.save'
    )
    await save.args[0].onPress()

    expect(RpcAsync).toHaveBeenCalledWith(
      'kiro.config',
      'set',
      { historyImageTurns: 2, historyDocumentTurns: 0 },
      { server: SESSION.serverId, directory: SESSION.directory }
    )
  })
})

// gui/format.js cannot import the TypeScript label helpers, so it repeats them.
describe('gui/format.js', () => {
  const cases: Array<UsageSnapshot | undefined> = [
    undefined,
    { used: 0, limit: 0, pct: 0, connected: true },
    { used: 12, limit: 0, pct: 0, connected: true },
    { used: 10, limit: 1000, pct: 1, connected: false },
    SNAPSHOT,
    WARNING_SNAPSHOT,
    { ...SNAPSHOT, resetAt: Date.now() + 5 * 86_400_000 },
    { ...SNAPSHOT, resetAt: Date.now() - 1000 }
  ]

  test.each(cases.map((snapshot) => [snapshot]))('matches usage-label.ts for %p', (snapshot) => {
    expect(format.formatUsageLabel(snapshot)).toBe(formatUsageLabel(snapshot))
    expect(format.isUsageWarning(snapshot)).toBe(isUsageWarning(snapshot))
  })
})
