# AGENTS.md — Antigravity-HUD

本文件为在本仓库协作开发与维护的 AI Agent 提供项目背景、设计规范与工程约定。

---

## 1. 项目概览

**Antigravity-HUD** 是面向 Google Antigravity 桌面端的轻量界面增强工具，基于开源项目 [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（MIT License）衍生并持续维护。

与原项目不同，本项目**不替换 Antigravity 原生配色与主题皮肤**（不使用原仓库的 `codex-theme` 模块），核心定位为：
- **中文界面本地化（`i18n`）**：基于 `WeakMap` 原地替换界面文本节点，不破坏原有事件绑定，支持 `user/i18n.override.json` 覆盖。
- **原生融合的实时仪表盘（`metrics`）**：在输入框底部工具栏提供紧凑的状态与 Token 摘要（速度 `t/s`、上下文占比、缓存命中），悬停/点击可展开两级详情浮窗，并在每轮助手回复底部附带单轮统计与悬浮详情卡。
- **工作方式**：不修改 Antigravity 安装包本体，由 **Rust 本地 Plugin Sidecar**（`agy-hud-sidecar.exe`，随 Antigravity 启动拉起、关闭或禁用插件即刻退出）通过本地 CDP 调试端口（`--remote-debugging-port=0`）只读增量解析本地对话数据库并实时注入界面脚本。前端在连续约 `3.2s` 收不到 Sidecar 心跳时自动清理并原地还原英文界面。

### 工作目录分工

- **开发目录（`D:\AppData\Antigravity-HUD-dev`）**：存放项目源码（`rust-daemon/`、`core/`、`plugin/`、`scripts/`）、样式、配置与维护脚本，所有代码开发与调试均在此目录进行。
- **插件一体化运行目录（`~/.gemini/config/plugins/agy-hud`）**：执行 `npm run plugin:install`（同步开发目录 `user/` 改动时附加 `-- --sync-user`，仅同步前端/配置不重编 Rust 时可执行 `npm run plugin:sync`）后的常驻运行目录，收纳 `plugin.json`、`sidecars/daemon/agy-hud-sidecar.exe` 以及支持 1 秒热重载的外部 `core/` 与 `user/`。
- **Obsidian 目录**：仅用于整理与解释项目内容、工作原理及相关知识，**只写入文档**，不存放项目源码或运行时文件。

### 目录结构

```text
Antigravity-HUD-dev/
├── rust-daemon/                   # Rust Sidecar 守护进程源码（rusqlite + tungstenite，无黑框无托盘）
│   ├── Cargo.toml
│   └── src/                       # 路径与打包、CDP 桥接、SQLite 增量解析、Protobuf 解码、SSH 远程读取
├── plugin/                        # Antigravity 原生插件清单（plugin.json）、图标与 Sidecar 模板
├── core/
│   ├── i18n.json                  # 中文界面词典（1,900+ 词条）
│   ├── manifest.json              # core/ 文件 SHA-256 完整性清单
│   ├── runtime/                   # 前端层：按序号拼接注入的浏览器端脚本（状态机、前端 HTML 渲染、UI 挂载、汉化引擎、设置面板）
│   ├── styles/                    # 基础样式层（30-telemetry.css、40-hud-settings.css）
│   ├── daemon/                    # 旧版 Node 守护参考实现（供 verify-rust-parity 对齐校验）
│   └── installer/                 # 环境探测、CDP 快捷方式配置与旧版系统自启退役工具
├── user/                          # 用户热重载层（保存后约 1s 自动重新打包注入）
│   ├── config.json                # 功能开关与布局配置（支持插件页与统计浮窗双向写回）
│   ├── custom.css                 # 原生风格视觉覆写、动效与排版规则
│   ├── i18n.override.json         # 自定义汉化词条覆盖
│   └── custom.js                  # 可选前端脚本钩子
├── scripts/
│   ├── hud-plugin.mjs             # Rust Sidecar 编译、插件目录打包同步、状态检查与旧版退役 CLI
│   └── verify-rust-parity.mjs     # 真实会话 .db 的 Node ↔ Rust 逐字段一致性校验脚本
├── install.mjs                    # 传统 CLI 诊断（doctor）与兼容维护入口
├── package.json                   # 元信息与维护脚本入口
└── LICENSE                        # MIT 协议（保留原作者版权声明）
```

---

## 2. 前端设计规范（遵循 `stageshow` Skill）

凡涉及界面排版、视觉样式、图标与交互动效的改动，均须先阅读并遵循本地前端设计技能：
- **Skill 路径**：`C:\Users\FloratinaSounds\.agents\skills\stageshow\SKILL.md`
- **核心参考**：`references/craft.md`、`references/looks.md`、`kit/motion/Roll.css`、`kit/parts/Spinner.tsx`

在本项目中落地为以下具体要求：

1. **贴合宿主原生质感，避免“网页仪表盘”观感**
   - 直接读取并映射 Antigravity 自身的 CSS 变量（如 `--background`、`--foreground`、`--secondary-foreground`、`--muted-foreground`、`--glass`、`--glass-border`、`--border`、`--primary`），使浮窗底色、边框、阴影和圆角与宿主自带的弹出菜单保持一致，自动适配深浅色主题。
   - 字体严格与宿主正文统一（西文与数字走 `Google Sans Flex / Google Sans`，中文走系统默认字体，不使用生硬的默认等宽字体，也不滥用粗体或触发浏览器假加粗 `font-synthesis-weight: none`）。
2. **克制层级，减少多余框线与装饰**
   - 避免“卡片套卡片”、冗余描边、虚线分割和不必要的灰底胶囊标签；通过字号比例、左边缘对齐、留白与极细实线建立清晰层级。
   - 状态提醒（等待、警告、异常）采用无描边的柔和语义底色，不使用彩色描边或侧边亮条。
   - 闲置状态下不显示多余的小圆点或空窗“就绪”占位文本；仅在实际会话活动、等待或异常时呈现动态状态图标。
3. **有因果、连续且克制的微动效**
   - 展开/收起采用连续的布局过渡（如 CSS Grid `0fr ↔ 1fr`），关闭已展开面板时应保持展开尺寸直接平滑退出，退出后再静默复位状态。
   - 数值更新采用逐位上下滚动（Odometer / Roll 风格，只滚动发生变化的数字位，保持原生字形不做机械外框）；进度条分段宽度变化配合平滑过渡。
   - 工作中 / 警告 / 错误三个活跃状态图标之间保持同拓扑 SVG 路径的连续几何 Morph 形变与色彩过渡。
4. **界面文案简洁客观**
   - 遵循现代桌面软件习惯，短小、明确、无冗余说明，不出现解释内部实现细节或视觉样式的元语言（例如“红灯脉冲”“冷启动预填充”“落盘刷新”等）。

---

## 3. 架构与工程原则

### 3.1 前后端职责分离
- **后台层（`rust-daemon/src/`）**：仅负责原生 Sidecar 能力——环境与频道路径探测、只读增量读取 SQLite `.db` 与日志、Protobuf 解码、结构化 JSON 指标汇总、CDP 靶标管理、1s 心跳与脚本打包推送。不掺杂 HTML 模板拼接或浏览器 DOM 交互逻辑。
- **前端层（`core/runtime/`）**：负责页面内状态探测、纯函数状态机计算（`40-status-machine.js` 保持零 DOM 依赖以便独立单测）、客户端 HTML 渲染（`45-telemetry-renderer.js`）、心跳超时自动清理还原、DOM 挂载、动画衔接与事件处理。不直接触碰文件系统或数据库。
- **样式与配置层（`core/styles/`、`user/`）**：视觉表现尽量收口在 CSS 中完成，JS 只负责切换语义属性（如 `data-state`、`data-visible`、`data-expanded`、`data-prefs`），避免在业务脚本里散落大量内联样式。

### 3.2 高内聚、低耦合
- 每个模块聚焦单一职责，模块间通过明确的导出函数或数据载荷（如 `computeStatusSnapshot`、`hydrateTelemetryHtmlInPlace`、`applyTooltipHtml`、`applyInlineMetricsHtml`）通信，避免隐式共享可变状态。
- 涉及通用视觉或结构调整时，优先整理进清晰的局部函数与语义化 CSS 类名，不要到处复制相似逻辑。
- 新增或移除功能开关时，同步维护 `rust-daemon/src/config.rs` 与 `core/runtime/70-hud-settings-ui.js` 中的配置边界，确保单个模块关闭后不残留无效 DOM、监听器或定时器。

### 3.3 性能分配与资源占用约束
本工具作为长期常驻后台与前端注入层，必须严格控制 CPU、内存与渲染开销：
- **后台低占用**：保持 `1s` 同步节流与文件 `mtime/size` 签名缓存（`get_db_signature` / `get_file_mtime_sig`）；文件未变化时直接命中缓存跳过，绝不在空闲周期重复打开 SQLite 数据库或全量扫描磁盘。
- **避免高频重排与无效 DOM 操作**：前端仅在 HTML/状态签名实际变化时更新节点；更新前先比对旧值，严禁在定时器里无条件重写 `innerHTML` 或频繁触发同步布局读写（Layout Thrashing）。
- **动画走合成层**：过渡与微动效优先使用 `transform`、`opacity`、CSS `d: path(...)` 与 Grid 行高过渡；数值滚动动画仅在数值变化瞬间短暂播放，静止时保持零额外开销。
- **严控内存泄漏**：每次重新注入新版本脚本、心跳超时还原或禁用插件时，必须通过 `window.__ag_teardown_hud` / `window.__ag_cleanup_fns` 彻底清理所有 `setInterval`、`setTimeout`、`ResizeObserver`、`MutationObserver` 与事件监听器。

---

## 4. 开发、校验与维护流程

1. **编码规范**：所有新建或修改的文本文件统一使用 **UTF-8** 编码。
2. **核心与后端修改后的校验流程**：
   - 修改 `core/` 下文件后执行：
     ```bash
     node install.mjs build-manifest
     npm run check
     ```
   - 修改 `rust-daemon/` 下文件后执行：
     ```bash
     npm run rust:test
     npm run rust:build
     npm run rust:parity
     ```
3. **插件部署与 `user/` 同步规范（热更新）**：
   - `hud-plugin.mjs` 默认仅在插件运行目录的目标文件不存在时才会初始化 `user/*`（避免覆盖用户的在线界面开关修改）。因此，**凡在开发目录 `D:\AppData\Antigravity-HUD-dev\user\` 或 `core/` 中修改了前端与配置文件，部署同步到插件目录（`~/.gemini/config/plugins/agy-hud`）时执行**：
     ```bash
     # 仅改了 core/ 或 user/（免重编 Rust，秒级同步）：
     npm run plugin:sync

     # 改了 rust-daemon/ 并一并同步 user/：
     npm run plugin:install -- --sync-user
     ```
   - 若直接修改插件目录 `~/.gemini/config/plugins/agy-hud/user/` 下的文件，Rust Sidecar 会在约 `1s` 内自动热重载生效。
4. **Antigravity 内运行 Agent 的防自杀与配置禁令**：
   - 当 Agent 运行在 Antigravity 内部时，**严禁执行 `node install.mjs relaunch --force`**，以免终止当前宿主窗口。
   - **严禁手改 `~/.gemini/config/config.json`**；插件主开关统一通过原生插件页 `[Antigravity HUD](customization://agy-hud)` 管理。
5. **开源合规**：对外发布或重构时，始终保留仓库根目录的 MIT `LICENSE` 以及对上游项目 `nkjDSLcvanv/antigravity-codex-theme` 的致谢说明。
