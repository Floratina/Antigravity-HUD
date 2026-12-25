/**
 * antigravity-codex-theme · Browser Runtime Bundle
 * Part 00: Bootstrap, Lifecycle Cleanup, Theme Variables & Stylesheet Injection
 */
((boot) => {
  const IS_SWARM_PLUGIN_FRAME = Boolean(
    window.top !== window &&
      window.location &&
      window.location.protocol === 'plugin:' &&
      /^swarm--/i.test(window.location.hostname || '')
  );
  if (window.top !== window && !IS_SWARM_PLUGIN_FRAME) return;
  if (!boot || typeof boot !== 'object') return;

  const PATCH_VERSION = boot.version || '1.2.0';
  const IS_RUST_SIDECAR = boot.backend === 'rust-sidecar';
  const HB_TIMEOUT_MS = Number(boot.heartbeatTimeoutMs) > 0 ? Number(boot.heartbeatTimeoutMs) : 3200;
  const ENABLED = boot.enabled !== false;
  const CSS_TEXT = boot.cssText || '';
  const CUSTOM_CSS_TEXT = boot.customCss || '';
  const THEME_VARS = boot.themeVars && typeof boot.themeVars === 'object' ? boot.themeVars : {};
  const MODULES = Object.assign(
    {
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
    },
    boot.modules || {}
  );

  const TYPO_BOUNDS = {
    reply: { min: 12, max: 20, def: 15 },
    ui: { min: 12, max: 18, def: 14 }
  };

  const DEFAULT_DAILY_BUDGET_WEIGHTS = [14, 14, 14, 14, 14, 15, 15];

  function normalizeQuotaConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const db = src.dailyBudget && typeof src.dailyBudget === 'object' ? src.dailyBudget : {};
    let weights = DEFAULT_DAILY_BUDGET_WEIGHTS.slice();
    if (Array.isArray(db.weights) && db.weights.length === 7) {
      let sum = 0;
      const cleaned = [];
      for (let i = 0; i < 7; i++) {
        const n = Number(db.weights[i]);
        const v = Number.isFinite(n) ? Math.round(Math.min(100, Math.max(0, n)) * 10) / 10 : 0;
        cleaned.push(v);
        sum += v;
      }
      if (sum > 0) weights = cleaned;
    }
    return {
      resetTimeFormat: src.resetTimeFormat === 'timestamp' ? 'timestamp' : 'countdown',
      dailyBudget: {
        enabled: Boolean(db.enabled),
        mode: db.mode === 'custom' ? 'custom' : 'even',
        weights
      }
    };
  }

  window.__ag_normalize_quota_cfg = normalizeQuotaConfig;

  function normalizeTypographyConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const clampHalf = (val, b) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return b.def;
      const clamped = Math.min(b.max, Math.max(b.min, n));
      return Math.round(clamped * 2) / 2;
    };
    return {
      enabled: Boolean(src.enabled),
      replyFontSize: clampHalf(src.replyFontSize, TYPO_BOUNDS.reply),
      uiFontSize: clampHalf(src.uiFontSize, TYPO_BOUNDS.ui)
    };
  }

  const TYPOGRAPHY = normalizeTypographyConfig(boot.typography);
  const QUOTA_CFG = normalizeQuotaConfig(boot.quota);
  const BOOT_LANG =
    typeof boot.language === 'string' && boot.language.trim()
      ? boot.language.trim()
      : 'zh-CN';
  const BOOT_LANG_PREF =
    typeof boot.languagePreference === 'string' && boot.languagePreference.trim()
      ? boot.languagePreference.trim()
      : BOOT_LANG;
  const BOOT_APP_LANG =
    typeof boot.appLanguage === 'string' && boot.appLanguage.trim()
      ? boot.appLanguage.trim()
      : 'off';
  if (!boot.modules || typeof boot.modules.i18n !== 'boolean') {
    const lowApp = BOOT_APP_LANG.toLowerCase();
    MODULES.i18n = lowApp !== 'off' && lowApp !== 'en' && lowApp !== 'none' && lowApp !== 'native' && lowApp !== 'disabled';
  }

  window.__ag_hud_runtime_cfg = {
    backend: boot.backend || 'node-daemon',
    version: PATCH_VERSION,
    enabled: ENABLED,
    language: BOOT_LANG,
    languagePreference: BOOT_LANG_PREF,
    appLanguage: BOOT_APP_LANG,
    hudI18nLang: BOOT_LANG,
    hudI18n: boot.hudI18n && typeof boot.hudI18n === 'object' ? Object.assign({}, boot.hudI18n) : null,
    telemetryCacheMode: boot.telemetryCacheMode === 'step' ? 'step' : 'session',
    telemetryPosition: boot.telemetryPosition === 'top-right' ? 'top-right' : 'bottom',
    modules: Object.assign({}, MODULES),
    typography: Object.assign({}, TYPOGRAPHY),
    quota: QUOTA_CFG,
    sshHostsCount:
      boot.userConfig && Array.isArray(boot.userConfig.sshHosts) ? boot.userConfig.sshHosts.length : 0
  };

  const DEFAULT_PRESET = boot.preset || 'codex-pure-white';
  const DEFAULT_EXCLUDE_I18N =
    'code, pre, kbd, samp, textarea, input, style, script, noscript, [contenteditable="true"], [data-ag-i18n-ignore], #ag-hud-plugin-card, [data-markdown-root]:not([data-ag-i18n-allow]), [data-testid="menu-option-label"], [data-testid="user-message-content"], .agy-user-bubble, .monaco-editor, .monaco-diff-editor, .xterm, [class*="onyx-key"], .prose, .markdown, [class*="chat-message"], [class*="group/file-title"], [data-testid="conversation-row-sidebar"] a[href^="/c/"], [data-testid="conversation-row-sidebar"] span.truncate, [data-testid="conversation-row-history"] a[href^="/c/"], [data-testid="conversation-row-history"] span.truncate, [data-testid="conversation-navigator-turn"], #ag-live-metrics-pill, .ag-live-metrics-pill, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .ag-turn-metrics';

  const SELECTORS = Object.assign(
    {
      inputBoxId: 'antigravity.agentSidePanelInputBox',
      branchPillInBox:
        '[data-testid="branch-pill-trigger"], [data-testid="project-branch-picker"], [data-testid="project-selector-trigger"], [data-testid="location-selector-trigger"], [aria-label^="Select project"], [aria-label^="选择项目"], [aria-label^="選擇專案"], [aria-label^="プロジェクトを選択"]',
      homeGreeting: '[data-testid="home-greeting"], [data-testid="home-splash-content"]',
      excludeI18n: DEFAULT_EXCLUDE_I18N
    },
    boot.selectors || {}
  );

  if (window.__ag_hb_watchdog_timer) {
    try {
      clearInterval(window.__ag_hb_watchdog_timer);
    } catch (e) {}
    window.__ag_hb_watchdog_timer = null;
  }
  if (Array.isArray(window.__ag_cleanup_fns) && window.__ag_cleanup_fns.length > 0) {
    const prevCleanups = window.__ag_cleanup_fns.splice(0, window.__ag_cleanup_fns.length);
    for (let i = 0; i < prevCleanups.length; i++) {
      try {
        if (typeof prevCleanups[i] === 'function') prevCleanups[i]();
      } catch (e) {}
    }
  }
  window.__ag_cleanup_fns = [];
  if (window.__ag_dcl_handler) {
    try {
      window.removeEventListener('DOMContentLoaded', window.__ag_dcl_handler);
    } catch (e) {}
    window.__ag_dcl_handler = null;
  }
  if (window.__ag_turn_metrics_observer) {
    try {
      window.__ag_turn_metrics_observer.disconnect();
    } catch (e) {}
    window.__ag_turn_metrics_observer = null;
  }

  if (!window.__ag_orig_text_map) {
    window.__ag_orig_text_map = new WeakMap();
  }
  const origTextMap = window.__ag_orig_text_map;

  function restoreAllTranslations(root = document.body) {
    if (!root) return;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const rec = origTextMap.get(node);
        if (rec) {
          if (node.nodeValue === rec.lastVal) {
            node.nodeValue = rec.origRaw;
          }
          origTextMap.delete(node);
        }
      }
      const attrNames = ['title', 'placeholder', 'aria-label'];
      const attrEls = root.querySelectorAll
        ? root.querySelectorAll(
            '[data-ag-orig-title], [data-ag-orig-title-last], [data-ag-orig-placeholder], [data-ag-orig-placeholder-last], [data-ag-orig-aria-label], [data-ag-orig-aria-label-last]'
          )
        : [];
      for (let i = 0; i < attrEls.length; i++) {
        const el = attrEls[i];
        for (let j = 0; j < attrNames.length; j++) {
          const attr = attrNames[j];
          const origAttr = 'data-ag-orig-' + attr;
          const lastAttr = origAttr + '-last';
          if (el.hasAttribute(origAttr) || el.hasAttribute(lastAttr)) {
            const savedOrig = el.getAttribute(origAttr);
            const savedLast = el.getAttribute(lastAttr);
            const cur = el.getAttribute(attr);
            if (savedOrig !== null && (savedLast === null || cur === savedLast)) {
              el.setAttribute(attr, savedOrig);
            }
            el.removeAttribute(origAttr);
            el.removeAttribute(lastAttr);
            delete el['__ag_attr_ver_' + attr];
          }
        }
        delete el.__ag_attr_ver;
      }
      const allowEls = root.querySelectorAll ? root.querySelectorAll('[data-ag-i18n-allow]') : [];
      for (let i = 0; i < allowEls.length; i++) {
        allowEls[i].removeAttribute('data-ag-i18n-allow');
      }
    } catch (e) {}
  }

  function applyThemeVars(varsObj) {
    const prevKeys = Array.isArray(window.__ag_applied_theme_vars) ? window.__ag_applied_theme_vars : [];
    for (let i = 0; i < prevKeys.length; i++) {
      const k = prevKeys[i];
      document.documentElement.style.removeProperty(k);
      if (document.body) document.body.style.removeProperty(k);
    }
    window.__ag_applied_theme_vars = [];

    const keys = Object.keys(varsObj || {});
    const globalDecls = [];
    const lightDecls = [];
    const darkDecls = [];

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = varsObj[k];
      if (!k.startsWith('--') || v === null || v === undefined || String(v).trim() === '') continue;
      const cleanVal = String(v).trim().replace(/[;{}]/g, '');
      if (k.startsWith('--ag-dark-')) {
        darkDecls.push(`${k}: ${cleanVal} !important;`);
      } else if (k.startsWith('--ag-')) {
        globalDecls.push(`${k}: ${cleanVal} !important;`);
      } else {
        lightDecls.push(`${k}: ${cleanVal} !important;`);
      }
    }

    let varStyle = document.getElementById('ag-user-theme-vars');
    if (globalDecls.length === 0 && lightDecls.length === 0 && darkDecls.length === 0) {
      if (varStyle) varStyle.remove();
    } else {
      const head = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
      if (!varStyle) {
        varStyle = document.createElement('style');
        varStyle.id = 'ag-user-theme-vars';
      }
      if (head) {
        const customStyleEl = document.getElementById('ag-user-custom-style');
        if (customStyleEl && customStyleEl.parentNode === head) {
          head.insertBefore(varStyle, customStyleEl);
        } else if (varStyle.parentNode !== head) {
          head.appendChild(varStyle);
        }
      }
      const blocks = [];
      if (globalDecls.length > 0) {
        blocks.push(
          `:root, html[data-ag-os]:not([data-ag-disabled]), html[data-ag-os]:not([data-ag-disabled]) body { ${globalDecls.join(' ')} }`
        );
      }
      if (lightDecls.length > 0) {
        blocks.push(
          `html[data-ag-os]:not([data-ag-theme-mode="dark"]):not(:has(> body.dark)), html[data-ag-os]:not([data-ag-theme-mode="dark"]) body:not(.dark) { ${lightDecls.join(' ')} }`
        );
      }
      if (darkDecls.length > 0) {
        blocks.push(
          `html[data-ag-os]:not([data-ag-disabled])[data-ag-theme-mode="dark"], html[data-ag-os]:not([data-ag-disabled])[data-ag-theme-mode="dark"] body, html[data-ag-os]:not([data-ag-disabled]):has(> body.dark), html[data-ag-os]:not([data-ag-disabled]) body.dark { ${darkDecls.join(' ')} }`
        );
      }
      const nextCss = blocks.join('\n');
      if (varStyle.textContent !== nextCss) {
        varStyle.textContent = nextCss;
      }
    }

    if (varsObj && varsObj['--ag-chat-font-size']) {
      document.documentElement.setAttribute('data-ag-custom-font-size', 'true');
    } else {
      document.documentElement.removeAttribute('data-ag-custom-font-size');
    }
  }

  function applyTypographyConfig(rawTypo) {
    const root = document.documentElement;
    if (!root) return;
    const cfg = rawTypo && typeof rawTypo === 'object' ? normalizeTypographyConfig(rawTypo) : null;
    // Always clean up any legacy inline vars on <html> so host theme style rewrites cannot race with us
    root.style.removeProperty('--ag-ui-font-size');
    root.style.removeProperty('--ag-ui-font-scale');
    root.style.removeProperty('--ag-reply-font-size');
    root.style.removeProperty('--ag-reply-font-scale');

    let typoStyle = document.getElementById('ag-hud-typography-vars');
    if (!cfg || !cfg.enabled) {
      root.removeAttribute('data-ag-custom-typography');
      if (typoStyle) typoStyle.remove();
      return;
    }

    const uiScale = +(cfg.uiFontSize / 14).toFixed(6);
    const replyScale = +(cfg.replyFontSize / 14).toFixed(6);
    root.setAttribute('data-ag-custom-typography', '1');

    const head = document.head || document.getElementsByTagName('head')[0] || root;
    if (!typoStyle) {
      typoStyle = document.createElement('style');
      typoStyle.id = 'ag-hud-typography-vars';
    }
    const nextCss =
      'html[data-ag-custom-typography="1"] {\n' +
      '  --ag-ui-font-size: ' + cfg.uiFontSize + 'px;\n' +
      '  --ag-ui-font-scale: ' + uiScale + ';\n' +
      '  --ag-reply-font-size: ' + cfg.replyFontSize + 'px;\n' +
      '  --ag-reply-font-scale: ' + replyScale + ';\n' +
      '}';
    if (typoStyle.textContent !== nextCss) {
      typoStyle.textContent = nextCss;
    }
    if (head && typoStyle.parentNode !== head) {
      head.appendChild(typoStyle);
    }
  }

  window.__ag_apply_typography = applyTypographyConfig;

  const nowMono = () =>
    typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

  function teardownHudUi() {
    if (window.__ag_hb_watchdog_timer) {
      try {
        clearInterval(window.__ag_hb_watchdog_timer);
      } catch (e) {}
      window.__ag_hb_watchdog_timer = null;
    }
    if (Array.isArray(window.__ag_cleanup_fns) && window.__ag_cleanup_fns.length > 0) {
      const cleanups = window.__ag_cleanup_fns.splice(0, window.__ag_cleanup_fns.length);
      for (let i = 0; i < cleanups.length; i++) {
        try {
          if (typeof cleanups[i] === 'function') cleanups[i]();
        } catch (e) {}
      }
    }
    for (const id of [
      'ag-codex-theme',
      'ag-hud-typography-vars',
      'ag-user-theme-vars',
      'ag-user-custom-style',
      'ag-live-metrics-pill',
      'ag-side-metrics-pill',
      'ag-live-metrics-tooltip',
      'ag-turn-metrics-tooltip',
      'ag-hud-plugin-card'
    ]) {
      const el = document.getElementById(id);
      if (el) el.remove();
    }
    document.querySelectorAll('.ag-turn-metrics, .ag-live-metrics-pill').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-topbar-host]').forEach((el) => el.removeAttribute('data-ag-topbar-host'));
    document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
    if (window.__ag_i18n_observer) {
      try { window.__ag_i18n_observer.disconnect(); } catch (e) {}
      window.__ag_i18n_observer = null;
    }
    if (window.__ag_hud_plugin_card_observer) {
      try { window.__ag_hud_plugin_card_observer.disconnect(); } catch (e) {}
      window.__ag_hud_plugin_card_observer = null;
    }
    if (window.__ag_metrics_ro) {
      try { window.__ag_metrics_ro.disconnect(); } catch (e) {}
      window.__ag_metrics_ro = null;
      window.__ag_metrics_ro_target = null;
      window.__ag_metrics_ro_observed = null;
      window.__ag_last_metrics_layout_sig = '';
    }
    if (window.__ag_metrics_route_watcher) {
      try { clearInterval(window.__ag_metrics_route_watcher); } catch (e) {}
      window.__ag_metrics_route_watcher = null;
    }
    if (window.__ag_pending_wait_timer) {
      try { clearInterval(window.__ag_pending_wait_timer); } catch (e) {}
      window.__ag_pending_wait_timer = null;
    }
    if (window.__ag_live_probe_timer) {
      try { clearInterval(window.__ag_live_probe_timer); } catch (e) {}
      window.__ag_live_probe_timer = null;
    }
    if (window.__ag_metrics_disable_timer) {
      try { clearTimeout(window.__ag_metrics_disable_timer); } catch (e) {}
      window.__ag_metrics_disable_timer = null;
    }
    if (window.__ag_theme_mode_observer) {
      try { window.__ag_theme_mode_observer.disconnect(); } catch (e) {}
      window.__ag_theme_mode_observer = null;
    }
    if (window.__ag_quota_tick_timer) {
      try { clearInterval(window.__ag_quota_tick_timer); } catch (e) {}
      window.__ag_quota_tick_timer = null;
    }
    window.__ag_metrics_by_cid = {};
    window.__ag_quota_payload = null;
    window.__ag_zoom_keydown_fn = null;
    window.__ag_settings_click_fn = null;
    window.__ag_i18n_collector = null;
    window.__ag_body_ready = false;
    window.__ag_sidecar_connected = false;
    applyThemeVars({});
    applyTypographyConfig(null);
    for (const attr of [
      'data-ag-preset',
      'data-ag-theme-mode',
      'data-ag-page-type',
      'data-ag-os',
      'data-ag-custom-font-size',
      'data-ag-custom-typography'
    ]) {
      document.documentElement.removeAttribute(attr);
    }
    restoreAllTranslations(document.body);
    window.__ag_patch_version = '';
  }

  window.__ag_teardown_hud = teardownHudUi;

  if (!ENABLED) {
    teardownHudUi();
    window.__ag_patch_version = PATCH_VERSION + '-disabled';
    return;
  }

  window.__ag_last_daemon_hb = Date.now();
  window.__ag_last_hb_mono = nowMono();
  window.__ag_sidecar_connected = true;

  window.__ag_hud_hb = function (serverTs, expectedVer) {
    window.__ag_last_daemon_hb = Date.now();
    window.__ag_last_hb_mono = nowMono();
    window.__ag_sidecar_connected = true;
    const activeTypo = window.__ag_hud_runtime_cfg && window.__ag_hud_runtime_cfg.typography;
    if (
      activeTypo &&
      activeTypo.enabled &&
      document.documentElement &&
      (document.documentElement.getAttribute('data-ag-custom-typography') !== '1' ||
        !document.getElementById('ag-hud-typography-vars'))
    ) {
      applyTypographyConfig(activeTypo);
      ensureStylesAtEndOfHead();
    }
    const versionMatches = !expectedVer || window.__ag_patch_version === expectedVer;
    return Boolean(versionMatches && window.__ag_body_ready === true && !!document.getElementById('ag-codex-theme'));
  };

  if (IS_RUST_SIDECAR) {
    let lastWatchTickMono = nowMono();
    window.__ag_hb_watchdog_timer = setInterval(() => {
      const curMono = nowMono();
      const stepDelta = curMono - lastWatchTickMono;
      lastWatchTickMono = curMono;
      // Guard against false teardown right after OS sleep/hibernation resume
      if (stepDelta > 12000) {
        window.__ag_last_hb_mono = curMono - Math.max(0, HB_TIMEOUT_MS - 1800);
        return;
      }
      if (curMono - (window.__ag_last_hb_mono || 0) > HB_TIMEOUT_MS) {
        teardownHudUi();
      }
    }, 900);
    window.__ag_cleanup_fns.push(() => {
      if (window.__ag_hb_watchdog_timer) {
        clearInterval(window.__ag_hb_watchdog_timer);
        window.__ag_hb_watchdog_timer = null;
      }
    });
  }

  const headTarget = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
  let style = document.getElementById('ag-codex-theme');
  if (!style) {
    style = document.createElement('style');
    style.id = 'ag-codex-theme';
    if (headTarget) headTarget.appendChild(style);
  }
  const nextCssText = CSS_TEXT || '/* antigravity-codex-theme active */';
  if (style && style.textContent !== nextCssText) {
    style.textContent = nextCssText;
  }

  const detectedOs =
    boot.platform || (/Win/i.test(navigator.platform || '') ? 'win32' : /Mac/i.test(navigator.platform || '') ? 'darwin' : 'linux');
  document.documentElement.setAttribute('data-ag-os', detectedOs);
  if (IS_SWARM_PLUGIN_FRAME) {
    document.documentElement.setAttribute('data-ag-page-type', 'plugin');
  }
  if (MODULES.theme !== false) {
    applyThemeVars(THEME_VARS);
  } else {
    applyThemeVars({});
    for (const attr of ['data-ag-preset', 'data-ag-theme-mode', 'data-ag-custom-font-size']) {
      document.documentElement.removeAttribute(attr);
    }
  }
  applyTypographyConfig(TYPOGRAPHY);

  let userStyle = document.getElementById('ag-user-custom-style');
  if (MODULES.customCss && CUSTOM_CSS_TEXT.trim()) {
    if (!userStyle) {
      userStyle = document.createElement('style');
      userStyle.id = 'ag-user-custom-style';
      if (headTarget) headTarget.appendChild(userStyle);
    }
    if (userStyle.textContent !== CUSTOM_CSS_TEXT) {
      userStyle.textContent = CUSTOM_CSS_TEXT;
    }
  } else if (userStyle) {
    userStyle.remove();
  }

  function ensureStylesAtEndOfHead() {
    const h = document.head || document.getElementsByTagName('head')[0];
    if (!h) return;
    const base = document.getElementById('ag-codex-theme');
    if (!base) return;
    let needsMove = base.parentNode !== h;
    if (!needsMove) {
      for (let sib = base.nextElementSibling; sib; sib = sib.nextElementSibling) {
        if (
          sib.id !== 'ag-hud-typography-vars' &&
          sib.id !== 'ag-user-theme-vars' &&
          sib.id !== 'ag-user-custom-style' &&
          (sib.tagName === 'LINK' || sib.tagName === 'STYLE')
        ) {
          needsMove = true;
          break;
        }
      }
    }
    if (needsMove) {
      for (const id of ['ag-codex-theme', 'ag-hud-typography-vars', 'ag-user-theme-vars', 'ag-user-custom-style']) {
        const el = document.getElementById(id);
        if (el) h.appendChild(el);
      }
    }
  }
  ensureStylesAtEndOfHead();
