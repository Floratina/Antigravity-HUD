# rust-daemon

`Antigravity-HUD` 的 Rust 后端守护进程源码目录，编译产物封装为 Antigravity 原生本地 Plugin Sidecar（`~/.gemini/config/plugins/agy-hud/sidecars/daemon/agy-hud-sidecar.exe`）。

## 模块分工

- `src/main.rs`：无窗口子系统入口（`windows_subsystem = "windows"`）、CLI 参数分发、忽略 `stdin` EOF 守护及 `mpsc` 事件驱动主循环。
- `src/config.rs`：频道路径探测、`argv.json` JSONC 解析、`user/config.json` 原子合并写回与前端热重载脚本打包签名。
- `src/protobuf.rs`：零第三方依赖的 Wire Protobuf 与步骤元数据解码器。
- `src/ls_log.rs`：`language_server.log` 尾部 16 KB 重试日志解析器。
- `src/sqlite_metrics.rs`：基于 `rusqlite`（静态内置 SQLite 3）的只读增量会话指标计算与每轮统计切分。
- `src/ssh_remote.rs`：按需启用的 SSH 远程会话脱敏元数据读取器（Windows 下使用 `CREATE_NO_WINDOW` 避免弹黑框）。
- `src/cdp.rs`：本地 CDP 靶标发现、单目标独立 WebSocket 线程、1 秒心跳检测与双向 `Runtime.addBinding` 桥接。

## 常用命令

```bash
# 运行 Rust 单元测试
npm run rust:test

# 编译 Release 二进制
npm run rust:build

# 与 Node 版对本机真实会话 .db 执行 1:1 指标对齐校验
npm run rust:parity
```
