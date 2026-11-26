# Antigravity HUD

面向 Google Antigravity 桌面端的轻量中文界面本地化与实时状态 / Token 统计增强插件。

## 主要功能

- **中文界面本地化（`i18n`）**：基于 `WeakMap` 原地替换界面文本节点与属性，不破坏原有事件监听，支持在 `user/i18n.override.json` 中自定义词条覆盖。
- **实时会话仪表盘（`metrics`）**：在输入框底栏展示紧凑的生成速度（`t/s`）、上下文窗口占比与缓存命中率，悬停或点击展开两级用量明细浮窗，并在每轮回复底部展示单轮统计。
- **生命周期跟随宿主**：以后台 Rust Sidecar 方式运行，随 Antigravity 启动自动拉起，关闭软件或在插件页禁用后立即退出，并在约 3 秒内自动将界面恢复为英文原貌。
- **热重载自定义配置**：插件目录下的 `user/config.json`、`user/custom.css`、`user/i18n.override.json` 与 `user/custom.js` 修改保存后约 1 秒自动生效，无需重新编译。

## 前置说明

本插件通过本地 CDP 调试接口注入前端脚本与样式，请保持 Antigravity 启动快捷方式带有 `--remote-debugging-port=0` 参数。
