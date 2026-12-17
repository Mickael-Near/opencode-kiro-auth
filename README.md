# OpenCode Kiro Auth Plugin

OpenCode 2 plugin for AWS Kiro (CodeWhisperer). It signs OpenCode in with your Kiro
account and exposes every model that account can use: Claude Opus, Sonnet and Haiku,
OpenAI's GPT-5.6 tiers, Grok, and open-weight models (DeepSeek, GLM, MiniMax, Qwen).

The plugin targets one Kiro account at a time, usually the one `kiro-cli` is signed in
to. It started as a fork of
[tickernelz/opencode-kiro-auth](https://github.com/tickernelz/opencode-kiro-auth), a
multi-account rotation plugin, and is now maintained on its own. It is not published to
npm: install it from source.

## Features

- **Multiple Auth Methods**: Supports AWS Builder ID (IDC), IAM Identity Center (custom
  Start URL), and Kiro Desktop (CLI-based) authentication.
- **Auto-Sync Kiro CLI**: Imports the session from your local `kiro-cli` SQLite
  database, and forgets it again when you sign out of `kiro-cli`.
- **Live Model Discovery**: Reads the model list from your Kiro account at startup, so
  a model Kiro ships appears after a restart without a plugin update.
- **Gradual Context Truncation**: Intelligently prevents error 400 by reducing context
  size dynamically during retries.
- **Single Kiro Account**: The plugin manages one account at a time; signing in again
  replaces it. There is no pool, rotation, or selection strategy.
- **Local Storage**: Keeps the account, its tokens and its credit usage in a local
  SQLite database.
- **Native Thinking Mode**: Streams Kiro's native reasoning to OpenCode's thinking
  block, with the reasoning field declared on every thinking model, so it renders
  without any model configuration.
- **Kiro Effort Mapping**: Maps OpenCode thinking budgets to Kiro's native effort
  levels automatically, across the full `low`–`max` ladder.
- **Automatic Prompt Caching**: Kiro caches repeated prompt prefixes on its own, so
  later turns read the history instead of paying for it again. No configuration is
  needed; the plugin already sends the full conversation each turn.
- **Image History Control**: `history_image_turns` decides how many recent user turns
  keep their images in replayed history, cutting input tokens on long visual sessions.
- **PDF Documents**: Forwards PDF attachments to Kiro's native document input on the
  Claude, GPT and Auto models, instead of dropping them. `history_document_turns`
  controls how many recent turns keep their PDFs in replay.
- **Bounded Concurrency**: Parallel subagents are no longer forced through one global
  queue; `max_concurrent_requests` sets how many Kiro requests may be in flight.
- **Stream Watchdog**: Aborts a Kiro stream that goes silent and reports a clear
  error instead of leaving OpenCode waiting, and detects empty responses and
  truncated tool calls.
- **Credit Quota Indicator**: A CLI plugin shows your Kiro credit usage and reset
  date under the prompt and on the home screen; a GUI plugin shows the plan, credits
  and reset date in OpenCode Desktop. Both refresh as requests land.
- **Automated Recovery**: Exponential backoff for rate limits and automated token
  refresh.

## Installation

Requirements: OpenCode 2.2 or later, [Bun](https://bun.sh) and git.

1. Clone and build the plugin. The build writes `dist/`, which OpenCode loads; git
   ignores it, so a fresh clone has nothing to load until you build.

   ```bash
   git clone https://github.com/Mickael-Near/opencode-kiro-auth.git
   cd opencode-kiro-auth
   bun install
   bun run build
   ```

2. Add the clone's **absolute** path to the global `~/.config/opencode/opencode.json`
   (`%USERPROFILE%\.config\opencode\opencode.jsonc` on Windows). The global file is the
   one OpenCode Desktop reads GUI plugins from.

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/home/you/path/to/opencode-kiro-auth"]
   }
   ```

3. Sign in to Kiro, preferably with `kiro-cli login` (see [Setup](#setup)).

OpenCode picks the config change up on its own; run `/reload` if the `kiro` provider
does not appear.

`opencode plugin add github:Mickael-Near/opencode-kiro-auth` does not work: it installs
the repository without running the build, so the `dist/` entrypoints are missing.

### Updating

```bash
cd /path/to/opencode-kiro-auth
git pull
bun install
bun run build
```

Then run `/reload` in OpenCode. Nothing updates on its own: a local plugin only changes
when you rebuild it.

### Models

On startup the plugin asks Kiro which models your
account can use, then registers the `kiro` provider with all of them, one entry per
model. Run `/models` to pick one.

Because the list comes from the account, it reflects your plan and region: a Pro
account sees models a free Builder ID account does not. Anything Kiro adds to your
plan shows up after an OpenCode restart, with no plugin update and nothing to
configure. Display names carry Kiro's own credit multiplier, and context limits and
input modalities are whatever Kiro declares for the model.

PDF attachments are forwarded to Kiro's native document input on the Claude, GPT and
Auto models, which are the families that accept them. Text-like files (Markdown, CSV,
TXT, HTML) already travel as text. Word and Excel files are rejected by OpenCode's
OpenAI-compatible adapter before the plugin sees them, so convert those to PDF or text
first.

If the lookup cannot be made or fails — no account yet, offline, expired
subscription — the plugin falls back to a bundled snapshot of the model list and
records the reason in `~/.config/opencode/kiro-logs/plugin.log`. The snapshot is a
floor rather than the source of truth, so it goes stale between releases.

Model IDs drop the dots OpenCode does not allow: Kiro's `claude-opus-5.5` is
advertised as `claude-opus-5-5`. Kiro folded its 1M variants into the base models,
and the retired `-1m` and `-thinking` IDs still resolve, so existing configs and
sessions keep working.

Defining `providers.kiro.models` yourself replaces the discovered list entirely, and
with it the automatic updates. Only do that to rename or restrict models, and see
the reasoning flags below for any model that thinks.

### Thinking Effort Configuration

Thinking is a variant of the model, not a separate entry. Cycle a model's variants
to choose how it reasons:

| Variant         | Sent to Kiro                                               |
| --------------- | ---------------------------------------------------------- |
| none selected   | nothing: Kiro applies the model's own default              |
| `off`           | `thinking.type: disabled`                                  |
| `low` ... `max` | `thinking.type: adaptive` with that `output_config.effort` |

With no variant selected the plugin sends nothing, because Kiro's default differs
by model: the Opus family reasons out of the box, while Sonnet and the 4.5
generation answer directly. Overriding that silently would change behaviour you did
not ask for.

Which variants a model offers comes from its schema in Kiro's model list rather
than a fixed list in the plugin. The effort ladder is exactly the
`output_config.effort` enum Kiro declares for the model, and `off` only appears
when its `thinking.type` enum includes `disabled`. Opus 5.5 always reasons, so it
has no `off` variant.

Effort variants send `thinking.type: adaptive` alongside the effort because effort
alone does not make Sonnet stream its reasoning: without it, Sonnet writes its
reasoning into the answer text instead of the thinking block.

Every thinking-capable model declares the compatibility override OpenCode needs in
order to render reasoning:

```json
{
  "compatibility": { "reasoningField": "reasoning_content" }
}
```

`compatibility.reasoningField` tells OpenCode that reasoning arrives in the
non-standard `reasoning_content` delta this plugin emits. If it is missing,
OpenCode silently drops every reasoning chunk and no thinking block appears.

If you override `providers.kiro.models` in your own config, you replace the
plugin's registry wholesale — copy `compatibility.reasoningField`, the
`capabilities` block and the variants onto any thinking model you define, or
reasoning will stop rendering.

Reasoning itself comes from the API: Kiro streams `reasoningContentEvent` on
thinking models, and the plugin forwards each one as a `reasoning_content` delta.
Nothing needs to be enabled for that. Models that instead inline reasoning as
`<thinking>` tags in their answer are still handled, via a fallback scraper.

Variants set `settings.thinkingConfig.thinkingBudget`, which the plugin maps to
Kiro's native fields. A budget of `0` is the `off` variant. Other bands are scaled
to Kiro's real thinking ceiling (1024-128000 on the deepest models), so every
effort level including `xhigh` is reachable from a budget alone:

| OpenCode budget | Kiro effort       |
| --------------- | ----------------- |
| `0`             | thinking disabled |
| `<= 16384`      | `low`             |
| `<= 32768`      | `medium`          |
| `<= 65536`      | `high`            |
| `<= 98304`      | `xhigh`           |
| `> 98304`       | `max`             |

Not every model accepts every level: `xhigh` in particular is limited to the deepest
models, and which those are changes as Kiro ships models. A budget landing in a band
the model rejects is clamped to the deepest level it does accept.

Setting `effort` in `kiro.json` pins that level on every request to a thinking
model, including ones with no variant selected. An explicit `off` still wins.

Kiro's GPT-5.6 tiers are advertised like any other model, but they configure
reasoning through `reasoning.effort` / `reasoning.mode` instead of
`output_config.effort`, so they get no thinking variants.

Use `~/.config/opencode/kiro.json` for plugin-wide behavior such as auth sync,
retry limits, and `auto_effort_mapping`. A top-level `effort`
setting is a global override for all supported models, not a per-model setting.

## Prompt caching

Kiro caches prompt prefixes automatically. It is keyed by content, not by the Kiro
`conversationId`, and the explicit `cachePoint` markers in Kiro's request schema are
not needed. A live probe against `kiro-cli` 2.20.1 confirmed this: a second request
with the same prefix cost about 55% of the first both with and without `cachePoint`,
and even when the conversation ID changed. Changing the prefix under the same
conversation ID removed the discount.

The plugin therefore needs no cache switch. It replays the whole conversation on every
turn, which is exactly what Kiro's implicit cache matches against. Models Kiro lists
with `supportsPromptCaching: false` — DeepSeek, GLM, MiniMax and Qwen in the live
catalog — simply never hit that cache.

Kiro's stream did not report cache token counts in the live probe: `metadataEvent` was
empty, and only `contextUsagePercentage` and credit metering carried numbers. OpenCode
therefore cannot show a cache read/write token split from this API; the saving appears
in the credits Kiro debits. If a response does carry `tokenUsage` with cache fields,
the plugin forwards them in the OpenAI-compatible usage.

## Credit quota indicator

The package ships a second entrypoint, a CLI plugin that OpenCode loads into the
terminal alongside the server plugin. It adds one line to the footer, under the
prompt and on the home screen:

```
Kiro 1691.37/2000 (85%)
```

The figures are the credits used and the monthly allowance of your Kiro account, turning
amber from 90% of the allowance. The server plugin publishes them over RPC and pushes
an update whenever a request refreshes the quota, so the indicator also works when the
terminal talks to a remote OpenCode server. Nothing to configure: listing the plugin
directory in `plugins` loads both halves.

This is deliberately not OpenCode's own `$ spent` figure. That one multiplies token
counts by a per-million price, and Kiro does not bill that way — it debits credits from
a monthly allowance, at a rate that depends on the model (Opus costs 2.2x a base
request). Any dollar amount here would be an invented Anthropic list price rather than
your Kiro consumption, so the plugin reports the credits instead.

### OpenCode Desktop

OpenCode Desktop never loads the CLI plugin, so the plugin ships a GUI part for it
that reads the same RPC. It loads automatically when the plugin is in the global
`opencode.json` `plugins` list. It requires OpenCode 2.6 or later (GUI contract 1.21),
whose GUI plugin API is still marked experimental. The GUI part lives in `gui/` as
plain CommonJS with a `plugin.toml` manifest, so it needs no build step.

On first launch the app asks to enable the plugin and lists the one capability it
requests, `server-write`, which `Server.RpcAsync` needs to call the Kiro RPCs. It asks
again whenever a file in `gui/` changes.

Settings > Kiro toggles three placements independently, and clicking any of them opens
that page:

- A pill above the composer, next to the todo and background work pills (on by
  default).
- A pill in the titlebar, visible on every screen.
- A strip at the bottom of the window, above the toasts.

The composer pill and the bottom strip turn to the warning color from 90% of the
allowance, like the terminal footer.
The figures come from the server of the session on screen, and stay put on Home.

The desktop app reads GUI plugins only from its own background server. When sessions
run on another server, such as a WSL distro on Windows, that server loads the Kiro
plugin but the app never asks it for the GUI. List the GUI on its own in the app's
`opencode.json` too (`%USERPROFILE%\.config\opencode\opencode.jsonc` on Windows),
pointing at the `gui` directory of the clone:

```jsonc
{
  "plugins": [{ "package": "D:\\path\\to\\opencode-kiro-auth\\gui" }]
}
```

That directory holds only the GUI part, with its `plugin.toml` at the root, so the app's
own server runs no Kiro code and keeps no second account database.

## Setup

1. **Authentication via Kiro CLI (Recommended)**:
   - Perform login directly in your terminal using `kiro-cli login`.
   - On startup the plugin syncs your active session from the Kiro CLI database,
     so there is nothing to paste into OpenCode.
   - For AWS IAM Identity Center (SSO/IDC), the plugin imports both the token and device
     registration (OIDC client credentials) from the `kiro-cli` database.
   - Signing out of `kiro-cli` (or switching from AWS Builder ID to Identity Center)
     removes the account it imported at the next sync, so the plugin never keeps
     serving a session you closed. Accounts added through `/connect` are left alone.
2. **Interactive login**:
   - Run `/connect` and choose **Kiro**.
   - Pick a login method:
     - **AWS Builder ID / IAM Identity Center** — leave the Start URL blank to sign in
       with **AWS Builder ID**, or enter your company's Start URL (e.g.
       `https://your-company.awsapps.com/start`) to use **IAM Identity Center (SSO)**.
     - **IAM Identity Center with Profile ARN** — the same fields plus a profile ARN.
   - Leaving a form field blank keeps the value already set in
     `~/.config/opencode/kiro.json`.
   - A browser window opens directly to AWS' verification URL (no local auth
     server). If it doesn't, copy/paste the URL and enter the code printed by OpenCode.
   - For **IAM Identity Center**, you may also need a **profile ARN** (`profileArn`).
     - If `kiro-cli` is installed and you've selected a profile once
       (`kiro-cli profile`), the plugin auto-detects it.
     - Otherwise, set `idc_profile_arn` in `~/.config/opencode/kiro.json`.
   - You can also pre-configure defaults in `~/.config/opencode/kiro.json` via
     `idc_start_url` and `idc_region`.
3. Configuration will be automatically managed at `~/.config/opencode/kiro.db`.

## Development

The installed clone is also the development copy. The server part loads from `dist/`, so
run `bun run build` after a change and `/reload` OpenCode. The TUI part
(`src/tui.tsx`) loads from source.

```bash
bun test            # unit tests
bun run typecheck   # tsc --noEmit, and gui/ against the Desktop plugin types
bun run build       # dist/ for the server part (gui/ loads from source)
```

The pre-commit hook runs Prettier through `bunx lint-staged`, so Bun must be on the
`PATH` of the shell that runs `git commit`.

## Troubleshooting

### Error: Status: 403 (AccessDeniedException / User is not authorized)

If you're using **IAM Identity Center** (a custom Start URL), the Q Developer /
CodeWhisperer APIs typically require a **profile ARN**.

This plugin reads the active profile ARN from your local `kiro-cli` database
(`state.key = api.codewhisperer.profile`) and sends it as `profileArn`.

Fix:

1. Run `kiro-cli profile` and select a profile (e.g. `QDevProfile-us-east-1`).
2. Retry the request (or restart OpenCode so it re-syncs).

### Error: No account

This happens when the plugin has no record in `~/.config/opencode/kiro.db`.

1. Ensure `kiro-cli login` succeeds.
2. Ensure `auto_sync_kiro_cli` is `true` in `~/.config/opencode/kiro.json`.
3. Retry the request; the plugin will attempt a Kiro CLI sync when the database is
   empty.

Note for IDC/SSO (OIDC): the plugin may temporarily create an account with a placeholder
email if it cannot fetch the real email during sync (e.g. offline).
It will replace it with the real email once usage/email lookup succeeds.

### Models missing from `/models`

The model list comes from the account the plugin would use next. If it shows fewer
models than your Kiro plan includes, a free AWS Builder ID account is probably still in
`~/.config/opencode/kiro.db` next to your Identity Center account. Sign out of the
account you no longer use with `kiro-cli logout`, then `/reload`: the next sync removes
it. Check `~/.config/opencode/kiro-logs/plugin.log` for
`Models: loaded N model(s) from Kiro`.

## Configuration

Edit `~/.config/opencode/kiro.json`:

```json
{
  "auto_sync_kiro_cli": true,
  "default_region": "us-east-1",
  "idc_start_url": "https://your-company.awsapps.com/start",
  "idc_region": "us-east-1",
  "rate_limit_retry_delay_ms": 5000,
  "rate_limit_max_retries": 3,
  "max_request_iterations": 20,
  "request_timeout_ms": 120000,
  "stream_idle_timeout_ms": 120000,
  "token_expiry_buffer_ms": 120000,
  "usage_sync_max_retries": 3,
  "usage_tracking_enabled": true,
  "auto_effort_mapping": true,
  "enable_log_api_request": false,
  "history_image_turns": 0,
  "history_document_turns": 0,
  "max_concurrent_requests": 2
}
```

### Configuration Options

- `auto_sync_kiro_cli`: Automatically sync the active session from Kiro CLI
  (default: `true`). A new login replaces the stored account.
- `default_region`: AWS region (`us-east-1`, `us-west-2`).
- `idc_start_url`: Default IAM Identity Center Start URL (e.g.
  `https://your-company.awsapps.com/start`). Leave unset/blank to default to AWS Builder
  ID.
- `idc_region`: IAM Identity Center (SSO OIDC) region (`sso_region`). Defaults to
  `us-east-1`.
- `rate_limit_retry_delay_ms`: Delay between rate limit retries (1000-60000ms).
- `rate_limit_max_retries`: Maximum retry attempts for rate limits (0-10).
- `max_request_iterations`: Maximum loop iterations to prevent hangs (10-1000).
- `request_timeout_ms`: Request timeout in milliseconds (60000-600000ms).
- `stream_idle_timeout_ms`: Abort a Kiro stream that goes this long without an
  event (10000-600000ms, default: `120000`). A cut upstream connection otherwise
  leaves OpenCode waiting indefinitely.
- `token_expiry_buffer_ms`: Token refresh buffer time (30000-300000ms).
- `usage_sync_max_retries`: Retry attempts for usage sync (0-5).
- `auth_server_port_start`: Legacy/ignored (no local auth server).
- `auth_server_port_range`: Legacy/ignored (no local auth server).
- `usage_tracking_enabled`: Enable usage tracking and the startup usage summary.
- `auto_effort_mapping`: Automatically map OpenCode thinking budgets to Kiro effort
  levels for supported models (default: `true`).
- `enable_log_api_request`: Enable detailed API request logging. Request logs
  include the resolved `additionalModelRequestFields`, so this is how you confirm
  which effort level actually went out on the wire.
- `history_image_turns`: Number of recent user turns whose images stay in replayed
  history (`0` keeps all, `1` keeps only the current turn, `2` the current and
  previous turn, and so on). Older images become a text note. Keeping fewer images
  lowers input tokens; the default preserves the previous behaviour.
- `history_document_turns`: Number of recent user turns whose PDFs stay in replayed
  history (`0` keeps all, `1` keeps only the current turn, and so on). Older PDFs
  become a text note. PDFs are large, so `1` is the cheapest setting for long
  document sessions.
- Both history windows can also be edited in OpenCode Desktop under
  **Settings → Kiro**, without editing the JSON file.
- `max_concurrent_requests`: Maximum Kiro requests in flight at once
  (1-10, default: `2`). Set `1` for strict serialization, or raise it when several
  subagents run in parallel.

## Storage

**Linux/macOS:**

- SQLite Database: `~/.config/opencode/kiro.db`
- Plugin Config: `~/.config/opencode/kiro.json`

**Windows:**

- SQLite Database: `%APPDATA%\opencode\kiro.db`
- Plugin Config: `%APPDATA%\opencode\kiro.json`

## Acknowledgements

This project started from
[tickernelz/opencode-kiro-auth](https://github.com/tickernelz/opencode-kiro-auth), by
tickernelz, released under the MIT license.

Special thanks to [AIClient-2-API](https://github.com/justlovemaki/AIClient-2-API) for
providing the foundational Kiro authentication logic and request patterns.

## Disclaimer

This plugin is provided strictly for learning and educational purposes.
It is an independent implementation and is not affiliated with, endorsed by, or
supported by Amazon Web Services (AWS) or Anthropic.
Use of this plugin is at your own risk.
