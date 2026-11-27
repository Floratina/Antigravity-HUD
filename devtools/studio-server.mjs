#!/usr/bin/env node
/**
 * devtools/studio-server.mjs
 *
 * Antigravity-HUD Local Developer Debug Studio Server
 * - Zero external npm dependencies (uses Node.js >= 22 built-in http, fs, WebSocket)
 * - Serves REAL frontend CSS, JS runtime, and Rust Aux Pane HTML directly from disk (zero drift)
 * - File-watches core/styles, core/runtime, core/i18n.json, user/custom.css, rust-daemon/src/web_ui.rs,
 *   and devtools/ui to push instant SSE hot-reloads to connected browser tabs
 * - Directly reads & atomically writes `core/i18n.json` (plus `devtools/i18n-catalog.json`)
 * - Optional read-only CDP live window text scanner & one-click sync to deployed plugin dir
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildCatalog, classifyLocation, detectUiRoleAndContext } from './generate-i18n-catalog.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const UI_DIR = path.join(__dirname, 'ui');
const I18N_PATH = path.join(ROOT_DIR, 'core', 'i18n.json');
const CATALOG_PATH = path.join(__dirname, 'i18n-catalog.json');
const PID_PATH = path.join(__dirname, '.studio.pid');
const WEB_UI_RS_PATH = path.join(ROOT_DIR, 'rust-daemon', 'src', 'web_ui.rs');
const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-hud');

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function stripBom(str) {
  return typeof str === 'string' ? str.replace(/^\uFEFF/, '') : '';
}

function readTextSafe(p) {
  try {
    return stripBom(fs.readFileSync(p, 'utf8'));
  } catch {
    return '';
  }
}

function readJsonSafe(p, fallback = {}) {
  try {
    return JSON.parse(stripBom(fs.readFileSync(p, 'utf8')));
  } catch {
    return fallback;
  }
}

function atomicWriteUtf8(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.writeFileSync(filePath, content, 'utf8');
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function getCombinedHudCss() {
  const parts = [
    path.join(ROOT_DIR, 'core', 'styles', '30-telemetry.css'),
    path.join(ROOT_DIR, 'core', 'styles', '40-hud-settings.css'),
    path.join(ROOT_DIR, 'user', 'custom.css')
  ];
  return parts
    .map((p) => `/* === ${path.relative(ROOT_DIR, p).replace(/\\/g, '/')} === */\n${readTextSafe(p)}`)
    .join('\n\n');
}

function extractRustRawConst(rsText, constName) {
  const marker = `const ${constName}: &str = r#"`;
  const start = rsText.indexOf(marker);
  if (start < 0) return '';
  const bodyStart = start + marker.length;
  const end = rsText.indexOf('"#;', bodyStart);
  if (end < 0) return '';
  return rsText.slice(bodyStart, end);
}

function getAuxPaneSource() {
  const rs = readTextSafe(WEB_UI_RS_PATH);
  const html = extractRustRawConst(rs, 'AUX_PANE_HTML');
  const preload = extractRustRawConst(rs, 'PRELOAD_BRIDGE_JS');
  return { html, preload };
}

// Assemble the real production HUD runtime modules (40, 45, 50, 70) with a non-invasive studio bridge
function buildRealHudRuntimeJs(mode) {
  const part40 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '40-status-machine.js'));
  const part45 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '45-telemetry-renderer.js'));
  const part50 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '50-telemetry-ui.js'));
  const part70 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '70-hud-settings-ui.js'));

  return `
/* Live-assembled from real core/runtime/{40,45,50,70}-*.js (${mode}) */
(function () {
  var PATCH_VERSION = '2.0.0-studio';
  var ENABLED = true;
  var IS_SWARM_PLUGIN_FRAME = ${mode === 'plugin-card' ? 'true' : 'false'};
  var MODULES = {
    theme: false,
    i18n: true,
    metrics: true,
    sshRemote: false,
    deadlockHealer: true,
    zoomShortcuts: true,
    cdpAutoRelaunch: false,
    customCss: true,
    customJs: true
  };
  var SELECTORS = {
    inputBoxId: 'antigravity.agentSidePanelInputBox',
    branchPillInBox: '[data-testid="branch-pill-trigger"]',
    homeGreeting: '[data-testid="home-greeting"]'
  };
  window.__ag_cleanup_fns = [];
  window.__ag_hud_runtime_cfg = {
    backend: 'rust-sidecar',
    version: '2.0.0',
    enabled: true,
    telemetryCacheMode: 'session',
    modules: Object.assign({}, MODULES),
    sshHostsCount: 0
  };
  function teardownHudUi() {}
  function normalizeModelMatchKey(label) {
    return String(label || '').toLowerCase().replace(/\\(extra\\)|\\bextra\\b/g, 'xhigh').replace(/[^a-z0-9]+/g, '');
  }

  // Studio-controlled probes (replace React Fiber reads with mock inputs from the parent control panel)
  window.__ag_studio_probe = {
    live: null,
    curModel: 'Gemini 4 Neon (High)',
    streamLen: 0,
    forceWaitSec: null,
    forceUnconnSec: null,
    forceLastHbOffsetMs: 0,
    forceOnline: true
  };
  function readLiveCascadeRuntimeState() {
    return window.__ag_studio_probe.live;
  }
  function getSelectedModelLabel() {
    return window.__ag_studio_probe.curModel || '';
  }
  function readActiveStreamProgressLen() {
    return Number(window.__ag_studio_probe.streamLen) || 0;
  }

  // Echo config changes from tooltip quick prefs & plugin card back to studio parent (never touches real user/config.json)
  window.__agHudUpdateConfig = function (rawPatch) {
    try {
      var patch = JSON.parse(rawPatch);
      window.parent.postMessage({ type: 'studio-config-patch', patch: patch }, '*');
    } catch (e) {}
  };

${part40}

  // Wrap computeStatusSnapshot so Dev Studio can deterministically inject exact waitSec / unconnSec / offline / stale heartbeat
  var __origComputeStatusSnapshot = computeStatusSnapshot;
  computeStatusSnapshot = function (args) {
    var p = window.__ag_studio_probe || {};
    var merged = Object.assign({}, args || {});
    if (typeof p.forceWaitSec === 'number') merged.waitSec = p.forceWaitSec;
    if (typeof p.forceUnconnSec === 'number') merged.unconnSec = p.forceUnconnSec;
    if (typeof p.forceOnline === 'boolean') merged.navigatorOnline = p.forceOnline;
    if (typeof p.forceLastHbOffsetMs === 'number' && p.forceLastHbOffsetMs > 0) {
      merged.lastHb = (merged.now || Date.now()) - p.forceLastHbOffsetMs;
      merged.visibleSince = (merged.now || Date.now()) - 60000;
      merged.documentHidden = false;
    }
    return __origComputeStatusSnapshot(merged);
  };

${part45}

${mode === 'composer' || mode === 'turn' ? part50 : ''}

${mode === 'turn' ? `
  // Disable route/DOM watchers in the Turn Metrics preview stage so mock toolbars stay intact
  if (typeof stopMetricsRuntimeLoops === 'function') {
    stopMetricsRuntimeLoops();
  }
` : ''}

${part70}

  window.__AG_STUDIO_EXPORTS__ = {
    MODULES: MODULES,
    computeStatusSnapshot: computeStatusSnapshot,
    renderInlineTelemetryFromStats: renderInlineTelemetryFromStats,
    renderMetricsTooltipFromStats: renderMetricsTooltipFromStats,
    hydrateTelemetryHtmlInPlace: hydrateTelemetryHtmlInPlace,
    buildHudPluginCardInnerHtml: typeof buildHudPluginCardInnerHtml === 'function' ? buildHudPluginCardInnerHtml : null,
    syncAllHudConfigControls: typeof syncAllHudConfigControls === 'function' ? syncAllHudConfigControls : null,
    handleHudConfigControlClick: typeof handleHudConfigControlClick === 'function' ? handleHudConfigControlClick : null,
    formatTurnBadgeData: typeof formatTurnBadgeData === 'function' ? formatTurnBadgeData : null,
    ensureMetricsPill: typeof ensureMetricsPill === 'function' ? ensureMetricsPill : null,
    ensureMetricsTooltipEl: typeof ensureMetricsTooltipEl === 'function' ? ensureMetricsTooltipEl : null,
    ensureTurnMetricsTooltipEl: typeof ensureTurnMetricsTooltipEl === 'function' ? ensureTurnMetricsTooltipEl : null,
    positionMetricsTooltip: typeof positionMetricsTooltip === 'function' ? positionMetricsTooltip : null,
    positionTurnMetricsTooltip: typeof positionTurnMetricsTooltip === 'function' ? positionTurnMetricsTooltip : null,
    hydrateTooltipForPane: typeof hydrateTooltipForPane === 'function' ? hydrateTooltipForPane : null,
    setTooltipPinned: typeof setTooltipPinned === 'function' ? setTooltipPinned : null,
    closeMetricsTooltipGracefully: typeof closeMetricsTooltipGracefully === 'function' ? closeMetricsTooltipGracefully : null,
    applyPendingWaitVisuals: typeof applyPendingWaitVisuals === 'function' ? applyPendingWaitVisuals : null,
    applyInlineMetricsHtml: typeof applyInlineMetricsHtml === 'function' ? applyInlineMetricsHtml : null,
    applyTooltipHtml: typeof applyTooltipHtml === 'function' ? applyTooltipHtml : null,
    syncTooltipLiveOverlay: typeof syncTooltipLiveOverlay === 'function' ? syncTooltipLiveOverlay : null,
    renderTurnMetrics: typeof renderTurnMetrics === 'function' ? renderTurnMetrics : null
  };
})();
`;
}

function buildI18nTesterRuntimeJs() {
  const part60 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '60-i18n-engine.js'));
  // Extract the pure translation logic by running Part 60 with MODULES.i18n = false (so no MutationObserver mounts)
  // and exposing a helper to test computeTextTranslation & resolveAttrTranslation against any live dict/skip set.
  const injectedExport = `
    window.__AG_I18N_TESTER__ = {
      setData: function (dictObj, skipList) {
        DICT = Object.assign(Object.create(null), dictObj || {});
        SKIP_EXACT = new Set(Array.isArray(skipList) ? skipList : []);
        i18nHasDict = Object.keys(DICT).length > 0 || SKIP_EXACT.size > 0;
      },
      test: function (raw, mode) {
        var trimmed = String(raw || '').trim();
        if (!trimmed) return { matched: false, kind: 'empty', output: raw };
        if (SKIP_EXACT.has(trimmed)) {
          return { matched: true, kind: 'skip', output: raw, note: '命中跳过白名单（保持英文原文）' };
        }
        var res = mode === 'attr' ? resolveAttrTranslation(trimmed, null) : computeTextTranslation(raw, null);
        if (res === null || res === undefined) {
          return { matched: false, kind: 'unmatched', output: raw, note: '未命中词典或动态规则' };
        }
        var hitDict = typeof DICT[trimmed] === 'string' || (trimmed.endsWith('.') && typeof DICT[trimmed.slice(0, -1)] === 'string');
        return {
          matched: true,
          kind: hitDict ? 'dict' : 'dynamic',
          output: res,
          note: hitDict ? '命中主词典精确词条' : '命中 60-i18n-engine.js 动态正则规则'
        };
      }
    };
`;
  const patched = part60.replace(
    'window.__ag_i18n_has_dict = function () {',
    injectedExport + '\n    window.__ag_i18n_has_dict = function () {'
  );
  return `
(function () {
  var PATCH_VERSION = '2.0.0-studio';
  var DEFAULT_EXCLUDE_I18N = 'code, pre';
  var SELECTORS = { excludeI18n: DEFAULT_EXCLUDE_I18N };
  var MODULES = { i18n: false };
  var boot = { i18nDict: {}, i18nSkip: [] };
  var origTextMap = new WeakMap();
  window.__ag_cleanup_fns = [];
  function restoreAllTranslations() {}
${patched}
})();
`;
}

// Shared Antigravity native Light & Dark CSS token sheet for preview stage iframes
const STAGE_THEME_CSS = `
  :root {
    --background: #ffffff;
    --foreground: #14171a;
    --secondary: rgba(15, 23, 42, 0.06);
    --secondary-foreground: #454c54;
    --muted-foreground: #6b7280;
    --border: rgba(15, 23, 42, 0.10);
    --glass: #ffffff;
    --glass-border: rgba(15, 23, 42, 0.10);
    --primary: #2b7fff;
    --primary-foreground: #ffffff;
    --font-sans: "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    color-scheme: light;
  }
  html[data-ag-theme-mode="dark"],
  html[data-ag-theme-mode="dark"] body,
  body.dark {
    --background: #0b121c;
    --foreground: #eaf2f2;
    --secondary: rgba(255, 255, 255, 0.08);
    --secondary-foreground: #b8c4ce;
    --muted-foreground: #8593a1;
    --border: rgba(255, 255, 255, 0.10);
    --glass: #121c29;
    --glass-border: rgba(255, 255, 255, 0.10);
    --primary: #4d8df6;
    --primary-foreground: #ffffff;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: var(--background);
    color: var(--foreground);
    font-family: var(--font-sans);
    font-synthesis-weight: none;
    -webkit-font-smoothing: antialiased;
  }
`;

function buildComposerStageHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-ag-theme-mode="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Composer Stage</title>
<style>${STAGE_THEME_CSS}
  body {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: center;
    padding: 20px 18px 22px;
    overflow: hidden;
  }
  .stage-conv {
    width: 100%;
    max-width: 860px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
  }
  .stage-hint {
    position: fixed;
    top: 12px;
    left: 16px;
    font-size: 11.5px;
    color: var(--muted-foreground);
    opacity: 0.78;
    user-select: none;
  }
  .composer-shell {
    width: 100%;
    max-width: var(--stage-box-width, 640px);
    border-radius: 16px;
    border: 1px solid var(--border);
    background: color-mix(in srgb, var(--foreground) 2.2%, var(--background));
    padding: 12px 12px 8px;
    box-shadow: 0 2px 12px rgba(15, 23, 42, 0.05);
    transition: max-width 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }
  body.dark .composer-shell {
    background: color-mix(in srgb, var(--foreground) 3.5%, var(--background));
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.26);
  }
  .composer-input-mock {
    min-height: 38px;
    font-size: 13px;
    color: var(--muted-foreground);
    padding: 2px 4px 10px;
    user-select: none;
  }
  .composer-toolbar-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 28px;
  }
  .composer-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .composer-right {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .mock-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 9px;
    border-radius: 7px;
    border: none;
    background: color-mix(in srgb, var(--foreground) 5%, transparent);
    color: var(--secondary-foreground);
    font-family: inherit;
    font-size: 12px;
    white-space: nowrap;
    cursor: default;
  }
  .mock-send {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 999px;
    border: none;
    background: var(--foreground);
    color: var(--background);
    font-size: 12px;
    cursor: default;
  }
</style>
<link id="ag-live-css" rel="stylesheet" href="/live/hud.css" />
</head>
<body>
  <div class="stage-hint" id="stage-hint">输入框底栏与浮窗 · 真实组件渲染</div>
  <div class="stage-conv" data-testid="conversation-view" data-cascade-id="00000000-0000-4000-8000-000000000001">
    <div id="antigravity.agentSidePanelInputBox" class="composer-shell">
      <div class="composer-input-mock">询问任何问题，输入 @ 提及文件，或输入 / 使用快捷指令…</div>
      <div class="composer-toolbar-row">
        <div class="composer-left">
          <button type="button" class="mock-btn" data-testid="model-selector-trigger" aria-label="Select model, current: Gemini 4 Neon (High)">
            <span id="mock-model-label">Gemini 4 Neon (High)</span>
          </button>
          <button type="button" class="mock-btn" data-testid="branch-pill-trigger">main</button>
        </div>
        <div class="composer-right" id="mock-right-group">
          <button type="button" class="mock-send" id="mock-send-btn" aria-label="发送">↑</button>
        </div>
      </div>
    </div>
  </div>
<script src="/live/composer-runtime.js"></script>
<script>
(function () {
  var CID = '00000000-0000-4000-8000-000000000001';
  var E = window.__AG_STUDIO_EXPORTS__;
  var lastState = null;

  function applyTheme(mode) {
    var dark = mode === 'dark';
    document.documentElement.setAttribute('data-ag-theme-mode', dark ? 'dark' : 'light');
    document.body.classList.toggle('dark', dark);
  }

  function applyState(state) {
    if (!state) return;
    lastState = state;
    applyTheme(state.theme || 'light');

    var box = document.getElementById('antigravity.agentSidePanelInputBox');
    if (box && state.boxWidth) {
      box.style.setProperty('--stage-box-width', state.boxWidth + 'px');
    }

    var modelLabel = state.curModel || 'Gemini 4 Neon (High)';
    var mEl = document.getElementById('mock-model-label');
    if (mEl) mEl.textContent = modelLabel;
    var mBtn = document.querySelector('[data-testid="model-selector-trigger"]');
    if (mBtn) mBtn.setAttribute('aria-label', 'Select model, current: ' + modelLabel);

    // Stop button presence reflects running state
    var sendBtn = document.getElementById('mock-send-btn');
    if (sendBtn) {
      if (state.probe && state.probe.stopBtnActive) {
        sendBtn.setAttribute('data-testid', 'input-cancel-button');
        sendBtn.textContent = '■';
      } else {
        sendBtn.removeAttribute('data-testid');
        sendBtn.textContent = '↑';
      }
    }

    window.__ag_hud_runtime_cfg.telemetryCacheMode = state.cacheMode === 'step' ? 'step' : 'session';
    window.__ag_hud_runtime_cfg.modules.i18n = state.i18nOn !== false;
    window.__ag_hud_runtime_cfg.modules.metrics = true;
    E.MODULES.i18n = state.i18nOn !== false;
    E.MODULES.metrics = true;

    window.__ag_studio_probe = Object.assign({
      live: null,
      curModel: modelLabel,
      streamLen: 0,
      forceWaitSec: null,
      forceUnconnSec: null,
      forceLastHbOffsetMs: 0,
      forceOnline: true
    }, state.probe || {});

    if (state.noDataFallback) {
      // Simulate a fresh conversation with no DB stats yet, only live executing/warning/error status
      window.__ag_metrics_by_cid = {};
      var pill0 = E.ensureMetricsPill(true, true);
      if (pill0) {
        var txt0 = pill0.querySelector('.ag-live-metrics-text');
        if (txt0) { txt0.removeAttribute('data-ag-raw-html'); txt0.innerHTML = ''; }
      }
      var tt0 = document.getElementById('ag-live-metrics-tooltip');
      if (tt0) {
        tt0.removeAttribute('data-visible');
        tt0.removeAttribute('data-expanded');
        tt0.removeAttribute('data-prefs');
      }
      E.applyPendingWaitVisuals();
      return;
    }

    var payload = {
      cid: CID,
      cascadeId: CID,
      hasData: true,
      sig: 'studio-' + Date.now(),
      turns: [],
      status: state.status || {},
      stats: state.stats || {}
    };

    if (typeof window.__ag_render_metrics === 'function') {
      window.__ag_render_metrics(payload);
    }

    var pill = E.ensureMetricsPill(true, true);
    E.applyPendingWaitVisuals();

    var tt = E.ensureMetricsTooltipEl();
    var viewMode = state.popoverMode || 'l1';
    if (viewMode === 'hidden') {
      E.setTooltipPinned(false);
      E.closeMetricsTooltipGracefully(tt, true);
    } else {
      E.hydrateTooltipForPane('main');
      E.setTooltipPinned(true);
      if (viewMode === 'l2' || viewMode === 'l2+prefs') {
        tt.setAttribute('data-expanded', '1');
      } else {
        tt.removeAttribute('data-expanded');
      }
      if (viewMode === 'prefs' || viewMode === 'l2+prefs') {
        tt.setAttribute('data-prefs', '1');
      } else {
        tt.removeAttribute('data-prefs');
      }
      tt.setAttribute('data-visible', '1');
      if (typeof window.__ag_sync_hud_controls === 'function') {
        window.__ag_sync_hud_controls(tt);
      }
      if (pill) {
        E.positionMetricsTooltip(pill, tt, box);
      }
      E.applyPendingWaitVisuals();
    }

    var hint = document.getElementById('stage-hint');
    if (hint && pill) {
      hint.textContent = '容器宽 ' + (state.boxWidth || 640) + 'px · 底栏布局：' + (pill.getAttribute('data-ag-row-mode') || 'middle');
    }
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'studio-apply-state') {
      applyState(d.state);
    } else if (d.type === 'studio-hot-css') {
      var link = document.getElementById('ag-live-css');
      if (link) link.href = '/live/hud.css?t=' + Date.now();
    }
  });

  window.addEventListener('resize', function () {
    if (lastState) {
      var box = document.getElementById('antigravity.agentSidePanelInputBox');
      var pill = E.ensureMetricsPill(true, false);
      var tt = document.getElementById('ag-live-metrics-tooltip');
      if (pill && tt && tt.getAttribute('data-visible') === '1') {
        E.positionMetricsTooltip(pill, tt, box);
      }
    }
  });

  window.parent.postMessage({ type: 'studio-stage-ready', stage: 'composer' }, '*');
})();
</script>
</body>
</html>`;
}

function buildTurnStageHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-ag-theme-mode="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Turn Metrics Stage</title>
<style>${STAGE_THEME_CSS}
  body {
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    padding: 32px 24px;
    overflow: hidden;
  }
  .msg-frame {
    width: 100%;
    max-width: 680px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .msg-body {
    font-size: 13.5px;
    line-height: 1.65;
    color: var(--foreground);
  }
  .msg-body p { margin: 0 0 8px; }
  .msg-body p:last-child { margin: 0; }
  .msg-faint-lines {
    display: flex;
    flex-direction: column;
    gap: 7px;
    margin-top: 4px;
  }
  .faint-bar {
    height: 8px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--foreground) 7.5%, transparent);
  }
  .toolbar-outer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .toolbar-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    width: 100%;
  }
  .toolbar-actions {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-left: auto;
    flex-shrink: 0;
  }
  .mock-act-btn {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: var(--muted-foreground);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
  }
</style>
<link id="ag-live-css" rel="stylesheet" href="/live/hud.css" />
</head>
<body>
  <div class="msg-frame" id="msg-frame">
    <div class="msg-body">
      <p>已完成本轮分析与修改，并验证了相关单元测试与边界用例。</p>
      <div class="msg-faint-lines">
        <div class="faint-bar" style="width: 78%"></div>
        <div class="faint-bar" style="width: 56%"></div>
      </div>
    </div>
    <div class="toolbar-outer">
      <div class="toolbar-row" id="turn-toolbar-row">
        <span class="ag-turn-metrics" id="studio-turn-badge" data-ag-turn-metrics="1"></span>
        <span class="toolbar-actions">
          <span class="mock-act-btn" aria-hidden="true">⧉</span>
          <span class="mock-act-btn" aria-hidden="true">👍</span>
          <span class="mock-act-btn" aria-hidden="true">👎</span>
        </span>
      </div>
    </div>
  </div>
<script src="/live/turn-runtime.js"></script>
<script>
(function () {
  var E = window.__AG_STUDIO_EXPORTS__;
  var lastState = null;

  function applyTheme(mode) {
    var dark = mode === 'dark';
    document.documentElement.setAttribute('data-ag-theme-mode', dark ? 'dark' : 'light');
    document.body.classList.toggle('dark', dark);
  }

  function positionPinned(badge, tt, placement) {
    var rect = badge.getBoundingClientRect();
    var vw = window.innerWidth || 800;
    var vh = window.innerHeight || 520;
    tt.style.left = '12px';
    var ttW = tt.offsetWidth || tt.getBoundingClientRect().width || 340;
    var ttH = tt.offsetHeight || tt.getBoundingClientRect().height || 140;
    var left = Math.max(12, Math.min(Math.round(rect.left), vw - ttW - 12));
    var place = placement === 'below' ? 'below' : 'above';
    tt.setAttribute('data-placement', place);
    if (place === 'above') {
      tt.style.top = Math.max(12, Math.round(rect.top - ttH - 10)) + 'px';
    } else {
      tt.style.top = Math.min(vh - ttH - 12, Math.round(rect.bottom + 10)) + 'px';
    }
    tt.style.left = left + 'px';
  }

  function applyState(state) {
    if (!state) return;
    lastState = state;
    applyTheme(state.theme || 'light');

    // Shift vertical position slightly so both 'above' and 'below' placements always have ample headroom
    document.body.style.justifyContent = state.placement === 'below' ? 'flex-start' : 'center';
    document.body.style.paddingTop = state.placement === 'below' ? '56px' : '84px';

    var badge = document.getElementById('studio-turn-badge');
    if (!badge || !E.formatTurnBadgeData) return;
    var res = E.formatTurnBadgeData(state.turn || {});
    badge.innerHTML = res.html || '<span style="opacity:.5">（无可用指标）</span>';
    badge.__agTurnTtHtml = res.tooltipHtml || '';

    var tt = E.ensureTurnMetricsTooltipEl();
    if (!tt) return;
    tt.innerHTML = res.tooltipHtml || '';
    tt.setAttribute('data-ag-turn-tt-raw', res.tooltipHtml || '');

    if (state.pinTooltip && res.tooltipHtml) {
      tt.setAttribute('data-visible', '1');
      positionPinned(badge, tt, state.placement || 'above');
    } else {
      tt.removeAttribute('data-visible');
    }
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'studio-apply-state') {
      applyState(d.state);
    } else if (d.type === 'studio-hot-css') {
      var link = document.getElementById('ag-live-css');
      if (link) link.href = '/live/hud.css?t=' + Date.now();
    }
  });

  window.addEventListener('resize', function () {
    if (lastState && lastState.pinTooltip) {
      var badge = document.getElementById('studio-turn-badge');
      var tt = document.getElementById('ag-turn-metrics-tooltip');
      if (badge && tt) positionPinned(badge, tt, lastState.placement || 'above');
    }
  });

  window.parent.postMessage({ type: 'studio-stage-ready', stage: 'turn' }, '*');
})();
</script>
</body>
</html>`;
}

function buildPluginCardStageHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-ag-theme-mode="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Plugin Detail Card Stage</title>
<style>${STAGE_THEME_CSS}
  body {
    padding: 28px 28px 40px;
    overflow-y: auto;
  }
  .detail-wrap {
    max-width: 660px;
    margin: 0 auto;
  }
  .detail-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--border);
  }
  .detail-title {
    font-size: 18px;
    font-weight: 500;
    color: var(--foreground);
  }
  .detail-sub {
    margin: 8px 0 0;
    font-size: 13px;
    color: var(--muted-foreground);
    line-height: 1.5;
  }
</style>
<link id="ag-live-css" rel="stylesheet" href="/live/hud.css" />
</head>
<body>
  <div class="detail-wrap">
    <div class="detail-hdr">
      <div>
        <div class="detail-title">Antigravity HUD</div>
        <p class="detail-sub">面向 Antigravity 桌面端的中文界面本地化与原生融合实时 Token / 状态仪表盘</p>
      </div>
    </div>
    <section id="ag-hud-plugin-card" class="ag-hud-plugin-card" data-ag-i18n-ignore="1"></section>
  </div>
<script src="/live/plugin-card-runtime.js"></script>
<script>
(function () {
  var E = window.__AG_STUDIO_EXPORTS__;
  var card = document.getElementById('ag-hud-plugin-card');
  if (card && E.handleHudConfigControlClick) {
    card.addEventListener('click', function (e) {
      E.handleHudConfigControlClick(e);
    });
  }

  function applyState(state) {
    if (!state) return;
    var dark = state.theme === 'dark';
    document.documentElement.setAttribute('data-ag-theme-mode', dark ? 'dark' : 'light');
    document.body.classList.toggle('dark', dark);

    window.__ag_hud_runtime_cfg = {
      backend: state.backend || 'rust-sidecar',
      version: state.version || '2.0.0',
      enabled: true,
      telemetryCacheMode: state.telemetryCacheMode === 'step' ? 'step' : 'session',
      modules: Object.assign({}, E.MODULES, state.modules || {}),
      sshHostsCount: Number(state.sshHostsCount) || 0
    };
    Object.assign(E.MODULES, window.__ag_hud_runtime_cfg.modules);

    if (card && E.buildHudPluginCardInnerHtml) {
      card.innerHTML = E.buildHudPluginCardInnerHtml();
      if (E.syncAllHudConfigControls) E.syncAllHudConfigControls(card);
    }
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'studio-apply-state') {
      applyState(d.state);
    } else if (d.type === 'studio-hot-css') {
      var link = document.getElementById('ag-live-css');
      if (link) link.href = '/live/hud.css?t=' + Date.now();
    }
  });

  window.parent.postMessage({ type: 'studio-stage-ready', stage: 'plugin-card' }, '*');
})();
</script>
</body>
</html>`;
}

function buildAuxPreloadBridgeJs() {
  const { preload } = getAuxPaneSource();
  return `${preload}
/* === Dev Studio Safe Mock Fetch Bridge for Aux Pane === */
(function () {
  var mockState = {
    version: '2.0.0',
    patchVersion: '2.0.0-stable-studio',
    enabled: true,
    cdpConnected: false,
    attachedTargets: 0,
    activeChannel: 'stable',
    i18nEnabled: true,
    metricsEnabled: true,
    launcher: {
      platform: 'win32',
      checked: true,
      configured: true,
      updated: false,
      hasReadOnlyShortcuts: false,
      updatedPaths: [],
      configuredPaths: [
        'C:\\\\Users\\\\FloratinaSounds\\\\Desktop\\\\Antigravity.lnk',
        'C:\\\\Users\\\\FloratinaSounds\\\\AppData\\\\Roaming\\\\Microsoft\\\\Windows\\\\Start Menu\\\\Programs\\\\Antigravity.lnk'
      ],
      readOnlyPaths: [],
      canRelaunch: true,
      hostExecutable: 'C:\\\\Users\\\\FloratinaSounds\\\\AppData\\\\Local\\\\Programs\\\\Antigravity\\\\Antigravity.exe',
      lastError: null
    }
  };
  var mockActions = {
    relaunchOutcome: 'ok',
    provisionOutcome: 'configured'
  };

  function makeJsonResponse(obj, status) {
    var code = status || 200;
    return Promise.resolve({
      ok: code >= 200 && code < 300,
      status: code,
      json: function () { return Promise.resolve(JSON.parse(JSON.stringify(obj))); }
    });
  }

  window.__agSidecarFetch = function (url, opts) {
    var method = (opts && opts.method) || 'GET';
    if (url === '/api/status' && method === 'GET') {
      return makeJsonResponse(mockState, 200);
    }
    if (url === '/api/relaunch' && method === 'POST') {
      window.parent.postMessage({ type: 'studio-aux-event', action: 'relaunch', outcome: mockActions.relaunchOutcome }, '*');
      return new Promise(function (resolve) {
        setTimeout(function () {
          if (mockActions.relaunchOutcome === 'fail') {
            resolve(makeJsonResponse({ ok: false, error: '模拟重启失败（权限不足或进程未响应）' }, 500));
          } else {
            resolve(makeJsonResponse({ ok: true, method: 'studio-mock', hostExecutable: mockState.launcher.hostExecutable, error: null }, 200));
          }
        }, 480);
      });
    }
    if (url === '/api/provision' && method === 'POST') {
      window.parent.postMessage({ type: 'studio-aux-event', action: 'provision', outcome: mockActions.provisionOutcome }, '*');
      return new Promise(function (resolve) {
        setTimeout(function () {
          var out = mockActions.provisionOutcome;
          if (out === 'error') {
            resolve(Promise.reject(new Error('模拟检测异常')));
            return;
          }
          var l = JSON.parse(JSON.stringify(mockState.launcher));
          l.checked = true;
          if (out === 'updated') {
            l.configured = true;
            l.hasReadOnlyShortcuts = false;
            l.updatedPaths = [l.configuredPaths[0] || 'C:\\\\Users\\\\FloratinaSounds\\\\Desktop\\\\Antigravity.lnk'];
          } else if (out === 'readonly') {
            l.hasReadOnlyShortcuts = true;
            l.updatedPaths = [];
            if (!l.readOnlyPaths.length) l.readOnlyPaths = ['C:\\\\ProgramData\\\\Microsoft\\\\Windows\\\\Start Menu\\\\Programs\\\\Antigravity.lnk'];
          } else if (out === 'empty') {
            l.configured = false;
            l.hasReadOnlyShortcuts = false;
            l.updatedPaths = [];
            l.configuredPaths = [];
            l.readOnlyPaths = [];
          } else {
            l.configured = true;
            l.hasReadOnlyShortcuts = false;
            l.updatedPaths = [];
          }
          mockState.launcher = l;
          resolve(makeJsonResponse({ ok: true, launcher: l }, 200));
        }, 360);
      });
    }
    return makeJsonResponse({ ok: false }, 404);
  };

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'studio-aux-state') {
      if (d.status) mockState = d.status;
      if (d.actions) mockActions = Object.assign(mockActions, d.actions);
      if (typeof d.disclosureOpen === 'boolean') {
        var disc = document.getElementById('disc-paths');
        if (disc) disc.setAttribute('data-open', d.disclosureOpen ? '1' : '0');
      }
      if (d.toast && d.toast.text) {
        var elT = document.getElementById('hud-toast');
        if (elT) {
          elT.setAttribute('data-tone', d.toast.tone || 'info');
          elT.textContent = d.toast.text;
          elT.setAttribute('data-show', '1');
        }
      } else if (d.clearToast) {
        var elT2 = document.getElementById('hud-toast');
        if (elT2) elT2.setAttribute('data-show', '0');
      }
      // Trigger an immediate refresh by invoking the exposed hook if present, or reload when resetting relaunch lock
      if (d.resetRelaunchLock) {
        window.location.reload();
        return;
      }
      if (typeof window.__ag_aux_force_refresh === 'function') {
        window.__ag_aux_force_refresh();
      }
    }
  });

  window.addEventListener('DOMContentLoaded', function () {
    window.parent.postMessage({ type: 'studio-stage-ready', stage: 'aux' }, '*');
  });
})();
`;
}

function buildAuxPaneLiveHtml() {
  const { html } = getAuxPaneSource();
  if (!html) {
    return '<!DOCTYPE html><html><body><p>未能从 rust-daemon/src/web_ui.rs 读取 AUX_PANE_HTML。</p></body></html>';
  }
  // Point /preload.js to our safe mock bridge, and expose `refreshStatus` hook right before setInterval
  return html
    .replace('<script src="/preload.js"></script>', '<script src="/live/aux-preload.js"></script>')
    .replace(
      '\n  refreshStatus();\n  setInterval(',
      '\n  window.__ag_aux_force_refresh = refreshStatus;\n  refreshStatus();\n  setInterval('
    );
}

// ============================================================================
// Localization Read / Write / Sync / CDP Live Scan
// ============================================================================

let ignoreOwnI18nWriteUntil = 0;
let activeBoundPort = 0;

function ensureCatalogReady() {
  if (!fs.existsSync(CATALOG_PATH)) {
    return buildCatalog({ silent: true });
  }
  const cat = readJsonSafe(CATALOG_PATH, null);
  const dict = readJsonSafe(I18N_PATH, {});
  const dictKeyCount = Object.keys(dict).filter((k) => !k.startsWith('_')).length;
  const catCount = cat && cat.entries ? Object.keys(cat.entries).length : 0;
  if (!cat || catCount < dictKeyCount) {
    return buildCatalog({ silent: true });
  }
  return cat;
}

function getMergedI18nPayload() {
  const rawDict = readJsonSafe(I18N_PATH, {});
  const catalog = ensureCatalogReady();
  const entries = [];
  const locationsSet = new Set();

  let translatedCount = 0;
  let skippedCount = 0;
  let visibleCount = 0;

  for (const [key, val] of Object.entries(rawDict)) {
    if (key.startsWith('_')) continue;
    const meta = (catalog.entries && catalog.entries[key]) || {
      location: '通用按钮、状态与弹窗',
      context: 'Antigravity 界面文本词条',
      uiRole: '界面文案',
      lastTranslation: '',
      edited: false,
      source: 'dict',
      liveSeen: false,
      liveDomContext: ''
    };
    const skipped = val === null || val === key;
    if (skipped) skippedCount++;
    else translatedCount++;
    if (meta.liveSeen) visibleCount++;
    locationsSet.add(meta.location);

    entries.push({
      key,
      value: skipped ? null : String(val),
      rawIdentitySkip: val === key,
      skipped,
      status: skipped ? 'skipped' : 'translated',
      location: meta.location,
      context: meta.context,
      uiRole: meta.uiRole || '界面文案',
      lastTranslation: meta.lastTranslation || (!skipped ? String(val) : ''),
      liveSeen: Boolean(meta.liveSeen),
      liveDomContext: meta.liveDomContext || '',
      kind: 'static'
    });
  }

  // Append newly discovered untranslated strings (from live window & full UI bundle scans)
  const lowerDict = new Map();
  for (const [k, v] of Object.entries(rawDict)) {
    if (k.startsWith('_') || typeof v !== 'string' || v === k || !v.trim()) continue;
    const lk = k.toLowerCase();
    if (!lowerDict.has(lk)) lowerDict.set(lk, { key: k, val: v });
  }

  const discovered = catalog.discovered || {};
  let untranslatedCount = 0;
  let caseChangedCount = 0;
  for (const [key, meta] of Object.entries(discovered)) {
    if (Object.prototype.hasOwnProperty.call(rawDict, key)) continue;
    const caseHit = lowerDict.get(key.toLowerCase()) || null;
    if (caseHit) caseChangedCount++;
    else untranslatedCount++;
    const loc = meta.location || classifyLocation(key, '');
    locationsSet.add(loc);
    entries.push({
      key,
      value: '',
      skipped: false,
      status: caseHit ? 'case-changed' : 'untranslated',
      caseMatchKey: caseHit ? caseHit.key : '',
      caseMatchVal: caseHit ? caseHit.val : '',
      location: loc,
      context: meta.context || detectUiRoleAndContext(key, '', loc).context,
      uiRole: meta.uiRole || '实时采集',
      lastTranslation: caseHit ? caseHit.val : '',
      liveSeen: Boolean(meta.liveSeen),
      liveDomContext: meta.liveDomContext || '',
      kind: 'discovered'
    });
  }

  const dynamicRules = Array.isArray(catalog.dynamicRules) ? catalog.dynamicRules : [];
  const pluginI18nPath = path.join(PLUGIN_DIR, 'core', 'i18n.json');
  let pluginSynced = false;
  if (fs.existsSync(pluginI18nPath)) {
    try {
      const a = fs.readFileSync(I18N_PATH, 'utf8');
      const b = fs.readFileSync(pluginI18nPath, 'utf8');
      pluginSynced = a === b;
    } catch {}
  }

  return {
    ok: true,
    stats: {
      totalStatic: translatedCount + skippedCount,
      translated: translatedCount,
      skipped: skippedCount,
      untranslated: untranslatedCount,
      caseChanged: caseChangedCount,
      dynamicRules: dynamicRules.length,
      liveVisible: visibleCount
    },
    locations: Array.from(locationsSet).sort((a, b) => a.localeCompare(b, 'zh-CN')),
    pluginDirExists: fs.existsSync(PLUGIN_DIR),
    pluginSynced,
    entries,
    dynamicRules
  };
}

function syncCoreAssetsToPlugin({ i18nOnly = false } = {}) {
  const targetCore = path.join(PLUGIN_DIR, 'core');
  if (!fs.existsSync(PLUGIN_DIR)) {
    return { ok: false, error: `插件目录不存在：${PLUGIN_DIR}` };
  }
  fs.mkdirSync(targetCore, { recursive: true });
  const copied = [];

  fs.copyFileSync(I18N_PATH, path.join(targetCore, 'i18n.json'));
  copied.push('core/i18n.json');

  if (!i18nOnly) {
    const rtSrc = path.join(ROOT_DIR, 'core', 'runtime');
    const rtDst = path.join(targetCore, 'runtime');
    fs.mkdirSync(rtDst, { recursive: true });
    for (const f of fs.readdirSync(rtSrc)) {
      if (f.endsWith('.js')) {
        fs.copyFileSync(path.join(rtSrc, f), path.join(rtDst, f));
        copied.push(`core/runtime/${f}`);
      }
    }
    const stSrc = path.join(ROOT_DIR, 'core', 'styles');
    const stDst = path.join(targetCore, 'styles');
    fs.mkdirSync(stDst, { recursive: true });
    for (const f of ['30-telemetry.css', '40-hud-settings.css']) {
      const sp = path.join(stSrc, f);
      if (fs.existsSync(sp)) {
        fs.copyFileSync(sp, path.join(stDst, f));
        copied.push(`core/styles/${f}`);
      }
    }
    const userCssSrc = path.join(ROOT_DIR, 'user', 'custom.css');
    const userDstDir = path.join(PLUGIN_DIR, 'user');
    if (fs.existsSync(userCssSrc) && fs.existsSync(userDstDir)) {
      fs.copyFileSync(userCssSrc, path.join(userDstDir, 'custom.css'));
      copied.push('user/custom.css');
    }
  }

  return { ok: true, copied, pluginDir: PLUGIN_DIR, syncedAt: new Date().toISOString() };
}

function applyI18nSaveOps(ops, { autoSync = false } = {}) {
  const rawDict = readJsonSafe(I18N_PATH, {});
  const catalog = ensureCatalogReady();
  if (!catalog.entries) catalog.entries = {};
  if (!catalog.discovered) catalog.discovered = {};

  let dictChanged = false;
  let catChanged = false;

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const key = String(op.key || '').trim();
    if (!key || key.startsWith('_')) continue;

    if (op.action === 'update' || op.action === 'add') {
      const nextVal = String(op.value ?? '');
      if (!nextVal.trim()) continue;
      rawDict[key] = nextVal;
      dictChanged = true;

      const prevMeta = catalog.entries[key] || catalog.discovered[key] || {};
      catalog.entries[key] = {
        location: op.location || prevMeta.location || '通用按钮、状态与弹窗',
        context: op.context || prevMeta.context || '手动编辑的 Antigravity 界面文案',
        uiRole: prevMeta.uiRole || '界面文案',
        lastTranslation: nextVal,
        edited: Boolean(op.location || op.context || prevMeta.edited),
        source: prevMeta.source || (op.action === 'add' ? 'manual' : 'dict'),
        liveSeen: Boolean(prevMeta.liveSeen),
        liveDomContext: prevMeta.liveDomContext || ''
      };
      if (catalog.discovered[key]) delete catalog.discovered[key];
      catChanged = true;
    } else if (op.action === 'skip') {
      const curVal = rawDict[key];
      const prevMeta = catalog.entries[key] || catalog.discovered[key] || {};
      const backupZh =
        typeof curVal === 'string' && curVal !== key && curVal.trim()
          ? curVal
          : prevMeta.lastTranslation || '';

      rawDict[key] = null;
      dictChanged = true;

      catalog.entries[key] = {
        location: op.location || prevMeta.location || '通用按钮、状态与弹窗',
        context: op.context || prevMeta.context || '已标记为不翻译（保持英文原文）',
        uiRole: prevMeta.uiRole || '界面文案',
        lastTranslation: backupZh,
        edited: Boolean(prevMeta.edited),
        source: prevMeta.source || 'dict',
        liveSeen: Boolean(prevMeta.liveSeen),
        liveDomContext: prevMeta.liveDomContext || ''
      };
      if (catalog.discovered[key]) delete catalog.discovered[key];
      catChanged = true;
    } else if (op.action === 'unskip') {
      const prevMeta = catalog.entries[key] || {};
      const restored =
        typeof op.value === 'string' && op.value.trim()
          ? op.value.trim()
          : prevMeta.lastTranslation && prevMeta.lastTranslation !== key
          ? prevMeta.lastTranslation
          : '';
      if (restored) {
        rawDict[key] = restored;
        dictChanged = true;
      } else {
        // No previous translation exists: move back to discovered untranslated list
        delete rawDict[key];
        dictChanged = true;
        catalog.discovered[key] = {
          location: prevMeta.location || '通用按钮、状态与弹窗',
          context: prevMeta.context || '已取消跳过，等待填写中文译文',
          uiRole: prevMeta.uiRole || '界面文案',
          liveDomContext: prevMeta.liveDomContext || ''
        };
        delete catalog.entries[key];
        catChanged = true;
      }
    } else if (op.action === 'meta') {
      const target = catalog.entries[key] || catalog.discovered[key];
      if (target) {
        if (typeof op.location === 'string' && op.location.trim()) target.location = op.location.trim();
        if (typeof op.context === 'string' && op.context.trim()) target.context = op.context.trim();
        target.edited = true;
        catChanged = true;
      }
    } else if (op.action === 'delete-discovered') {
      if (catalog.discovered[key]) {
        delete catalog.discovered[key];
        catChanged = true;
      }
    }
  }

  if (dictChanged) {
    ignoreOwnI18nWriteUntil = Date.now() + 900;
    atomicWriteUtf8(I18N_PATH, JSON.stringify(rawDict, null, 2) + '\n');
  }
  if (catChanged) {
    catalog.generatedAt = new Date().toISOString();
    atomicWriteUtf8(CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n');
  }

  let syncRes = null;
  if (autoSync && dictChanged) {
    syncRes = syncCoreAssetsToPlugin({ i18nOnly: true });
  }

  return { ok: true, dictChanged, catChanged, sync: syncRes };
}

// Read-only CDP live window text scanner (uses Antigravity's existing DevToolsActivePort)
function resolveDevToolsPortFile() {
  const home = os.homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'Antigravity', 'DevToolsActivePort'));
    candidates.push(path.join(appData, 'Antigravity - Insiders', 'DevToolsActivePort'));
  } else if (process.platform === 'darwin') {
    candidates.push(path.join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
    candidates.push(path.join(home, 'Library', 'Application Support', 'Antigravity - Insiders', 'DevToolsActivePort'));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    candidates.push(path.join(xdg, 'Antigravity', 'DevToolsActivePort'));
    candidates.push(path.join(xdg, 'Antigravity - Insiders', 'DevToolsActivePort'));
  }
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function findWorkbenchCdpTarget() {
  const portFile = resolveDevToolsPortFile();
  if (!portFile) {
    return { ok: false, error: '未检测到正在运行且开启调试端口的 Antigravity 窗口（找不到 DevToolsActivePort）。' };
  }
  const lines = readTextSafe(portFile).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const port = Number(lines[0]);
  if (!Number.isFinite(port) || port <= 0) {
    return { ok: false, error: 'DevToolsActivePort 端口无效。' };
  }

  let targets = [];
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    targets = await res.json();
  } catch (err) {
    return { ok: false, error: `无法连接本地 CDP 调试端口（127.0.0.1:${port}）：${err.message}` };
  }

  // Strictly skip Dev Studio itself, devtools windows, and splash data: URLs
  const isStudioTarget = (t) =>
    /Dev Studio/i.test(t.title || '') ||
    (activeBoundPort > 0 && String(t.url || '').includes(`127.0.0.1:${activeBoundPort}`));

  const pageTarget =
    targets.find(
      (t) =>
        t &&
        t.type === 'page' &&
        t.webSocketDebuggerUrl &&
        !isStudioTarget(t) &&
        !/^(devtools|data|about):/i.test(t.url || '') &&
        (/Antigravity/i.test(t.title || '') || /https:\/\/127\.0\.0\.1:/i.test(t.url || ''))
    ) ||
    targets.find(
      (t) =>
        t &&
        t.type === 'page' &&
        t.webSocketDebuggerUrl &&
        !isStudioTarget(t) &&
        !/^(devtools|data|about):/i.test(t.url || '') &&
        /127\.0\.0\.1|localhost|vscode-file/i.test(t.url || '')
    );

  if (!pageTarget) {
    return { ok: false, error: '未在 CDP 目标列表中找到 Antigravity 主工作台页面。' };
  }
  return { ok: true, port, pageTarget };
}

function runCdpEval(wsUrl, expression, { awaitPromise = false, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('CDP 执行超时'));
    }, timeoutMs);
    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise, returnByValue: true }
        })
      );
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id === 1) {
          clearTimeout(timer);
          ws.close();
          if (msg.result?.exceptionDetails) {
            reject(new Error(msg.result.exceptionDetails.text || '页面脚本执行异常'));
          } else {
            resolve(msg.result?.result?.value);
          }
        }
      } catch (e) {
        clearTimeout(timer);
        ws.close();
        reject(e);
      }
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket 连接失败'));
    });
  });
}

async function scanLiveAntigravityWindow() {
  const foundTarget = await findWorkbenchCdpTarget();
  if (!foundTarget.ok) return foundTarget;
  const { port, pageTarget } = foundTarget;

  const evalExpr = `(() => {
    const EXCLUDE = 'code, pre, kbd, samp, style, script, noscript, [data-ag-i18n-ignore], #ag-hud-plugin-card, [data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, .monaco-editor, .monaco-diff-editor, .xterm, [class*="onyx-key"], .prose, .markdown, [class*="chat-message"], [data-testid="conversation-row-sidebar"] a[href^="/c/"], [data-testid="conversation-row-sidebar"] span.truncate, [data-testid="conversation-row-history"] a[href^="/c/"], [data-testid="conversation-row-history"] span.truncate, #ag-live-metrics-pill, .ag-live-metrics-pill, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .ag-turn-metrics';
    const origMap = window.__ag_orig_text_map;
    const found = new Map();

    function describeLandmark(el) {
      if (!el || !el.closest) return { loc: '对话工作区与工具栏', desc: '主窗口界面元素' };
      const dialog = el.closest('[role="dialog"]');
      if (dialog) {
        const h = dialog.querySelector('h1, h2, h3, [role="heading"]');
        const title = h ? String((origMap && h.firstChild && origMap.get(h.firstChild)?.origRaw) || h.textContent || '').trim().slice(0, 40) : '';
        return {
          loc: /setting|permission|model|shortcut|voice|browser|account/i.test(title) ? '系统设置 · 常规与外观' : '通用按钮、状态与弹窗',
          desc: '弹出对话框' + (title ? '「' + title + '」' : '') + '内的' + el.tagName.toLowerCase() + '元素'
        };
      }
      if (el.closest('[data-testid="side-question-tab-content"]')) {
        return { loc: '支线提问（旁路）', desc: '右侧支线提问面板内的界面文案' };
      }
      if (el.closest('#antigravity\\\\.agentSidePanelInputBox')) {
        return { loc: '对话工作区与工具栏', desc: '对话输入框与底部工具栏控件' };
      }
      if (el.closest('aside, nav, [data-testid*="sidebar"]')) {
        return { loc: '侧边栏与对话列表', desc: '左侧边栏导航与对话管理区域' };
      }
      if (el.closest('header')) {
        return { loc: '对话工作区与工具栏', desc: '顶部标题栏或操作工具栏' };
      }
      if (el.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')) {
        return { loc: '通用按钮、状态与弹窗', desc: '下拉菜单或弹出气泡中的选项文案' };
      }
      const role = el.getAttribute && (el.getAttribute('role') || el.tagName.toLowerCase());
      return { loc: '对话工作区与工具栏', desc: '主界面 ' + (role || '文本') + ' 元素' };
    }

    function looksLikeUiEnglish(s) {
      if (!s || s.length > 260) return false;
      if (!/[A-Za-z]/.test(s)) return false;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return false;
      if (/^(https?:\\/\\/|file:\\/\\/|[A-Za-z]:\\\\|\\/[\\w.-]+\\/)/i.test(s)) return false;
      if (/^[\\d.,:%+\\-/\\s]+$/.test(s)) return false;
      if (/^\\d+\\s*(s|m|h|d|w|mo|y)$/i.test(s)) return false;
      if (/^(Conversation:|Started |Thought for |Worked for |Running for |Turn \\d+ of \\d+|See all \\(\\d+\\)|Load older messages)/i.test(s)) return false;
      if (/^[\\u4e00-\\u9fa5]/.test(s) && !/[A-Za-z]{3,}/.test(s)) return false;
      return true;
    }

    function addItem(raw, el, attrName, alreadyTranslated) {
      const s = String(raw || '').trim();
      if (!looksLikeUiEnglish(s)) return;
      if (!found.has(s)) {
        const lm = describeLandmark(el);
        const suffix = attrName ? '（属性 ' + attrName + '）' : '';
        found.set(s, { key: s, location: lm.loc, domContext: lm.desc + suffix, alreadyTranslated: Boolean(alreadyTranslated) });
      }
    }

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === 1) {
          if (node.matches && node.matches(EXCLUDE + ', [data-testid="conversation-row-sidebar"], [data-testid="conversation-row-history"], [data-testid="project-row"], [data-testid="breadcrumb-segment"]')) return NodeFilter.FILTER_REJECT;
          for (const attr of ['title', 'placeholder', 'aria-label']) {
            const origAttr = node.getAttribute('data-ag-orig-' + attr);
            const curVal = node.getAttribute(attr);
            if (origAttr) addItem(origAttr, node, attr, true);
            else if (curVal && !/[\\u4e00-\\u9fa5]/.test(curVal)) addItem(curVal, node, attr, false);
          }
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const rec = origMap && typeof origMap.get === 'function' ? origMap.get(node) : null;
      const orig = rec && rec.origRaw ? rec.origRaw : node.nodeValue;
      if (rec) {
        addItem(orig, node.parentElement, '', true);
      } else if (orig && !/[\\u4e00-\\u9fa5]/.test(orig)) {
        addItem(orig, node.parentElement, '', false);
      }
    }
    return Array.from(found.values());
  })()`;

  let scanned;
  try {
    scanned = await runCdpEval(pageTarget.webSocketDebuggerUrl, evalExpr, { timeoutMs: 6000 });
    if (!Array.isArray(scanned)) scanned = [];
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const rawDict = readJsonSafe(I18N_PATH, {});
  const catalog = ensureCatalogReady();
  if (!catalog.entries) catalog.entries = {};
  if (!catalog.discovered) catalog.discovered = {};

  for (const m of Object.values(catalog.entries)) {
    m.liveSeen = false;
  }

  let matchedExisting = 0;
  let newlyDiscovered = 0;

  for (const item of scanned) {
    const k = String(item.key || '').trim();
    if (!k) continue;
    if (Object.prototype.hasOwnProperty.call(rawDict, k)) {
      matchedExisting++;
      if (catalog.entries[k]) {
        catalog.entries[k].liveSeen = true;
        if (item.domContext) catalog.entries[k].liveDomContext = item.domContext;
      }
    } else if (!item.alreadyTranslated) {
      if (!catalog.discovered[k]) newlyDiscovered++;
      const loc = classifyLocation(k, '') || item.location || '对话工作区与工具栏';
      const detail = detectUiRoleAndContext(k, '', loc);
      catalog.discovered[k] = {
        location: loc,
        context: `${detail.context}（当前窗口实测：${item.domContext || '界面可见文案'}）`,
        uiRole: detail.uiRole || '实时采集',
        liveSeen: true,
        firstSeenAt: (catalog.discovered[k] && catalog.discovered[k].firstSeenAt) || new Date().toISOString(),
        liveDomContext: item.domContext || ''
      };
    }
  }

  catalog.generatedAt = new Date().toISOString();
  atomicWriteUtf8(CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n');

  return {
    ok: true,
    port,
    totalScanned: scanned.length,
    matchedExisting,
    newlyDiscovered
  };
}

// Read-only full UI string extraction from Antigravity's loaded renderer bundle (/main.js)
async function scanAntigravityUiBundle() {
  const foundTarget = await findWorkbenchCdpTarget();
  if (!foundTarget.ok) return foundTarget;
  const { port, pageTarget } = foundTarget;

  const extractExpr = `(async () => {
    const resp = await fetch('/main.js');
    if (!resp.ok) throw new Error('无法读取前端脚本 /main.js (HTTP ' + resp.status + ')');
    const code = await resp.text();
    const found = new Map();

    function decodeLit(rawLit) {
      try {
        return JSON.parse('"' + rawLit.replace(/\\\\'/g, "'").replace(/(?<!\\\\)"/g, '\\\\"') + '"').trim();
      } catch {
        return '';
      }
    }

    function looksLikeUiText(str) {
      if (!str || str.length < 2 || str.length > 240) return false;
      if (!/[A-Za-z]/.test(str)) return false;
      if (/[\\r\\n\\t]/.test(str)) return false;
      if (/^(https?:\\/\\/|mailto:|file:|plugin:|vscode|data:|#|\\.|\\/|@|\\$|\\{|\\[|<|M\\d|rgb|hsl|var\\(|--)/.test(str)) return false;
      if (/^[a-z0-9_.:/-]+$/.test(str)) return false;
      if (/^[A-Z0-9_]+$/.test(str) && str.length > 5) return false;
      if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(str)) return false;
      if (/[{}\\[\\]<>\\\\;=]/.test(str)) return false;
      if (/^(text-|bg-|border-|flex|grid|w-|h-|p-|px-|py-|m-|mx-|my-|gap-|rounded|items-|justify-|overflow-|shadow-|ring-|hover:|focus:|dark:|font-|leading-|tracking-|cursor-|select-|transition|duration-|animate-|opacity-|z-|inset-|top-|bottom-|left-|right-|space-)/.test(str)) return false;
      if (/\\b(Worker RPC|JSON-serializable|isolated script worker|Uint8Array|ArrayBuffer|protobuf|gRPC|InvalidStateError|AbortError|TypeError|SyntaxError|ReferenceError|RangeError|application\\/json|text\\/plain|text\\/html|image\\/png)\\b/i.test(str)) return false;
      if (!/^[A-Z0-9("+']/.test(str) && !/\\s/.test(str)) return false;
      if (/^[\\d.,:%+\\-/\\s]+$/.test(str)) return false;
      if (!/\\s/.test(str) && /[a-z][A-Z]/.test(str) && !/^(GitHub|macOS|iOS|iPhone|iPad|JavaScript|TypeScript|OneDrive|PowerShell|DevTools|YouTube|LinkedIn|OpenAI|ChatGPT|DeepMind|Antigravity|Worktrees?|WebSocket|OAuth|GraphQL|PostgreSQL|MySQL|SQLite|Wi-Fi|BestOfN)$/.test(str)) return false;
      if (!/\\s/.test(str) && /[-_./:]/.test(str) && !/^(Auto-Resolve|Best-of-N|Built-in|Non-Workspace|Wi-Fi|Read-Only|Pre-Tool|Post-Tool|5-hour|Sub-Agent|Multi-Agent)$/i.test(str)) return false;
      return true;
    }

    function record(str, prop, idx) {
      if (!looksLikeUiText(str)) return;
      if (found.has(str)) return;
      const start = Math.max(0, idx - 240);
      const end = Math.min(code.length, idx + 240);
      const snip = code.slice(start, end);
      const testIdM = snip.match(/data-testid["']?\\s*:\\s*["']([^"']+)["']/);
      const nearM = snip.match(/(?:title|label|heading)\\s*:\\s*"([A-Z][^"\\\\]{2,48})"/);
      const nearTitle = nearM && nearM[1] !== str ? nearM[1] : '';
      found.set(str, { key: str, prop, testId: testIdM ? testIdM[1] : '', nearTitle });
    }

    // 1. Named UI object / JSX props (expanded with tone, tagTitle, tagDescription, badge, hint, actionLabel, etc.)
    const propRe = /(?:\\b(children|title|label|description|subtitle|placeholder|tooltip|heading|caption|header|emptyText|confirmText|cancelText|buttonText|helperText|emptyMessage|summary|tone|tagTitle|tagDescription|badge|hint|emptyTitle|emptyDescription|actionLabel|buttonLabel|ariaLabel)|["'](aria-label|data-tooltip-content)["'])\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)')/g;
    let m;
    while ((m = propRe.exec(code)) !== null) {
      const prop = m[1] || m[2] || 'text';
      const raw = m[3] !== undefined ? m[3] : m[4];
      record(decodeLit(raw), prop, m.index);
    }

    // 1b. Destructured default parameters: ({ placeholder: c = "Search shortcuts...", ariaLabel: d = "Search shortcuts" })
    const defParamRe = /\\b(placeholder|title|label|ariaLabel|description|subtitle|tooltip|emptyText|confirmText|cancelText|buttonText|heading)\\s*:\\s*[a-zA-Z_$][\\w$]*\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"/g;
    while ((m = defParamRe.exec(code)) !== null) {
      record(decodeLit(m[2]), m[1], m.index);
    }

    // 1c. Brand-templated literals (Antigravity vs Jetski ternary inside template strings)
    const brandTplRe = new RegExp('\\x60([^\\x60]{0,160})[$][{][^\\x60{}]{1,90}[?][ \\t\\r\\n]*"(Antigravity|Jetski)"[ \\t\\r\\n]*:[ \\t\\r\\n]*"(Antigravity|Jetski)"[ \\t\\r\\n]*[}]([^\\x60]{0,160})\\x60', 'g');
    while ((m = brandTplRe.exec(code)) !== null) {
      const resolved = (m[1] + 'Antigravity' + m[4]).trim();
      record(resolved, 'template-text', m.index);
    }

    // 2. Ternary UI props: label: cond ? "A" : "B"
    const ternRe = /(?:\\b(children|title|label|description|placeholder|tooltip|tagDescription)|["'](aria-label)["'])\\s*:\\s*[^,{}()]{1,90}\\?\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"/g;
    while ((m = ternRe.exec(code)) !== null) {
      const prop = m[1] || m[2] || 'children';
      record(decodeLit(m[3]), prop, m.index);
      record(decodeLit(m[4]), prop, m.index);
    }

    // 3. React.createElement(Tag, props|null, ...args) — capture direct string & &&"..." children
    const ceDirectRe = /\\.createElement\\([^,]{1,40},(?:null|\\{[^{}]{0,420}\\}),\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*[,)]/g;
    while ((m = ceDirectRe.exec(code)) !== null) {
      record(decodeLit(m[1]), 'element-text', m.index);
    }
    const ceExtraArgRe = /\\.createElement\\([^,]{1,40},(?:null|\\{[^{}]{0,320}\\}),[^;]{1,360}&&\\s*"((?:[^"\\\\]|\\\\.)*)"/g;
    while ((m = ceExtraArgRe.exec(code)) !== null) {
      record(decodeLit(m[1]), 'element-text', m.index);
    }

    // 4. React.createElement(Tag, props|null, cond ? "A" : "B")
    const ceTernRe = /\\.createElement\\([^,]{1,40},(?:null|\\{[^{}]{0,260}\\}),\\s*[^,{}()]{1,80}\\?\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*[,)]/g;
    while ((m = ceTernRe.exec(code)) !== null) {
      record(decodeLit(m[1]), 'element-text', m.index);
      record(decodeLit(m[2]), 'element-text', m.index);
    }

    // 5. Direct string literals inside children: ["A", ...]
    const arrRe = /\\bchildren\\s*:\\s*\\[([^\\]]{2,400})\\]/g;
    while ((m = arrRe.exec(code)) !== null) {
      const body = m[1];
      let depth = 0, inStr = false, esc = false, buf = '';
      for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (inStr) {
          if (esc) { buf += ch; esc = false; continue; }
          if (ch === '\\\\') { buf += ch; esc = true; continue; }
          if (ch === '"') {
            inStr = false;
            if (depth === 0) record(decodeLit(buf), 'children', m.index);
            buf = '';
          } else buf += ch;
        } else {
          if (ch === '{' || ch === '(') depth++;
          else if (ch === '}' || ch === ')') depth = Math.max(0, depth - 1);
          else if (ch === '"' && depth === 0) { inStr = true; buf = ''; }
        }
      }
    }

    // 6. Read server-delivered dynamic model tags & descriptions from live React fiber state (read-only)
    const serverModels = [];
    try {
      const seenModel = new Set();
      const rootEl = document.getElementById('root') || document.body.firstElementChild;
      const fk = rootEl && Object.keys(rootEl).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
      const rootFiber = fk ? rootEl[fk] : null;
      if (rootFiber) {
        const q = [rootFiber];
        let steps = 0;
        const collectArr = (arr) => {
          if (!Array.isArray(arr) || arr.length === 0 || arr.length > 80) return;
          if (!arr[0] || typeof arr[0] !== 'object' || !('tagTitle' in arr[0] || 'tagDescription' in arr[0])) return;
          for (const item of arr) {
            const lbl = String(item.label || item.displayName || '').trim();
            const tt = String(item.tagTitle || '').trim();
            const td = String(item.tagDescription || '').trim();
            if (tt && !seenModel.has('T:' + tt)) {
              seenModel.add('T:' + tt);
              serverModels.push({ key: tt, prop: 'server-model-tag', testId: '', nearTitle: lbl || 'Model Badge' });
            }
            if (td && !seenModel.has('D:' + td)) {
              seenModel.add('D:' + td);
              serverModels.push({ key: td, prop: 'server-model-desc', testId: '', nearTitle: lbl ? lbl + (tt ? ' · ' + tt : '') : 'Model Tooltip' });
            }
            if (Array.isArray(item.contextWindowOptions)) {
              for (const opt of item.contextWindowOptions) {
                const od = String((opt && opt.description) || '').trim();
                if (od && !seenModel.has('C:' + od)) {
                  seenModel.add('C:' + od);
                  serverModels.push({ key: od, prop: 'server-model-desc', testId: '', nearTitle: lbl || 'Context Window' });
                }
              }
            }
          }
        };
        while (q.length && steps < 4000) {
          steps++;
          const f = q.shift();
          if (!f) continue;
          if (f.memoizedProps && typeof f.memoizedProps === 'object') {
            for (const k of Object.keys(f.memoizedProps)) {
              const v = f.memoizedProps[k];
              if (!v || typeof v !== 'object') continue;
              if (Array.isArray(v)) collectArr(v);
              else {
                if (v.models) collectArr(v.models);
                if (v.clientModelConfigs) collectArr(v.clientModelConfigs);
                if (v.modelConfigs) collectArr(v.modelConfigs);
                if (v.userStatus?.cascadeModelConfigData?.clientModelConfigs) {
                  collectArr(v.userStatus.cascadeModelConfigData.clientModelConfigs);
                }
              }
            }
          }
          if (f.memoizedState) {
            let s = f.memoizedState;
            let sc = 0;
            while (s && sc < 15) {
              sc++;
              const v = s.memoizedState;
              if (v && typeof v === 'object') {
                if (Array.isArray(v)) collectArr(v);
                else {
                  if (v.clientModelConfigs) collectArr(v.clientModelConfigs);
                  if (v.cascadeModelConfigData?.clientModelConfigs) collectArr(v.cascadeModelConfigData.clientModelConfigs);
                  if (v.userStatus?.cascadeModelConfigData?.clientModelConfigs) {
                    collectArr(v.userStatus.cascadeModelConfigData.clientModelConfigs);
                  }
                }
              }
              s = s.next;
            }
          }
          if (f.child) q.push(f.child);
          if (f.sibling) q.push(f.sibling);
        }
      }
    } catch {}

    for (const sm of serverModels) {
      if (!found.has(sm.key)) found.set(sm.key, sm);
    }

    return { bundleBytes: code.length, serverModelCount: serverModels.length, items: Array.from(found.values()) };
  })()`;

  let res;
  try {
    res = await runCdpEval(pageTarget.webSocketDebuggerUrl, extractExpr, { awaitPromise: true, timeoutMs: 15000 });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const items = Array.isArray(res && res.items) ? res.items : [];
  const rawDict = readJsonSafe(I18N_PATH, {});
  const lowerDict = new Map();
  for (const [k, v] of Object.entries(rawDict)) {
    if (k.startsWith('_') || typeof v !== 'string' || v === k || !v.trim()) continue;
    const lk = k.toLowerCase();
    if (!lowerDict.has(lk)) lowerDict.set(lk, { key: k, val: v });
  }

  const catalog = ensureCatalogReady();
  if (!catalog.entries) catalog.entries = {};
  if (!catalog.discovered) catalog.discovered = {};

  const PROP_ZH = {
    title: '标题',
    label: '标签/选项名',
    description: '说明文案',
    subtitle: '副标题',
    placeholder: '输入框占位符',
    tooltip: '悬浮提示',
    'aria-label': '无障碍提示',
    'data-tooltip-content': '气泡提示',
    'element-text': '界面元素文本',
    children: '界面文本',
    heading: '分组标题',
    summary: '摘要文案',
    emptyText: '空状态提示',
    emptyMessage: '空状态提示',
    confirmText: '确认按钮',
    cancelText: '取消按钮',
    buttonText: '按钮文案',
    helperText: '辅助说明',
    tone: '音色风格描述',
    tagTitle: '模型/标签徽章',
    tagDescription: '模型/标签悬浮说明',
    badge: '徽章文案',
    hint: '提示文案',
    actionLabel: '操作按钮',
    buttonLabel: '按钮文案',
    ariaLabel: '无障碍提示',
    'template-text': '动态模板文案',
    'server-model-tag': '服务端下发模型徽章',
    'server-model-desc': '服务端下发模型说明'
  };

  let matchedExisting = 0;
  let caseChangedCount = 0;
  let brandNewCount = 0;

  for (const item of items) {
    const k = String(item.key || '').trim();
    if (!k) continue;
    if (Object.prototype.hasOwnProperty.call(rawDict, k)) {
      matchedExisting++;
      continue;
    }

    const caseHit = lowerDict.get(k.toLowerCase()) || null;
    if (caseHit) caseChangedCount++;
    else brandNewCount++;

    const prevMeta = catalog.discovered[k];
    const isServerModel = item.prop === 'server-model-tag' || item.prop === 'server-model-desc';
    const isVoiceTone = item.prop === 'tone';
    const loc = isServerModel
      ? '系统设置 · 模型与配额'
      : isVoiceTone
      ? '系统设置 · 语音与听写'
      : (caseHit && catalog.entries[caseHit.key] && catalog.entries[caseHit.key].location) ||
        classifyLocation(k, '');
    const detail = detectUiRoleAndContext(k, '', loc);
    const propZh = PROP_ZH[item.prop] || '界面文案';
    const clueParts = [propZh];
    if (item.nearTitle) clueParts.push(`邻近「${item.nearTitle}」`);
    if (item.testId) clueParts.push(`#${item.testId}`);

    const contextText = caseHit
      ? `原词条「${caseHit.key}」大小写更新（原译文：${caseHit.val}）；${clueParts.join(' · ')}`
      : isServerModel
      ? `由服务端动态下发至模型选择菜单（${clueParts.join(' · ')}）`
      : isVoiceTone
      ? `音色选择弹窗中的语音风格描述（${clueParts.join(' · ')}）`
      : `${detail.context}（前端源码提取：${clueParts.join(' · ')}）`;

    catalog.discovered[k] = {
      location: prevMeta && prevMeta.edited ? prevMeta.location : loc,
      context: prevMeta && prevMeta.edited ? prevMeta.context : contextText,
      uiRole: caseHit ? '大小写变更' : detail.uiRole || propZh,
      liveSeen: Boolean(prevMeta && prevMeta.liveSeen),
      firstSeenAt: (prevMeta && prevMeta.firstSeenAt) || new Date().toISOString(),
      liveDomContext: (prevMeta && prevMeta.liveDomContext) || ''
    };
  }

  catalog.generatedAt = new Date().toISOString();
  atomicWriteUtf8(CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n');

  return {
    ok: true,
    port,
    bundleMb: Number(((res.bundleBytes || 0) / 1024 / 1024).toFixed(2)),
    totalExtracted: items.length,
    matchedExisting,
    caseChangedCount,
    brandNewCount
  };
}

// ============================================================================
// SSE Hot-Reload Hub & File Watchers
// ============================================================================

const sseClients = new Set();

function broadcastReload(kind, fileRel) {
  const payload = `event: reload\ndata: ${JSON.stringify({ kind, file: fileRel, ts: Date.now() })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function setupWatchers() {
  const debounceMap = new Map();
  const scheduleEmit = (kind, fileRel) => {
    const key = `${kind}:${fileRel}`;
    if (debounceMap.has(key)) clearTimeout(debounceMap.get(key));
    debounceMap.set(
      key,
      setTimeout(() => {
        debounceMap.delete(key);
        broadcastReload(kind, fileRel);
      }, 120)
    );
  };

  const watchDir = (dirPath, handler) => {
    if (!fs.existsSync(dirPath)) return;
    try {
      fs.watch(dirPath, { persistent: false }, (_ev, fname) => {
        if (!fname) return;
        const name = String(fname);
        if (name.endsWith('.tmp')) return;
        handler(name);
      });
    } catch (err) {
      console.warn(`[DevStudio] watch skipped for ${dirPath}: ${err.message}`);
    }
  };

  watchDir(path.join(ROOT_DIR, 'core', 'styles'), (f) => {
    if (f.endsWith('.css')) scheduleEmit('css', `core/styles/${f}`);
  });
  watchDir(path.join(ROOT_DIR, 'user'), (f) => {
    if (f === 'custom.css') scheduleEmit('css', 'user/custom.css');
    else if (f === 'config.json') scheduleEmit('runtime', 'user/config.json');
  });
  watchDir(path.join(ROOT_DIR, 'core', 'runtime'), (f) => {
    if (f.endsWith('.js')) scheduleEmit('runtime', `core/runtime/${f}`);
  });
  watchDir(path.join(ROOT_DIR, 'core'), (f) => {
    if (f === 'i18n.json') {
      if (Date.now() < ignoreOwnI18nWriteUntil) return;
      scheduleEmit('i18n', 'core/i18n.json');
    }
  });
  watchDir(path.join(ROOT_DIR, 'rust-daemon', 'src'), (f) => {
    if (f === 'web_ui.rs') scheduleEmit('aux', 'rust-daemon/src/web_ui.rs');
  });
  watchDir(UI_DIR, (f) => {
    if (/\.(html|css|js)$/i.test(f)) scheduleEmit('studio', `devtools/ui/${f}`);
  });

  setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20000).unref();
}

// ============================================================================
// HTTP Request Router
// ============================================================================

function sendResponse(res, status, contentType, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(buf);
}

function sendJson(res, status, obj) {
  sendResponse(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));
}

function readRequestBodyJson(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin);
}

export function createStudioServer() {
  ensureCatalogReady();

  return http.createServer(async (req, res) => {
    if (!isAllowedOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
      return;
    }

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // SSE Live-Reload stream
      if (method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // Live real-source preview endpoints
      if (method === 'GET' && pathname === '/live/hud.css') {
        sendResponse(res, 200, 'text/css; charset=utf-8', getCombinedHudCss());
        return;
      }
      if (method === 'GET' && pathname === '/live/composer-stage.html') {
        sendResponse(res, 200, 'text/html; charset=utf-8', buildComposerStageHtml());
        return;
      }
      if (method === 'GET' && pathname === '/live/composer-runtime.js') {
        sendResponse(res, 200, 'application/javascript; charset=utf-8', buildRealHudRuntimeJs('composer'));
        return;
      }
      if (method === 'GET' && pathname === '/live/turn-stage.html') {
        sendResponse(res, 200, 'text/html; charset=utf-8', buildTurnStageHtml());
        return;
      }
      if (method === 'GET' && pathname === '/live/turn-runtime.js') {
        sendResponse(res, 200, 'application/javascript; charset=utf-8', buildRealHudRuntimeJs('turn'));
        return;
      }
      if (method === 'GET' && pathname === '/live/plugin-card-stage.html') {
        sendResponse(res, 200, 'text/html; charset=utf-8', buildPluginCardStageHtml());
        return;
      }
      if (method === 'GET' && pathname === '/live/plugin-card-runtime.js') {
        sendResponse(res, 200, 'application/javascript; charset=utf-8', buildRealHudRuntimeJs('plugin-card'));
        return;
      }
      if (method === 'GET' && pathname === '/live/aux-pane') {
        sendResponse(res, 200, 'text/html; charset=utf-8', buildAuxPaneLiveHtml());
        return;
      }
      if (method === 'GET' && pathname === '/live/aux-preload.js') {
        sendResponse(res, 200, 'application/javascript; charset=utf-8', buildAuxPreloadBridgeJs());
        return;
      }
      if (method === 'GET' && pathname === '/live/i18n-tester.js') {
        sendResponse(res, 200, 'application/javascript; charset=utf-8', buildI18nTesterRuntimeJs());
        return;
      }

      // APIs
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port: activeBoundPort,
          rootDir: ROOT_DIR,
          pluginDir: PLUGIN_DIR,
          pluginDirExists: fs.existsSync(PLUGIN_DIR),
          sseClients: sseClients.size
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid });
        setTimeout(() => {
          cleanupPidFile();
          for (const client of sseClients) {
            try { client.end(); } catch {}
          }
          sseClients.clear();
          process.exit(0);
        }, 80);
        return;
      }
      if (method === 'GET' && pathname === '/api/i18n/list') {
        sendJson(res, 200, getMergedI18nPayload());
        return;
      }
      if (method === 'POST' && pathname === '/api/i18n/save') {
        const body = await readRequestBodyJson(req);
        const ops = Array.isArray(body.ops) ? body.ops : [];
        const result = applyI18nSaveOps(ops, { autoSync: Boolean(body.autoSync) });
        sendJson(res, 200, result);
        return;
      }
      if (method === 'POST' && pathname === '/api/i18n/sync-plugin') {
        const body = await readRequestBodyJson(req).catch(() => ({}));
        const result = syncCoreAssetsToPlugin({ i18nOnly: Boolean(body.i18nOnly) });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }
      if (method === 'POST' && pathname === '/api/i18n/scan-live') {
        const result = await scanLiveAntigravityWindow();
        sendJson(res, result.ok ? 200 : 503, result);
        return;
      }
      if (method === 'POST' && pathname === '/api/i18n/scan-bundle') {
        const result = await scanAntigravityUiBundle();
        sendJson(res, result.ok ? 200 : 503, result);
        return;
      }

      // Static UI files under devtools/ui/
      if (method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(UI_DIR, rel);
        if (!resolved.startsWith(UI_DIR) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          sendResponse(res, 404, 'text/plain; charset=utf-8', 'Not Found');
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        sendResponse(res, 200, MIME_MAP[ext] || 'application/octet-stream', fs.readFileSync(resolved));
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  });
}

function listenWithFallback(server, startPort, maxTries = 20) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    let tries = 0;
    const attempt = () => {
      server.once('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && tries < maxTries) {
          tries++;
          port++;
          attempt();
        } else {
          reject(err);
        }
      });
      server.listen(port, '127.0.0.1', () => {
        resolve(port);
      });
    };
    attempt();
  });
}

function writePidFile(port) {
  try {
    atomicWriteUtf8(
      PID_PATH,
      JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() }, null, 2) + '\n'
    );
  } catch {}
}

function cleanupPidFile() {
  try {
    if (!fs.existsSync(PID_PATH)) return;
    const info = readJsonSafe(PID_PATH, null);
    if (!info || info.pid === process.pid) {
      fs.unlinkSync(PID_PATH);
    }
  } catch {}
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const startPort = Number(portArg ? portArg.slice(7) : process.env.AGY_STUDIO_PORT || 4390) || 4390;
  const server = createStudioServer();
  setupWatchers();
  listenWithFallback(server, startPort)
    .then((boundPort) => {
      activeBoundPort = boundPort;
      writePidFile(boundPort);
      process.once('exit', cleanupPidFile);
      process.once('SIGINT', () => { cleanupPidFile(); process.exit(0); });
      process.once('SIGTERM', () => { cleanupPidFile(); process.exit(0); });
      console.log('');
      console.log(`  Antigravity-HUD Dev Studio 已启动`);
      console.log(`  本地地址: http://127.0.0.1:${boundPort}`);
      console.log(`  源码目录: ${ROOT_DIR}`);
      console.log(`  热刷新:   已监听 core/styles, core/runtime, core/i18n.json, user/custom.css, rust-daemon/src/web_ui.rs`);
      console.log('');
    })
    .catch((err) => {
      console.error('[DevStudio] 启动失败:', err.message);
      process.exit(1);
    });
}
