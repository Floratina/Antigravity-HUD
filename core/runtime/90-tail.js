/**
 * Part 90: DOMContentLoaded Finalizer, Extension Context Hook & IIFE Closure
 */
  window.__AG_CODEX_CTX__ = {
    version: PATCH_VERSION,
    preset: DEFAULT_PRESET,
    config: boot.userConfig && typeof boot.userConfig === 'object' ? boot.userConfig : {},
    modules: Object.assign({}, MODULES),
    telemetryLayout: boot.telemetryLayout || 'compact',
    themeVars: Object.assign({}, THEME_VARS),
    dict: typeof DICT !== 'undefined' ? DICT : {},
    get metrics() {
      return window.__ag_last_metrics || null;
    },
    syncPreset: typeof syncThemePreset === 'function' ? syncThemePreset : () => {},
    ensureMetricsPill: typeof ensureMetricsPill === 'function' ? ensureMetricsPill : () => null,
    onCleanup(fn) {
      if (typeof fn === 'function' && Array.isArray(window.__ag_cleanup_fns)) {
        window.__ag_cleanup_fns.push(fn);
      }
    }
  };

  function runUserCustomScript() {
    if (!MODULES.customJs || typeof boot.customJs !== 'string' || !boot.customJs.trim()) return;
    try {
      const fn = new Function('ctx', 'themeCtx', boot.customJs);
      fn(window.__AG_CODEX_CTX__, window.__AG_CODEX_CTX__);
    } catch (e) {
      try {
        console.error('[antigravity-codex-theme] user/custom.js error:', e);
      } catch (err) {}
    }
  }

  function finishDomMount() {
    if (typeof syncThemePreset === 'function') {
      syncThemePreset();
      if (window.__ag_theme_mode_observer && document.body) {
        try {
          window.__ag_theme_mode_observer.observe(document.body, {
            attributes: true,
            attributeFilter: ['class']
          });
        } catch (e) {}
      }
    }
    if (MODULES.theme === false) {
      document.documentElement.removeAttribute('data-ag-preset');
    }
    const activeAppLang =
      typeof getActiveAppLanguage === 'function' ? getActiveAppLanguage() : 'off';
    if (MODULES.i18n && activeAppLang !== 'off' && document.body) {
      if (typeof window.__ag_set_i18n_enabled === 'function') {
        if (!window.__ag_i18n_observer) {
          window.__ag_set_i18n_enabled(true);
        }
      } else if (typeof scanBodyFn === 'function') {
        scanBodyFn(document.body);
      }
    } else if (document.body) {
      restoreAllTranslations(document.body);
    }
    if (typeof checkRouteAndMountMetrics === 'function') {
      checkRouteAndMountMetrics();
    }
    const activeTypo = window.__ag_hud_runtime_cfg && window.__ag_hud_runtime_cfg.typography;
    if (activeTypo && typeof window.__ag_apply_typography === 'function') {
      window.__ag_apply_typography(activeTypo);
    }
    ensureStylesAtEndOfHead();
  }

  if (!document.body) {
    window.__ag_dcl_handler = () => {
      window.__ag_body_ready = true;
      finishDomMount();
      runUserCustomScript();
    };
    window.addEventListener('DOMContentLoaded', window.__ag_dcl_handler, { once: true });
  } else {
    window.__ag_body_ready = true;
    finishDomMount();
    runUserCustomScript();
  }

  window.__ag_patch_version = PATCH_VERSION;
})(__AG_BOOT_PAYLOAD__);
