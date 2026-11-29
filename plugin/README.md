# Antigravity HUD

面向 Google Antigravity 桌面端的多语言界面本地化与实时状态 / Token 统计插件，由 Rust 原生 Sidecar 驱动，无需安装 Node.js 或独立安装程序。

## 主要功能

- **多语言界面本地化（`i18n`）**：支持简体中文、繁體中文（香港）、日本語与英文原貌一键切换；基于 `WeakMap` 原地替换界面文本节点与属性，不破坏原有事件监听，面板自身亦跟随所选语言实时切换，支持在 `user/i18n.override.json` 中自定义词条覆盖。
- **实时会话仪表盘（`metrics`）**：在输入框底栏展示紧凑的生成速度（`t/s`）、上下文窗口占比与缓存命中率，悬停或点击展开两级用量明细浮窗，并在每轮回复底部展示单轮统计。
- **自动配置与一键启用**：插件启动时自动为 Antigravity 快捷方式补齐 `--remote-debugging-port=0` 调试参数，并提供右侧辅助状态页「重启并启用 HUD」，支持一键带参重启生效。
- **生命周期跟随宿主**：随 Antigravity 启动自动拉起，关闭软件或在插件页禁用后立即退出，并在约 3 秒内自动将界面恢复为英文原貌。
- **热重载自定义配置**：插件目录下的 `user/config.json`、`user/custom.css`、`user/i18n.override.json` 与 `user/custom.js` 修改保存后约 1 秒自动生效。

## 安装方式（ZIP 直接解压）

1. 将发布压缩包解压至 `~/.gemini/config/plugins/`，保持 `agy-hud/` 目录结构（即 `~/.gemini/config/plugins/agy-hud/plugin.json`）；已安装用户直接覆盖同名目录即可。
2. 在 Antigravity 的 **Customizations → Installed** 中确认开启 **Antigravity HUD**。
3. 若是首次启用且主界面尚未切换为中文，打开右侧边栏中的 **「重启并启用 HUD」** 状态页，点击一键重启按钮（或手动退出系统托盘中的 Antigravity 后重新打开）即可自动生效。
