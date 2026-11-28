/**
 * Antigravity-HUD · User Custom Runtime Hook (Hot-Reloaded)
 *
 * 在此编写你的可选前端自定义脚本，保存后约 1 秒自动热重载并在窗口内以 `(ctx)` 执行。
 *
 * `ctx` 可用属性与方法：
 *   - ctx.version              当前注入 Bundle 版本号
 *   - ctx.config               当前生效的 user/config.json 快照
 *   - ctx.modules              各子功能模块开关状态
 *   - ctx.dict                 当前生效的中文词典映射表
 *   - ctx.metrics              主会话最近一次解析出的统计指标数据
 *   - ctx.ensureMetricsPill()  手动触发统计栏挂载检测
 *   - ctx.onCleanup(fn)        注册清理函数（热重载或停用插件前自动调用）
 */
