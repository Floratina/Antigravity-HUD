<p align="center">
  <img src="readme-assets/logo.png" alt="Antigravity HUD Logo" width="96" />
</p>

<h1 align="center">Antigravity HUD</h1>

<p align="center">
  A lightweight multi-language localization, live session telemetry, and quota planning plugin for Google Antigravity Desktop, powered by a native Rust Plugin Sidecar.
</p>

<p align="center">
  <strong>English</strong> | <a href="README-ZH-Hans.md">简体中文</a>
</p>

---

**Antigravity HUD** is derived from and refactored based on [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme) (MIT License; upstream also drew early inspiration from [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)).

Unlike the original theme-patching project, Antigravity HUD removes the Codex skin override and the OS-level background daemon. Instead, it preserves Antigravity's native Light/Dark appearance and runs as a standard Antigravity plugin backed by a native Rust Sidecar.

---

## Key Improvements & Features

Compared with `antigravity-codex-theme`, this project introduces a new backend architecture and a comprehensive set of telemetry, quota, localization, and typography capabilities:

<p align="center">
  <img src="readme-assets/consolidate/main-hud-EN.jpg" alt="Antigravity HUD Main Popover (Light & Dark)" width="760" />
</p>

### 1. Live Session Telemetry (`metrics`)

- **Compact Status Summary**: Displays latest generation speed (`t/s`), context window utilization (`%`), and cache hit rate (`%`) right inside the input toolbar (or optionally in the top-right header of the main chat and Side Question panes).
- **4-State Morphing Status Indicator**: Stays quiet when idle without placeholder dots or text. During active work, a shared-topology SVG indicator transitions smoothly across states: generating, waiting for response, executing tools, compacting context, retrying, or error.
- **Two-Level Inspector Popover**:
  - Hover to preview or click to pin the summary panel, then expand for full call and session metrics.
  - **Current Context Breakdown**: Color-coded progress bar and itemized counts across 10 categories (`Tool Results`, `Assistant`, `System Prompt`, `System Tools`, `User Rules`, `Checkpoint`, `Skills`, `Subagents`, `User Input`, and `MCP Tools`).
  - **Latency & Output Breakdown**: Splits response latency into `TTFT` and `Stream` duration, and splits turn output into `Think` and `Reply / Tools` tokens across steps.
  - **Session Totals**: Tracks turns, model calls, context compactions, cumulative new vs. cached input, and cumulative output.
  - **Quick Preferences Drawer**: Built-in footer drawer inside the popover to switch UI language, bar position, cache hit mode (`Session` vs. `Step`), or toggle the telemetry bar on the fly.
- **Per-Message Footer & Hover Card**: Appends model name, input/output tokens, cache hit rate, and speed beneath each assistant reply (in both the main conversation and Side Question pane), with a hover card showing step count, context percentage, and token breakdown.
- **Optional SSH Remote Telemetry**: When `modules.sshRemote` is enabled and `sshHosts` is configured, reads sanitized numeric session metadata from remote hosts without copying `.db` files locally.

<p align="center">
  <img src="readme-assets/consolidate/message-end-hud-EN.jpg" alt="Per-Message Telemetry Footer and Hover Card" width="620" />
</p>

### 2. Model Quota Monitoring & Planning (`quota`)

- **Dynamic Pool Discovery**: Reads official quota summaries from the local Language Server (`GetUserStatus` / `RetrieveUserQuotaSummary`) and adapts dynamically to active subscription tiers (e.g., `Google AI Ultra · 5x`) and model pools (`Gemini Models`, `Claude & GPT Models`, or custom pools), showing remaining percentages and reset countdowns for weekly, 5-hour, and other cycle windows.
- **Weekly Daily Budget Reference Line (Quota Planning)**: Displays daily reference ticks and today's target marker directly on the weekly limit progress bar. Supports both **Even** (7-day equal split) and **Custom** (Monday–Sunday daily weights) allocation modes in plugin settings, with hover tooltips comparing suggested cumulative usage against actual usage.
- **Account Usage Attribution (`trackAccountUsage`)**: Designed for shared or family-group quota pools. Incrementally compares local SQLite conversation activity against official pool usage deltas to estimate local-account consumption versus external/group usage and pre-tracking baseline.

### 3. Multi-Language Localization (`i18n`)

<p align="center">
  <img src="readme-assets/consolidate/main-hud-multilang.jpg" alt="Antigravity HUD Multi-Language Showcase" width="760" />
</p>

- **95%+ Estimated UI Coverage**: Ships with **2,900+ host UI entries** per language plus **255 HUD-specific strings**, covering settings, menus, sidebars, permission dialogs, subagent panels, and the Side Question pane.
- **Four Languages Supported**: Native **English (`en`)**, **Simplified Chinese (`zh-CN`)**, **Traditional Chinese (Hong Kong) (`zh-HK`)**, and **Japanese (`ja`)**. Both Antigravity's interface and all HUD panels switch in sync.
- **Non-Destructive Replacement**: Uses `WeakMap`-based in-place replacement on text nodes and attributes (`title`, `placeholder`, `aria-label`) without cloning DOM nodes or disrupting React event listeners. Switching back to English or disabling the plugin restores the original UI cleanly.
- **Custom Overrides**: Supports user-defined additions and overrides via `user/i18n.override.json`.

### 4. Independent Typography Controls (`typography`)

- Toggleable font-size customization in the plugin settings card (turning it off immediately restores Antigravity's defaults):
  - **Reply Font Size**: Adjustable from `12px` to `20px` (default `15px`, `0.5px` steps), scaling assistant reply text and headings proportionally.
  - **UI Font Size**: Adjustable from `12px` to `18px` (default `14px`, `0.5px` steps), scaling sidebar, menu, and conversation control typography.

---

## Native Visual Design

Antigravity HUD is designed to sit quietly inside the desktop client rather than looking like a separate overlay:

- **Native Theme Alignment**: Reads Antigravity's own CSS variables (`--background`, `--foreground`, `--secondary-foreground`, `--muted-foreground`, `--glass`, `--glass-border`, `--border`, `--primary`) so popovers and settings cards match both Light and Dark modes automatically.
- **Restrained Hierarchy**: Avoids nested card borders, dashed dividers, and unnecessary pill chrome, relying on clear typographic scale, spacing, and hairline separators. Status notices use soft borderless semantic tints.
- **Continuous Micro-Animations**: Uses CSS Grid `0fr ↔ 1fr` layout transitions for smooth expansion/collapse, digit-by-digit odometer roll animations that only animate changed digits, smooth segmented bar transitions, and shared-topology SVG morphing between active states.
- **Clean Typography**: Pairs `"Google Sans Flex"` / `"Google Sans"` for Latin text and numerals with native system UI fonts for CJK scripts, with `font-synthesis-weight: none` to prevent artificial faux-bolding.

---

## Performance & Lightweight Architecture

- **Native Rust Sidecar**: Written in Rust with statically bundled SQLite (`rusqlite`), `tungstenite` WebSocket, zero external HTTP/TLS crates, and zero runtime dependency on Node.js. Release binary size is ~`2.6 MB` (~`1.2 MB` packaged ZIP).
- **Low Memory Footprint**: Active runtime memory is approximately **13 MB private memory** (~20 MB working set) while connected to Antigravity and polling telemetry.
- **Host-Managed Lifecycle**: Registered via `sidecar.json` inside the plugin directory. Antigravity spawns `agy-hud-sidecar` automatically on startup and terminates it immediately when Antigravity exits or the plugin is disabled—no Windows Scheduled Tasks, no persistent background services, no tray icon, and no popup console windows (`windows_subsystem = "windows"` + `CREATE_NO_WINDOW`).
- **Throttled Read-Only Access**: Uses `1s` sync intervals with file `mtime`/`size` signature caching, skipping unchanged conversation databases and opening `.db` files strictly with `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX`.
- **Clean Watchdog Teardown**: Sends a `1s` heartbeat over CDP; if disconnected or disabled for ~`3.2s`, the frontend automatically tears down injected styles, observers, and timers and restores the original English UI.
- **Hot-Reloadable Text Assets**: `core/` and `user/` files remain plain text inside the plugin directory and hot-reload within ~`1s` after saving.

---

## Installation (Plugin ZIP)

1. Download the release archive (`agy-hud-v*.zip`) and extract it into `~/.gemini/config/plugins/`, preserving the `agy-hud/` directory structure (so `plugin.json` is located at `~/.gemini/config/plugins/agy-hud/plugin.json`).
   - *Upgrading*: Overwrite the existing folder, or back up your `user/` folder beforehand to keep custom configurations.
2. Open Antigravity, go to **Customizations → Installed**, and enable **Antigravity HUD**.
3. On first launch, the Sidecar automatically adds `--remote-debugging-port=0` to user-level Antigravity launch entries/shortcuts. If the HUD does not appear immediately, open the **Restart & Enable HUD** pane in the right sidebar and click the one-click restart button (or fully quit Antigravity from the system tray and reopen it).

> **Migrating from legacy `antigravity-codex-theme`?**  
> If you previously installed the old Node.js daemon or scheduled task, remove the old service (or run `npm run legacy:retire` from this repository) before enabling the plugin.

---

## Building & Deploying from Source

If you want to clone the repository, inspect the code, or build from source:

### Prerequisites

- **Rust toolchain** (e.g., `stable-x86_64-pc-windows-msvc` on Windows; Cargo & `rustc`)
- **Node.js `>= 22.13.0`** (used only for repository build/sync/packaging scripts; not required at runtime)
- **Google Antigravity Desktop**

### Build & Install Commands

```bash
# 1. Clone the repository
git clone <your-repo-url>
cd Antigravity-HUD-dev

# 2. (Optional) Retire legacy Node.js daemon / scheduled tasks if migrating from older versions
npm run legacy:retire

# 3. Build the Rust Sidecar release binary and deploy to ~/.gemini/config/plugins/agy-hud
npm run plugin:install -- --sync-user

# 4. Check running Sidecar process, memory usage, and CDP attachment status
npm run plugin:status
```

### Development & Maintenance Scripts

| Command | Description |
| :--- | :--- |
| `npm run plugin:sync` | Sync changes in `core/` (and `user/` with `-- --sync-user`) to the plugin folder without recompiling Rust (~1s hot-reload) |
| `npm run plugin:install` | Rebuild the Rust Sidecar release binary and update the plugin folder (preserves existing `user/*` unless `-- --sync-user` or `-- --sync-config` is passed) |
| `npm run plugin:pack` | Build a portable, pure-ZIP release archive into `dist/` |
| `npm run plugin:status` | Inspect running `agy-hud-sidecar` processes, memory footprint, heartbeat age, and CDP target state |
| `npm run rust:test` | Run unit tests in `rust-daemon/` |
| `npm run check` | Syntax-check concatenated `core/runtime/*.js` scripts and `.mjs` tooling |
| `npm run test` | Run Node-based frontend unit tests (`tests/*.test.mjs`) |
| `npm run dev:studio:start` | Start the local browser Dev Studio (`http://127.0.0.1:4390`) for UI/style iteration |

---

## User Configuration (`user/` Directory)

After installation, personal settings live at `~/.gemini/config/plugins/agy-hud/user/` and hot-reload within ~`1s` on save (most options can also be toggled directly from the Antigravity plugin settings page):

- `config.json`: Feature toggles, language (`zh-CN` / `zh-HK` / `ja` / `en`), bar placement (`bottom` / `top-right`), cache mode (`session` / `step`), typography sizes, weekly quota daily budget weights, and SSH host list.
- `i18n.override.json`: Custom translation overrides or additional UI entries.
- `custom.css`: Custom CSS overrides.
- `custom.js`: Optional frontend extension hook (supports `ctx.onCleanup(fn)` for clean hot-reloads).

---

## License & Acknowledgments

- Based on [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme) (MIT License), with early upstream inspiration from [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch).
- Licensed under the [MIT License](LICENSE).
