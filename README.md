# Antigravity-HUD

面向 Google Antigravity 桌面端的中文界面本地化与实时会话状态 / Token 统计插件，由本地 Rust Plugin Sidecar 驱动。

> 当前分支（`rust-canary`）已完成从早期 Node.js 常驻脚本到原生 Rust Sidecar 插件架构的迁移。后续计划进一步封装为独立 `.exe` 一键安装程序；目前可通过仓库脚本从源码构建部署。

---

## 功能简介

本项目保留 Antigravity 原生界面配色与主题，不修改应用安装包本体，主要提供两项增强功能：

### 1. 中文界面本地化（`i18n`）
- 内置 `1,900+` 条界面词条，覆盖设置面板、菜单、侧边栏、权限配置、子代理与旁路提问（Side Question）面板。
- 基于 `WeakMap` 在原文本节点与属性（`title`、`placeholder`、`aria-label`）上原地替换，不克隆 DOM 节点，不影响 React 原有事件绑定。
- 支持通过 `user/i18n.override.json` 追加或覆盖自定义翻译词条；停用汉化或禁用插件时自动原地还原为英文界面。

### 2. 实时会话状态与用量统计（`metrics`）
- **输入框底部摘要栏**：在模型选择器与发送按钮之间展示最近一次调用的生成速度（`t/s`）、上下文窗口占比（`Ctx`）与缓存命中率（`Cache`）。支持「紧凑」与「详细」（补充首字延迟 `TTFT`、精确上下文容量与单步输出 `Out`）两种显示模式，侧栏较窄时自动换行至输入框底部。
- **动态运行状态指示**：空闲时不展示多余圆点或占位文字；在模型流式生成、上下文压缩、耗时等待/自动重试或请求异常时显示对应的状态图标与提示信息。
- **两级用量浮窗**：悬停在摘要栏上预览一级概览（生成速度、上下文剩余容量与分段进度条、缓存命中率）；点击可固定并展开二级明细（首字与流式耗时拆分、思考与正文 Token 占比、本轮多步汇总及整场会话累计输入输出）。
- **每轮回复尾部统计**：在每条助手回复底部工具栏附带当轮模型、输入输出 Token、缓存命中率与生成速度，悬停可查看当轮详情拆解（同时支持主对话与右侧旁路提问面板）。
- **可选 SSH 远程会话统计**：在开启 `modules.sshRemote` 并显式配置 `sshHosts` 时，可通过只读远程查询提取脱敏数值元数据，不在本地拷贝或落盘 `.db` 文件。

### 3. 插件页设置与辅助功能
- **双入口开关同步**：既可在 Antigravity 原生插件详情页（`技能与自定义 → 扩展插件 → Antigravity HUD`）查看 Sidecar 连接状态并管理全部子功能开关，也可在底部统计浮窗右下角展开快捷偏好栏即时切换，所有改动自动写回 `user/config.json`。
- **快捷键与设置修复**：支持 `Ctrl/Cmd + -/=/0` 界面缩放快捷键，并包含设置弹窗路由死锁自动恢复。

---

## 工作原理

1. **原生生命周期托管**：插件安装于 `~/.gemini/config/plugins/agy-hud/`。Antigravity 启动时由 `language_server` 自动拉起 `sidecars/daemon/agy-hud-sidecar.exe`（Windows 下无控制台黑框、无系统托盘图标，不注册系统开机计划任务），关闭软件或在插件页点击停用后进程即刻退出。
2. **只读增量数据库解析**：Rust Sidecar 内置静态编译的 SQLite 3，按文件修改时间与大小签名节流，仅在会话数据变化时以只读模式增量读取 `~/.gemini/antigravity/conversations/*.db` 与 `language_server.log` 尾部重试记录，将结构化 JSON 指标通过本地 CDP WebSocket 推送至前端渲染。
3. **外部文件热重载**：前端运行时脚本（`core/runtime/`）、样式（`core/styles/`）、词典（`core/i18n.json`）及用户配置（`user/`）均以普通文本文件保存在插件目录中，修改保存后约 `1 秒` 自动重新注入生效，日常调整样式或词条无需重新编译 Rust。
4. **心跳检测与断连还原**：Sidecar 每秒向页面发送轻量心跳；当用户在原生插件页停用插件时，前端在约 `3.2 秒` 未收到心跳后自动清理所有注入样式与监听器，并将界面文本还原为英文原貌。

---

## 环境要求与构建部署

### 前置要求
- **运行环境**：Windows 桌面端 Google Antigravity（启动快捷方式需带有 `--remote-debugging-port=0` 参数以开放本地调试端口；运行期不需要安装 Node.js）。
- **源码构建环境**：Rust 工具链（`stable-x86_64-pc-windows-msvc`）及用于运行仓库构建脚本的 Node.js。

### 从源码编译并安装

```bash
# 1. 若此前安装过旧版 Node 常驻服务，先执行一次清理（会保留快捷方式的 --remote-debugging-port=0 参数）
npm run legacy:retire

# 2. 编译 Rust Sidecar Release 二进制并部署至 ~/.gemini/config/plugins/agy-hud
npm run plugin:install -- --sync-user

# 3. 查看 Sidecar 运行状态、内存占用与窗口挂载结果
npm run plugin:status
```

### 日常开发维护命令

| 命令 | 说明 |
| :--- | :--- |
| `npm run plugin:sync` | 仅将开发目录 `core/` 与 `user/` 的修改同步至插件目录（不重新编译 Rust，约 1 秒热重载生效） |
| `npm run plugin:install` | 重新编译 Rust Sidecar 并更新插件目录（保留插件目录已有的 `user/*` 配置；覆盖同步时附加 `-- --sync-user`） |
| `npm run plugin:status` | 检查 `agy-hud-sidecar.exe` 进程状态、内存占用、心跳延迟与 CDP 连接情况 |
| `npm run rust:test` | 运行 `rust-daemon/` 单元测试 |
| `npm run check` | 检查前端 `core/runtime/*.js` 拼接语法 |
| `npm run legacy:retire` | 停止并移除旧版 Node 守护进程、Windows 计划任务与旧运行目录 |

---

## 自定义配置（`user/` 目录）

部署后，个人配置文件位于 `~/.gemini/config/plugins/agy-hud/user/`，直接编辑保存后约 `1 秒` 自动热重载生效：

- **`config.json`**：功能模块与显示偏好配置
  - `telemetryLayout`：`"compact"`（默认紧凑显示）或 `"detailed"`（详细显示）
  - `telemetryCacheMode`：`"session"`（会话累计缓存命中率）或 `"step"`（最近单步缓存命中率）
  - `contextLimit`：`"auto"`（优先读取模型原生上限）或手动指定最大上下文 Token 数
  - `modules`：独立控制 `i18n`、`metrics`、`sshRemote`、`deadlockHealer`、`zoomShortcuts`、`customCss`、`customJs` 布尔开关
  - `sshHosts`：配合 `modules.sshRemote: true` 使用的远端主机列表（如 `["dev-server"]`，默认为空）
- **`i18n.override.json`**：自定义或覆盖界面中文翻译词条。
- **`custom.css`**：自定义界面与浮窗样式覆写。
- **`custom.js`**：可选前端扩展脚本钩子（支持通过 `ctx.onCleanup(fn)` 注册热重载清理回调）。

---

## 停用与卸载

- **临时停用 / 重新启用**：在 Antigravity 内打开「技能与自定义 → 扩展插件 → Antigravity HUD」，切换顶部开关即可实时停用（约 3 秒自动恢复原版英文界面）或重新启用，无需重启软件。
- **卸载插件**：先在插件页停用 Antigravity HUD，随后删除 `~/.gemini/config/plugins/agy-hud` 目录（如需保留个人词条或样式，可提前备份其中的 `user/` 文件夹）。

---

## 目录结构

```text
Antigravity-HUD-dev/
├── rust-daemon/        # Rust Sidecar 守护进程源码（配置打包、CDP 通信、SQLite 与 Protobuf 解析）
├── plugin/             # Antigravity 插件清单（plugin.json）、图标与 Sidecar 配置模板
├── core/
│   ├── i18n.json       # 中文界面词典
│   ├── runtime/        # 注入浏览器端的前端脚本（状态探测、HTML 渲染、汉化引擎、设置面板）
│   └── styles/         # 统计仪表盘与设置面板基础样式
├── user/               # 默认用户配置与样式覆写模板
├── scripts/            # 开发期构建、同步、状态诊断与旧版清理脚本
└── LICENSE             # MIT 开源协议
```

---

## 致谢与开源协议

本项目基于 [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（MIT License）衍生开发（上游早期调研亦参考了 [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)），在此基础上移除了主题换肤与系统级常驻服务，将后台重构为原生 Rust Plugin Sidecar 并调整为贴合宿主原生外观的界面组件。

本项目遵循 [MIT License](LICENSE) 开源。
