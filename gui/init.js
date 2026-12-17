const plugin = require('@opencode/plugin')
const ui = require('@opencode/ui')
const format = require('./format')

const PLACEMENTS = ['composer', 'titlebar', 'bottom']
const DEFAULT_PREFS = { composer: true, titlebar: false, bottom: false }
const SETTINGS_PAGE_ID = 'kiro'
const INDICATOR_ID = 'usage'
const ICON = 'kiro-usage'
const USAGE_EVENT = 'rpc.kiro.usage.updated'
const PLUGIN_EVENT = 'plugin.updated'
const LOAD_RETRIES = 5
const LOAD_RETRY_SECONDS = 2

/**
 * Kiro credit quota and history settings in OpenCode Desktop.
 *
 * The desktop app never loads the `./tui` part, so this window half reads the
 * same `kiro.usage` RPC and renders it wherever the user picks in Settings >
 * Kiro: a composer pill, a titlebar pill, or a strip at the bottom of the window.
 */
module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService('Server')
  const Sessions = ctx.GetService('Sessions')
  const Store = ctx.GetService('Store')
  const Layout = ctx.GetService('Layout')
  const I18n = ctx.GetService('I18n')

  const prefs = Store.Value('prefs', DEFAULT_PREFS)
  const changed = ctx.CreateSignal()

  let snapshot
  let target
  let history = null
  let draft = { image: 0, document: 0 }
  let saving = false
  let saved = false
  let saveError = ''

  const update = (apply) => {
    apply()
    changed.Fire()
  }

  const requestOptions = (where) => ({ server: where.server, directory: where.directory })

  const rpc = async (where, id, method, input) => {
    const res = await Server.RpcAsync(id, method, input, requestOptions(where))
    if (!res.ok) {
      const message = (res.json && res.json.message) || res.error || res.text
      throw new Error(message || `${id}.${method} failed (${res.status})`)
    }
    const body = res.json
    return body && typeof body === 'object' && 'output' in body ? body.output : body
  }

  const applyConfig = (value) => {
    history = { image: value.historyImageTurns, document: value.historyDocumentTurns }
    draft = { ...history }
  }

  // The server registers the Kiro RPCs a moment after it starts loading the
  // plugin, so a read during a reload fails. Retry a few times before showing
  // the plugin as unavailable.
  const load = async (where, attempt = 0) => {
    const [usage, config] = await Promise.allSettled([
      rpc(where, 'kiro.usage', 'get', {}),
      rpc(where, 'kiro.config', 'get', {})
    ])
    if (target !== where) return
    update(() => {
      // Without the Kiro server part the RPC fails: hide the indicator.
      snapshot = usage.status === 'fulfilled' ? usage.value : undefined
      if (config.status === 'fulfilled') applyConfig(config.value)
      else history = null
      saved = false
      saveError = ''
    })
    const failed = usage.status === 'rejected' || config.status === 'rejected'
    if (failed && attempt < LOAD_RETRIES) {
      task.delay(LOAD_RETRY_SECONDS, () => load(where, attempt + 1))
    }
  }

  // The desktop app may show sessions from several servers, such as a WSL
  // server on Windows, and only the one running the Kiro server part answers.
  // Read the quota from the routed session's server; on Home, where no session
  // is routed, keep the figures of the last one.
  const retarget = () => {
    const session = Sessions.Routed() || Sessions.List({ server: '*' })[0]
    if (!session) return
    const next = { server: session.serverId, directory: session.directory }
    if (target && target.server === next.server && target.directory === next.directory) return
    target = next
    task.spawn(() => load(next))
  }

  prefs.Changed.Connect(() => changed.Fire())
  Sessions.RoutedChanged.Connect(retarget)
  Server.OnEvent(PLUGIN_EVENT, { server: '*' }).Connect((event) => {
    const where = target
    if (where && event.serverId === where.server) task.spawn(() => load(where))
  })
  Server.OnEvent(USAGE_EVENT, { server: '*' }).Connect((event) => {
    if (!target || event.serverId !== target.server) return
    const data = event.data && event.data.data ? event.data.data : event.data
    if (data && typeof data.used === 'number') update(() => (snapshot = data))
  })
  retarget()

  const saveHistory = async () => {
    const where = target
    if (!where) {
      update(() => (saveError = I18n.T('history.unavailable')))
      return
    }
    update(() => {
      saving = true
      saveError = ''
    })
    try {
      const value = await rpc(where, 'kiro.config', 'set', {
        historyImageTurns: draft.image,
        historyDocumentTurns: draft.document
      })
      update(() => {
        applyConfig(value)
        saved = true
      })
    } catch (e) {
      update(() => (saveError = e instanceof Error ? e.message : String(e)))
    } finally {
      update(() => (saving = false))
    }
  }

  const editDraft = (key, value) =>
    update(() => {
      draft = { ...draft, [key]: value }
      saved = false
      saveError = ''
    })

  const label = () => format.formatUsageLabel(snapshot)
  const warning = () => format.isUsageWarning(snapshot)
  const shown = (placement) => !!prefs.Get()[placement] && label() !== ''
  const openSettings = () => Layout.OpenSettings(SETTINGS_PAGE_ID)

  ctx.AddComposerPill({
    id: INDICATOR_ID,
    show: () =>
      shown('composer')
        ? {
            label: label(),
            icon: ICON,
            tone: warning() ? 'warning' : undefined,
            title: I18n.T('indicator.title')
          }
        : undefined,
    run: openSettings
  })

  ctx.AddTitlebarItem({
    id: INDICATOR_ID,
    show: () =>
      shown('titlebar')
        ? { label: label(), icon: ICON, title: I18n.T('indicator.title') }
        : undefined,
    run: openSettings
  })

  ctx.AddSlot({
    id: INDICATOR_ID,
    at: 'window.bottom',
    render: (view) =>
      view.Memo('bottom', `${changed.Version()}:${prefs.Version()}`, () =>
        shown('bottom')
          ? ui.row({ px: 8, py: 2 }, [
              ui.pill({
                text: label(),
                icon: ICON,
                tone: warning() ? 'warning' : undefined,
                help: I18n.T('indicator.title'),
                onPress: view.Handler(openSettings)
              })
            ])
          : null
      )
  })

  const turnLabel = (value) => {
    if (value === 0) return I18n.T('history.turnsAll')
    if (value === 1) return I18n.T('history.turnsOne')
    return I18n.T('history.turnsMany', { count: value })
  }

  const turnSelect = (view, key) =>
    ui.select({
      label: I18n.T(`history.${key}`),
      value: String(draft[key]),
      options: format
        .turnOptions(draft[key])
        .map((value) => ({ value: String(value), label: turnLabel(value) })),
      disabled: saving,
      onChange: view.Handler((event) => editDraft(key, Number(event.value)))
    })

  const quotaRows = () => {
    if (!snapshot || !snapshot.connected) {
      return [ui.text(I18n.T('quota.unavailable'), { size: 12, color: 'text-weak' })]
    }
    const limited = snapshot.limit > 0
    const pct = Math.max(0, Math.min(100, snapshot.pct))
    const days = format.resetDays(snapshot)
    const reset =
      days === null
        ? ''
        : days <= 0
          ? I18n.T('quota.resetsToday')
          : days === 1
            ? I18n.T('quota.resetsTomorrow')
            : I18n.T('quota.resetsIn', { days })

    return [
      ui.row({ gap: 8, align: 'center', wrap: true }, [
        ui.metric({
          value: snapshot.used,
          text: limited
            ? I18n.T('quota.credits', { used: snapshot.used, limit: snapshot.limit })
            : I18n.T('quota.creditsUsed', { used: snapshot.used }),
          size: 20,
          weight: 'semibold'
        }),
        snapshot.plan ? ui.badge({ text: snapshot.plan }) : null
      ]),
      limited
        ? ui.row({ w: 'full', h: 6, radius: 3, fill: 'surface-3', clip: true }, [
            ui.box({
              w: `${pct}%`,
              h: 'full',
              fill: warning() ? 'status-warning' : 'surface-inverse'
            })
          ])
        : null,
      limited
        ? ui.row({ justify: 'between', gap: 12 }, [
            ui.text(I18n.T('quota.percent', { pct: snapshot.pct }), {
              size: 12,
              color: 'text-weak'
            }),
            reset ? ui.text(reset, { size: 12, color: 'text-weak' }) : null
          ])
        : null
    ]
  }

  const historyRows = (view) => {
    if (!history) {
      return [ui.text(I18n.T('history.unavailable'), { size: 12, color: 'text-weak' })]
    }
    const dirty = draft.image !== history.image || draft.document !== history.document
    return [
      ui.settingsList({}, [
        ui.settingsRow(
          {
            id: 'history-image-turns',
            title: I18n.T('history.image'),
            description: I18n.T('history.image.description')
          },
          turnSelect(view, 'image')
        ),
        ui.settingsRow(
          {
            id: 'history-document-turns',
            title: I18n.T('history.document'),
            description: I18n.T('history.document.description')
          },
          turnSelect(view, 'document')
        )
      ]),
      ui.row({ gap: 10, align: 'center', wrap: true }, [
        ui.button({
          text: I18n.T('history.save'),
          variant: 'contrast',
          loading: saving,
          disabled: !dirty,
          onPress: view.Handler(saveHistory)
        }),
        ui.button({
          text: I18n.T('history.reset'),
          variant: 'ghost',
          disabled: saving,
          onPress: view.Handler(() => {
            editDraft('image', 0)
            editDraft('document', 0)
          })
        }),
        saved ? ui.text(I18n.T('history.saved'), { size: 12, color: 'status-success' }) : null,
        saveError ? ui.text(saveError, { size: 12, color: 'status-danger' }) : null
      ])
    ]
  }

  const section = (title, description, children) =>
    ui.col({ gap: 10 }, [
      ui.col({ gap: 2 }, [
        ui.text(title, { size: 14, weight: 'semibold', color: 'text-strong' }),
        ui.text(description, { size: 12, color: 'text-weak' })
      ]),
      ...children
    ])

  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID,
    title: 'Kiro',
    description: I18n.T('settings.description'),
    icon: ICON,
    entries: [
      {
        id: 'history-image-turns',
        title: I18n.T('history.image'),
        description: I18n.T('history.image.description')
      },
      {
        id: 'history-document-turns',
        title: I18n.T('history.document'),
        description: I18n.T('history.document.description')
      },
      ...PLACEMENTS.map((placement) => ({
        id: `placement-${placement}`,
        title: I18n.T(`placement.${placement}`),
        description: I18n.T(`placement.${placement}.description`)
      }))
    ],
    render: (view) =>
      view.Memo(
        'page',
        `${changed.Version()}:${prefs.Version()}:${I18n.Locale().id}:${view.dark}`,
        () =>
          ui.col({ w: 'full', maxW: 760, gap: 24 }, [
            section(I18n.T('quota.title'), I18n.T('quota.description'), quotaRows()),
            section(I18n.T('history.title'), I18n.T('history.description'), historyRows(view)),
            ui.settingsList({ title: I18n.T('placement.title') }, [
              ...PLACEMENTS.map((placement) =>
                ui.settingsRow(
                  {
                    id: `placement-${placement}`,
                    title: I18n.T(`placement.${placement}`),
                    description: I18n.T(`placement.${placement}.description`)
                  },
                  ui.switch({
                    label: I18n.T(`placement.${placement}`),
                    checked: !!prefs.Get()[placement],
                    onChange: view.Handler((event) => {
                      prefs.Set({ ...prefs.Get(), [placement]: !!event.checked })
                    })
                  })
                )
              )
            ])
          ])
      )
  })
})
