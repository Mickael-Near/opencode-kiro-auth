/** @jsxImportSource solid-js */
import {
  ComposerPill,
  type ComposerPillView,
  createKeyed,
  type IconName,
  Plugin,
  SettingsPage,
  Slot,
  Store,
  TitlebarItem
} from '@opencode/plugin/gui'
import { Schema } from 'effect'
import { createSignal, For, onCleanup, Show } from 'solid-js'
import { configRpc } from './plugin/config-rpc.js'
import { formatUsageDetail, formatUsageLabel, isUsageWarning } from './plugin/usage-label.js'
import { usageRpc, type UsageSnapshot } from './plugin/usage-rpc.js'

const PLACEMENTS = ['composer', 'titlebar', 'bottom'] as const

type Placement = (typeof PLACEMENTS)[number]

const Prefs = Schema.Struct({
  composer: Schema.Boolean,
  titlebar: Schema.Boolean,
  bottom: Schema.Boolean
})

const DEFAULT_PREFS: typeof Prefs.Type = { composer: true, titlebar: false, bottom: false }

const SETTINGS_PAGE_ID = 'kiro'
const INDICATOR_ID = 'usage'
const USAGE_ICON: IconName = 'window-analytics'
const WARNING_ICON: IconName = 'warning'

const BOTTOM_STRIP_STYLE = { display: 'flex', padding: '2px 8px' } as const

/**
 * Kiro credit quota in OpenCode Desktop.
 *
 * The desktop app never loads the `./tui` part, so the terminal footer has no
 * counterpart here. This GUI part reads the same `kiro.usage` RPC and renders it
 * wherever the user picks in Settings > Kiro: a composer pill, a titlebar pill,
 * or a strip at the bottom of the window.
 */
export default Plugin.define({
  stores: {
    prefs: Store.global(Prefs, DEFAULT_PREFS)
  },
  i18n: {
    en: {
      'settings.title': 'Kiro',
      'indicator.title': 'Kiro credit usage',
      'placement.composer': 'Above the composer',
      'placement.composer.description': 'A pill next to the todo and background work pills.',
      'placement.titlebar': 'In the titlebar',
      'placement.titlebar.description': 'A pill that stays visible on every screen.',
      'placement.bottom': 'At the bottom of the window',
      'placement.bottom.description': 'A full-width strip above the toasts.',
      'history.title': 'History replay',
      'history.image': 'Image turns',
      'history.image.description':
        'Recent user turns that keep their images. 0 keeps all, 1 keeps only the current turn.',
      'history.document': 'PDF turns',
      'history.document.description':
        'Recent user turns that keep their PDFs. 0 keeps all, 1 keeps only the current turn.',
      'history.save': 'Save',
      'history.invalid': 'Enter a whole number between 0 and 100.',
      'history.unavailable': 'Open a Kiro session to edit these settings.'
    },
    fr: {
      'settings.title': 'Kiro',
      'indicator.title': 'Consommation de crédits Kiro',
      'placement.composer': 'Au-dessus du composer',
      'placement.composer.description': 'Une pastille à côté des pastilles todo et tâches de fond.',
      'placement.titlebar': 'Dans la barre de titre',
      'placement.titlebar.description': 'Une pastille visible sur tous les écrans.',
      'placement.bottom': 'En bas de la fenêtre',
      'placement.bottom.description': 'Une bande pleine largeur au-dessus des notifications.',
      'history.title': 'Historique rejoué',
      'history.image': 'Tours avec images',
      'history.image.description':
        'Nombre de tours récents qui gardent leurs images. 0 garde tout, 1 garde seulement le tour courant.',
      'history.document': 'Tours avec PDF',
      'history.document.description':
        'Nombre de tours récents qui gardent leurs PDF. 0 garde tout, 1 garde seulement le tour courant.',
      'history.save': 'Enregistrer',
      'history.invalid': 'Entre un nombre entier entre 0 et 100.',
      'history.unavailable': 'Ouvre une session Kiro pour modifier ces réglages.'
    }
  },
  setup(ctx) {
    const prefs = ctx.stores.prefs
    const [snapshot, setSnapshot] = createSignal<UsageSnapshot>()
    const [historyReady, setHistoryReady] = createSignal(false)
    const [imageTurns, setImageTurns] = createSignal('0')
    const [documentTurns, setDocumentTurns] = createSignal('0')
    const [configSaving, setConfigSaving] = createSignal(false)
    const [configError, setConfigError] = createSignal('')
    const [configTarget, setConfigTarget] = createSignal<{ client: any; location: any }>()

    // The desktop app loads this bundle from its own server, which is not
    // necessarily the one running the Kiro server part: a WSL or remote server
    // runs the sessions. Read the quota from the routed session's server, and
    // keep the last figures on Home, where no session is routed.
    createKeyed(
      () => {
        const session = ctx.sessions.current()
        return session?.location && { client: session.server.client, location: session.location }
      },
      ({ client, location }) => {
        const abort = new AbortController()
        onCleanup(() => {
          abort.abort()
          setConfigTarget(undefined)
        })
        setConfigTarget({ client, location })

        const usage = client.rpc(usageRpc)
        usage.get({}, { location, signal: abort.signal }).then(
          (value) => {
            setSnapshot(value)
          },
          () => {
            // No Kiro server plugin on this server: hide the indicator.
            setSnapshot(undefined)
          }
        )
        usage.events.on(
          'updated',
          (event) => {
            setSnapshot(event.data)
          },
          { signal: abort.signal }
        )

        const config = client.rpc(configRpc)
        config.get({}, { location, signal: abort.signal }).then(
          (value) => {
            setHistoryReady(true)
            setImageTurns(String(value.historyImageTurns))
            setDocumentTurns(String(value.historyDocumentTurns))
            setConfigError('')
          },
          () => {
            setHistoryReady(false)
          }
        )
      },
      {
        equals: (previous, next) =>
          previous.client === next.client &&
          previous.location.directory === next.location.directory &&
          previous.location.workspaceID === next.location.workspaceID
      }
    )

    const parseTurns = (value: string): number | null => {
      if (!/^\d+$/.test(value.trim())) return null
      const parsed = Number(value)
      return Number.isInteger(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null
    }

    const saveHistory = async (): Promise<void> => {
      const target = configTarget()
      if (!target) {
        setConfigError(ctx.t('history.unavailable'))
        return
      }

      const image = parseTurns(imageTurns())
      const document = parseTurns(documentTurns())
      if (image === null || document === null) {
        setConfigError(ctx.t('history.invalid'))
        return
      }

      setConfigSaving(true)
      setConfigError('')
      try {
        const value = await target.client.rpc(configRpc).set(
          { historyImageTurns: image, historyDocumentTurns: document },
          { location: target.location }
        )
        setImageTurns(String(value.historyImageTurns))
        setDocumentTurns(String(value.historyDocumentTurns))
        setHistoryReady(true)
      } catch (e) {
        setConfigError(e instanceof Error ? e.message : String(e))
      } finally {
        setConfigSaving(false)
      }
    }

    const label = () => formatUsageLabel(snapshot())
    const warning = () => isUsageWarning(snapshot())
    const shown = (placement: Placement) => prefs.value[placement] && label() !== ''
    const openSettings = () => ctx.layout.settings(SETTINGS_PAGE_ID)

    ctx.add(ComposerPill, {
      id: INDICATOR_ID,
      show: (): ComposerPillView | undefined =>
        shown('composer')
          ? {
              label: label(),
              icon: warning() ? WARNING_ICON : USAGE_ICON,
              tone: warning() ? 'warning' : undefined,
              title: ctx.t('indicator.title'),
              run: openSettings
            }
          : undefined
    })

    ctx.add(TitlebarItem, (): TitlebarItem | undefined =>
      shown('titlebar')
        ? {
            id: INDICATOR_ID,
            label: label(),
            icon: warning() ? WARNING_ICON : USAGE_ICON,
            title: ctx.t('indicator.title'),
            run: openSettings
          }
        : undefined
    )

    ctx.add(Slot, {
      at: 'window.bottom',
      render: () => (
        <Show when={shown('bottom')}>
          <div style={BOTTOM_STRIP_STYLE}>
            <ctx.ui.Tooltip value={ctx.t('indicator.title')}>
              <ctx.ui.Button
                variant="ghost-muted"
                size="small"
                icon={warning() ? WARNING_ICON : USAGE_ICON}
                onClick={openSettings}
              >
                {label()}
              </ctx.ui.Button>
            </ctx.ui.Tooltip>
          </div>
        </Show>
      )
    })

    ctx.add(SettingsPage, {
      id: SETTINGS_PAGE_ID,
      icon: USAGE_ICON,
      get title() {
        return ctx.t('settings.title')
      },
      get entries() {
        return [
          {
            id: 'history-image-turns',
            title: ctx.t('history.image'),
            description: ctx.t('history.image.description')
          },
          {
            id: 'history-document-turns',
            title: ctx.t('history.document'),
            description: ctx.t('history.document.description')
          },
          ...PLACEMENTS.map((placement) => ({
            id: placement,
            title: ctx.t(`placement.${placement}`),
            description: ctx.t(`placement.${placement}.description`)
          }))
        ]
      },
      render: () => (
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
          <Show when={formatUsageDetail(snapshot())}>
            {(detail) => (
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                <span style={{ 'font-size': '13px', opacity: 0.85 }}>{detail()}</span>
              </div>
            )}
          </Show>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
            <span style={{ 'font-size': '13px', 'font-weight': 600 }}>
              {ctx.t('history.title')}
            </span>
            <Show
              when={historyReady()}
              fallback={
                <span style={{ 'font-size': '12px', opacity: 0.7 }}>
                  {ctx.t('history.unavailable')}
                </span>
              }
            >
              <span style={{ 'font-size': '13px' }}>{ctx.t('history.image')}</span>
              <ctx.ui.TextInput
                label={ctx.t('history.image')}
                value={imageTurns()}
                onInput={setImageTurns}
                onSubmit={() => void saveHistory()}
                invalid={parseTurns(imageTurns()) === null}
                disabled={configSaving()}
              />
              <span style={{ 'font-size': '12px', opacity: 0.7 }}>
                {ctx.t('history.image.description')}
              </span>

              <span style={{ 'font-size': '13px' }}>{ctx.t('history.document')}</span>
              <ctx.ui.TextInput
                label={ctx.t('history.document')}
                value={documentTurns()}
                onInput={setDocumentTurns}
                onSubmit={() => void saveHistory()}
                invalid={parseTurns(documentTurns()) === null}
                disabled={configSaving()}
              />
              <span style={{ 'font-size': '12px', opacity: 0.7 }}>
                {ctx.t('history.document.description')}
              </span>

              <ctx.ui.Button onClick={() => void saveHistory()} busy={configSaving()}>
                {ctx.t('history.save')}
              </ctx.ui.Button>
              <Show when={configError()}>
                {(error) => (
                  <span style={{ 'font-size': '12px', color: 'var(--color-danger, #d33)' }}>
                    {error()}
                  </span>
                )}
              </Show>
            </Show>
          </div>
          <For each={PLACEMENTS}>
            {(placement) => (
              <ctx.ui.Switch
                label={ctx.t(`placement.${placement}`)}
                description={ctx.t(`placement.${placement}.description`)}
                checked={prefs.value[placement]}
                onChange={(checked) => prefs.set({ ...prefs.value, [placement]: checked })}
              />
            )}
          </For>
        </div>
      )
    })
  }
})
