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
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildCatalog, classifyLocation, detectUiRoleAndContext } from './generate-i18n-catalog.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const UI_DIR = path.join(__dirname, 'ui');
const APP_LOCALES_DIR = path.join(ROOT_DIR, 'core', 'locales', 'app');
const HUD_LOCALES_DIR = path.join(ROOT_DIR, 'core', 'locales', 'hud');
const I18N_PATH = path.join(APP_LOCALES_DIR, 'zh-CN.json');
const CATALOG_PATH = path.join(__dirname, 'i18n-catalog.json');
const BUNDLE_BASELINE_PATH = path.join(__dirname, 'i18n-bundle-baseline.json');
const PID_PATH = path.join(__dirname, '.studio.pid');
const WEB_UI_RS_PATH = path.join(ROOT_DIR, 'rust-daemon', 'src', 'web_ui.rs');
const PART_05_HUD_I18N_PATH = path.join(ROOT_DIR, 'core', 'runtime', '05-hud-i18n.js');
const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-hud');

const APP_SUPPORTED_LANGS = ['zh-CN', 'zh-HK', 'ja'];
const HUD_SUPPORTED_LANGS = ['zh-CN', 'zh-HK', 'ja', 'en'];

function normalizeAppLang(raw) {
  const s = String(raw || '').trim();
  if (s === 'zh-HK') return 'zh-HK';
  if (s === 'ja') return 'ja';
  return 'zh-CN';
}

function normalizeHudLang(raw) {
  const s = String(raw || '').trim();
  if (s === 'zh-HK') return 'zh-HK';
  if (s === 'ja') return 'ja';
  if (s === 'en') return 'en';
  return 'zh-CN';
}

function getAppLocalePath(lang) {
  return path.join(APP_LOCALES_DIR, `${normalizeAppLang(lang)}.json`);
}

function getHudLocalePath(lang) {
  return path.join(HUD_LOCALES_DIR, `${normalizeHudLang(lang)}.json`);
}

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

// Locate local Google Sans fallback font files (e.g. Windows user Fonts dir) so
// Dev Studio renders authentic Google Sans even when offline, while loading
// Google Sans Flex variable webfont online to match Antigravity's native UI.
const LOCAL_FONT_CANDIDATES = {
  'google-sans-regular.ttf': ['GoogleSansStatic-Regular.ttf', 'GoogleSans-Regular.ttf', 'ProductSans-Regular.ttf'],
  'google-sans-italic.ttf': ['GoogleSansStatic-Italic.ttf', 'GoogleSans-Italic.ttf'],
  'google-sans-bold.ttf': ['GoogleSansStatic-Bold.ttf', 'GoogleSans-Bold.ttf', 'ProductSans-Bold.ttf'],
  'google-sans-bold-italic.ttf': ['GoogleSansStatic-BoldItalic.ttf', 'GoogleSans-BoldItalic.ttf']
};

let cachedLocalFontsMap = null;

function discoverLocalFonts() {
  if (cachedLocalFontsMap) return cachedLocalFontsMap;
  const dirs = [];
  if (process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
  }
  if (process.env.WINDIR) {
    dirs.push(path.join(process.env.WINDIR, 'Fonts'));
  }
  dirs.push(path.join(os.homedir(), 'Library', 'Fonts'), '/Library/Fonts', '/usr/share/fonts');

  const found = {};
  for (const [routeKey, names] of Object.entries(LOCAL_FONT_CANDIDATES)) {
    for (const dir of dirs) {
      if (!dir || !fs.existsSync(dir)) continue;
      let matchedPath = '';
      for (const fname of names) {
        const fp = path.join(dir, fname);
        if (fs.existsSync(fp)) {
          matchedPath = fp;
          break;
        }
      }
      if (matchedPath) {
        found[routeKey] = matchedPath;
        break;
      }
    }
  }
  cachedLocalFontsMap = found;
  return found;
}

function buildLocalFontsCss() {
  const fonts = discoverLocalFonts();
  const rules = [];
  if (fonts['google-sans-regular.ttf']) {
    rules.push(`@font-face {
  font-family: "Google Sans";
  font-style: normal;
  font-weight: 300 500;
  font-display: swap;
  src: local("Google Sans"), local("Google Sans Static"), url("/live/fonts/google-sans-regular.ttf") format("truetype");
}`);
  }
  if (fonts['google-sans-italic.ttf']) {
    rules.push(`@font-face {
  font-family: "Google Sans";
  font-style: italic;
  font-weight: 300 500;
  font-display: swap;
  src: local("Google Sans Italic"), local("Google Sans Static Italic"), url("/live/fonts/google-sans-italic.ttf") format("truetype");
}`);
  }
  if (fonts['google-sans-bold.ttf']) {
    rules.push(`@font-face {
  font-family: "Google Sans";
  font-style: normal;
  font-weight: 600 700;
  font-display: swap;
  src: local("Google Sans Bold"), local("Google Sans Static Bold"), url("/live/fonts/google-sans-bold.ttf") format("truetype");
}`);
  }
  if (fonts['google-sans-bold-italic.ttf']) {
    rules.push(`@font-face {
  font-family: "Google Sans";
  font-style: italic;
  font-weight: 600 700;
  font-display: swap;
  src: local("Google Sans Bold Italic"), local("Google Sans Static Bold Italic"), url("/live/fonts/google-sans-bold-italic.ttf") format("truetype");
}`);
  }
  return rules.length > 0 ? rules.join('\n\n') + '\n' : '/* No local Google Sans fallback files detected */\n';
}

const STUDIO_FONTS_HEAD_HTML =
  '<link rel="preconnect" href="https://fonts.googleapis.com" />\n' +
  '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />\n' +
  '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Google+Sans+Flex:opsz,wght@6..144,300..700&display=swap" />\n' +
  '<link rel="stylesheet" href="/live/fonts.css" />';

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

function loadAllHudLocalesFromDisk() {
  const out = {};
  for (const lang of HUD_SUPPORTED_LANGS) {
    const raw = readJsonSafe(getHudLocalePath(lang), {});
    const clean = {};
    for (const [k, v] of Object.entries(raw || {})) {
      if (!k.startsWith('_') && typeof v === 'string') clean[k] = v;
    }
    out[lang] = clean;
  }
  return out;
}

// Assemble the real production HUD runtime modules (05, 40, 45, 50, 70) with a non-invasive studio bridge
function buildRealHudRuntimeJs(mode) {
  const part05 = readTextSafe(PART_05_HUD_I18N_PATH);
  const part40 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '40-status-machine.js'));
  const part45 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '45-telemetry-renderer.js'));
  const part50 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '50-telemetry-ui.js'));
  const part70 = readTextSafe(path.join(ROOT_DIR, 'core', 'runtime', '70-hud-settings-ui.js'));
  const liveHudLocalesJson = JSON.stringify(loadAllHudLocalesFromDisk());

  return `
/* Live-assembled from real core/runtime/{05,40,45,50,70}-*.js (${mode}) */
(function () {
  var PATCH_VERSION = '2.0.5-studio';
  var ENABLED = true;
  var IS_SWARM_PLUGIN_FRAME = ${mode === 'plugin-card' ? 'true' : 'false'};
  var MODULES = {
    theme: false,
    i18n: false,
    metrics: true,
    quota: true,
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
    version: '2.0.5',
    enabled: true,
    language: 'zh-CN',
    languagePreference: 'auto',
    appLanguage: 'off',
    hudI18nLang: 'zh-CN',
    hudI18n: null,
    telemetryCacheMode: 'session',
    telemetryPosition: 'bottom',
    modules: Object.assign({}, MODULES, { quota: true }),
    typography: { enabled: false, replyFontSize: 15, uiFontSize: 14 },
    quota: {
      resetTimeFormat: 'countdown',
      dailyBudget: { enabled: false, mode: 'even', weights: [14, 14, 14, 14, 14, 15, 15] }
    },
    sshHostsCount: 0
  };
  function teardownHudUi() {}
  function normalizeModelMatchKey(label) {
    return String(label || '').toLowerCase().replace(/\\(extra\\)|\\bextra\\b/g, 'xhigh').replace(/[^a-z0-9]+/g, '');
  }

${part05}

  // Overlay live disk core/locales/hud/*.json onto HUD_BUILTIN_LOCALES for zero-drift hot reload
  (function () {
    var diskLocales = ${liveHudLocalesJson};
    if (diskLocales && typeof HUD_BUILTIN_LOCALES === 'object') {
      Object.keys(diskLocales).forEach(function (lk) {
        HUD_BUILTIN_LOCALES[lk] = Object.assign({}, HUD_BUILTIN_LOCALES[lk] || {}, diskLocales[lk]);
      });
    }
  })();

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
    hudT: typeof hudT === 'function' ? hudT : null,
    computeStatusSnapshot: computeStatusSnapshot,
    renderInlineTelemetryFromStats: renderInlineTelemetryFromStats,
    renderMetricsTooltipFromStats: renderMetricsTooltipFromStats,
    hydrateTelemetryHtmlInPlace: hydrateTelemetryHtmlInPlace,
    buildHudPluginCardInnerHtml: typeof buildHudPluginCardInnerHtml === 'function' ? buildHudPluginCardInnerHtml : null,
    syncAllHudConfigControls: typeof syncAllHudConfigControls === 'function' ? syncAllHudConfigControls : null,
    handleHudConfigControlClick: typeof handleHudConfigControlClick === 'function' ? handleHudConfigControlClick : null,
    handleHudConfigControlInput: typeof handleHudConfigControlInput === 'function' ? handleHudConfigControlInput : null,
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
    renderTurnMetrics: typeof renderTurnMetrics === 'function' ? renderTurnMetrics : null,
    stopMetricsRuntimeLoops: typeof stopMetricsRuntimeLoops === 'function' ? stopMetricsRuntimeLoops : null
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
      setLocale: function (lang, dictObj, skipList) {
        ACTIVE_LOCALE = normalizeAppI18nLocale(lang || 'zh-CN', true);
        window.__ag_i18n_locale = ACTIVE_LOCALE;
        i18nDictEpoch += 1;
        if (dictObj && typeof dictObj === 'object') {
          DICT = Object.assign(Object.create(null), dictObj);
          window.__ag_i18n_dict = DICT;
        }
        if (Array.isArray(skipList)) {
          SKIP_EXACT = new Set(skipList);
          window.__ag_i18n_skip = SKIP_EXACT;
        }
        i18nHasDict = ACTIVE_LOCALE !== 'en' || Object.keys(DICT).length > 0 || SKIP_EXACT.size > 0;
      },
      setData: function (dictObj, skipList, optLang) {
        if (optLang) {
          ACTIVE_LOCALE = normalizeAppI18nLocale(optLang, true);
          window.__ag_i18n_locale = ACTIVE_LOCALE;
        }
        i18nDictEpoch += 1;
        DICT = Object.assign(Object.create(null), dictObj || {});
        SKIP_EXACT = new Set(Array.isArray(skipList) ? skipList : []);
        window.__ag_i18n_dict = DICT;
        window.__ag_i18n_skip = SKIP_EXACT;
        i18nHasDict = ACTIVE_LOCALE !== 'en' || Object.keys(DICT).length > 0 || SKIP_EXACT.size > 0;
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
          note: hitDict ? '命中主词典精确词条 (' + ACTIVE_LOCALE + ')' : '命中 60-i18n-engine.js 动态正则规则 (' + ACTIVE_LOCALE + ')'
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
  var PATCH_VERSION = '2.0.5-studio';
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
    --font-sans: "Google Sans Flex", "Google Sans", "Google Sans Static", "PingFang UI SC Static", "PingFang UI SC", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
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
${STUDIO_FONTS_HEAD_HTML}
<style>${STAGE_THEME_CSS}
  :root {
    --ag-win-outer: #f8f9fb;
    --ag-win-canvas: #ffffff;
    --ag-win-line: rgba(15, 23, 42, 0.08);
    --ag-composer-halo-border: rgba(15, 23, 42, 0.06);
    --ag-composer-halo-bg: rgba(15, 23, 42, 0.014);
    --ag-composer-bg: #ffffff;
    --ag-composer-border: rgba(15, 23, 42, 0.11);
    --ag-composer-shadow: 0 1px 3px rgba(15, 23, 42, 0.045);
    --ag-orb-bg: #111315;
    --ag-orb-fg: #ffffff;
  }
  html[data-ag-theme-mode="dark"],
  html[data-ag-theme-mode="dark"] body,
  body.dark {
    --ag-win-outer: #0b121c;
    --ag-win-canvas: #091019;
    --ag-win-line: rgba(255, 255, 255, 0.065);
    --ag-composer-halo-border: rgba(255, 255, 255, 0.06);
    --ag-composer-halo-bg: rgba(255, 255, 255, 0.015);
    --ag-composer-bg: #111924;
    --ag-composer-border: rgba(255, 255, 255, 0.095);
    --ag-composer-shadow: 0 2px 10px rgba(0, 0, 0, 0.24);
    --ag-orb-bg: #eef2f6;
    --ag-orb-fg: #0b121c;
  }
  body {
    display: flex;
    flex-direction: column;
    justify-content: stretch;
    align-items: center;
    padding: 10px 18px 18px;
    overflow: hidden;
    background: var(--ag-win-outer);
  }
  body.is-capture-transparent {
    background: transparent !important;
  }
  body.is-capture-transparent html {
    background: transparent !important;
  }
  body.is-capture-mode {
    padding: 130px 130px !important;
  }
  body.is-capture-mode .stage-hint {
    display: none !important;
  }
  body.is-capture-mode .mock-titlebar,
  body.is-capture-mode .composer-halo {
    opacity: 1 !important;
  }
  body.is-capture-mode *,
  body.is-capture-mode *::before,
  body.is-capture-mode *::after,
  body.is-capture-mode #ag-live-metrics-tooltip,
  body.is-capture-mode #ag-live-metrics-tooltip *,
  body.is-capture-mode #ag-live-metrics-tooltip .ag-tt-l2,
  body.is-capture-mode #ag-live-metrics-tooltip .ag-tt-prefs,
  body.is-capture-mode #ag-live-metrics-tooltip .ag-tt-seg,
  body.is-capture-mode #ag-live-metrics-pill,
  body.is-capture-mode #ag-live-metrics-pill * {
    transition: none !important;
  }
  body.is-capture-smart[data-stage-pos="bottom"] .mock-titlebar {
    display: none !important;
  }
  body.is-capture-smart[data-stage-pos="bottom"] .stage-window {
    background: transparent !important;
    border-color: transparent !important;
    padding: 0 !important;
    justify-content: flex-end;
  }
  body.is-capture-smart[data-stage-pos="top-right"] .composer-halo {
    display: none !important;
  }
  body.is-capture-transparent.is-capture-smart[data-stage-pos="top-right"] .stage-window {
    background: transparent !important;
    border-color: transparent !important;
  }
  .stage-conv {
    width: 100%;
    max-width: var(--stage-box-width, 640px);
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: stretch;
    align-items: stretch;
    transition: max-width 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .mock-titlebar {
    height: 38px;
    min-height: 38px;
    padding: 0 2px 0 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-shrink: 0;
    transition: opacity 0.18s ease;
  }
  body[data-stage-pos="bottom"] .mock-titlebar {
    opacity: 0.56;
  }
  .mock-titlebar-left {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
  }
  .mock-titlebar-name {
    font-size: 13px;
    font-weight: 400;
    color: var(--secondary-foreground);
    letter-spacing: -0.005em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .mock-titlebar-toolbar {
    display: inline-flex;
    align-items: center;
    gap: 1px;
    flex-shrink: 0;
  }
  .mock-tb-ico {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    border: none;
    background: transparent;
    color: var(--secondary-foreground);
    opacity: 0.78;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: default;
    flex-shrink: 0;
  }
  .stage-window {
    flex: 1;
    min-height: 0;
    border-radius: 14px;
    border: 1px solid var(--ag-win-line);
    background: var(--ag-win-canvas);
    padding: 16px 14px 12px;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: stretch;
  }
  .stage-hint {
    position: fixed;
    left: 16px;
    bottom: 6px;
    font-size: 11px;
    color: var(--muted-foreground);
    opacity: 0.72;
    user-select: none;
    pointer-events: none;
    z-index: 2;
  }
  /* Native Antigravity double-ring composer bezel */
  .composer-halo {
    width: 100%;
    padding: 4px;
    border-radius: 26px;
    border: 1px solid var(--ag-composer-halo-border);
    background: var(--ag-composer-halo-bg);
    transition: opacity 0.18s ease;
  }
  body[data-stage-pos="top-right"] .composer-halo {
    opacity: 0.48;
  }
  .composer-shell {
    width: 100%;
    border-radius: 21px;
    border: 1px solid var(--ag-composer-border);
    background: var(--ag-composer-bg);
    padding: 12px 12px 9px 14px;
    box-shadow: var(--ag-composer-shadow);
  }
  .composer-input-mock {
    min-height: 36px;
    font-size: 14px;
    line-height: 1.45;
    color: var(--muted-foreground);
    padding: 1px 2px 12px;
    user-select: none;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .composer-toolbar-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-height: 32px;
  }
  .composer-left {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .composer-right {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .mock-ico-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 8px;
    border: none;
    background: transparent;
    color: var(--secondary-foreground);
    opacity: 0.84;
    padding: 0;
    cursor: default;
    flex-shrink: 0;
  }
  .mock-model-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 7px;
    border-radius: 8px;
    border: none;
    background: transparent;
    color: var(--foreground);
    font-family: inherit;
    font-size: 13px;
    font-weight: 400;
    white-space: nowrap;
    cursor: default;
    min-width: 0;
  }
  .mock-model-effort {
    color: var(--muted-foreground);
    font-weight: 400;
  }
  .mock-chevron {
    color: var(--muted-foreground);
    opacity: 0.85;
    flex-shrink: 0;
  }
  .mock-policy-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 7px;
    border-radius: 8px;
    border: none;
    background: transparent;
    color: var(--secondary-foreground);
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 400;
    white-space: nowrap;
    cursor: default;
  }
  .stage-conv[data-compact="1"] .mock-policy-btn {
    display: none;
  }
  .stage-conv[data-tight="1"] .mock-mic-btn,
  .stage-conv[data-tight="1"] .mock-model-effort {
    display: none;
  }
  .mock-send-orb {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 999px;
    border: none;
    background: var(--ag-orb-bg);
    color: var(--ag-orb-fg);
    padding: 0;
    margin-left: 2px;
    cursor: default;
    flex-shrink: 0;
  }
</style>
<link id="ag-live-css" rel="stylesheet" href="/live/hud.css" />
</head>
<body data-stage-pos="bottom">
  <div class="stage-hint" id="stage-hint">状态栏与浮窗 · 真实组件渲染</div>
  <div class="stage-conv" id="stage-conv" data-testid="conversation-view" data-cascade-id="00000000-0000-4000-8000-000000000001">
    <div class="mock-titlebar @container/titlebar" id="mock-titlebar">
      <div class="mock-titlebar-left">
        <span class="mock-titlebar-name">Antigravity HUD</span>
      </div>
      <div class="mock-titlebar-toolbar shrink-0" data-testid="pane-titlebar-toolbar">
        <button type="button" class="mock-tb-ico" aria-label="更多操作" tabindex="-1">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5.5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="18.5" r="1.5"/></svg>
        </button>
        <button type="button" class="mock-tb-ico" aria-label="任务与文档" tabindex="-1">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M8.5 9.5h7"/><path d="M8.5 13h7"/><path d="M8.5 16.5h4.5"/></svg>
        </button>
        <button type="button" class="mock-tb-ico" aria-label="右侧面板" tabindex="-1">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M15 4v16"/></svg>
        </button>
      </div>
    </div>
    <div class="stage-window" id="stage-window">
      <div class="composer-halo" id="composer-halo">
        <div id="antigravity.agentSidePanelInputBox" class="composer-shell">
          <div class="composer-input-mock">问问 Gemini，@ 引用内容，/ 调用指令</div>
          <div class="composer-toolbar-row">
            <div class="composer-left">
              <button type="button" class="mock-ico-btn" aria-label="添加附件" tabindex="-1">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
              </button>
              <button type="button" class="mock-model-btn" data-testid="model-selector-trigger" aria-label="Select model, current: Gemini 4 Neon (High)">
                <span id="mock-model-base">Gemini 4 Neon</span>
                <span class="mock-model-effort" id="mock-model-effort">High</span>
                <svg class="mock-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
              </button>
            </div>
            <div class="composer-right" id="mock-right-group">
              <button type="button" class="mock-policy-btn" tabindex="-1">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M12 8.5v4"/><circle cx="12" cy="15.5" r="0.6" fill="currentColor" stroke="none"/></svg>
                <span>完全放行</span>
                <svg class="mock-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
              </button>
              <button type="button" class="mock-ico-btn mock-mic-btn" aria-label="语音输入" tabindex="-1">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>
              </button>
              <button type="button" class="mock-send-orb" id="mock-send-btn" aria-label="语音或发送"></button>
            </div>
          </div>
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

  var ORB_IDLE_SVG =
    '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round">' +
    '<line x1="6" y1="10.2" x2="6" y2="15.8"/>' +
    '<line x1="10" y1="7" x2="10" y2="18.2"/>' +
    '<line x1="14" y1="10.2" x2="14" y2="15.8"/>' +
    '<path d="M18.2 3.8l.95 2.55 2.55.95-2.55.95-.95 2.55-.95-2.55-2.55-.95 2.55-.95.95-2.55Z" fill="currentColor" stroke="none"/>' +
    '</svg>';
  var ORB_STOP_SVG =
    '<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><rect x="1.5" y="1.5" width="9" height="9" rx="2"/></svg>';

  var qs = new URLSearchParams(window.location.search || '');
  var IS_CAPTURE = qs.get('capture') === '1';
  var CAPTURE_CROP = qs.get('crop') || 'smart';
  var CAPTURE_BG = qs.get('bg') || 'native';
  if (IS_CAPTURE) {
    if (E && typeof E.stopMetricsRuntimeLoops === 'function') {
      E.stopMetricsRuntimeLoops();
    }
    document.body.classList.add('is-capture-mode');
    if (CAPTURE_CROP === 'smart') document.body.classList.add('is-capture-smart');
    if (CAPTURE_BG === 'transparent') {
      document.documentElement.style.background = 'transparent';
      document.body.classList.add('is-capture-transparent');
    }
  }

  var applyingFromHost = false;
  var tooltipObserver = null;
  var observedTooltipEl = null;

  function readLivePopoverMode() {
    var tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt || tt.getAttribute('data-visible') !== '1') return 'hidden';
    var exp = tt.getAttribute('data-expanded') === '1';
    var prefs = tt.getAttribute('data-prefs') === '1';
    if (exp && prefs) return 'l2+prefs';
    if (exp) return 'l2';
    if (prefs) return 'prefs';
    return 'l1';
  }

  function observeTooltipUiChanges(tt) {
    if (IS_CAPTURE || !tt || observedTooltipEl === tt || typeof MutationObserver === 'undefined') return;
    if (tooltipObserver) {
      try { tooltipObserver.disconnect(); } catch (e) {}
    }
    observedTooltipEl = tt;
    tooltipObserver = new MutationObserver(function () {
      if (applyingFromHost) return;
      var mode = readLivePopoverMode();
      if (lastState) lastState.popoverMode = mode;
      window.parent.postMessage({ type: 'studio-composer-ui-sync', popoverMode: mode }, '*');
    });
    tooltipObserver.observe(tt, {
      attributes: true,
      attributeFilter: ['data-visible', 'data-expanded', 'data-prefs']
    });
  }

  function applyTheme(mode) {
    var dark = mode === 'dark';
    document.documentElement.setAttribute('data-ag-theme-mode', dark ? 'dark' : 'light');
    document.body.classList.toggle('dark', dark);
  }

  function splitModelDisplay(label) {
    var s = String(label || 'Gemini 4 Neon (High)').trim();
    var m = s.match(/^(.*?)\\s*\\(([^)]+)\\)\\s*$/);
    if (m) return { base: m[1].trim(), effort: m[2].trim() };
    var m2 = s.match(/^(.*?)\\s+(Low|Medium|High|XHigh|Xhigh|Thinking)$/i);
    if (m2) return { base: m2[1].trim(), effort: m2[2].trim() };
    return { base: s, effort: '' };
  }

  function updateStageHint(state, pill) {
    var hint = document.getElementById('stage-hint');
    if (!hint || !pill) return;
    var rowMode = pill.getAttribute('data-ag-row-mode') || 'middle';
    var w = state.boxWidth || 640;
    if (rowMode === 'topbar') {
      var density = pill.getAttribute('data-ag-topbar-density') || 'normal';
      hint.textContent = '容器宽 ' + w + 'px · 右上角顶栏 · 密度：' + density;
    } else {
      hint.textContent = '容器宽 ' + w + 'px · 输入框底栏 · 布局：' + rowMode;
    }
  }

  function unclipTooltipForCapture(tt) {
    if (!IS_CAPTURE || !tt) return;
    var wrap = tt.querySelector('.ag-tt-wrap');
    if (wrap) {
      wrap.style.maxHeight = 'none';
      wrap.style.overflowY = 'visible';
    }
  }

  function applyState(state) {
    if (!state) return;
    applyingFromHost = true;
    try {
      var prevPos = lastState ? (lastState.telemetryPosition === 'top-right' ? 'top-right' : 'bottom') : '';
      var prevWidth = lastState ? lastState.boxWidth : 0;
      lastState = state;
      applyTheme(state.theme || 'light');

      var posMode = state.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
      document.body.setAttribute('data-stage-pos', posMode);

      var conv = document.getElementById('stage-conv');
      var box = document.getElementById('antigravity.agentSidePanelInputBox');
      var w = Number(state.boxWidth) || 640;
      if (conv) {
        conv.style.setProperty('--stage-box-width', w + 'px');
        conv.setAttribute('data-compact', w <= 420 ? '1' : '0');
        conv.setAttribute('data-tight', w <= 310 ? '1' : '0');
      }

      var modelLabel = state.curModel || 'Gemini 4 Neon (High)';
      var parts = splitModelDisplay(modelLabel);
      var mbEl = document.getElementById('mock-model-base');
      var meEl = document.getElementById('mock-model-effort');
      if (mbEl) mbEl.textContent = parts.base;
      if (meEl) {
        meEl.textContent = parts.effort;
        meEl.style.display = parts.effort ? '' : 'none';
      }
      var mBtn = document.querySelector('[data-testid="model-selector-trigger"]');
      if (mBtn) mBtn.setAttribute('aria-label', 'Select model, current: ' + modelLabel);

      var sendBtn = document.getElementById('mock-send-btn');
      if (sendBtn) {
        var isStopActive = Boolean(
          state.probe && ((state.probe.live && state.probe.live.stopBtnActive) || state.probe.stopBtnActive)
        );
        if (isStopActive) {
          sendBtn.setAttribute('data-testid', 'input-cancel-button');
          sendBtn.innerHTML = ORB_STOP_SVG;
        } else {
          sendBtn.removeAttribute('data-testid');
          sendBtn.innerHTML = ORB_IDLE_SVG;
        }
      }

      var stageLang = state.language || 'zh-CN';
      document.documentElement.lang = stageLang;
      var mockPromptEl = document.querySelector('.composer-input-mock');
      if (mockPromptEl) {
        mockPromptEl.textContent =
          stageLang === 'zh-HK'
            ? '問問 Gemini，@ 引用內容，/ 調用指令'
            : stageLang === 'ja'
            ? 'Gemini に質問、@ で参照、/ でコマンド実行'
            : stageLang === 'en'
            ? 'Ask Gemini, @ to mention, / for commands'
            : '问问 Gemini，@ 引用内容，/ 调用指令';
      }
      var mockPolSpan = document.querySelector('.mock-policy-btn span');
      if (mockPolSpan) {
        mockPolSpan.textContent =
          stageLang === 'zh-HK'
            ? '完全放行'
            : stageLang === 'ja'
            ? '自動実行 (Turbo)'
            : stageLang === 'en'
            ? 'Turbo'
            : '完全放行';
      }

      window.__ag_hud_runtime_cfg.language = stageLang;
      window.__ag_hud_runtime_cfg.languagePreference = state.languagePreference || stageLang;
      window.__ag_hud_runtime_cfg.appLanguage = state.appLanguage || 'off';
      window.__ag_hud_runtime_cfg.hudI18nLang = stageLang;
      window.__ag_hud_runtime_cfg.hudI18n = state.hudI18n || null;
      window.__ag_hud_runtime_cfg.telemetryCacheMode = state.cacheMode === 'step' ? 'step' : 'session';
      window.__ag_hud_runtime_cfg.telemetryPosition = posMode;
      window.__ag_hud_runtime_cfg.modules.i18n = window.__ag_hud_runtime_cfg.appLanguage !== 'off';
      window.__ag_hud_runtime_cfg.modules.metrics = true;
      window.__ag_hud_runtime_cfg.modules.quota = state.quotaOn !== false;
      window.__ag_hud_runtime_cfg.quota = Object.assign(
        { resetTimeFormat: 'countdown', dailyBudget: { enabled: false, mode: 'even', weights: [14, 14, 14, 14, 14, 15, 15] } },
        state.quotaConfig || {}
      );
      E.MODULES.i18n = window.__ag_hud_runtime_cfg.appLanguage !== 'off';
      E.MODULES.metrics = true;
      E.MODULES.quota = state.quotaOn !== false;
      window.__ag_quota_payload = state.quotaPayload || null;

      window.__ag_studio_probe = Object.assign({
        live: null,
        curModel: modelLabel,
        streamLen: 0,
        forceWaitSec: null,
        forceUnconnSec: null,
        forceLastHbOffsetMs: 0,
        forceOnline: true
      }, state.probe || {});

      var posOrWidthChanged = prevPos !== posMode || prevWidth !== w;

      if (state.noDataFallback) {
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
        updateStageHint(state, pill0);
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

      var pill = E.ensureMetricsPill(true, posOrWidthChanged);
      E.applyPendingWaitVisuals();

      var tt = E.ensureMetricsTooltipEl();
      observeTooltipUiChanges(tt);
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
          if (posOrWidthChanged) tt.__agLastBoxSig = '';
          E.positionMetricsTooltip(pill, tt, box, { preserveLeft: !posOrWidthChanged });
          unclipTooltipForCapture(tt);
          if (posOrWidthChanged && !IS_CAPTURE) {
            setTimeout(function () {
              var curPill = E.ensureMetricsPill(true, true);
              if (curPill && tt.getAttribute('data-visible') === '1') {
                tt.__agLastBoxSig = '';
                E.positionMetricsTooltip(curPill, tt, box, { preserveLeft: false });
                updateStageHint(state, curPill);
              }
            }, 240);
          }
        }
        E.applyPendingWaitVisuals();
        unclipTooltipForCapture(tt);
      }

      updateStageHint(state, pill);
    } finally {
      applyingFromHost = false;
    }
  }

  window.__AG_STUDIO_APPLY_STATE__ = applyState;
  window.__AG_STUDIO_READ_LIVE_UI__ = function () {
    return { popoverMode: readLivePopoverMode() };
  };

  // Expose deterministic bounding box helper for HD PNG screenshot capture
  window.__AG_STUDIO_CAPTURE_BOUNDS__ = function (cropMode) {
    var mode = cropMode || CAPTURE_CROP || 'smart';
    var posMode = document.body.getAttribute('data-stage-pos') || 'bottom';
    var tt = document.getElementById('ag-live-metrics-tooltip');
    var ttVisible = Boolean(tt && tt.getAttribute('data-visible') === '1');
    var els = [];
    if (mode === 'full') {
      els.push(document.getElementById('stage-conv'));
      if (ttVisible) els.push(tt);
    } else if (posMode === 'top-right') {
      els.push(document.getElementById('mock-titlebar'));
      if (ttVisible) els.push(tt);
    } else {
      els.push(document.getElementById('composer-halo'));
      if (ttVisible) els.push(tt);
    }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el) continue;
      var r = el.getBoundingClientRect();
      if (!r || (r.width <= 0 && r.height <= 0)) continue;
      if (r.left < minX) minX = r.left;
      if (r.top < minY) minY = r.top;
      if (r.right > maxX) maxX = r.right;
      if (r.bottom > maxY) maxY = r.bottom;
    }
    if (!Number.isFinite(minX)) return null;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  };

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
        tt.__agLastBoxSig = '';
        E.positionMetricsTooltip(pill, tt, box, { preserveLeft: false });
        unclipTooltipForCapture(tt);
      }
      updateStageHint(lastState, pill);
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
${STUDIO_FONTS_HEAD_HTML}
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
    max-width: var(--stage-turn-width, 680px);
    display: flex;
    flex-direction: column;
    gap: 14px;
    transition: max-width 0.22s cubic-bezier(0.22, 1, 0.36, 1);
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
          <span class="mock-act-btn" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          </span>
          <span class="mock-act-btn" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>
          </span>
          <span class="mock-act-btn" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>
          </span>
        </span>
      </div>
    </div>
  </div>
<script src="/live/turn-runtime.js"></script>
<script>
(function () {
  var E = window.__AG_STUDIO_EXPORTS__;
  var lastState = null;

  var qs = new URLSearchParams(window.location.search || '');
  var IS_CAPTURE = qs.get('capture') === '1';
  if (IS_CAPTURE) {
    document.body.style.padding = '130px';
    if (qs.get('bg') === 'transparent') {
      document.documentElement.style.background = 'transparent';
      document.body.style.background = 'transparent';
    }
  }

  window.__AG_STUDIO_CAPTURE_BOUNDS__ = function () {
    var els = [document.getElementById('msg-frame')];
    var tt = document.getElementById('ag-turn-metrics-tooltip');
    if (tt && tt.getAttribute('data-visible') === '1') els.push(tt);
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el) continue;
      var r = el.getBoundingClientRect();
      if (!r || (r.width <= 0 && r.height <= 0)) continue;
      if (r.left < minX) minX = r.left;
      if (r.top < minY) minY = r.top;
      if (r.right > maxX) maxX = r.right;
      if (r.bottom > maxY) maxY = r.bottom;
    }
    return Number.isFinite(minX) ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY } : null;
  };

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
    var prevW = lastState ? lastState.boxWidth : 0;
    lastState = state;
    applyTheme(state.theme || 'light');

    var stageLang = state.language || 'zh-CN';
    document.documentElement.lang = stageLang;
    window.__ag_hud_runtime_cfg.language = stageLang;
    window.__ag_hud_runtime_cfg.languagePreference = state.languagePreference || stageLang;
    window.__ag_hud_runtime_cfg.appLanguage = state.appLanguage || 'off';
    window.__ag_hud_runtime_cfg.hudI18nLang = stageLang;
    window.__ag_hud_runtime_cfg.hudI18n = state.hudI18n || null;
    window.__ag_hud_runtime_cfg.modules.i18n = window.__ag_hud_runtime_cfg.appLanguage !== 'off';
    var msgP = document.querySelector('#msg-frame .msg-body p');
    if (msgP) {
      msgP.textContent =
        stageLang === 'zh-HK'
          ? '已完成本輪分析與修改，並驗證了相關單元測試與邊界案例。'
          : stageLang === 'ja'
          ? '今回の分析と修正が完了し、関連する単体テストと境界ケースを検証しました。'
          : stageLang === 'en'
          ? 'Completed the analysis and changes for this turn, and verified all unit tests and edge cases.'
          : '已完成本轮分析与修改，并验证了相关单元测试与边界用例。';
    }

    var frameEl = document.getElementById('msg-frame');
    if (frameEl && state.boxWidth) {
      frameEl.style.setProperty('--stage-turn-width', state.boxWidth + 'px');
    }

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
      if (prevW !== state.boxWidth && !IS_CAPTURE) {
        setTimeout(function () {
          if (lastState && lastState.pinTooltip) {
            positionPinned(badge, tt, lastState.placement || 'above');
          }
        }, 240);
      }
    } else {
      tt.removeAttribute('data-visible');
    }
  }

  window.__AG_STUDIO_APPLY_STATE__ = applyState;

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
${STUDIO_FONTS_HEAD_HTML}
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
  var qs = new URLSearchParams(window.location.search || '');
  var IS_CAPTURE = qs.get('capture') === '1';
  if (IS_CAPTURE) {
    document.body.style.padding = '130px';
    if (qs.get('bg') === 'transparent') {
      document.documentElement.style.background = 'transparent';
      document.body.style.background = 'transparent';
    }
  }
  window.__AG_STUDIO_CAPTURE_BOUNDS__ = function (cropMode) {
    var target = cropMode === 'full' ? document.querySelector('.detail-wrap') : card;
    if (!target) return null;
    var r = target.getBoundingClientRect();
    return r && r.width > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
  };
  if (card && E.handleHudConfigControlClick) {
    card.addEventListener('click', function (e) {
      E.handleHudConfigControlClick(e);
    });
  }
  if (card && E.handleHudConfigControlInput) {
    card.addEventListener('input', function (e) {
      E.handleHudConfigControlInput(e);
    });
    card.addEventListener('change', function (e) {
      E.handleHudConfigControlInput(e);
    });
  }

  function applyState(state) {
    if (!state) return;
    var dark = state.theme === 'dark';
    document.documentElement.setAttribute('data-ag-theme-mode', dark ? 'dark' : 'light');
    document.body.classList.toggle('dark', dark);

    var stageLang = state.language || 'zh-CN';
    document.documentElement.lang = stageLang;
    var subEl = document.querySelector('.detail-sub');
    if (subEl) {
      subEl.textContent =
        stageLang === 'zh-HK'
          ? '面向 Antigravity 桌面端的多語言介面本地化與原生融合即時 Token / 狀態儀表盤'
          : stageLang === 'ja'
          ? 'Antigravity デスクトップ向けの多言語 UI ローカライズとネイティブ統合リアルタイム Token / ステータス HUD'
          : stageLang === 'en'
          ? 'Multi-language UI localization and native real-time Token & status HUD for Antigravity Desktop'
          : '面向 Antigravity 桌面端的多语言界面本地化与原生融合实时 Token / 状态仪表盘';
    }

    var appLanguage = state.appLanguage || 'off';
    var mergedMods = Object.assign({}, E.MODULES, state.modules || {}, { i18n: appLanguage !== 'off' });
    window.__ag_hud_runtime_cfg = {
      backend: state.backend || 'rust-sidecar',
      version: state.version || '2.0.5',
      enabled: true,
      language: stageLang,
      languagePreference: state.languagePreference || stageLang,
      appLanguage: appLanguage,
      hudI18nLang: stageLang,
      hudI18n: state.hudI18n || null,
      telemetryCacheMode: state.telemetryCacheMode === 'step' ? 'step' : 'session',
      telemetryPosition: state.telemetryPosition === 'top-right' ? 'top-right' : 'bottom',
      modules: mergedMods,
      typography: Object.assign(
        { enabled: false, replyFontSize: 15, uiFontSize: 14 },
        state.typography || {}
      ),
      quota: Object.assign(
        { resetTimeFormat: 'countdown', dailyBudget: { enabled: false, mode: 'even', weights: [14, 14, 14, 14, 14, 15, 15] } },
        state.quota || {}
      ),
      sshHostsCount: Number(state.sshHostsCount) || 0
    };
    Object.assign(E.MODULES, window.__ag_hud_runtime_cfg.modules);

    var applyStageTypo = function (rawTypo) {
      var root = document.documentElement;
      var t = rawTypo && typeof rawTypo === 'object' ? rawTypo : null;
      if (!t || !t.enabled) {
        root.removeAttribute('data-ag-custom-typography');
        root.style.removeProperty('--ag-ui-font-size');
        root.style.removeProperty('--ag-ui-font-scale');
        root.style.removeProperty('--ag-reply-font-size');
        root.style.removeProperty('--ag-reply-font-scale');
        return;
      }
      var uiPx = Math.max(12, Math.min(18, Number(t.uiFontSize) || 14));
      var repPx = Math.max(12, Math.min(20, Number(t.replyFontSize) || 15));
      root.setAttribute('data-ag-custom-typography', '1');
      root.style.setProperty('--ag-ui-font-size', uiPx + 'px');
      root.style.setProperty('--ag-ui-font-scale', String(+(uiPx / 14).toFixed(6)));
      root.style.setProperty('--ag-reply-font-size', repPx + 'px');
      root.style.setProperty('--ag-reply-font-scale', String(+(repPx / 14).toFixed(6)));
    };
    window.__ag_apply_typography = applyStageTypo;
    applyStageTypo(window.__ag_hud_runtime_cfg.typography);

    if (card && E.buildHudPluginCardInnerHtml) {
      card.innerHTML = E.buildHudPluginCardInnerHtml();
      if (E.syncAllHudConfigControls) E.syncAllHudConfigControls(card);
    }
  }

  window.__AG_STUDIO_APPLY_STATE__ = applyState;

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
  const hudLocalesJson = JSON.stringify(loadAllHudLocalesFromDisk());
  return `${preload}
/* === Dev Studio Safe Mock Fetch Bridge for Aux Pane === */
(function () {
  var HUD_LOCALES_MAP = ${hudLocalesJson};
  function resolveAuxHudI18n(lang, customMap) {
    var lk = (lang === 'zh-HK' || lang === 'ja' || lang === 'en') ? lang : 'zh-CN';
    return Object.assign({}, HUD_LOCALES_MAP.en || {}, HUD_LOCALES_MAP[lk] || {}, customMap || {});
  }
  var mockState = {
    version: '2.0.5',
    patchVersion: '2.0.5-stable-studio',
    enabled: true,
    language: 'zh-CN',
    hudI18n: resolveAuxHudI18n('zh-CN'),
    cdpConnected: false,
    attachedTargets: 0,
    activeChannel: 'stable',
    languagePreference: 'auto',
    appLanguage: 'off',
    i18nEnabled: false,
    metricsEnabled: true,
    launcher: {
      platform: 'win32',
      checked: true,
      configured: true,
      updated: false,
      hasReadOnlyShortcuts: false,
      updatedPaths: [],
      configuredPaths: [
        'C:\\\\Users\\\\DemoUser\\\\Desktop\\\\Antigravity.lnk',
        'C:\\\\Users\\\\DemoUser\\\\AppData\\\\Roaming\\\\Microsoft\\\\Windows\\\\Start Menu\\\\Programs\\\\Antigravity.lnk'
      ],
      readOnlyPaths: [],
      canRelaunch: true,
      hostExecutable: 'C:\\\\Users\\\\DemoUser\\\\AppData\\\\Local\\\\Programs\\\\Antigravity\\\\Antigravity.exe',
      lastError: null
    }
  };
  var mockActions = {
    relaunchOutcome: 'ok',
    provisionOutcome: 'configured'
  };

  function hydrateMockStateLocale(st) {
    if (!st || typeof st !== 'object') return st;
    var lk = (st.language === 'zh-HK' || st.language === 'ja' || st.language === 'en') ? st.language : 'zh-CN';
    st.language = lk;
    st.languagePreference = st.languagePreference || 'auto';
    st.appLanguage = ['zh-CN', 'zh-HK', 'ja'].includes(st.appLanguage) ? st.appLanguage : 'off';
    st.i18nEnabled = st.appLanguage !== 'off';
    st.hudI18n = resolveAuxHudI18n(lk, st.hudI18nOverride || null);
    return st;
  }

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
      return makeJsonResponse(hydrateMockStateLocale(mockState), 200);
    }
    if (url === '/api/open-settings' && method === 'POST') {
      window.parent.postMessage({ type: 'studio-aux-event', action: 'open-settings', connected: Boolean(mockState.cdpConnected) }, '*');
      if (!mockState.cdpConnected) {
        var dict = resolveAuxHudI18n(mockState.language, mockState.hudI18nOverride);
        return makeJsonResponse({ ok: false, error: dict['aux.err_not_connected'] || '主窗口尚未连接，请先重启并启用 HUD' }, 200);
      }
      return makeJsonResponse({ ok: true }, 200);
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
            l.updatedPaths = [l.configuredPaths[0] || 'C:\\\\Users\\\\DemoUser\\\\Desktop\\\\Antigravity.lnk'];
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
          window.parent.postMessage({ type: 'studio-aux-sync', status: JSON.parse(JSON.stringify(mockState)) }, '*');
          resolve(makeJsonResponse({ ok: true, launcher: l }, 200));
        }, 360);
      });
    }
    return makeJsonResponse({ ok: false }, 404);
  };

  function applyAuxVisualExtras(d) {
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
  }

  window.__AG_STUDIO_READ_LIVE_AUX__ = function () {
    var disc = document.getElementById('disc-paths');
    var elT = document.getElementById('hud-toast');
    var toastVisible = Boolean(elT && elT.getAttribute('data-show') === '1' && String(elT.textContent || '').trim());
    return {
      status: JSON.parse(JSON.stringify(mockState)),
      disclosureOpen: Boolean(disc && disc.getAttribute('data-open') === '1'),
      toast: toastVisible ? { tone: elT.getAttribute('data-tone') || 'info', text: String(elT.textContent || '').trim() } : null
    };
  };

  window.__AG_STUDIO_APPLY_AUX_STATE__ = async function (payload) {
    var d = payload || {};
    if (d.themeVars && typeof d.themeVars === 'object') {
      window.postMessage({ type: 'theme-change', payload: { cssVariables: d.themeVars } }, '*');
      var root = document.documentElement;
      Object.keys(d.themeVars).forEach(function (k) {
        if (k && k.indexOf('--') === 0 && typeof d.themeVars[k] === 'string') {
          root.style.setProperty(k, d.themeVars[k]);
        }
      });
    }
    if (d.status) mockState = d.status;
    if (d.actions) mockActions = Object.assign(mockActions, d.actions);
    if (typeof window.__ag_aux_force_refresh === 'function') {
      await Promise.resolve(window.__ag_aux_force_refresh());
    }
    applyAuxVisualExtras(d);
    return true;
  };

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'studio-aux-state') {
      if (d.status) mockState = d.status;
      if (d.actions) mockActions = Object.assign(mockActions, d.actions);
      applyAuxVisualExtras(d);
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
    var qs = new URLSearchParams(window.location.search || '');
    var isCapture = qs.get('capture') === '1';
    var capPad = Math.max(0, Math.min(120, Number(qs.get('pad')) || 0));
    if (isCapture) {
      var bg = qs.get('bg') || 'native';
      if (capPad > 0) {
        document.body.style.padding = capPad + 'px';
        document.body.style.boxSizing = 'border-box';
      }
      if (bg === 'transparent') {
        document.documentElement.style.background = 'transparent';
        document.body.style.background = 'transparent';
      }
      document.documentElement.style.height = 'auto';
      document.body.style.minHeight = '0';
      document.body.style.height = 'auto';
    } else {
      var disc = document.getElementById('disc-paths');
      if (disc && typeof MutationObserver !== 'undefined') {
        new MutationObserver(function () {
          window.parent.postMessage({
            type: 'studio-aux-sync',
            disclosureOpen: disc.getAttribute('data-open') === '1'
          }, '*');
        }).observe(disc, { attributes: true, attributeFilter: ['data-open'] });
      }
    }
    window.__AG_STUDIO_CAPTURE_BOUNDS__ = function () {
      var wrap = document.querySelector('main.wrap') || document.body;
      var wrapRect = wrap ? wrap.getBoundingClientRect() : null;
      var contentBottom = wrapRect ? wrapRect.bottom : 320;
      var elT = document.getElementById('hud-toast');
      if (elT && elT.getAttribute('data-show') === '1') {
        var toastWrap = elT.closest('.toast-wrap');
        if (toastWrap) {
          toastWrap.style.position = 'static';
          toastWrap.style.marginTop = '16px';
        }
        var tRect = elT.getBoundingClientRect();
        if (tRect && tRect.bottom > contentBottom) contentBottom = tRect.bottom;
      }
      var h = Math.max(240, Math.ceil(contentBottom + (isCapture ? capPad : 16)));
      var w = window.innerWidth || document.documentElement.clientWidth || 380;
      return { x: 0, y: 0, width: w, height: h, includesPadding: true };
    };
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
  // Point /preload.js to our safe mock bridge, inject Studio fonts, and expose `refreshStatus` hook right before setInterval
  return html
    .replace('</head>', `${STUDIO_FONTS_HEAD_HTML}\n</head>`)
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
let ignoreOwnHudI18nWriteUntil = 0;
let ignoreOwnRuntimeWriteUntil = 0;
let activeBoundPort = 0;

// Server-side headless instance of real `core/runtime/60-i18n-engine.js` so Dev Studio
// uses the exact same translation, dynamic regex, and compound-sentence rules as the browser.
let cachedServerEngineSig = '';
let cachedServerEngineTester = null;

function getServerSideI18nEngine(rawDict, lang = 'zh-CN') {
  const part60Path = path.join(ROOT_DIR, 'core', 'runtime', '60-i18n-engine.js');
  let mtime = 0;
  try {
    mtime = fs.statSync(part60Path).mtimeMs;
  } catch {}
  const sig = `${mtime}`;

  if (!cachedServerEngineTester || cachedServerEngineSig !== sig) {
    const code = buildI18nTesterRuntimeJs();
    const sandbox = {
      window: {},
      document: { body: null, documentElement: { removeAttribute() {}, setAttribute() {} } },
      NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
      MutationObserver: function () { this.observe = function () {}; this.disconnect = function () {}; },
      WeakMap,
      Set,
      Map,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      Date,
      Math,
      JSON,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {}
    };
    sandbox.window = sandbox;
    vm.runInNewContext(code, sandbox, { timeout: 1500 });
    cachedServerEngineTester = sandbox.__AG_I18N_TESTER__ || null;
    cachedServerEngineSig = sig;
  }

  if (cachedServerEngineTester) {
    const cleanDict = {};
    const skips = [];
    for (const [k, v] of Object.entries(rawDict || {})) {
      if (k.startsWith('_')) continue;
      if (v === null || v === k) skips.push(k);
      else if (typeof v === 'string') cleanDict[k] = v;
    }
    if (typeof cachedServerEngineTester.setLocale === 'function') {
      cachedServerEngineTester.setLocale(normalizeAppLang(lang), cleanDict, skips);
    } else {
      cachedServerEngineTester.setData(cleanDict, skips);
    }
  }
  return cachedServerEngineTester;
}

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

function getMergedI18nPayload(rawLang = 'zh-CN') {
  const targetLang = normalizeAppLang(rawLang);
  const targetPath = getAppLocalePath(targetLang);
  const zhCnDict = readJsonSafe(I18N_PATH, {});
  const rawDict = targetLang === 'zh-CN' ? zhCnDict : readJsonSafe(targetPath, {});
  const catalog = ensureCatalogReady();
  const engine = getServerSideI18nEngine(rawDict, targetLang);
  const entries = [];
  const locationsSet = new Set();

  let translatedCount = 0;
  let skippedCount = 0;
  let untranslatedCount = 0;
  let visibleCount = 0;
  let serverDynamicCount = 0;

  // Union of canonical zh-CN static keys + any extra keys already present in targetLang
  const staticKeySet = new Set();
  for (const k of Object.keys(zhCnDict)) {
    if (!k.startsWith('_')) staticKeySet.add(k);
  }
  for (const k of Object.keys(rawDict)) {
    if (!k.startsWith('_')) staticKeySet.add(k);
  }

  for (const key of staticKeySet) {
    const hasInTarget = Object.prototype.hasOwnProperty.call(rawDict, key);
    const val = hasInTarget ? rawDict[key] : undefined;
    const zhRefVal = zhCnDict[key];
    const zhCnRef = typeof zhRefVal === 'string' && zhRefVal !== key ? zhRefVal : '';
    const meta = (catalog.entries && catalog.entries[key]) ||
      (catalog.discovered && catalog.discovered[key]) || {
        location: '通用按钮、状态与弹窗',
        context: 'Antigravity 界面文本词条',
        uiRole: '界面文案',
        lastTranslation: '',
        lastTranslations: {},
        edited: false,
        source: 'dict',
        liveSeen: false,
        liveDomContext: ''
      };
    const perLocBackup =
      (meta.lastTranslations && typeof meta.lastTranslations[targetLang] === 'string' && meta.lastTranslations[targetLang]) ||
      (targetLang === 'zh-CN' ? meta.lastTranslation || '' : '');

    if (hasInTarget) {
      const skipped = val === null || val === key;
      if (skipped) skippedCount++;
      else translatedCount++;
      if (meta.liveSeen) visibleCount++;
      if (meta.source === 'server-model') serverDynamicCount++;
      locationsSet.add(meta.location);

      entries.push({
        key,
        value: skipped ? null : String(val),
        zhCnRef,
        rawIdentitySkip: val === key,
        skipped,
        status: skipped ? 'skipped' : 'translated',
        location: meta.location,
        context: meta.context,
        uiRole: meta.uiRole || '界面文案',
        source: meta.source || 'dict',
        lastTranslation: perLocBackup || (!skipped ? String(val) : ''),
        liveSeen: Boolean(meta.liveSeen),
        liveDomContext: meta.liveDomContext || '',
        kind: 'static'
      });
    } else {
      // Static catalog entry not yet translated in non-zh-CN locale (e.g. ja)
      untranslatedCount++;
      if (meta.liveSeen) visibleCount++;
      if (meta.source === 'server-model') serverDynamicCount++;
      locationsSet.add(meta.location);

      entries.push({
        key,
        value: '',
        zhCnRef,
        skipped: false,
        status: 'untranslated',
        location: meta.location,
        context: meta.context,
        uiRole: meta.uiRole || '界面文案',
        source: meta.source || 'dict',
        lastTranslation: perLocBackup,
        liveSeen: Boolean(meta.liveSeen),
        liveDomContext: meta.liveDomContext || '',
        kind: 'catalog-missing'
      });
    }
  }

  // Append newly discovered untranslated strings (auto-pruning only when targetLang === 'zh-CN')
  const lowerDict = new Map();
  for (const [k, v] of Object.entries(rawDict)) {
    if (k.startsWith('_') || typeof v !== 'string' || v === k || !v.trim()) continue;
    const lk = k.toLowerCase();
    if (!lowerDict.has(lk)) lowerDict.set(lk, { key: k, val: v });
  }

  const discovered = catalog.discovered || {};
  let caseChangedCount = 0;
  let prunedStaleDiscovered = false;

  const RE_PRIVACY_EMAIL = /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
  const RE_PRIVACY_LOCAL_PATH =
    /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|private|mnt|opt)\/[\w.@~-]+|~\/[\w.@~-])/;

  for (const [key, meta] of Object.entries(discovered)) {
    if (staticKeySet.has(key)) {
      if (targetLang === 'zh-CN' && Object.prototype.hasOwnProperty.call(zhCnDict, key)) {
        delete discovered[key];
        prunedStaleDiscovered = true;
      }
      continue;
    }
    if (RE_PRIVACY_EMAIL.test(key) || RE_PRIVACY_LOCAL_PATH.test(key)) {
      delete discovered[key];
      prunedStaleDiscovered = true;
      continue;
    }
    if (!meta.cleared && engine) {
      const checkText = engine.test(key, 'text');
      const checkAttr = !checkText.matched ? engine.test(key, 'attr') : checkText;
      if (checkText.matched || checkAttr.matched) {
        if (targetLang === 'zh-CN') {
          delete discovered[key];
          prunedStaleDiscovered = true;
        }
        continue;
      }
    }

    const caseHit = lowerDict.get(key.toLowerCase()) || null;
    const isCaseChanged = Boolean(caseHit && !meta.cleared);
    if (isCaseChanged) caseChangedCount++;
    else untranslatedCount++;
    if (meta.source === 'server-model') serverDynamicCount++;
    const loc = meta.location || classifyLocation(key, '');
    locationsSet.add(loc);
    entries.push({
      key,
      value: '',
      zhCnRef: '',
      skipped: false,
      status: isCaseChanged ? 'case-changed' : 'untranslated',
      caseMatchKey: caseHit ? caseHit.key : '',
      caseMatchVal: caseHit ? caseHit.val : '',
      location: loc,
      context: meta.context || detectUiRoleAndContext(key, '', loc).context,
      uiRole: meta.uiRole || '实时采集',
      source: meta.source || 'discovered',
      lastTranslation: isCaseChanged ? caseHit.val : '',
      liveSeen: Boolean(meta.liveSeen),
      liveDomContext: meta.liveDomContext || '',
      kind: 'discovered'
    });
  }

  if (prunedStaleDiscovered) {
    catalog.generatedAt = new Date().toISOString();
    atomicWriteUtf8(CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n');
  }

  const rawDynamicRules = Array.isArray(catalog.dynamicRules) ? catalog.dynamicRules : [];
  const dynamicRules = rawDynamicRules.map((r) => {
    if (targetLang === 'zh-CN' || !engine || !r.exampleEn) return r;
    const mode = r.id === 're-aria-toolbar' || r.id.startsWith('re-attr-') ? 'attr' : 'text';
    const tested = r.kind === 'regex' ? engine.test(r.exampleEn, mode) : null;
    return Object.assign({}, r, {
      exampleZh: tested && tested.matched ? tested.output : r.exampleZh
    });
  });

  const pluginI18nPath = path.join(PLUGIN_DIR, 'core', 'locales', 'app', `${targetLang}.json`);
  let pluginSynced = false;
  if (fs.existsSync(pluginI18nPath) && fs.existsSync(targetPath)) {
    try {
      const a = fs.readFileSync(targetPath, 'utf8');
      const b = fs.readFileSync(pluginI18nPath, 'utf8');
      pluginSynced = a === b;
    } catch {}
  }

  const baseline = readJsonSafe(BUNDLE_BASELINE_PATH, null);
  const baselineInfo =
    baseline && Array.isArray(baseline.knownKeys)
      ? { exists: true, count: baseline.knownKeys.length, updatedAt: baseline.updatedAt || '' }
      : { exists: false, count: 0, updatedAt: '' };

  return {
    ok: true,
    lang: targetLang,
    fileRel: `core/locales/app/${targetLang}.json`,
    stats: {
      totalStatic: translatedCount + skippedCount,
      catalogTotal: staticKeySet.size,
      translated: translatedCount,
      skipped: skippedCount,
      untranslated: untranslatedCount,
      caseChanged: caseChangedCount,
      dynamicRules: dynamicRules.length,
      liveVisible: visibleCount,
      serverDynamic: serverDynamicCount
    },
    baseline: baselineInfo,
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

  try {
    const legacyI18n = path.join(targetCore, 'i18n.json');
    if (fs.existsSync(legacyI18n)) fs.unlinkSync(legacyI18n);
  } catch {}

  for (const sub of ['app', 'hud']) {
    const srcSub = path.join(ROOT_DIR, 'core', 'locales', sub);
    const dstSub = path.join(targetCore, 'locales', sub);
    if (!fs.existsSync(srcSub)) continue;
    fs.mkdirSync(dstSub, { recursive: true });
    for (const f of fs.readdirSync(srcSub)) {
      if (f.endsWith('.json')) {
        fs.copyFileSync(path.join(srcSub, f), path.join(dstSub, f));
        copied.push(`core/locales/${sub}/${f}`);
      }
    }
  }

  if (i18nOnly) {
    // Also copy 05-hud-i18n.js so built-in HUD fallback stays synchronized with locales/hud/*.json
    const rtDst = path.join(targetCore, 'runtime');
    if (fs.existsSync(PART_05_HUD_I18N_PATH)) {
      fs.mkdirSync(rtDst, { recursive: true });
      fs.copyFileSync(PART_05_HUD_I18N_PATH, path.join(rtDst, '05-hud-i18n.js'));
      copied.push('core/runtime/05-hud-i18n.js');
    }
  } else {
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
  }

  return { ok: true, copied, pluginDir: PLUGIN_DIR, syncedAt: new Date().toISOString() };
}

function applyI18nSaveOps(ops, { lang = 'zh-CN', autoSync = false } = {}) {
  const targetLang = normalizeAppLang(lang);
  const targetPath = getAppLocalePath(targetLang);
  const rawDict = readJsonSafe(targetPath, {});
  const catalog = ensureCatalogReady();
  if (!catalog.entries) catalog.entries = {};
  if (!catalog.discovered) catalog.discovered = {};

  let dictChanged = false;
  let catChanged = false;

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const key = String(op.key || '').trim();
    if (!key || key.startsWith('_')) continue;

    if (op.action === 'clear' || ((op.action === 'update' || op.action === 'add') && !String(op.value ?? '').trim())) {
      if (Object.prototype.hasOwnProperty.call(rawDict, key)) {
        delete rawDict[key];
        dictChanged = true;
      }
      const prevMeta = catalog.entries[key] || catalog.discovered[key] || {};
      const nextLastMap = Object.assign({}, prevMeta.lastTranslations || {});
      delete nextLastMap[targetLang];
      const loc = op.location || prevMeta.location || classifyLocation(key, '');
      const autoDetail = detectUiRoleAndContext(key, '', loc);

      if (targetLang === 'zh-CN') {
        catalog.discovered[key] = {
          location: loc,
          context: op.context || prevMeta.context || autoDetail.context,
          uiRole: prevMeta.uiRole || autoDetail.uiRole || '界面文案',
          source:
            prevMeta.source && prevMeta.source !== 'dict' && prevMeta.source !== 'manual'
              ? prevMeta.source
              : 'discovered',
          edited: Boolean(op.location || op.context || prevMeta.edited),
          liveSeen: Boolean(prevMeta.liveSeen),
          firstSeenAt: prevMeta.firstSeenAt || new Date().toISOString(),
          liveDomContext: prevMeta.liveDomContext || '',
          lastTranslations: nextLastMap,
          cleared: true
        };
        if (catalog.entries[key]) {
          delete catalog.entries[key];
        }
        catChanged = true;
      } else {
        if (catalog.entries[key]) {
          catalog.entries[key].lastTranslations = nextLastMap;
          catChanged = true;
        } else {
          const zhCnDict = readJsonSafe(I18N_PATH, {});
          if (!Object.prototype.hasOwnProperty.call(zhCnDict, key)) {
            catalog.discovered[key] = {
              location: loc,
              context: op.context || prevMeta.context || autoDetail.context,
              uiRole: prevMeta.uiRole || autoDetail.uiRole || '界面文案',
              source: prevMeta.source || 'discovered',
              edited: Boolean(op.location || op.context || prevMeta.edited),
              liveSeen: Boolean(prevMeta.liveSeen),
              firstSeenAt: prevMeta.firstSeenAt || new Date().toISOString(),
              liveDomContext: prevMeta.liveDomContext || '',
              lastTranslations: nextLastMap,
              cleared: true
            };
            catChanged = true;
          }
        }
      }
    } else if (op.action === 'update' || op.action === 'add') {
      const nextVal = String(op.value ?? '');
      if (!nextVal.trim()) continue;
      rawDict[key] = nextVal;
      dictChanged = true;

      const prevMeta = catalog.entries[key] || catalog.discovered[key] || {};
      const nextLastMap = Object.assign({}, prevMeta.lastTranslations || {});
      nextLastMap[targetLang] = nextVal;
      catalog.entries[key] = {
        location: op.location || prevMeta.location || '通用按钮、状态与弹窗',
        context: op.context || prevMeta.context || '手动编辑的 Antigravity 界面文案',
        uiRole: prevMeta.uiRole || '界面文案',
        lastTranslation: targetLang === 'zh-CN' ? nextVal : prevMeta.lastTranslation || '',
        lastTranslations: nextLastMap,
        edited: Boolean(op.location || op.context || prevMeta.edited),
        source: prevMeta.source || (op.action === 'add' ? 'manual' : 'dict'),
        liveSeen: Boolean(prevMeta.liveSeen),
        liveDomContext: prevMeta.liveDomContext || ''
      };
      if (targetLang === 'zh-CN' && catalog.discovered[key]) delete catalog.discovered[key];
      catChanged = true;
    } else if (op.action === 'skip') {
      const curVal = rawDict[key];
      const prevMeta = catalog.entries[key] || catalog.discovered[key] || {};
      const nextLastMap = Object.assign({}, prevMeta.lastTranslations || {});
      const prevBackup =
        nextLastMap[targetLang] || (targetLang === 'zh-CN' ? prevMeta.lastTranslation || '' : '');
      const backupVal =
        typeof curVal === 'string' && curVal !== key && curVal.trim() ? curVal : prevBackup;
      if (backupVal) nextLastMap[targetLang] = backupVal;

      rawDict[key] = null;
      dictChanged = true;

      catalog.entries[key] = {
        location: op.location || prevMeta.location || '通用按钮、状态与弹窗',
        context: op.context || prevMeta.context || '已标记为不翻译（保持英文原文）',
        uiRole: prevMeta.uiRole || '界面文案',
        lastTranslation: targetLang === 'zh-CN' ? backupVal : prevMeta.lastTranslation || '',
        lastTranslations: nextLastMap,
        edited: Boolean(prevMeta.edited),
        source: prevMeta.source || 'dict',
        liveSeen: Boolean(prevMeta.liveSeen),
        liveDomContext: prevMeta.liveDomContext || ''
      };
      if (targetLang === 'zh-CN' && catalog.discovered[key]) delete catalog.discovered[key];
      catChanged = true;
    } else if (op.action === 'unskip') {
      const prevMeta = catalog.entries[key] || {};
      const prevBackup =
        (prevMeta.lastTranslations && prevMeta.lastTranslations[targetLang]) ||
        (targetLang === 'zh-CN' ? prevMeta.lastTranslation || '' : '');
      const restored =
        typeof op.value === 'string' && op.value.trim()
          ? op.value.trim()
          : prevBackup && prevBackup !== key
          ? prevBackup
          : '';
      if (restored) {
        rawDict[key] = restored;
        dictChanged = true;
      } else {
        delete rawDict[key];
        dictChanged = true;
        if (targetLang === 'zh-CN') {
          catalog.discovered[key] = {
            location: prevMeta.location || '通用按钮、状态与弹窗',
            context: prevMeta.context || '已取消跳过，等待填写译文',
            uiRole: prevMeta.uiRole || '界面文案',
            source:
              prevMeta.source && prevMeta.source !== 'dict' && prevMeta.source !== 'manual'
                ? prevMeta.source
                : 'discovered',
            edited: Boolean(prevMeta.edited),
            liveSeen: Boolean(prevMeta.liveSeen),
            liveDomContext: prevMeta.liveDomContext || '',
            cleared: true
          };
          delete catalog.entries[key];
          catChanged = true;
        }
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
    } else if (op.action === 'delete') {
      if (Object.prototype.hasOwnProperty.call(rawDict, key)) {
        delete rawDict[key];
        dictChanged = true;
      }
      if (targetLang === 'zh-CN') {
        if (catalog.entries && catalog.entries[key]) {
          delete catalog.entries[key];
          catChanged = true;
        }
        if (catalog.discovered && catalog.discovered[key]) {
          delete catalog.discovered[key];
          catChanged = true;
        }
      }
    }
  }

  if (dictChanged) {
    ignoreOwnI18nWriteUntil = Date.now() + 900;
    atomicWriteUtf8(targetPath, JSON.stringify(rawDict, null, 2) + '\n');
  }
  if (catChanged) {
    catalog.generatedAt = new Date().toISOString();
    atomicWriteUtf8(CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n');
  }

  let syncRes = null;
  if (autoSync && dictChanged) {
    syncRes = syncCoreAssetsToPlugin({ i18nOnly: true });
  }

  // Best-effort clear of resolved keys from the live Antigravity window collector pool
  const resolvedKeys = ops
    .filter(
      (o) =>
        o &&
        (o.action === 'add' ||
          o.action === 'update' ||
          o.action === 'skip' ||
          o.action === 'delete-discovered' ||
          o.action === 'delete')
    )
    .map((o) => String(o.key || '').trim())
    .filter(Boolean);
  if (resolvedKeys.length > 0) {
    findWorkbenchCdpTarget()
      .then((t) => {
        if (!t.ok) return;
        const expr = `window.__ag_i18n_collector && window.__ag_i18n_collector.clear(${JSON.stringify(resolvedKeys)})`;
        return runCdpEval(t.pageTarget.webSocketDebuggerUrl, expr, { timeoutMs: 1500 });
      })
      .catch(() => {});
  }

  return { ok: true, lang: targetLang, dictChanged, catChanged, sync: syncRes };
}

// ============================================================================
// HUD Panel Localization (`core/locales/hud/{zh-CN,zh-HK,ja,en}.json`)
// ============================================================================

function classifyHudKeyMeta(key) {
  if (key.startsWith('lang.')) {
    return { module: '通用语言选项', note: '设置面板与浮窗快捷抽屉共用的四语种切换按钮名称' };
  }
  if (key.startsWith('status.') || key.startsWith('pill.')) {
    return { module: '状态机与胶囊', note: '输入框底栏 / 窗口右上角紧凑状态胶囊与四态悬停提示' };
  }
  if (key.startsWith('prefs.')) {
    return { module: '两级用量浮窗', note: '用量浮窗底栏展开的快捷偏好抽屉标签与选项' };
  }
  if (key.startsWith('tooltip.bd_')) {
    return { module: '两级用量浮窗 · 10 维构成', note: 'L1 浮窗上下文窗口 10 维精确分段图例名称' };
  }
  if (key.startsWith('tooltip.')) {
    return { module: '两级用量浮窗', note: 'L1 核心指标卡片与 L2 会话明细展开区文案' };
  }
  if (key.startsWith('quota.weekday_')) {
    return { module: '插件详情设置卡', note: '周额度每日自定义权重网格中的星期简称（周一至周日）' };
  }
  if (key.startsWith('quota.')) {
    return { module: '模型额度监控', note: '各模型池周期限额、5 小时限额、每日参考线与账号归因文案' };
  }
  if (key.startsWith('turn.')) {
    return { module: '单轮回复统计', note: '每轮助手回复末尾紧凑统计徽章与悬停详情卡片' };
  }
  if (key.startsWith('settings.')) {
    return { module: '插件详情设置卡', note: '原生插件详情页（customization://agy-hud）内嵌状态与分项设置卡片' };
  }
  if (key.startsWith('aux.')) {
    return { module: '右侧辅助边栏', note: '右侧「重启并启用 HUD」Webview 面板标题、诊断清单、按钮与轻提示' };
  }
  return { module: '通用面板文案', note: 'HUD 面板界面文案' };
}

function extractPlaceholders(str) {
  const m = String(str || '').match(/\{\d+\}/g);
  if (!m) return [];
  return Array.from(new Set(m)).sort();
}

function syncBuiltinHudLocalesInRuntimeFile(localesMap) {
  try {
    const src = readTextSafe(PART_05_HUD_I18N_PATH);
    if (!src) return false;
    const startMarker = '  const HUD_BUILTIN_LOCALES = ';
    const endMarker = '\n\n  function normalizeHudLanguage(';
    const sIdx = src.indexOf(startMarker);
    const eIdx = src.indexOf(endMarker);
    if (sIdx < 0 || eIdx <= sIdx) return false;
    const jsonFormatted = JSON.stringify(localesMap, null, 2).replace(/\n/g, '\n  ');
    const updated = src.slice(0, sIdx + startMarker.length) + jsonFormatted + ';' + src.slice(eIdx);
    if (updated !== src) {
      ignoreOwnRuntimeWriteUntil = Date.now() + 900;
      atomicWriteUtf8(PART_05_HUD_I18N_PATH, updated);
    }
    return true;
  } catch {
    return false;
  }
}

function getHudI18nPayload() {
  const locales = loadAllHudLocalesFromDisk();
  const keySet = new Set();
  for (const lang of HUD_SUPPORTED_LANGS) {
    for (const k of Object.keys(locales[lang] || {})) {
      if (!k.startsWith('_')) keySet.add(k);
    }
  }

  const entries = [];
  const modulesSet = new Set();
  const byLang = {};
  for (const lang of HUD_SUPPORTED_LANGS) {
    byLang[lang] = { translated: 0, missing: 0, placeholderMismatch: 0 };
  }

  for (const key of keySet) {
    const meta = classifyHudKeyMeta(key);
    modulesSet.add(meta.module);
    const baseStr = locales['zh-CN'][key] || locales.en[key] || '';
    const expectedPh = extractPlaceholders(baseStr);
    const values = {};
    const mismatches = {};

    for (const lang of HUD_SUPPORTED_LANGS) {
      const val = typeof locales[lang][key] === 'string' ? locales[lang][key] : '';
      values[lang] = val;
      if (val.trim()) {
        byLang[lang].translated += 1;
        const actualPh = extractPlaceholders(val);
        if (expectedPh.join(',') !== actualPh.join(',')) {
          byLang[lang].placeholderMismatch += 1;
          mismatches[lang] = true;
        }
      } else {
        byLang[lang].missing += 1;
      }
    }

    entries.push({
      key,
      module: meta.module,
      context: meta.note,
      placeholders: expectedPh,
      values,
      mismatches
    });
  }

  let pluginSynced = true;
  if (fs.existsSync(PLUGIN_DIR)) {
    for (const lang of HUD_SUPPORTED_LANGS) {
      const pDisk = getHudLocalePath(lang);
      const pPlug = path.join(PLUGIN_DIR, 'core', 'locales', 'hud', `${lang}.json`);
      if (!fs.existsSync(pPlug) || !fs.existsSync(pDisk)) {
        pluginSynced = false;
        break;
      }
      try {
        if (fs.readFileSync(pDisk, 'utf8') !== fs.readFileSync(pPlug, 'utf8')) {
          pluginSynced = false;
          break;
        }
      } catch {
        pluginSynced = false;
        break;
      }
    }
  } else {
    pluginSynced = false;
  }

  return {
    ok: true,
    supportedLangs: HUD_SUPPORTED_LANGS,
    modules: Array.from(modulesSet),
    stats: {
      totalKeys: entries.length,
      byLang
    },
    pluginDirExists: fs.existsSync(PLUGIN_DIR),
    pluginSynced,
    locales,
    entries
  };
}

function applyHudI18nSaveOps(ops, { autoSync = false } = {}) {
  const locales = loadAllHudLocalesFromDisk();
  const dirtyLangs = new Set();

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const key = String(op.key || '').trim();
    if (!key || key.startsWith('_')) continue;

    if (op.values && typeof op.values === 'object') {
      for (const lang of HUD_SUPPORTED_LANGS) {
        if (typeof op.values[lang] === 'string') {
          const v = op.values[lang].trim();
          if (v && locales[lang][key] !== v) {
            locales[lang][key] = v;
            dirtyLangs.add(lang);
          }
        }
      }
    } else if (typeof op.lang === 'string' && typeof op.value === 'string') {
      const lang = normalizeHudLang(op.lang);
      const v = op.value.trim();
      if (v && locales[lang][key] !== v) {
        locales[lang][key] = v;
        dirtyLangs.add(lang);
      }
    }
  }

  if (dirtyLangs.size > 0) {
    ignoreOwnHudI18nWriteUntil = Date.now() + 900;
    for (const lang of dirtyLangs) {
      atomicWriteUtf8(getHudLocalePath(lang), JSON.stringify(locales[lang], null, 2) + '\n');
    }
    syncBuiltinHudLocalesInRuntimeFile(locales);
  }

  let syncRes = null;
  if (autoSync && dirtyLangs.size > 0) {
    syncRes = syncCoreAssetsToPlugin({ i18nOnly: true });
  }

  return {
    ok: true,
    updatedLangs: Array.from(dirtyLangs),
    sync: syncRes
  };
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

// Engine-native CDP collector sync: reads directly from `window.__ag_i18n_collector.scanNow()`
// inside `core/runtime/60-i18n-engine.js` (silently accumulated DOM misses + live server-model configs).
async function scanLiveAntigravityWindow() {
  const foundTarget = await findWorkbenchCdpTarget();
  if (!foundTarget.ok) return foundTarget;
  const { port, pageTarget } = foundTarget;

  const invokeCollectorExpr = `(() => {
    if (window.__ag_i18n_collector && typeof window.__ag_i18n_collector.scanNow === 'function') {
      return { ready: true, data: window.__ag_i18n_collector.scanNow() };
    }
    return { ready: false };
  })()`;

  let res;
  try {
    res = await runCdpEval(pageTarget.webSocketDebuggerUrl, invokeCollectorExpr, { timeoutMs: 5000 });
    // If the live window still has an older runtime script before collector was added, auto-sync core/ and wait for Sidecar hot-reload
    if ((!res || !res.ready) && fs.existsSync(PLUGIN_DIR)) {
      syncCoreAssetsToPlugin({ i18nOnly: false });
      await new Promise((r) => setTimeout(r, 1350));
      res = await runCdpEval(pageTarget.webSocketDebuggerUrl, invokeCollectorExpr, { timeoutMs: 5000 });
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }

  if (!res || !res.ready || !res.data) {
    return {
      ok: false,
      error: '当前 Antigravity 窗口尚未挂载新版汉化收集器，请确认插件已启用并点击右上角「同步到插件」。'
    };
  }

  const missedList = Array.isArray(res.data.missed) ? res.data.missed : [];
  const visibleKeys = Array.isArray(res.data.visibleKeys) ? res.data.visibleKeys : [];
  const serverModelCheckedCount = Number(res.data.serverModelCheckedCount) || 0;

  const rawDict = readJsonSafe(I18N_PATH, {});
  const engine = getServerSideI18nEngine(rawDict);
  const catalog = ensureCatalogReady();
  if (!catalog.entries) catalog.entries = {};
  if (!catalog.discovered) catalog.discovered = {};

  for (const m of Object.values(catalog.entries)) {
    m.liveSeen = false;
  }

  let matchedExisting = 0;
  for (const vk of visibleKeys) {
    const k = String(vk || '').trim();
    if (!k || !Object.prototype.hasOwnProperty.call(rawDict, k)) continue;
    matchedExisting++;
    if (catalog.entries[k]) {
      catalog.entries[k].liveSeen = true;
    }
  }

  let newlyDiscovered = 0;
  let serverDynamicNew = 0;

  const RE_PRIVACY_EMAIL = /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
  const RE_PRIVACY_LOCAL_PATH =
    /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|private|mnt|opt)\/[\w.@~-]+|~\/[\w.@~-])/;

  for (const item of missedList) {
    const k = String((item && item.key) || '').trim();
    if (!k) continue;
    if (Object.prototype.hasOwnProperty.call(rawDict, k)) continue;
    if (RE_PRIVACY_EMAIL.test(k) || RE_PRIVACY_LOCAL_PATH.test(k)) continue;
    if (engine) {
      const tCheck = engine.test(k, 'text');
      const aCheck = !tCheck.matched ? engine.test(k, 'attr') : tCheck;
      if (tCheck.matched || aCheck.matched) continue;
    }

    const isServerModel = item.source === 'server-model';
    if (!catalog.discovered[k]) {
      newlyDiscovered++;
      if (isServerModel) serverDynamicNew++;
    }
    const prev = catalog.discovered[k];
    const loc = isServerModel
      ? '系统设置 · 模型与配额'
      : (prev && prev.edited && prev.location) || classifyLocation(k, '') || item.location || '对话工作区与工具栏';
    const detail = detectUiRoleAndContext(k, '', loc);
    const contextDesc = isServerModel
      ? `由 Google 服务端动态下发（有时效性，可能随排期更新或下线）；${item.domContext || '模型配置说明'}`
      : `${detail.context}（引擎实测捕获：${item.domContext || '界面可见文案'}）`;

    catalog.discovered[k] = {
      location: loc,
      context: prev && prev.edited && prev.context ? prev.context : contextDesc,
      uiRole: item.uiRole || detail.uiRole || '实时采集',
      source: isServerModel ? 'server-model' : 'dom-engine',
      liveSeen: !isServerModel,
      firstSeenAt: (prev && prev.firstSeenAt) || item.firstSeenAt || new Date().toISOString(),
      liveDomContext: item.domContext || ''
    };
  }

  catalog.generatedAt = new Date().toISOString();
  atomicWriteUtf8(CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n');

  return {
    ok: true,
    port,
    totalScanned: visibleKeys.length + missedList.length,
    matchedExisting,
    poolTotal: missedList.length,
    newlyDiscovered,
    serverDynamicNew,
    serverModelCheckedCount
  };
}

// Strict internal/CSS noise filters shared by the incremental bundle diff scanner
const BUNDLE_INTERNAL_TEXT_RE =
  /\b(google3|buganizer|critique|adex|elmo|jetski|cider|citc|gcert|watchword|push_def|pushdef|git-on-borg|cog\s+(?:workspace|repository|branch)|fig\s+(?:workspace|share)|abfs\s+workspace|corp\s+password|cloudtop|mdb\s+group|mdb\/|groupagent-|cel\s+(?:field|helper)|voice-engine-addr|workspaceUri|Override feature environment|Simulate a different (?:host|user cohort)|Simulate running on a different OS|Turn on a flag you don't have|Custom flag to turn on|Search flags|No matching flags|Logs each telemetry event|Open in Code Search|chromium\/chromium|Default \(Mendel\)|Type a voice variant name|Electron \((?:Desktop|Gemini App[^)]*|Android Desktop)\)|Web \((?:desktop|mobile)|Extension \((?:Cider|VS Code|Antigravity IDE|Visual Studio|Eclipse)\)|Google \(internal\)|go\/[a-z0-9-]+)\b/i;

const BUNDLE_INTERNAL_SNIPPET_RE =
  /\b(isInternal\s*&&|Google3|CitC|Buganizer|ELMO\s+Composite|voice-engine-addr|Override feature environment|Turn on a flag you don't have|has_push_def_prefix|has_subcomponent)\b/;

const BUNDLE_SINGLE_STOPWORD_SET = new Set([
  'This', 'An', 'The', 'Of', 'In', 'To', 'By', 'Or', 'And', 'For', 'With', 'From', 'As', 'At', 'On', 'Is', 'Be'
]);

const BUNDLE_TAILWIND_TOKEN_RE =
  /^(?:!?(?:h|w|min-h|min-w|max-h|max-w|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|space-x|space-y|rounded|text|bg|border|ring|leading|tracking|opacity|z|top|bottom|left|right|inset|col|row|order|aspect|basis|grow|shrink|duration|delay|scale|rotate|translate)-[a-z0-9./[\]%!-]+|flex|inline-flex|grid|block|inline-block|hidden|sticky|fixed|absolute|relative|overflow-[a-z-]+|items-[a-z-]+|justify-[a-z-]+|self-[a-z-]+|cursor-[a-z-]+|select-[a-z-]+|whitespace-[a-z-]+|truncate|antialiased|transition(?:-[a-z-]+)?|(?:hover|focus|active|disabled|dark|group-hover|group-focus-visible|group-focus-within|focus-visible|focus-within|data-\[[^\]]+\])(?:\/[a-z0-9_-]+)?:[a-z0-9-:/.[\]%!]+)$/;

function isBundleTailwindClassString(str) {
  const parts = String(str || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  let twHits = 0;
  for (const tok of parts) {
    if (BUNDLE_TAILWIND_TOKEN_RE.test(tok)) twHits++;
  }
  return twHits >= 2 || (parts.length === 1 && twHits === 1 && /[-:/!]/.test(parts[0]));
}

// Incremental version-diff extraction from `/main.js` filtered through real `60-i18n-engine.js` + `i18n-bundle-baseline.json`
async function scanAntigravityUiBundle({ saveAsBaselineOnly = false, ignoreBaseline = false } = {}) {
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

    function looksLikeBasicUiCandidate(str) {
      if (!str || str.length < 2 || str.length > 240) return false;
      if (!/[A-Za-z]/.test(str)) return false;
      if (/[\\r\\n\\t]/.test(str)) return false;
      if (/^(https?:\\/\\/|mailto:|file:|plugin:|vscode|data:|#|\\.|\\/|@|\\$|\\{|\\[|<|M\\d|rgb|hsl|var\\(|--)/.test(str)) return false;
      if (/^[a-z0-9_.:/-]+$/.test(str)) return false;
      if (/^[A-Z0-9_]+$/.test(str) && str.length > 5) return false;
      if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(str)) return false;
      if (/[{}\\[\\]<>\\\\;=]/.test(str)) return false;
      if (/\\b(Worker RPC|JSON-serializable|isolated script worker|Uint8Array|ArrayBuffer|protobuf|gRPC|InvalidStateError|AbortError|TypeError|SyntaxError|ReferenceError|RangeError|application\\/json|text\\/plain|text\\/html|image\\/png)\\b/i.test(str)) return false;
      if (!/^[A-Z0-9("+']/.test(str) && !/\\s/.test(str)) return false;
      if (/^[\\d.,:%+\\-/\\s]+$/.test(str)) return false;
      if (!/\\s/.test(str) && /[a-z][A-Z]/.test(str)) return false;
      if (!/\\s/.test(str) && /[-_./:]/.test(str) && !/^(Auto-Resolve|Best-of-N|Built-in|Non-Workspace|Wi-Fi|Read-Only|Pre-Tool|Post-Tool|5-hour|Sub-Agent|Multi-Agent)$/i.test(str)) return false;
      return true;
    }

    function record(str, prop, idx) {
      if (!looksLikeBasicUiCandidate(str)) return;
      if (found.has(str)) return;
      const start = Math.max(0, idx - 220);
      const end = Math.min(code.length, idx + 220);
      const snip = code.slice(start, end);
      const testIdM = snip.match(/data-testid["']?\\s*:\\s*["']([^"']+)["']/);
      const nearM = snip.match(/(?:title|label|heading)\\s*:\\s*"([A-Z][^"\\\\]{2,48})"/);
      const nearTitle = nearM && nearM[1] !== str ? nearM[1] : '';
      found.set(str, { key: str, prop, testId: testIdM ? testIdM[1] : '', nearTitle, snip });
    }

    // 1. Explicit UI text props (strictly excludes className / style / variant / id)
    const propRe = /(?:\\b(children|title|label|description|subtitle|placeholder|tooltip|heading|caption|header|emptyText|confirmText|cancelText|buttonText|helperText|emptyMessage|summary|tagTitle|tagDescription|badge|hint|emptyTitle|emptyDescription|actionLabel|buttonLabel|ariaLabel)|["'](aria-label|data-tooltip-content)["'])\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)')/g;
    let m;
    while ((m = propRe.exec(code)) !== null) {
      const prop = m[1] || m[2] || 'text';
      const raw = m[3] !== undefined ? m[3] : m[4];
      record(decodeLit(raw), prop, m.index);
    }

    // 1b. Destructured default UI text parameters
    const defParamRe = /\\b(placeholder|title|label|ariaLabel|description|subtitle|tooltip|emptyText|confirmText|cancelText|buttonText|heading)\\s*:\\s*[a-zA-Z_$][\\w$]*\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"/g;
    while ((m = defParamRe.exec(code)) !== null) {
      record(decodeLit(m[2]), m[1], m.index);
    }

    // 1c. Public Antigravity branch of brand-templated strings (resolves strictly to Antigravity, never Jetski)
    const brandTplRe = new RegExp('\\x60([^\\x60]{0,160})[$][{][^\\x60{}]{1,90}[?][ \\t\\r\\n]*"(Antigravity|Jetski)"[ \\t\\r\\n]*:[ \\t\\r\\n]*"(Antigravity|Jetski)"[ \\t\\r\\n]*[}]([^\\x60]{0,160})\\x60', 'g');
    while ((m = brandTplRe.exec(code)) !== null) {
      const resolved = (m[1] + 'Antigravity' + m[4]).trim();
      record(resolved, 'template-text', m.index);
    }

    // 2. Ternary UI text props: label: cond ? "A" : "B" (never matches className ternaries)
    const ternRe = /(?:\\b(children|title|label|description|placeholder|tooltip|tagDescription)|["'](aria-label)["'])\\s*:\\s*[^,{}()]{1,90}\\?\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"/g;
    while ((m = ternRe.exec(code)) !== null) {
      const prop = m[1] || m[2] || 'children';
      record(decodeLit(m[3]), prop, m.index);
      record(decodeLit(m[4]), prop, m.index);
    }

    // 3. Balanced-brace React.createElement(Tag, propsObj|null, ...children) scanner so nested braces inside
    //    propsObj (like className: cond ? "!h-auto" : "...") are skipped cleanly and NEVER mistaken for children!
    const ceNeedle = '.createElement(';
    let searchPos = 0;
    while (true) {
      const hit = code.indexOf(ceNeedle, searchPos);
      if (hit < 0) break;
      searchPos = hit + ceNeedle.length;
      let p = searchPos;
      let dPar = 0, dBrc = 0, dBrk = 0, qCh = '';
      while (p < code.length) {
        const c = code[p++];
        if (qCh) { if (c === '\\\\') { p++; continue; } if (c === qCh) qCh = ''; continue; }
        if (c === '"' || c === "'" || c === '\\x60') { qCh = c; continue; }
        if (c === '(') dPar++;
        else if (c === ')') { if (dPar === 0) { p = -1; break; } dPar--; }
        else if (c === '{') dBrc++;
        else if (c === '}') dBrc = Math.max(0, dBrc - 1);
        else if (c === '[') dBrk++;
        else if (c === ']') dBrk = Math.max(0, dBrk - 1);
        else if (c === ',' && dPar === 0 && dBrc === 0 && dBrk === 0) break;
      }
      if (p < 0 || p >= code.length) continue;

      dPar = 0; dBrc = 0; dBrk = 0; qCh = '';
      let hasThirdArg = false;
      while (p < code.length) {
        const c = code[p++];
        if (qCh) { if (c === '\\\\') { p++; continue; } if (c === qCh) qCh = ''; continue; }
        if (c === '"' || c === "'" || c === '\\x60') { qCh = c; continue; }
        if (c === '(') dPar++;
        else if (c === ')') { if (dPar === 0) break; dPar--; }
        else if (c === '{') dBrc++;
        else if (c === '}') dBrc = Math.max(0, dBrc - 1);
        else if (c === '[') dBrk++;
        else if (c === ']') dBrk = Math.max(0, dBrk - 1);
        else if (c === ',' && dPar === 0 && dBrc === 0 && dBrk === 0) { hasThirdArg = true; break; }
      }
      if (!hasThirdArg || p >= code.length) continue;

      dPar = 0; dBrc = 0; dBrk = 0;
      const childrenEndLimit = Math.min(code.length, p + 520);
      while (p < childrenEndLimit) {
        const c = code[p++];
        if (c === '"' && dPar === 0 && dBrc === 0 && dBrk === 0) {
          let lit = '';
          while (p < childrenEndLimit) {
            const sc = code[p++];
            if (sc === '\\\\') { if (p < childrenEndLimit) lit += '\\\\' + code[p++]; continue; }
            if (sc === '"') break;
            lit += sc;
          }
          record(decodeLit(lit), 'element-text', hit);
          continue;
        }
        if (c === "'" || c === '\\x60') {
          const endQ = c;
          while (p < childrenEndLimit) {
            const sc = code[p++];
            if (sc === '\\\\') { p++; continue; }
            if (sc === endQ) break;
          }
          continue;
        }
        if (c === '(') dPar++;
        else if (c === ')') { if (dPar === 0) break; dPar--; }
        else if (c === '{') dBrc++;
        else if (c === '}') dBrc = Math.max(0, dBrc - 1);
        else if (c === '[') dBrk++;
        else if (c === ']') dBrk = Math.max(0, dBrk - 1);
      }
    }

    // 4. Direct string literals inside children: ["A", ...]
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

    return { bundleBytes: code.length, items: Array.from(found.values()) };
  })()`;

  let res;
  try {
    res = await runCdpEval(pageTarget.webSocketDebuggerUrl, extractExpr, { awaitPromise: true, timeoutMs: 15000 });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const rawItems = Array.isArray(res && res.items) ? res.items : [];
  const rawDict = readJsonSafe(I18N_PATH, {});
  const engine = getServerSideI18nEngine(rawDict);

  const allPublicBundleKeys = new Set();
  const filteredCandidates = [];

  for (const item of rawItems) {
    const k = String(item.key || '').trim();
    if (!k) continue;
    if (BUNDLE_SINGLE_STOPWORD_SET.has(k)) continue;
    if (isBundleTailwindClassString(k)) continue;
    if (BUNDLE_INTERNAL_TEXT_RE.test(k)) continue;
    if (item.snip && BUNDLE_INTERNAL_SNIPPET_RE.test(item.snip)) continue;
    allPublicBundleKeys.add(k);
    filteredCandidates.push(item);
  }

  if (saveAsBaselineOnly) {
    const baselinePayload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      bundleBytes: Number(res.bundleBytes) || 0,
      knownKeys: Array.from(allPublicBundleKeys).sort()
    };
    atomicWriteUtf8(BUNDLE_BASELINE_PATH, JSON.stringify(baselinePayload, null, 2) + '\n');
    return {
      ok: true,
      savedBaseline: true,
      baselineCount: baselinePayload.knownKeys.length,
      bundleMb: Number(((res.bundleBytes || 0) / 1024 / 1024).toFixed(2))
    };
  }

  const existingBaseline = !ignoreBaseline ? readJsonSafe(BUNDLE_BASELINE_PATH, null) : null;
  const baselineSet =
    existingBaseline && Array.isArray(existingBaseline.knownKeys) ? new Set(existingBaseline.knownKeys) : null;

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
    tagTitle: '模型/标签徽章',
    tagDescription: '模型/标签悬浮说明',
    badge: '徽章文案',
    hint: '提示文案',
    actionLabel: '操作按钮',
    buttonLabel: '按钮文案',
    ariaLabel: '无障碍提示',
    'template-text': '动态模板文案'
  };

  let matchedEngineOrDict = 0;
  let skippedByBaseline = 0;
  let caseChangedCount = 0;
  let brandNewCount = 0;

  for (const item of filteredCandidates) {
    const k = String(item.key || '').trim();
    if (!k) continue;

    if (Object.prototype.hasOwnProperty.call(rawDict, k)) {
      matchedEngineOrDict++;
      continue;
    }
    if (engine) {
      const mode = item.prop === 'aria-label' || item.prop === 'ariaLabel' ? 'attr' : 'text';
      const check = engine.test(k, mode);
      if (check.matched) {
        matchedEngineOrDict++;
        continue;
      }
    }

    if (baselineSet && baselineSet.has(k)) {
      skippedByBaseline++;
      continue;
    }

    const caseHit = lowerDict.get(k.toLowerCase()) || null;
    if (caseHit) caseChangedCount++;
    else brandNewCount++;

    const prevMeta = catalog.discovered[k];
    const loc =
      (caseHit && catalog.entries[caseHit.key] && catalog.entries[caseHit.key].location) || classifyLocation(k, '');
    const detail = detectUiRoleAndContext(k, '', loc);
    const propZh = PROP_ZH[item.prop] || '界面文案';
    const clueParts = [propZh];
    if (item.nearTitle) clueParts.push(`邻近「${item.nearTitle}」`);
    if (item.testId) clueParts.push(`#${item.testId}`);

    const contextText = caseHit
      ? `原词条「${caseHit.key}」大小写更新（原译文：${caseHit.val}）；${clueParts.join(' · ')}`
      : `${detail.context}（新版源码增量嗅探：${clueParts.join(' · ')}）`;

    catalog.discovered[k] = {
      location: prevMeta && prevMeta.edited ? prevMeta.location : loc,
      context: prevMeta && prevMeta.edited ? prevMeta.context : contextText,
      uiRole: caseHit ? '大小写变更' : detail.uiRole || propZh,
      source: 'bundle-diff',
      liveSeen: Boolean(prevMeta && prevMeta.liveSeen),
      firstSeenAt: (prevMeta && prevMeta.firstSeenAt) || new Date().toISOString(),
      liveDomContext: (prevMeta && prevMeta.liveDomContext) || ''
    };
  }

  let autoCreatedBaseline = false;
  if (!baselineSet && allPublicBundleKeys.size > 0) {
    atomicWriteUtf8(
      BUNDLE_BASELINE_PATH,
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date().toISOString(),
          bundleBytes: Number(res.bundleBytes) || 0,
          knownKeys: Array.from(allPublicBundleKeys).sort()
        },
        null,
        2
      ) + '\n'
    );
    autoCreatedBaseline = true;
  }

  catalog.generatedAt = new Date().toISOString();
  atomicWriteUtf8(CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n');

  return {
    ok: true,
    port,
    bundleMb: Number(((res.bundleBytes || 0) / 1024 / 1024).toFixed(2)),
    totalExtracted: filteredCandidates.length,
    matchedExisting: matchedEngineOrDict,
    skippedByBaseline,
    usedBaseline: Boolean(baselineSet),
    autoCreatedBaseline,
    caseChangedCount,
    brandNewCount
  };
}

// ============================================================================
// High-DPI PNG Screenshot Capture via Isolated Headless Chromium CDP
// ============================================================================

function findHeadlessBrowserExecutable() {
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pfx86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local ? path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      path.join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

function openCdpWsClient(wsUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('CDP WebSocket 连接超时'));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      const send = (method, params = {}) =>
        new Promise((res, rej) => {
          const id = nextId++;
          const callTimer = setTimeout(() => {
            pending.delete(id);
            rej(new Error(`CDP 调用超时: ${method}`));
          }, timeoutMs);
          pending.set(id, { res, rej, callTimer });
          ws.send(JSON.stringify({ id, method, params }));
        });
      resolve({
        send,
        close: () => {
          for (const entry of pending.values()) {
            clearTimeout(entry.callTimer);
            entry.rej(new Error('CDP closed'));
          }
          pending.clear();
          try { ws.close(); } catch {}
        }
      });
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg && typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.callTimer);
          if (msg.error) entry.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.res(msg.result || {});
        }
      } catch {}
    });

    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err && err.message ? err.message : 'CDP WebSocket 错误'));
    });
  });
}

async function captureStageScreenshot(opts, selfPort) {
  const exe = findHeadlessBrowserExecutable();
  if (!exe) {
    return { ok: false, error: '未在本机找到 Chrome 或 Edge 浏览器，无法执行高清拍照导出' };
  }

  const stage = String(opts.stage || 'composer');
  const stageMap = {
    composer: '/live/composer-stage.html',
    turn: '/live/turn-stage.html',
    'plugin-card': '/live/plugin-card-stage.html',
    aux: '/live/aux-pane'
  };
  const basePath = stageMap[stage];
  if (!basePath) {
    return { ok: false, error: `当前标签页不支持拍照导出：${stage}` };
  }

  const padding = Math.max(0, Math.min(120, Math.round(Number(opts.padding ?? 36) || 0)));
  const scale = Number(opts.scale) === 3 ? 3 : 2;
  const cropMode = opts.cropMode === 'full' ? 'full' : 'smart';
  const bgMode = opts.bgMode === 'transparent' ? 'transparent' : 'native';
  const boxWidth = Math.max(260, Math.min(1200, Math.round(Number(opts.boxWidth) || 640)));
  const stateObj = opts.state && typeof opts.state === 'object' ? opts.state : {};

  let vpW = Math.max(1060, boxWidth + 320);
  let vpH = 1560;
  if (stage === 'turn') {
    vpW = Math.max(980, boxWidth + 300);
    vpH = 880;
  } else if (stage === 'plugin-card') {
    vpW = 960;
    vpH = 1560;
  } else if (stage === 'aux') {
    vpW = Math.max(300, Math.min(600, boxWidth)) + padding * 2;
    vpH = 920;
  }

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-studio-cap-'));
  let child = null;
  let cdp = null;

  try {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--metrics-recording-only',
      '--remote-debugging-port=0',
      `--user-data-dir=${tmpProfile}`,
      'about:blank'
    ];
    child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

    const cdpPort = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('无头浏览器启动超时')), 12000);
      child.stderr.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`无头浏览器提前退出 (code ${code})`));
      });
    });

    const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = await listRes.json();
    const pageTarget = Array.isArray(targets) ? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : null;
    if (!pageTarget) {
      throw new Error('未能获取无头浏览器页面靶标');
    }

    cdp = await openCdpWsClient(pageTarget.webSocketDebuggerUrl, 15000);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: vpW,
      height: vpH,
      deviceScaleFactor: scale,
      mobile: false
    });

    if (bgMode === 'transparent') {
      await cdp.send('Emulation.setDefaultBackgroundColorOverride', {
        color: { r: 0, g: 0, b: 0, a: 0 }
      });
    }

    const query = new URLSearchParams({
      capture: '1',
      crop: cropMode,
      bg: bgMode,
      pad: String(padding)
    });
    const targetUrl = `http://127.0.0.1:${selfPort}${basePath}?${query.toString()}`;
    await cdp.send('Page.navigate', { url: targetUrl });

    // Wait until stage script is loaded and ready
    const readyFnName = stage === 'aux' ? '__AG_STUDIO_APPLY_AUX_STATE__' : '__AG_STUDIO_APPLY_STATE__';
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const check = await cdp.send('Runtime.evaluate', {
        expression: `Boolean(document.readyState === 'complete' && typeof window.__AG_STUDIO_CAPTURE_BOUNDS__ === 'function' && typeof window.${readyFnName} === 'function')`,
        returnByValue: true
      });
      if (check && check.result && check.result.value === true) break;
      await new Promise((r) => setTimeout(r, 60));
    }

    // Inject high-specificity transition suppression so popovers/drawers/bars settle immediately at 100% final geometry
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        if (!document.getElementById('ag-capture-no-anim')) {
          const st = document.createElement('style');
          st.id = 'ag-capture-no-anim';
          st.textContent = 'html *, html *::before, html *::after, html #ag-live-metrics-tooltip, html #ag-live-metrics-tooltip *, html #ag-turn-metrics-tooltip, html #ag-turn-metrics-tooltip *, html #ag-hud-plugin-card, html #ag-hud-plugin-card * { transition: none !important; }';
          (document.head || document.documentElement).appendChild(st);
        }
      })()`
    });

    // Inject the exact stage state currently previewed in Dev Studio synchronously (no postMessage race)
    if (stage === 'aux') {
      const auxPayloadJson = JSON.stringify({
        themeVars: stateObj.themeVars || {},
        status: stateObj.status || {},
        disclosureOpen: Boolean(stateObj.disclosureOpen),
        toast: stateObj.toast && stateObj.toast.text ? stateObj.toast : null,
        clearToast: !(stateObj.toast && stateObj.toast.text)
      });
      await cdp.send('Runtime.evaluate', {
        expression: `
          (async () => {
            await window.__AG_STUDIO_APPLY_AUX_STATE__(${auxPayloadJson});
            if (document.fonts && document.fonts.ready) { try { await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 2500))]); } catch {} }
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            await new Promise(r => setTimeout(r, 120));
            return true;
          })()
        `,
        awaitPromise: true,
        returnByValue: true
      });
    } else {
      const stateJson = JSON.stringify(stateObj);
      await cdp.send('Runtime.evaluate', {
        expression: `
          (async () => {
            window.__AG_STUDIO_APPLY_STATE__(${stateJson});
            if (document.fonts && document.fonts.ready) { try { await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 2500))]); } catch {} }
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            await new Promise(r => setTimeout(r, 160));
            return true;
          })()
        `,
        awaitPromise: true,
        returnByValue: true
      });
    }

    const boundsEval = await cdp.send('Runtime.evaluate', {
      expression: `window.__AG_STUDIO_CAPTURE_BOUNDS__(${JSON.stringify(cropMode)})`,
      returnByValue: true
    });
    const b = boundsEval && boundsEval.result ? boundsEval.result.value : null;
    if (!b || !(b.width > 0 && b.height > 0)) {
      throw new Error('无法测量待拍摄区域的边界尺寸');
    }

    const addPad = b.includesPadding ? 0 : padding;
    const clipX = Math.max(0, Math.floor(b.x - addPad));
    const clipY = Math.max(0, Math.floor(b.y - addPad));
    const clipW = Math.max(1, Math.ceil(b.width + addPad * 2));
    const clipH = Math.max(1, Math.ceil(b.height + addPad * 2));

    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: clipX, y: clipY, width: clipW, height: clipH, scale: 1 }
    });
    if (!shot || !shot.data) {
      throw new Error('截图返回数据为空');
    }

    return {
      ok: true,
      pngBase64: shot.data,
      width: Math.round(clipW * scale),
      height: Math.round(clipH * scale),
      logicalWidth: clipW,
      logicalHeight: clipH,
      scale,
      padding
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    if (child) {
      try { child.kill('SIGKILL'); } catch {}
    }
    setTimeout(() => {
      try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
    }, 300);
  }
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
    if (f.endsWith('.js')) {
      if (f === '05-hud-i18n.js' && Date.now() < ignoreOwnRuntimeWriteUntil) return;
      scheduleEmit('runtime', `core/runtime/${f}`);
    }
  });
  watchDir(APP_LOCALES_DIR, (f) => {
    if (f.endsWith('.json')) {
      if (Date.now() < ignoreOwnI18nWriteUntil) return;
      scheduleEmit('i18n', `core/locales/app/${f}`);
    }
  });
  watchDir(HUD_LOCALES_DIR, (f) => {
    if (f.endsWith('.json')) {
      if (Date.now() < ignoreOwnHudI18nWriteUntil) return;
      scheduleEmit('hud-i18n', `core/locales/hud/${f}`);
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
      if (method === 'GET' && pathname === '/live/fonts.css') {
        sendResponse(res, 200, 'text/css; charset=utf-8', buildLocalFontsCss());
        return;
      }
      if (method === 'GET' && pathname.startsWith('/live/fonts/')) {
        const fontKey = pathname.slice('/live/fonts/'.length);
        const fonts = discoverLocalFonts();
        const fontPath = Object.prototype.hasOwnProperty.call(fonts, fontKey) ? fonts[fontKey] : '';
        if (!fontPath || !fs.existsSync(fontPath)) {
          sendResponse(res, 404, 'text/plain; charset=utf-8', 'Font Not Found');
          return;
        }
        const buf = fs.readFileSync(fontPath);
        const ext = path.extname(fontPath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(buf);
        return;
      }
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
      if (method === 'POST' && pathname === '/api/capture') {
        const body = await readRequestBodyJson(req);
        const selfPort = activeBoundPort || (req.socket && req.socket.localPort) || 4390;
        const result = await captureStageScreenshot(body, selfPort);
        sendJson(res, result.ok ? 200 : 500, result);
        return;
      }
      if (method === 'GET' && pathname === '/api/i18n/list') {
        const lang = urlObj.searchParams.get('lang') || 'zh-CN';
        sendJson(res, 200, getMergedI18nPayload(lang));
        return;
      }
      if (method === 'POST' && pathname === '/api/i18n/save') {
        const body = await readRequestBodyJson(req);
        const ops = Array.isArray(body.ops) ? body.ops : [];
        const result = applyI18nSaveOps(ops, {
          lang: body.lang || 'zh-CN',
          autoSync: Boolean(body.autoSync)
        });
        sendJson(res, 200, result);
        return;
      }
      if (method === 'GET' && pathname === '/api/hud-i18n/list') {
        sendJson(res, 200, getHudI18nPayload());
        return;
      }
      if (method === 'POST' && pathname === '/api/hud-i18n/save') {
        const body = await readRequestBodyJson(req);
        const ops = Array.isArray(body.ops) ? body.ops : [];
        const result = applyHudI18nSaveOps(ops, { autoSync: Boolean(body.autoSync) });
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
        const body = await readRequestBodyJson(req).catch(() => ({}));
        const result = await scanAntigravityUiBundle({
          saveAsBaselineOnly: Boolean(body.saveAsBaselineOnly),
          ignoreBaseline: Boolean(body.ignoreBaseline)
        });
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
      console.log(`  热刷新:   已监听 core/styles, core/runtime, core/locales/{app,hud}, user/custom.css, rust-daemon/src/web_ui.rs`);
      console.log('');
    })
    .catch((err) => {
      console.error('[DevStudio] 启动失败:', err.message);
      process.exit(1);
    });
}
