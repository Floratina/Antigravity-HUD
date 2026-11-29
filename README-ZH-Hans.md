<p align="center">
  <img src="readme-assets/logo.png" alt="Antigravity HUD 图标" width="96" />
</p>

<h1 align="center">Antigravity HUD</h1>

<p align="center">
  面向 Google Antigravity 桌面端的轻量多语言本地化、实时会话统计与额度规划插件，由原生 Rust Plugin Sidecar 驱动。
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

---

**Antigravity HUD** 基于开源项目 [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（MIT License）衍生开发并重构（上游项目早期亦参考过 [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)）。

与原项目不同，本项目移除了 Codex 换肤覆盖与系统级常驻后台服务，完整保留 Antigravity 原生的深浅色外观，并将后端重构为标准插件形态的原生 Rust Sidecar。

---

## 主要改进与核心功能

在保留轻量免侵入思路的基础上，Antigravity HUD 重新设计了架构与前端展示体系，主要包含以下功能与改进：

<p align="center">
  <img src="readme-assets/consolidate/main-hud-ZH.jpg" alt="Antigravity HUD 主悬浮面板（深浅色双模式）" width="760" />
</p>

### 1. 详细的实时会话仪表盘（`metrics`）

- **紧凑状态摘要栏**：在输入框底部工具栏（也可切换至主对话与旁路提问窗口右上角）实时展示最近一次调用的生成速度（`t/s`）、上下文窗口占用率（`%`）与缓存命中率（`%`）。
- **四态连续指示图标**：空闲时不显示多余的圆点或占位文字；在模型流式生成、等待响应、执行工具、压缩上下文、自动重试或请求异常时，通过同拓扑 SVG 路径平滑形变呈现对应状态。
- **两级悬浮 / 固定详情面板**：
  - 悬停即可预览概览，点击可固定并展开完整统计明细。
  - **当前上下文构成拆解**：使用分段进度条与分项数值展示 10 类上下文占用（工具结果、模型回复、系统提示词、系统工具、用户规则、压缩摘要、Skills、子代理通知、用户消息、MCP 工具）。
  - **响应耗时与输出构成**：将响应耗时拆分为 `TTFT`（首字延迟）与`流式`耗时，将单轮输出拆分为`思考`与`正文/工具` Token。
  - **整场会话累计**：汇总会话轮次、调用次数、压缩次数、累计新增/缓存输入与累计输出。
  - **底栏快捷偏好抽屉**：在面板底部直接切换界面语言、状态栏位置、缓存命中口径（会话累计 / 单步调用）或快速开关实时统计栏。
- **每轮回复尾部统计**：在每条助手回复底部附带模型名称、输入输出 Token、缓存命中率与生成速度（同时支持主对话与右侧旁路提问面板），悬停可查看当轮步数、上下文占比及耗时细节。
- **可选 SSH 远程会话统计**：开启 `modules.sshRemote` 并在 `sshHosts` 中配置主机后，可只读提取远程会话的脱敏数值指标，不在本地落盘或拷贝 `.db` 文件。

<p align="center">
  <img src="readme-assets/consolidate/message-end-hud-ZH-hans.jpg" alt="每轮回复尾部统计与悬浮详情卡" width="620" />
</p>

### 2. 模型额度监控与额度规划（`quota`）

- **多池额度实时展示**：通过本地 Language Server 接口（`GetUserStatus` / `RetrieveUserQuotaSummary`）动态识别当前账号的订阅等级（如 `Google AI Ultra · 5x`）与各模型额度池（如 `Gemini 模型`、`Claude 与 GPT 模型` 或专项池），展示每周、5 小时等周期的剩余百分比与重置倒计时。
- **周额度每日分配参考线（额度规划）**：在周限额进度条上叠加每日参考刻度与今日进度标线，支持在插件设置中选择**平均分配**（7 天均分）或**自定义**（按周一至周日分别设定每日权重），悬停即可对比当前已用比例与当日建议累计上限。
- **当前账号用量归因（`trackAccountUsage`）**：面向共享额度或家人群组场景，将本地 SQLite 会话增量与官方额度变化进行比对，区分本机当前账号估算用量、群组其他成员用量以及开启追踪前的基线用量。

### 3. 多语言界面本地化（`i18n`）

<p align="center">
  <img src="readme-assets/consolidate/main-hud-multilang.jpg" alt="Antigravity HUD 四语本地化效果展示" width="760" />
</p>

- **约 95% 以上界面覆盖率**：内置每种语言 **2,900+ 条宿主界面词条**与 **255 条 HUD 面板词条**，覆盖设置面板、菜单栏、侧边栏、权限配置、子代理与旁路提问面板等绝大部分界面区域。
- **支持三种额外语言与原生英文切换**：支持**简体中文（`zh-CN`）**、**繁體中文（香港）（`zh-HK`）**、**日本語（`ja`）** 与原生 **English（`en`）**，切换语言时宿主界面与 HUD 面板联动更新。
- **非破坏式原地替换**：基于 `WeakMap` 在原有文本节点与属性（`title`、`placeholder`、`aria-label`）上原地替换文本，不克隆 DOM 节点，不影响 React 原有事件绑定；切回英文或停用插件后可完整还原。
- **支持自定义词条覆盖**：可通过 `user/i18n.override.json` 补充或覆盖翻译词条。

### 4. 界面与回答区域字号调节（`typography`）

- 可在 Antigravity 原生插件详情页中独立开启和调节字号（关闭开关即可恢复宿主默认字号）：
  - **回答区域字号**：支持 `12px – 20px` 调节（默认 `15px`，步进 `0.5px`），按比例缩放助手回复正文与标题。
  - **系统界面字号**：支持 `12px – 18px` 调节（默认 `14px`，步进 `0.5px`），统一调节侧边栏、菜单与对话控件字号。

---

## 界面设计与原生融合

HUD 组件在视觉上遵循宿主原生桌面风格，减少额外装饰带来的割裂感：

- **随宿主主题自动适配**：直接读取 Antigravity 原生 CSS 变量（如 `--background`、`--foreground`、`--secondary-foreground`、`--muted-foreground`、`--glass`、`--glass-border`、`--border`、`--primary`），在深色与浅色模式下均保持一致的底色、边框与阴影质感。
- **克制的排版层级**：避免“卡片套卡片”、虚线分割和多余徽章框线，通过字号比例、留白与极细分割线区分信息区域；等待与异常提示采用无描边的柔和语义底色。
- **连贯克制的微动效**：展开/收起采用 CSS Grid `0fr ↔ 1fr` 连续高度过渡；数值变化采用逐位上下滚动动画（仅滚动变化中的数字位）；进度条分段支持平滑宽度过渡；活跃状态图标之间通过同拓扑 SVG 路径进行连续形变。
- **紧凑清透的字体排印**：西文与数字采用 `"Google Sans Flex"` / `"Google Sans"` 搭配系统默认中文字体，并关闭浏览器假加粗（`font-synthesis-weight: none`），在紧凑字号下保持数字与文字边缘清晰。

---

## 性能表现与轻量架构

- **原生 Rust Sidecar 驱动**：后台由 Rust 编写，静态内置 SQLite（`rusqlite`）与 `tungstenite` WebSocket，无外部 HTTP/TLS 依赖库，运行期**不依赖 Node.js**。Release 编译产物约 `2.6 MB`，纯 ZIP 分发包约 `1.2 MB`。
- **极低的内存占用**：在连接 Antigravity 并正常轮询会话与额度数据时，实测进程私有内存约 **13 MB**（工作集约 20 MB）。
- **随宿主启停，无需常驻后台**：通过插件目录中的 `sidecar.json` 由 Antigravity 的 `language_server` 自动拉起；关闭软件或在插件页禁用后进程立即退出。不注册 Windows 计划任务或系统开机自启项，无控制台黑框（`windows_subsystem = "windows"` 与 `CREATE_NO_WINDOW`），无系统托盘图标。
- **只读增量与签名节流**：后台保持 `1s` 同步节流与文件 `mtime/size` 签名缓存，会话数据未变化时直接跳过读取；打开 `.db` 文件时严格使用 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` 并在读取后即时关闭。
- **断连自动清理还原**：Sidecar 每秒向页面发送心跳；若禁用插件或断连超过约 `3.2s`，前端看门狗会自动清除所有注入样式、定时器和监听器，并将界面恢复为原版英文。
- **文本配置热重载**：`core/` 与 `user/` 均以普通文本保存在插件目录内，修改保存后约 `1s` 自动重新注入生效。

---

## 插件安装方式（ZIP 直接解压）

1. 从 Release 下载压缩包（`agy-hud-v*.zip`），解压到 `~/.gemini/config/plugins/`，保持 `agy-hud/` 目录结构（即确认 `~/.gemini/config/plugins/agy-hud/plugin.json` 路径存在）。
   - *覆盖更新*：直接覆盖同名目录即可；如修改过个人样式或词条，更新前可先备份其中的 `user/` 文件夹。
2. 打开 Antigravity，进入 **Customizations → Installed**（技能与自定义 → 扩展插件），确认开启 **Antigravity HUD**。
3. 首次启用时，Sidecar 会自动为用户级启动快捷方式补齐 `--remote-debugging-port=0` 参数。如果界面尚未切换，请打开右侧边栏中的 **「重启并启用 HUD」** 辅助页面点击一键重启（或从系统托盘完全退出 Antigravity 后重新打开）。

> **从旧版 `antigravity-codex-theme` 迁移的用户：**  
> 如果此前安装过旧版 Node.js 常驻守护服务或 Windows 计划任务，建议先清理旧版后台（或在本仓库运行 `npm run legacy:retire`）再启用新插件。

---

## 从源码构建与部署

如果你想拉取仓库源码自己编译、修改或参与调试，可以按以下步骤操作：

### 环境要求

- **Rust 工具链**（需安装 `cargo` 与 `rustc`，Windows 下通常为 `stable-x86_64-pc-windows-msvc`）
- **Node.js `>= 22.13.0`**（仅用于运行构建、同步与打包脚本，插件运行期不需要 Node.js）
- **Google Antigravity 桌面端**

### 拉取与部署步骤

```bash
# 1. 克隆仓库
git clone <仓库地址>
cd Antigravity-HUD-dev

# 2. （可选）若机器上留有旧版 Node 守护服务，先执行一次清理
npm run legacy:retire

# 3. 编译 Rust Sidecar Release 二进制并部署到 ~/.gemini/config/plugins/agy-hud
npm run plugin:install -- --sync-user

# 4. 查看当前 Sidecar 进程状态、内存占用与 CDP 窗口挂载情况
npm run plugin:status
```

### 常用开发与维护命令

| 命令 | 说明 |
| :--- | :--- |
| `npm run plugin:sync` | 仅将 `core/`（附加 `-- --sync-user` 时同步 `user/`）复制到插件目录，免重编 Rust，约 1 秒热重载生效 |
| `npm run plugin:install` | 重新编译 Rust Sidecar 并更新插件目录（默认保留插件目录内现有的 `user/*` 配置） |
| `npm run plugin:pack` | 生成可分发的纯 ZIP 插件压缩包到 `dist/` 目录 |
| `npm run plugin:status` | 检查 `agy-hud-sidecar` 进程、内存占用、心跳延迟与窗口注入状态 |
| `npm run rust:test` | 运行 `rust-daemon/` 单元测试 |
| `npm run check` | 检查 `core/runtime/*.js` 拼接语法与脚本语法 |
| `npm run test` | 运行前端逻辑单元测试（`tests/*.test.mjs`） |
| `npm run dev:studio:start` | 启动本地前端调试页（`http://127.0.0.1:4390`），方便实时调整界面样式 |

---

## 自定义配置（`user/` 目录）

安装后，个人配置文件位于 `~/.gemini/config/plugins/agy-hud/user/`，直接编辑保存约 `1s` 热重载生效（常用开关也可直接在 Antigravity 插件设置页操作）：

- `config.json`：控制界面语言（`zh-CN` / `zh-HK` / `ja` / `en`）、仪表盘位置（`bottom` / `top-right`）、缓存统计口径（`session` / `step`）、字号设置、周额度每日权重、模块开关及 `sshHosts` 列表。
- `i18n.override.json`：补充或覆盖界面翻译词条。
- `custom.css`：自定义界面与面板样式覆写。
- `custom.js`：可选前端扩展脚本钩子（支持通过 `ctx.onCleanup(fn)` 注册热重载清理回调）。

---

## 致谢与开源协议

- 本项目基于 [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（MIT License）衍生开发，上游项目早期调研亦参考了 [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)。
- 遵循 [MIT License](LICENSE) 开源。
