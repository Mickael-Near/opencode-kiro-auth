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
import { createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import { configRpc } from './plugin/config-rpc.js'
import { formatUsageLabel, isUsageWarning } from './plugin/usage-label.js'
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

const PAGE_STYLE = {
  display: 'flex',
  'flex-direction': 'column',
  gap: '18px',
  width: '100%',
  'max-width': '760px'
} as const

const CARD_STYLE = {
  display: 'flex',
  'flex-direction': 'column',
  gap: '12px',
  padding: '18px',
  border: '1px solid color-mix(in srgb, currentColor 14%, transparent)',
  'border-radius': '10px',
  background: 'color-mix(in srgb, currentColor 4%, transparent)'
} as const

const SECTION_HEADER_STYLE = {
  display: 'flex',
  gap: '10px',
  'align-items': 'flex-start'
} as const

const ICON_TILE_STYLE = {
  width: '30px',
  height: '30px',
  'border-radius': '8px',
  display: 'flex',
  'align-items': 'center',
  'justify-content': 'center',
  background: 'color-mix(in srgb, currentColor 10%, transparent)',
  flex: '0 0 auto'
} as const

const SECTION_TITLE_STYLE = { margin: 0, 'font-size': '14px', 'font-weight': 600 } as const

const MUTED_STYLE = { margin: 0, 'font-size': '12px', 'line-height': 1.5, opacity: 0.68 } as const

const BIG_NUMBER_STYLE = {
  'font-size': '26px',
  'font-weight': 650,
  'font-variant-numeric': 'tabular-nums'
} as const

const BADGE_STYLE = {
  display: 'inline-flex',
  'align-items': 'center',
  padding: '2px 8px',
  'border-radius': '999px',
  'font-size': '11px',
  'font-weight': 600,
  'letter-spacing': '0.02em',
  background: 'color-mix(in srgb, currentColor 10%, transparent)'
} as const

const PROGRESS_TRACK_STYLE = {
  height: '6px',
  'border-radius': '999px',
  background: 'color-mix(in srgb, currentColor 12%, transparent)',
  overflow: 'hidden'
} as const

const PROGRESS_FILL_STYLE = {
  height: '100%',
  'border-radius': 'inherit',
  transition: 'width 160ms ease'
} as const

const ROW_STYLE = {
  display: 'grid',
  'grid-template-columns': 'minmax(0, 1fr) auto',
  gap: '16px',
  'align-items': 'start',
  padding: '12px 0',
  'border-top': '1px solid color-mix(in srgb, currentColor 8%, transparent)'
} as const

const INPUT_WRAP_STYLE = { display: 'flex', 'align-items': 'center', gap: '8px' } as const
const INPUT_WIDTH_STYLE = { width: '84px', flex: '0 0 auto' } as const
const SAVE_BAR_STYLE = {
  display: 'flex',
  'align-items': 'center',
  gap: '10px',
  'flex-wrap': 'wrap',
  'padding-top': '4px'
} as const
const SUCCESS_STYLE = { 'font-size': '12px', color: 'var(--color-success, #16a34a)' } as const
const ERROR_STYLE = { 'font-size': '12px', color: 'var(--color-danger, #d33)' } as const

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
      'settings.heading': 'Kiro settings',
      'settings.description':
        'Manage your Kiro quota display and how much conversation history is replayed.',
      'quota.title': 'Usage',
      'quota.description': 'Your Kiro subscription and credit allowance.',
      'quota.unavailable': 'No Kiro account is connected.',
      'quota.credits': 'credits',
      'quota.percent': '{{pct}}% used',
      'quota.creditsUsed': 'credits used',
      'quota.resetsIn': 'Resets in {{days}} days',
      'quota.resetsToday': 'Resets today',
      'quota.resetsTomorrow': 'Resets tomorrow',
      'history.title': 'History replay',
      'history.description':
        'How many recent turns keep their attachments. Lower values save credits.',
      'history.image': 'Image turns',
      'history.image.description': 'Older images are replaced by a short note.',
      'history.document': 'PDF turns',
      'history.document.description': 'Older PDFs are replaced by a short note.',
      'history.turns': 'turns',
      'history.help':
        '0 keeps every turn. 1 keeps the current turn. 2 keeps the current and previous turn.',
      'history.save': 'Save changes',
      'history.saved': 'Saved',
      'history.reset': 'Reset to defaults',
      'history.invalid': 'Enter a whole number between 0 and 100.',
      'history.unavailable': 'Open a Kiro session to edit these settings.',
      'placement.title': 'Quota indicator',
      'placement.description': 'Where OpenCode shows your Kiro credit usage.',
      'placement.composer': 'Above the composer',
      'placement.composer.description': 'A pill next to the todo and background work pills.',
      'placement.titlebar': 'In the titlebar',
      'placement.titlebar.description': 'A pill that stays visible on every screen.',
      'placement.bottom': 'At the bottom of the window',
      'placement.bottom.description': 'A full-width strip above the toasts.',
      'indicator.title': 'Kiro credit usage'
    },
    fr: {
      'settings.heading': 'Réglages Kiro',
      'settings.description':
        "Gère l'affichage du quota Kiro et la quantité d'historique rejouée.",
      'quota.title': 'Consommation',
      'quota.description': 'Ton abonnement Kiro et ton quota de crédits.',
      'quota.unavailable': "Aucun compte Kiro n'est connecté.",
      'quota.credits': 'crédits',
      'quota.percent': '{{pct}} % utilisés',
      'quota.creditsUsed': 'crédits utilisés',
      'quota.resetsIn': 'Réinitialisation dans {{days}} jours',
      'quota.resetsToday': "Réinitialisation aujourd'hui",
      'quota.resetsTomorrow': 'Réinitialisation demain',
      'history.title': 'Historique rejoué',
      'history.description':
        'Nombre de tours récents qui gardent leurs pièces jointes. Des valeurs basses économisent des crédits.',
      'history.image': 'Tours avec images',
      'history.image.description': 'Les images des anciens tours sont remplacées par une note.',
      'history.document': 'Tours avec PDF',
      'history.document.description': 'Les PDF des anciens tours sont remplacés par une note.',
      'history.turns': 'tours',
      'history.help':
        '0 garde tous les tours. 1 garde le tour courant. 2 garde le tour courant et le précédent.',
      'history.save': 'Enregistrer',
      'history.saved': 'Enregistré',
      'history.reset': 'Réinitialiser',
      'history.invalid': 'Entre un nombre entier entre 0 et 100.',
      'history.unavailable': 'Ouvre une session Kiro pour modifier ces réglages.',
      'placement.title': 'Indicateur de quota',
      'placement.description': 'Où OpenCode affiche ta consommation de crédits Kiro.',
      'placement.composer': 'Au-dessus du composer',
      'placement.composer.description': 'Une pastille à côté des pastilles todo et tâches de fond.',
      'placement.titlebar': 'Dans la barre de titre',
      'placement.titlebar.description': 'Une pastille visible sur tous les écrans.',
      'placement.bottom': 'En bas de la fenêtre',
      'placement.bottom.description': 'Une bande pleine largeur au-dessus des notifications.',
      'indicator.title': 'Consommation de crédits Kiro'
    }
  },
  setup(ctx) {
    const prefs = ctx.stores.prefs
    const [snapshot, setSnapshot] = createSignal<UsageSnapshot>()
    const [historyReady, setHistoryReady] = createSignal(false)
    const [imageTurns, setImageTurns] = createSignal('0')
    const [documentTurns, setDocumentTurns] = createSignal('0')
    const [savedImageTurns, setSavedImageTurns] = createSignal('0')
    const [savedDocumentTurns, setSavedDocumentTurns] = createSignal('0')
    const [configSaving, setConfigSaving] = createSignal(false)
    const [configSaved, setConfigSaved] = createSignal(false)
    const [configError, setConfigError] = createSignal('')
    const [configTarget, setConfigTarget] = createSignal<{ client: any; location: any }>()

    // The desktop app loads this bundle from its own server, which is not
    // necessarily the one running the Kiro server part: a WSL or remote server
    // runs the sessions. Read the quota from the routed session's server, and
    // keep the last figures on Home, where no session is routed.
    createKeyed(
      () => {
        const session =
          ctx.sessions.current() ?? ctx.sessions.list?.().find((entry) => entry.location)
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
            const image = String(value.historyImageTurns)
            const document = String(value.historyDocumentTurns)
            setHistoryReady(true)
            setImageTurns(image)
            setDocumentTurns(document)
            setSavedImageTurns(image)
            setSavedDocumentTurns(document)
            setConfigSaved(false)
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

    const historyValid = (): boolean =>
      parseTurns(imageTurns()) !== null && parseTurns(documentTurns()) !== null
    const historyDirty = (): boolean =>
      imageTurns() !== savedImageTurns() || documentTurns() !== savedDocumentTurns()

    const updateImageTurns = (value: string): void => {
      setImageTurns(value)
      setConfigSaved(false)
      setConfigError('')
    }

    const updateDocumentTurns = (value: string): void => {
      setDocumentTurns(value)
      setConfigSaved(false)
      setConfigError('')
    }

    const resetHistory = (): void => {
      setImageTurns('0')
      setDocumentTurns('0')
      setConfigSaved(false)
      setConfigError('')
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
        const savedImage = String(value.historyImageTurns)
        const savedDocument = String(value.historyDocumentTurns)
        setImageTurns(savedImage)
        setDocumentTurns(savedDocument)
        setSavedImageTurns(savedImage)
        setSavedDocumentTurns(savedDocument)
        setHistoryReady(true)
        setConfigSaved(true)
      } catch (e) {
        setConfigError(e instanceof Error ? e.message : String(e))
      } finally {
        setConfigSaving(false)
      }
    }

    const usagePct = (): number => Math.max(0, Math.min(100, snapshot()?.pct ?? 0))
    const resetLabel = (): string => {
      const resetAt = snapshot()?.resetAt
      if (!resetAt) return ''
      const days = Math.ceil((resetAt - Date.now()) / 86_400_000)
      if (days <= 0) return ctx.t('quota.resetsToday')
      if (days === 1) return ctx.t('quota.resetsTomorrow')
      return ctx.t('quota.resetsIn', { days })
    }

    const Section = (props: {
      icon: IconName
      title: string
      description: string
      children: JSX.Element
    }) => (
      <section style={CARD_STYLE}>
        <div style={SECTION_HEADER_STYLE}>
          <div style={ICON_TILE_STYLE}>
            <ctx.ui.Icon name={props.icon} size="small" />
          </div>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
            <h3 style={SECTION_TITLE_STYLE}>{props.title}</h3>
            <p style={MUTED_STYLE}>{props.description}</p>
          </div>
        </div>
        {props.children}
      </section>
    )

    const SettingRow = (props: {
      title: string
      description: string
      control: JSX.Element
    }) => (
      <div style={ROW_STYLE}>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '3px', 'min-width': 0 }}>
          <span style={{ 'font-size': '13px', 'font-weight': 500 }}>{props.title}</span>
          <span style={MUTED_STYLE}>{props.description}</span>
        </div>
        <div>{props.control}</div>
      </div>
    )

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
          {
            id: 'quota',
            title: ctx.t('quota.title'),
            description: ctx.t('quota.description')
          },
          ...PLACEMENTS.map((placement) => ({
            id: placement,
            title: ctx.t(`placement.${placement}`),
            description: ctx.t(`placement.${placement}.description`)
          }))
        ]
      },
      render: () => (
        <div style={PAGE_STYLE}>
          <header style={{ display: 'flex', gap: '14px', 'align-items': 'flex-start' }}>
            <div style={{ ...ICON_TILE_STYLE, width: '42px', height: '42px', 'border-radius': '11px' }}>
              <ctx.ui.Icon name="settings-gear" size="large" />
            </div>
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
              <h2 style={{ margin: 0, 'font-size': '20px', 'font-weight': 650 }}>
                {ctx.t('settings.heading')}
              </h2>
              <p style={{ ...MUTED_STYLE, 'font-size': '13px' }}>
                {ctx.t('settings.description')}
              </p>
            </div>
          </header>

          <Section
            icon={USAGE_ICON}
            title={ctx.t('quota.title')}
            description={ctx.t('quota.description')}
          >
            <Show
              when={snapshot()?.connected}
              fallback={<p style={MUTED_STYLE}>{ctx.t('quota.unavailable')}</p>}
            >
              <div style={{ display: 'flex', 'align-items': 'baseline', gap: '8px', 'flex-wrap': 'wrap' }}>
                <span style={BIG_NUMBER_STYLE}>{snapshot()!.used}</span>
                <span style={{ 'font-size': '13px', opacity: 0.7 }}>
                  {snapshot()!.limit > 0
                    ? `/ ${snapshot()!.limit} ${ctx.t('quota.credits')}`
                    : ctx.t('quota.creditsUsed')}
                </span>
                <Show when={snapshot()!.plan}>
                  <span style={BADGE_STYLE}>{snapshot()!.plan}</span>
                </Show>
              </div>
              <Show when={(snapshot()?.limit ?? 0) > 0}>
                <div style={PROGRESS_TRACK_STYLE}>
                  <div
                    style={{
                      ...PROGRESS_FILL_STYLE,
                      width: `${usagePct()}%`,
                      background: warning() ? 'var(--color-warning, #d97706)' : 'currentColor'
                    }}
                  />
                </div>
                <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '12px' }}>
                  <span style={MUTED_STYLE}>
                    {ctx.t('quota.percent', { pct: snapshot()!.pct })}
                  </span>
                  <Show when={resetLabel()}>
                    <span style={MUTED_STYLE}>{resetLabel()}</span>
                  </Show>
                </div>
              </Show>
            </Show>
          </Section>

          <Section
            icon="outline-undo"
            title={ctx.t('history.title')}
            description={ctx.t('history.description')}
          >
            <Show
              when={historyReady()}
              fallback={<p style={MUTED_STYLE}>{ctx.t('history.unavailable')}</p>}
            >
              <SettingRow
                title={ctx.t('history.image')}
                description={ctx.t('history.image.description')}
                control={
                  <div style={INPUT_WRAP_STYLE}>
                    <div style={INPUT_WIDTH_STYLE}>
                      <ctx.ui.TextInput
                        label={ctx.t('history.image')}
                        value={imageTurns()}
                        onInput={updateImageTurns}
                        onSubmit={() => void saveHistory()}
                        invalid={parseTurns(imageTurns()) === null}
                        disabled={configSaving()}
                      />
                    </div>
                    <span style={MUTED_STYLE}>{ctx.t('history.turns')}</span>
                  </div>
                }
              />
              <SettingRow
                title={ctx.t('history.document')}
                description={ctx.t('history.document.description')}
                control={
                  <div style={INPUT_WRAP_STYLE}>
                    <div style={INPUT_WIDTH_STYLE}>
                      <ctx.ui.TextInput
                        label={ctx.t('history.document')}
                        value={documentTurns()}
                        onInput={updateDocumentTurns}
                        onSubmit={() => void saveHistory()}
                        invalid={parseTurns(documentTurns()) === null}
                        disabled={configSaving()}
                      />
                    </div>
                    <span style={MUTED_STYLE}>{ctx.t('history.turns')}</span>
                  </div>
                }
              />
              <p style={MUTED_STYLE}>{ctx.t('history.help')}</p>
              <div style={SAVE_BAR_STYLE}>
                <ctx.ui.Button
                  variant="contrast"
                  icon="check"
                  onClick={() => void saveHistory()}
                  busy={configSaving()}
                  disabled={!historyDirty() || !historyValid()}
                >
                  {ctx.t('history.save')}
                </ctx.ui.Button>
                <ctx.ui.Button
                  variant="ghost"
                  icon="outline-reset"
                  onClick={resetHistory}
                  disabled={configSaving()}
                >
                  {ctx.t('history.reset')}
                </ctx.ui.Button>
                <Show when={configSaved()}>
                  <span style={SUCCESS_STYLE}>{ctx.t('history.saved')}</span>
                </Show>
                <Show when={configError()}>
                  {(error) => <span style={ERROR_STYLE}>{error()}</span>}
                </Show>
                <Show when={!historyValid()}>
                  <span style={ERROR_STYLE}>{ctx.t('history.invalid')}</span>
                </Show>
              </div>
            </Show>
          </Section>

          <Section
            icon="layout-bottom"
            title={ctx.t('placement.title')}
            description={ctx.t('placement.description')}
          >
            <div style={{ display: 'flex', 'flex-direction': 'column' }}>
              <For each={PLACEMENTS}>
                {(placement, index) => (
                  <div
                    style={{
                      padding: '10px 0',
                      'border-top':
                        index() === 0
                          ? 'none'
                          : '1px solid color-mix(in srgb, currentColor 8%, transparent)'
                    }}
                  >
                    <ctx.ui.Switch
                      label={ctx.t(`placement.${placement}`)}
                      description={ctx.t(`placement.${placement}.description`)}
                      checked={prefs.value[placement]}
                      onChange={(checked) => prefs.set({ ...prefs.value, [placement]: checked })}
                    />
                  </div>
                )}
              </For>
            </div>
          </Section>
        </div>
      )
    })
  }
})
