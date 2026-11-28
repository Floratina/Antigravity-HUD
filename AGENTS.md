# AGENTS.md — Antigravity-HUD

本文件为在本仓库协作开发与维护的 AI Agent 提供项目背景、设计规范与工程约定。

---

## 1. 项目概览

**Antigravity-HUD** 是面向 Google Antigravity 桌面端的轻量界面增强插件，基于开源项目 [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（MIT License）衍生并将后端重构为 **Rust 原生本地 Plugin Sidecar**。

与原项目不同，本项目**不替换 Antigravity 原生配色与主题皮肤**（已移除原仓库的 `codex-theme` 换肤逻辑与系统级开机常驻服务），核心定位为：
- **中文界面本地化（`i18n`）**：基于 `WeakMap` 原地替换界面文本节点与属性，不破坏原有事件绑定，支持 `user/i18n.override.json` 覆盖。
- **原生融合的实时仪表盘（`metrics`）**：在输入框底部工具栏提供紧凑的状态与 Token 摘要（生成速度 `t/s`、上下文占比、缓存命中率），悬停/点击可展开两级详情浮窗，并在每轮助手回复底部附带单轮统计与悬浮详情卡。
- **工作方式**：不修改 Antigravity 安装包本体，运行期不依赖 Node.js。由封装在插件目录下的 **Rust Sidecar**（`agy-hud-sidecar.exe`，随 Antigravity 启动由 `language_server` 自动拉起，关闭软件或禁用插件立即退出）通过本地 CDP 调试端口（`--remote-debugging-port=0`）只读增量解析本地对话数据库并实时注入界面脚本。前端在连续约 `3.2s` 收不到 Sidecar 心跳时自动清理并原地还原英文界面。
- **分发形态说明**：项目采用**纯插件 ZIP 分发**（无需独立安装器 `.exe`）。用户解压到 `~/.gemini/config/plugins/agy-hud/` 并在插件页启用后，Rust Sidecar 自动补齐快捷方式的 `--remote-debugging-port=0` 参数，并提供右侧辅助状态页 **「重启并启用 HUD」** 支持一键带参重启生效。开发期通过 `npm run plugin:pack` 生成可分发的纯 ZIP 压缩包。

### 工作目录分工

- **开发目录（`D:\AppData\Antigravity-HUD-dev`）**：存放 Rust 源码（`rust-daemon/`）、前端脚本与样式（`core/`）、插件清单模板（`plugin/`）、默认用户配置（`user/`）与开发维护脚本（`scripts/`），所有代码开发与调试均在此目录进行。
- **插件一体化运行目录（`~/.gemini/config/plugins/agy-hud`）**：部署后的运行目录，统一收纳 `plugin.json`、`sidecars/daemon/sidecar.json`、`sidecars/daemon/agy-hud-sidecar.exe` 以及支持约 `1s` 热重载的外部文本目录 `core/` 与 `user/`。
- **Obsidian 目录**：仅用于整理与解释项目内容、工作原理及相关知识，**只写入文档**，不存放项目源码或运行时文件。

### 目录结构

```text
Antigravity-HUD-dev/
├── rust-daemon/                   # Rust Sidecar 守护进程源码（rusqlite 静态内置 + tungstenite）
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs                # 无黑框子系统入口、CLI 参数、忽略 stdin EOF、mpsc 事件循环
│       ├── config.rs              # 频道路径探测、JSONC 解析、config.json 原子写回与前端 Bundle 打包
│       ├── cdp.rs                 # CDP 靶标发现、单目标 WebSocket 线程、1s 心跳与双向 Binding
│       ├── launcher.rs            # 启动快捷方式自动补齐 `--remote-debugging-port=0` 与安全一键重拉
│       ├── web_ui.rs              # 原生 Loopback HTTP 服务与右侧辅助状态页「重启并启用 HUD」
│       ├── sqlite_metrics.rs      # SQLite 只读增量会话指标计算与每轮统计切分
│       ├── protobuf.rs            # 零外部依赖的 Wire Protobuf 与步骤元数据解码
│       ├── ls_log.rs              # language_server.log 尾部重试状态解析
│       └── ssh_remote.rs          # 可选 SSH 远程会话脱敏元数据只读提取
├── plugin/                        # Antigravity 本地插件清单（plugin.json）、图标与 Sidecar 模板
├── core/
│   ├── i18n.json                  # 中文界面词典（1,900+ 词条）
│   ├── runtime/                   # 浏览器端注入脚本（按文件名前缀顺序拼接）
│   │   ├── 00-head.js             # 启动引导、3.2s 心跳超时看门狗与完整卸载还原函数
│   │   ├── 10-guards.js           # 设置死锁修复与 Ctrl/Cmd + -/=/0 缩放快捷键
│   │   ├── 20-theme-sync.js       # 宿主深浅色状态同步（供浮窗与 Swarm 子面板适配）
│   │   ├── 30-antigravity-probe.js# React Fiber 实时运行状态探测
│   │   ├── 40-status-machine.js   # 零 DOM 依赖的四态状态机纯函数
│   │   ├── 45-telemetry-renderer.js # 客户端统计条与两级浮窗 HTML 渲染器
│   │   ├── 50-telemetry-ui.js     # 仪表盘挂载、数字滚动过渡与浮窗底栏快捷偏好抽屉
│   │   ├── 60-i18n-engine.js      # WeakMap 原地文本与属性汉化引擎
│   │   ├── 70-hud-settings-ui.js  # 原生插件详情页内嵌状态与分项开关卡片 + 配置双向同步
│   │   └── 90-tail.js             # DOM 挂载收尾与 custom.js 钩子调用
│   └── styles/                    # 核心默认样式层（30-telemetry.css 原生仪表盘与动效、40-hud-settings.css）
├── user/                          # 用户热重载配置层（保存后约 1s 自动重新打包注入）
│   ├── config.json                # 分项功能开关与布局配置（支持界面双向写回）
│   ├── custom.css                 # 可选用户自定义样式覆写模板（默认留空）
│   ├── i18n.override.json         # 自定义汉化词条覆盖
│   └── custom.js                  # 可选前端脚本钩子模板（默认留空）
├── scripts/
│   ├── hud-plugin.mjs             # 开发期构建、插件目录同步、状态检查与旧版常驻清理工具
│   └── verify-rust-parity.mjs     # SQLite / Protobuf 解析回归对比工具
└── LICENSE                        # MIT 协议（保留原作者版权声明）
```

> 注：仓库内保留的 `core/daemon/`、`core/installer/` 与 `install.mjs` 仅作为重构过渡期的离线对比参考与快捷方式辅助工具，**不参与实际运行**；新功能开发请直接在 `rust-daemon/` 与 `core/runtime/` 中进行。

---

## 2. 前端设计规范（遵循 `stageshow` Skill）

凡涉及界面排版、视觉样式、图标与交互动效的改动，均须先阅读并遵循本地前端设计技能：
- **Skill 路径**：`C:\Users\FloratinaSounds\.agents\skills\stageshow\SKILL.md`
- **核心参考**：`references/craft.md`、`references/looks.md`、`kit/motion/Roll.css`、`kit/parts/Spinner.tsx`

在本项目中落地为以下具体要求：

1. **贴合宿主原生质感，避免“网页仪表盘”观感**
   - 直接读取并映射 Antigravity 自身的 CSS 变量（如 `--background`、`--foreground`、`--secondary-foreground`、`--muted-foreground`、`--glass`、`--glass-border`、`--border`、`--primary`），使浮窗与设置面板的底色、边框、阴影和圆角与宿主自带界面保持一致，自动适配深浅色主题。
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
   - 遵循现代桌面软件习惯，短小、明确、无冗余说明，不出现解释内部实现细节或视觉样式的元语言。

---

## 3. 架构与工程原则

### 3.1 前后端职责分离
- **后台层（`rust-daemon/src/`）**：仅负责原生 Sidecar 能力——频道路径探测、只读增量读取 SQLite `.db` 与日志、Protobuf 解码、结构化 JSON 指标汇总、CDP 靶标管理、1s 心跳、脚本打包推送与 `user/config.json` 原子写回。不掺杂任何 HTML 模板拼接或浏览器 DOM 逻辑。
- **前端层（`core/runtime/`）**：负责页面内状态探测、纯函数状态机计算（`40-status-machine.js` 保持零 DOM 依赖以便独立测试）、客户端 HTML 渲染（`45-telemetry-renderer.js`）、心跳超时自动清理还原、DOM 挂载、动画衔接与设置交互。不直接触碰文件系统或数据库。
- **样式与配置层（`core/styles/`、`user/`）**：视觉表现收口在 CSS 中完成，JS 只负责切换语义属性（如 `data-state`、`data-visible`、`data-expanded`、`data-prefs`），避免在脚本里散落内联样式。

### 3.2 高内聚、低耦合
- 每个模块聚焦单一职责，模块间通过明确的函数或结构化数据通信，避免隐式共享可变状态。
- 新增或移除功能开关时，同步维护 `rust-daemon/src/config.rs` 与 `core/runtime/70-hud-settings-ui.js` 中的配置边界，确保单个模块关闭后不残留无效 DOM、监听器或定时器。

### 3.3 Sidecar 运行约束与性能边界
1. **无窗口与无黑框约束**：
   - Windows 编译入口必须保留 `#![cfg_attr(windows, windows_subsystem = "windows")]`，不注册系统托盘图标。
   - 在 Rust 中调用任何外部子进程（如 `ssh_remote.rs` 中的 `ssh`）在 Windows 下必须附加 `CREATE_NO_WINDOW`（`0x08000000`），严禁弹出闪烁的控制台窗口。
2. **Sidecar 协议与路径避坑**：
   - **忽略 `stdin` EOF**：Antigravity 启动 Sidecar 时会立即关闭其 `stdin`，**绝不能将 `stdin` EOF 当作退出信号**，否则会触发宿主的指数退避重启循环。
   - **明确可执行路径**：生成 `sidecar.json` 时，`command` 字段须写入带路径前缀的相对路径（如 `./agy-hud-sidecar.exe` / `./agy-hud-sidecar`），避免裸文件名在 Windows 下触发 Go `exec.LookPath` 的 `ErrDot` 错误，同时也避免写死本机用户名绝对路径以便纯 ZIP 跨机分发。
   - **CDP `HTTP/1.1` 请求**：请求本地 `127.0.0.1:<port>/json/list` 时必须使用 `HTTP/1.1` 协议头（内嵌 DevTools 服务不响应 `HTTP/1.0`）。
3. **低资源占用与零泄漏**：
   - 后台保持 `1s` 同步节流与文件 `mtime/size` 签名缓存（`get_db_signature` / `get_file_mtime_sig`）；文件未变化时直接命中缓存跳过，使用 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` 只读打开数据库并即时关闭。
   - 前端仅在 HTML 或状态签名实际变化时更新节点；每次重新注入、心跳超时还原或禁用插件时，必须通过 `window.__ag_teardown_hud` / `window.__ag_cleanup_fns` 彻底清理所有定时器、`ResizeObserver`、`MutationObserver` 与事件监听器。

---

## 4. 开发、校验与维护流程

1. **编码规范**：所有新建或修改的文本文件统一使用 **UTF-8** 编码。
2. **构建与校验命令**：
   - 修改 `core/runtime/` 前端脚本后检查拼接语法：
     ```bash
     npm run check
     ```
   - 修改 `rust-daemon/` 源码后运行单元测试与 Release 编译：
     ```bash
     npm run rust:test
     npm run rust:build
     ```
     （若改动了 `protobuf.rs` 或 `sqlite_metrics.rs` 的解析口径，可额外运行 `npm run rust:parity` 校验真实会话数据库输出。）
3. **本地插件目录同步规范（热更新）**：
   - 部署脚本默认仅在 `~/.gemini/config/plugins/agy-hud/user/` 下对应文件不存在时才会初始化，以免覆盖用户在界面上切换的开关状态。
   - **仅修改了开发目录的 `core/` 或 `user/` 文件**（免重编 Rust，秒级同步并在约 `1s` 内热重载生效）：
     ```bash
     npm run plugin:sync
     ```
   - **修改了 `rust-daemon/` 代码并需编译更新运行中的 Sidecar**（若同时改了 `user/` 请附加 `-- --sync-user`）：
     ```bash
     npm run plugin:install
     npm run plugin:install -- --sync-user
     ```
   - 查看当前运行中的 `agy-hud-sidecar.exe` 进程、内存占用与窗口挂载状态：
     ```bash
     npm run plugin:status
     ```
4. **本地开发者调试页面（Dev Studio）启停命令**：
   - 默认地址 `http://127.0.0.1:4390`，修改前端文件自动热刷新：
     ```bash
     npm run dev:studio:start    # 用户本地终端或双击 .cmd 后台无黑框拉起（加 -- --open 可顺带打开浏览器）
     npm run dev:studio:status   # 查看运行状态与地址
     npm run dev:studio:stop     # 优雅停止本地调试服务并释放端口（通过 POST /api/shutdown）
     ```
   - 用户可直接双击 `devtools/启动调试页.cmd`、`devtools/关闭调试页.cmd` 或点击网页右上角「停止服务」按钮。
   - **Agent 在任意新对话中操作时的注意点**：
     - 当用户要求「打开/拉起调试页」时，先运行 `npm run dev:studio:status` 检查是否已在运行；若未运行，使用 `run_command`（`IsDaemon: true`）运行 `node devtools/studio-server.mjs --port=4390` 拉起，避免短命令退出时被工具的进程组回收机制误杀子进程。
     - 当用户要求「关闭/停止调试页」时，直接运行 `npm run dev:studio:stop`（对任意方式拉起的实例均有效）。
5. **宿主安全与配置禁令**：
   - 当 Agent 运行在 Antigravity 内部时，**严禁终止或强制重启当前宿主 `Antigravity.exe` 进程**，以免中断当前工作窗口。
   - **严禁手动修改 `~/.gemini/config/config.json`**；插件的启用与停用统一通过原生插件页 `[Antigravity HUD](customization://agy-hud)` 管理。
6. **开源合规**：对外发布或打包时，始终保留仓库根目录的 MIT `LICENSE` 以及对上游项目 `nkjDSLcvanv/antigravity-codex-theme` 的致谢说明。
