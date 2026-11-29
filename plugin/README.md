# Antigravity HUD

Lightweight multi-language localization, live session telemetry, and quota planning plugin for Google Antigravity Desktop, derived from `antigravity-codex-theme` and refactored onto a native Rust Plugin Sidecar. Preserves Antigravity's native Light/Dark themes.

## Core Features

- **Live Telemetry (`metrics`)**: Displays `t/s` speed, context window %, and cache hit rate in the input bar or top-right header, with a 4-state morphing indicator, 10-category context breakdown, latency/output details, per-message footers, and optional read-only SSH remote metrics.
- **Quota Monitoring & Planning (`quota`)**: Shows dynamically discovered model pools, weekly/5h limits, and reset countdowns, with optional weekly daily-budget reference markers (even or custom Mon–Sun weights) and local account usage attribution.
- **Multi-Language UI (`i18n`)**: 2,900+ host UI entries (95%+ estimated coverage) across **Simplified Chinese**, **Traditional Chinese (HK)**, **Japanese**, and native **English** using non-destructive `WeakMap` replacement, plus `user/i18n.override.json` overrides.
- **Typography Controls (`typography`)**: Adjusts assistant reply (`12–20px`) and system UI (`12–18px`) font sizes independently.

## Architecture & Usage

- **Rust Sidecar**: ~13 MB active private memory, no Node.js runtime required, starts and exits with Antigravity (no persistent background tasks or console windows), and reverts cleanly on ~3.2s heartbeat loss.
- **Setup & Hot-Reload**: Automatically provisions `--remote-debugging-port=0` (use the **Restart & Enable HUD** sidebar pane on first enable if needed). Edits to `user/config.json`, `custom.css`, `i18n.override.json`, and `custom.js` hot-reload in ~1s.
