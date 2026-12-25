/**
 * Part 70: Native Plugin Page Embedded Card & Bidirectional Config Sync
 *
 * Mounts a quiet, native-styled status & sub-feature settings panel on Antigravity's
 * `agy-hud` plugin detail page (`customization://agy-hud`), and synchronizes changes
 * back to `user/config.json` via CDP `Runtime.addBinding` (`__agHudUpdateConfig`).
 */
  const HUD_TYPO_BOUNDS = {
    replyFontSize: { min: 12, max: 20, def: 15 },
    uiFontSize: { min: 12, max: 18, def: 14 }
  };

  const HUD_DEFAULT_DAILY_WEIGHTS = [14, 14, 14, 14, 14, 15, 15];

  function normalizeHudQuota(raw) {
    if (typeof window.__ag_normalize_quota_cfg === 'function') {
      return window.__ag_normalize_quota_cfg(raw);
    }
    const src = raw && typeof raw === 'object' ? raw : {};
    const db = src.dailyBudget && typeof src.dailyBudget === 'object' ? src.dailyBudget : {};
    let weights = HUD_DEFAULT_DAILY_WEIGHTS.slice();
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

  function getHudQuotaConfig() {
    const cfg = window.__ag_hud_runtime_cfg || {};
    return normalizeHudQuota(cfg.quota);
  }

  function formatDailyWeightSummary(weights) {
    const weekdays = getHudWeekdayLabels();
    const arr = Array.isArray(weights) && weights.length === 7 ? weights : HUD_DEFAULT_DAILY_WEIGHTS;
    let sum = 0;
    for (let i = 0; i < 7; i++) sum += Math.max(0, Number(arr[i]) || 0);
    if (sum <= 0) sum = 7;
    const parts = [];
    for (let i = 0; i < 7; i++) {
      const pct = (Math.max(0, Number(arr[i]) || 0) / sum) * 100;
      parts.push(weekdays[i] + ' ' + Math.round(pct) + '%');
    }
    return hudT('settings.weight_summary', [parts.join(' · ')]);
  }

  function clampHudFontSize(val, field) {
    const b = HUD_TYPO_BOUNDS[field] || HUD_TYPO_BOUNDS.uiFontSize;
    const n = Number(val);
    if (!Number.isFinite(n)) return b.def;
    const clamped = Math.min(b.max, Math.max(b.min, n));
    return Math.round(clamped * 2) / 2;
  }

  function normalizeHudTypography(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: Boolean(src.enabled),
      replyFontSize: clampHudFontSize(src.replyFontSize, 'replyFontSize'),
      uiFontSize: clampHudFontSize(src.uiFontSize, 'uiFontSize')
    };
  }

  function getHudTypographyConfig() {
    const cfg = window.__ag_hud_runtime_cfg || {};
    return normalizeHudTypography(cfg.typography);
  }

  function formatFontPxLabel(n) {
    const clean = Math.round(Number(n) * 2) / 2;
    return (Number.isInteger(clean) ? String(clean) : clean.toFixed(1)) + 'px';
  }

  function refreshHudPluginCardInPlace() {
    const card = document.getElementById('ag-hud-plugin-card');
    if (!card || !card.isConnected) return;
    card.innerHTML = buildHudPluginCardInnerHtml();
  }

  function sendHudConfigPatch(patch) {
    if (!patch || typeof patch !== 'object') return;
    const cfg = window.__ag_hud_runtime_cfg || (window.__ag_hud_runtime_cfg = {});
    const prevLang = getActiveHudLanguage();
    const prevLangPref = getHudLanguagePreference();
    const prevAppLang = getActiveAppLanguage();
    const prevCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const prevPosition = cfg.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    const prevMetrics = MODULES.metrics !== false;
    const prevQuotaMod = MODULES.quota !== false;
    let quotaChanged = false;

    if (typeof patch.language === 'string') {
      const nextPref = normalizeHudLanguagePreference(patch.language);
      const resolvedLang = normalizeHudLanguage(nextPref);
      cfg.languagePreference = nextPref;
      cfg.language = resolvedLang;
      if (cfg.hudI18nLang !== resolvedLang) {
        cfg.hudI18n = null;
        cfg.hudI18nLang = resolvedLang;
      }
      patch = Object.assign({}, patch, { language: nextPref });
    }
    if (typeof patch.appLanguage === 'string') {
      const normAppLang = normalizeAppLanguage(patch.appLanguage);
      cfg.appLanguage = normAppLang;
      const shouldEnableI18n = normAppLang !== 'off';
      MODULES.i18n = shouldEnableI18n;
      cfg.modules = Object.assign({}, cfg.modules || MODULES, { i18n: shouldEnableI18n });
      patch = Object.assign({}, patch, { appLanguage: normAppLang });
    }
    if (typeof patch.telemetryCacheMode === 'string') {
      cfg.telemetryCacheMode = patch.telemetryCacheMode === 'step' ? 'step' : 'session';
    }
    if (typeof patch.telemetryPosition === 'string') {
      cfg.telemetryPosition = patch.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    }
    if (patch.modules && typeof patch.modules === 'object') {
      const cleanMods = Object.assign({}, patch.modules);
      delete cleanMods.i18n;
      if (Object.keys(cleanMods).length > 0) {
        cfg.modules = Object.assign({}, cfg.modules || MODULES, cleanMods);
        Object.assign(MODULES, cleanMods);
      }
      patch = Object.assign({}, patch, { modules: cleanMods });
    }
    if (patch.typography && typeof patch.typography === 'object') {
      const mergedTypo = normalizeHudTypography(Object.assign({}, getHudTypographyConfig(), patch.typography));
      cfg.typography = mergedTypo;
      patch = Object.assign({}, patch, { typography: mergedTypo });
      if (typeof window.__ag_apply_typography === 'function') {
        try {
          window.__ag_apply_typography(mergedTypo);
        } catch (e) {}
      }
    }
    if (patch.quota && typeof patch.quota === 'object') {
      const curQuota = getHudQuotaConfig();
      const nextQuota = normalizeHudQuota({
        resetTimeFormat:
          typeof patch.quota.resetTimeFormat === 'string'
            ? patch.quota.resetTimeFormat
            : curQuota.resetTimeFormat,
        dailyBudget: Object.assign(
          {},
          curQuota.dailyBudget,
          patch.quota.dailyBudget && typeof patch.quota.dailyBudget === 'object' ? patch.quota.dailyBudget : {}
        )
      });
      cfg.quota = nextQuota;
      patch = Object.assign({}, patch, { quota: nextQuota });
      quotaChanged = true;
    }

    const nextLang = getActiveHudLanguage();
    const nextLangPref = getHudLanguagePreference();
    const nextAppLang = getActiveAppLanguage();
    const langChanged = nextLang !== prevLang;
    const langPrefChanged = nextLangPref !== prevLangPref;
    const appLangChanged = nextAppLang !== prevAppLang;
    const nextCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const nextPosition = cfg.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    const nextMetrics = MODULES.metrics !== false;
    const nextQuotaMod = MODULES.quota !== false;

    if (langChanged) {
      refreshHudPluginCardInPlace();
    }
    syncAllHudConfigControls();

    if (appLangChanged && typeof window.__ag_set_i18n_locale === 'function') {
      try {
        window.__ag_set_i18n_locale(nextAppLang);
      } catch (e) {}
    }

    if (
      (langChanged ||
        langPrefChanged ||
        nextCacheMode !== prevCacheMode ||
        nextPosition !== prevPosition ||
        nextMetrics !== prevMetrics ||
        nextQuotaMod !== prevQuotaMod ||
        quotaChanged) &&
      typeof window.__ag_rerender_cached_telemetry === 'function'
    ) {
      try {
        window.__ag_rerender_cached_telemetry(nextPosition !== prevPosition);
      } catch (e) {}
    }

    const nextSeq = (Number(window.__ag_cfg_seq) || 0) + 1;
    window.__ag_cfg_seq = nextSeq;
    const wirePatch = Object.assign({}, patch, { _seq: nextSeq });

    if (typeof window.__agHudUpdateConfig === 'function') {
      try {
        window.__agHudUpdateConfig(JSON.stringify(wirePatch));
      } catch (e) {}
    }
  }

  window.__ag_update_hud_config = sendHudConfigPatch;

  window.__ag_apply_runtime_config = function (cfgUpdate) {
    if (!cfgUpdate || typeof cfgUpdate !== 'object') return false;
    if (cfgUpdate.enabled === false) {
      if (typeof teardownHudUi === 'function') teardownHudUi();
      if (cfgUpdate.version) window.__ag_patch_version = cfgUpdate.version + '-disabled';
      return true;
    }

    const incomingSeq = Number(cfgUpdate.appliedSeq) || 0;
    const localSeq = Number(window.__ag_cfg_seq) || 0;
    if (incomingSeq > 0 && localSeq > 0 && incomingSeq < localSeq) {
      // Opportunistically apply an in-flight host dictionary if it matches our desired appLanguage
      // so rapid clicks after enabling localization do not drop the dictionary payload.
      const desiredAppLang = getActiveAppLanguage();
      const staleHasDict = Boolean(cfgUpdate.i18nDict && typeof cfgUpdate.i18nDict === 'object');
      const staleHasSkip = Array.isArray(cfgUpdate.i18nSkip);
      if (
        desiredAppLang !== 'off' &&
        MODULES.i18n !== false &&
        staleHasDict &&
        normalizeAppLanguage(cfgUpdate.appLanguage) === desiredAppLang &&
        typeof window.__ag_set_i18n_locale === 'function'
      ) {
        try {
          window.__ag_set_i18n_locale(
            desiredAppLang,
            cfgUpdate.i18nDict,
            staleHasSkip ? cfgUpdate.i18nSkip : undefined
          );
        } catch (e) {}
      }
      if (typeof cfgUpdate.version === 'string' && cfgUpdate.version) {
        window.__ag_patch_version = cfgUpdate.version;
      }
      return true;
    }

    const cfg = window.__ag_hud_runtime_cfg || (window.__ag_hud_runtime_cfg = {});
    const prevLang = getActiveHudLanguage();
    const prevLangPref = getHudLanguagePreference();
    const prevAppLang = getActiveAppLanguage();
    const prevHudI18nJson = cfg.hudI18n ? JSON.stringify(cfg.hudI18n) : '';
    const prevCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const prevPosition = cfg.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    const prevMetrics = MODULES.metrics !== false;
    const prevQuotaMod = MODULES.quota !== false;
    const prevI18n = MODULES.i18n !== false;
    const prevQuotaJson = JSON.stringify(getHudQuotaConfig());

    if (typeof cfgUpdate.language === 'string') {
      const normLang = normalizeHudLanguage(cfgUpdate.language);
      cfg.language = normLang;
      if (!cfgUpdate.hudI18n && cfg.hudI18nLang !== normLang) {
        cfg.hudI18n = null;
        cfg.hudI18nLang = normLang;
      }
    }
    if (typeof cfgUpdate.languagePreference === 'string') {
      cfg.languagePreference = normalizeHudLanguagePreference(cfgUpdate.languagePreference);
    } else if (typeof cfgUpdate.language === 'string') {
      cfg.languagePreference = normalizeHudLanguagePreference(cfgUpdate.language);
    }
    if (typeof cfgUpdate.appLanguage === 'string') {
      cfg.appLanguage = normalizeAppLanguage(cfgUpdate.appLanguage);
    }
    if (cfgUpdate.hudI18n && typeof cfgUpdate.hudI18n === 'object') {
      cfg.hudI18n = cfgUpdate.hudI18n;
      cfg.hudI18nLang = getActiveHudLanguage();
    }
    if (typeof cfgUpdate.telemetryCacheMode === 'string') {
      cfg.telemetryCacheMode = cfgUpdate.telemetryCacheMode === 'step' ? 'step' : 'session';
    }
    if (typeof cfgUpdate.telemetryPosition === 'string') {
      cfg.telemetryPosition = cfgUpdate.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    }
    if (cfgUpdate.modules && typeof cfgUpdate.modules === 'object') {
      Object.assign(MODULES, cfgUpdate.modules);
      cfg.modules = Object.assign({}, MODULES);
    } else if (typeof cfgUpdate.appLanguage === 'string') {
      MODULES.i18n = getActiveAppLanguage() !== 'off';
      cfg.modules = Object.assign({}, MODULES);
    }
    if (cfgUpdate.typography && typeof cfgUpdate.typography === 'object') {
      cfg.typography = normalizeHudTypography(cfgUpdate.typography);
      if (typeof window.__ag_apply_typography === 'function') {
        try {
          window.__ag_apply_typography(cfg.typography);
        } catch (e) {}
      }
    }
    if (cfgUpdate.quota && typeof cfgUpdate.quota === 'object') {
      cfg.quota = normalizeHudQuota(cfgUpdate.quota);
    }
    if (typeof cfgUpdate.cssText === 'string' && cfgUpdate.cssText) {
      const baseStyle = document.getElementById('ag-codex-theme');
      if (baseStyle && baseStyle.textContent !== cfgUpdate.cssText) {
        baseStyle.textContent = cfgUpdate.cssText;
      }
    }
    if (typeof cfgUpdate.version === 'string' && cfgUpdate.version) {
      cfg.version = cfgUpdate.version;
      window.__ag_patch_version = cfgUpdate.version;
      if (window.__AG_CODEX_CTX__) {
        window.__AG_CODEX_CTX__.version = cfgUpdate.version;
        window.__AG_CODEX_CTX__.modules = Object.assign({}, MODULES);
      }
    }

    const nextLang = getActiveHudLanguage();
    const nextLangPref = getHudLanguagePreference();
    const nextAppLang = getActiveAppLanguage();
    const langChanged = nextLang !== prevLang;
    const langPrefChanged = nextLangPref !== prevLangPref;
    const appLangChanged = nextAppLang !== prevAppLang;
    const hudI18nChanged = (cfg.hudI18n ? JSON.stringify(cfg.hudI18n) : '') !== prevHudI18nJson;
    const nextCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const nextPosition = cfg.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    const nextMetrics = MODULES.metrics !== false;
    const nextQuotaMod = MODULES.quota !== false;
    const nextI18n = MODULES.i18n !== false;
    const quotaChanged = JSON.stringify(getHudQuotaConfig()) !== prevQuotaJson;

    if (langChanged || hudI18nChanged) {
      refreshHudPluginCardInPlace();
    }
    syncAllHudConfigControls();

    const hasIncomingDict = Boolean(cfgUpdate.i18nDict && typeof cfgUpdate.i18nDict === 'object');
    const hasIncomingSkip = Array.isArray(cfgUpdate.i18nSkip);
    const shouldRunHostI18n = nextI18n && nextAppLang !== 'off';
    const loadedAppLocale =
      typeof window.__ag_get_i18n_loaded_locale === 'function' ? window.__ag_get_i18n_loaded_locale() : '';

    if (shouldRunHostI18n && !hasIncomingDict && loadedAppLocale !== nextAppLang) {
      // Request full bundle re-injection from Sidecar so the missing host dictionary is restored cleanly
      return false;
    }

    if (typeof window.__ag_set_i18n_locale === 'function') {
      if (!shouldRunHostI18n) {
        const curEngineLocale =
          typeof window.__ag_get_i18n_locale === 'function' ? window.__ag_get_i18n_locale() : 'off';
        if (prevI18n || prevAppLang !== 'off' || (curEngineLocale && curEngineLocale !== 'off')) {
          try {
            window.__ag_set_i18n_locale('off');
          } catch (e) {}
        }
      } else if (appLangChanged || nextI18n !== prevI18n || hasIncomingDict || hasIncomingSkip) {
        try {
          window.__ag_set_i18n_locale(
            nextAppLang,
            hasIncomingDict ? cfgUpdate.i18nDict : undefined,
            hasIncomingSkip ? cfgUpdate.i18nSkip : undefined
          );
        } catch (e) {}
      }
    }

    if (
      (langChanged ||
        langPrefChanged ||
        hudI18nChanged ||
        nextCacheMode !== prevCacheMode ||
        nextPosition !== prevPosition ||
        nextMetrics !== prevMetrics ||
        nextQuotaMod !== prevQuotaMod ||
        quotaChanged) &&
      typeof window.__ag_rerender_cached_telemetry === 'function'
    ) {
      try {
        window.__ag_rerender_cached_telemetry(nextPosition !== prevPosition);
      } catch (e) {}
    }

    return true;
  };

  function handleHudConfigControlClick(e) {
    const target = e && e.target && e.target.closest ? e.target : null;
    if (!target) return false;

    const segBtn = target.closest('[data-ag-cfg-key][data-ag-cfg-val]');
    if (segBtn) {
      e.preventDefault();
      e.stopPropagation();
      const key = segBtn.getAttribute('data-ag-cfg-key');
      const val = segBtn.getAttribute('data-ag-cfg-val');
      if (key && val) {
        const patch = {};
        patch[key] = val;
        sendHudConfigPatch(patch);
      }
      return true;
    }

    const modBtn = target.closest('[data-ag-cfg-mod]');
    if (modBtn) {
      e.preventDefault();
      e.stopPropagation();
      const modAttr = modBtn.getAttribute('data-ag-cfg-mod') || '';
      const curChecked = modBtn.getAttribute('aria-checked') === 'true';
      const nextVal = !curChecked;
      const modKeys = modAttr.split(',').map((s) => s.trim()).filter(Boolean);
      if (modKeys.length > 0) {
        const modPatch = {};
        for (let i = 0; i < modKeys.length; i++) {
          modPatch[modKeys[i]] = nextVal;
        }
        sendHudConfigPatch({ modules: modPatch });
      }
      return true;
    }

    const typoToggle = target.closest('[data-ag-typo-toggle]');
    if (typoToggle) {
      e.preventDefault();
      e.stopPropagation();
      const curTypo = getHudTypographyConfig();
      sendHudConfigPatch({
        typography: Object.assign({}, curTypo, { enabled: !curTypo.enabled })
      });
      return true;
    }

    const typoStepBtn = target.closest('[data-ag-typo-step][data-ag-typo-delta]');
    if (typoStepBtn) {
      e.preventDefault();
      e.stopPropagation();
      if (typoStepBtn.disabled) return true;
      const field = typoStepBtn.getAttribute('data-ag-typo-step');
      const delta = Number(typoStepBtn.getAttribute('data-ag-typo-delta'));
      if (field && Object.prototype.hasOwnProperty.call(HUD_TYPO_BOUNDS, field) && Number.isFinite(delta)) {
        const curTypo = getHudTypographyConfig();
        const nextSize = clampHudFontSize(curTypo[field] + delta, field);
        if (nextSize !== curTypo[field]) {
          const nextTypo = Object.assign({}, curTypo);
          nextTypo[field] = nextSize;
          sendHudConfigPatch({ typography: nextTypo });
        }
      }
      return true;
    }

    const quotaResetFmtBtn = target.closest('[data-ag-quota-reset-fmt]');
    if (quotaResetFmtBtn) {
      e.preventDefault();
      e.stopPropagation();
      const fmtVal = quotaResetFmtBtn.getAttribute('data-ag-quota-reset-fmt') === 'timestamp' ? 'timestamp' : 'countdown';
      sendHudConfigPatch({
        quota: { resetTimeFormat: fmtVal }
      });
      return true;
    }

    const quotaBudgetToggle = target.closest('[data-ag-quota-budget-toggle]');
    if (quotaBudgetToggle) {
      e.preventDefault();
      e.stopPropagation();
      const curQ = getHudQuotaConfig();
      sendHudConfigPatch({
        quota: {
          dailyBudget: Object.assign({}, curQ.dailyBudget, { enabled: !curQ.dailyBudget.enabled })
        }
      });
      return true;
    }

    const quotaModeBtn = target.closest('[data-ag-quota-mode]');
    if (quotaModeBtn) {
      e.preventDefault();
      e.stopPropagation();
      const modeVal = quotaModeBtn.getAttribute('data-ag-quota-mode') === 'custom' ? 'custom' : 'even';
      const curQ = getHudQuotaConfig();
      sendHudConfigPatch({
        quota: {
          dailyBudget: Object.assign({}, curQ.dailyBudget, { mode: modeVal })
        }
      });
      return true;
    }

    const quotaResetBtn = target.closest('[data-ag-quota-reset-weights]');
    if (quotaResetBtn) {
      e.preventDefault();
      e.stopPropagation();
      const curQ = getHudQuotaConfig();
      sendHudConfigPatch({
        quota: {
          dailyBudget: Object.assign({}, curQ.dailyBudget, { weights: HUD_DEFAULT_DAILY_WEIGHTS.slice() })
        }
      });
      return true;
    }

    return false;
  }

  let _quotaWeightDebounce = null;
  function handleHudConfigControlInput(e) {
    const input = e && e.target && e.target.closest ? e.target.closest('[data-ag-quota-day]') : null;
    if (!input) return;
    const dayIdx = Number(input.getAttribute('data-ag-quota-day'));
    if (!Number.isInteger(dayIdx) || dayIdx < 0 || dayIdx > 6) return;
    const card = input.closest('#ag-hud-plugin-card');
    const curQ = getHudQuotaConfig();
    const nextWeights = curQ.dailyBudget.weights.slice();
    const rawNum = Number(input.value);
    nextWeights[dayIdx] = Number.isFinite(rawNum) ? Math.round(Math.min(100, Math.max(0, rawNum)) * 10) / 10 : 0;

    if (card) {
      const sumEl = card.querySelector('[data-ag-quota-weights-summary]');
      if (sumEl) sumEl.textContent = formatDailyWeightSummary(nextWeights);
    }

    if (_quotaWeightDebounce) clearTimeout(_quotaWeightDebounce);
    const delay = e.type === 'change' ? 0 : 260;
    _quotaWeightDebounce = setTimeout(() => {
      _quotaWeightDebounce = null;
      const latestQ = getHudQuotaConfig();
      sendHudConfigPatch({
        quota: {
          dailyBudget: Object.assign({}, latestQ.dailyBudget, { mode: 'custom', weights: nextWeights })
        }
      });
    }, delay);
  }

  window.__ag_handle_hud_cfg_click = handleHudConfigControlClick;

  const HUD_RELEASES_URL = 'https://github.com/Floratina/Antigravity-HUD/releases';

  const AG_ICO_MINUS =
    '<svg class="ag-hud-stepper-ico" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 6H9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  const AG_ICO_PLUS =
    '<svg class="ag-hud-stepper-ico" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M6 2.5V9.5M2.5 6H9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  const AG_ICO_EXT_LINK =
    '<svg class="ag-hud-ext-ico" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3.5 8.5L8.5 3.5M4.5 3.5H8.5V7.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function buildFontStepperHtml(field, label, currentVal) {
    const b = HUD_TYPO_BOUNDS[field];
    const atMin = currentVal <= b.min;
    const atMax = currentVal >= b.max;
    return (
      '<span class="ag-hud-stepper" role="group" aria-label="' +
      escapeStatusHtml(label) +
      '">' +
      '<button type="button" class="ag-hud-stepper-btn" data-ag-typo-step="' +
      field +
      '" data-ag-typo-delta="-0.5" aria-label="' +
      escapeStatusHtml(hudT('settings.stepper_dec', [label])) +
      '"' +
      (atMin ? ' disabled' : '') +
      '>' +
      AG_ICO_MINUS +
      '</button>' +
      '<span class="ag-hud-stepper-val" data-ag-typo-val="' +
      field +
      '">' +
      escapeStatusHtml(formatFontPxLabel(currentVal)) +
      '</span>' +
      '<button type="button" class="ag-hud-stepper-btn" data-ag-typo-step="' +
      field +
      '" data-ag-typo-delta="0.5" aria-label="' +
      escapeStatusHtml(hudT('settings.stepper_inc', [label])) +
      '"' +
      (atMax ? ' disabled' : '') +
      '>' +
      AG_ICO_PLUS +
      '</button>' +
      '</span>'
    );
  }

  function buildDailyWeightsGridHtml(weights) {
    const weekdays = getHudWeekdayLabels();
    const arr = Array.isArray(weights) && weights.length === 7 ? weights : HUD_DEFAULT_DAILY_WEIGHTS;
    let cells = '';
    for (let i = 0; i < 7; i++) {
      const val = arr[i];
      cells +=
        '<label class="ag-hud-day-cell">' +
        '<span class="ag-hud-day-lbl">' +
        escapeStatusHtml(weekdays[i]) +
        '</span>' +
        '<input type="number" class="ag-hud-day-input" min="0" max="100" step="1" value="' +
        escapeStatusHtml(String(val)) +
        '" data-ag-quota-day="' +
        i +
        '" aria-label="' +
        escapeStatusHtml(hudT('settings.weight_aria', [weekdays[i]])) +
        '" />' +
        '</label>';
    }
    return (
      '<div class="ag-hud-day-grid">' +
      cells +
      '</div>' +
      '<div class="ag-hud-day-foot">' +
      '<span class="ag-hud-day-summary" data-ag-quota-weights-summary="1">' +
      escapeStatusHtml(formatDailyWeightSummary(arr)) +
      '</span>' +
      '<button type="button" class="ag-hud-link-btn" data-ag-quota-reset-weights="1">' +
      escapeStatusHtml(hudT('settings.weight_reset')) +
      '</button>' +
      '</div>'
    );
  }

  function buildHudPluginCardInnerHtml() {
    const cfg = window.__ag_hud_runtime_cfg || {};
    const mods = cfg.modules || MODULES;
    const activeLangPref = getHudLanguagePreference();
    const activeAppLang = getActiveAppLanguage();
    const typo = getHudTypographyConfig();
    const quota = getHudQuotaConfig();
    const db = quota.dailyBudget;
    const cacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const telemetryPos = cfg.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    const metricsOn = mods.metrics !== false;
    const quotaOn = mods.quota !== false;
    const sshOn = Boolean(mods.sshRemote);
    const fixesOn = mods.deadlockHealer !== false && mods.zoomShortcuts !== false;
    const customOn = mods.customCss !== false || mods.customJs !== false;
    const isRust = cfg.backend === 'rust-sidecar';
    const verShort = String(cfg.version || PATCH_VERSION).replace(/^([0-9.]+).*$/, '$1');
    const engineLabel = hudT(isRust ? 'settings.engine_rust' : 'settings.engine_daemon', [verShort]);
    const sshSub =
      cfg.sshHostsCount > 0
        ? hudT('settings.ssh_configured', [cfg.sshHostsCount])
        : hudT('settings.ssh_empty');

    const statusIcoOk =
      '<svg class="ag-hud-status-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="10"/>' +
      '<path d="m9 12 2 2 4-4"/>' +
      '</svg>';

    const replyName = hudT('settings.typo_reply_name');
    const uiName = hudT('settings.typo_ui_name');

    return (
      '<div class="ag-hud-card-hdr">' +
      '<span class="ag-hud-card-title">' +
      escapeStatusHtml(hudT('settings.title')) +
      '</span>' +
      '<span class="ag-hud-card-status" data-tone="ok">' +
      statusIcoOk +
      '<span>' +
      escapeStatusHtml(engineLabel) +
      '</span></span>' +
      '</div>' +
      '<div class="ag-hud-card-rows">' +
      '<div class="ag-hud-row ag-hud-row-lang">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.lang_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.lang_desc')) +
      '</div>' +
      '</div>' +
      '<span class="ag-hud-seg ag-hud-seg-lang" role="group" aria-label="' +
      escapeStatusHtml(hudT('settings.lang_name')) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeLangPref === 'auto' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="auto">' +
      escapeStatusHtml(hudT('lang.opt_auto')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeLangPref === 'zh-CN' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="zh-CN">' +
      escapeStatusHtml(hudT('lang.opt_zh_cn')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeLangPref === 'zh-HK' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="zh-HK">' +
      escapeStatusHtml(hudT('lang.opt_zh_hk')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeLangPref === 'ja' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="ja">' +
      escapeStatusHtml(hudT('lang.opt_ja')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeLangPref === 'en' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="en">' +
      escapeStatusHtml(hudT('lang.opt_en')) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-row ag-hud-row-lang">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.app_lang_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.app_lang_desc')) +
      '</div>' +
      '</div>' +
      '<span class="ag-hud-seg ag-hud-seg-lang" role="group" aria-label="' +
      escapeStatusHtml(hudT('settings.app_lang_name')) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeAppLang === 'off' ? ' is-active' : '') +
      '" data-ag-cfg-key="appLanguage" data-ag-cfg-val="off">' +
      escapeStatusHtml(hudT('lang.opt_off')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeAppLang === 'zh-CN' ? ' is-active' : '') +
      '" data-ag-cfg-key="appLanguage" data-ag-cfg-val="zh-CN">' +
      escapeStatusHtml(hudT('lang.opt_zh_cn')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeAppLang === 'zh-HK' ? ' is-active' : '') +
      '" data-ag-cfg-key="appLanguage" data-ag-cfg-val="zh-HK">' +
      escapeStatusHtml(hudT('lang.opt_zh_hk')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (activeAppLang === 'ja' ? ' is-active' : '') +
      '" data-ag-cfg-key="appLanguage" data-ag-cfg-val="ja">' +
      escapeStatusHtml(hudT('lang.opt_ja')) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.metrics_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.metrics_desc')) +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (metricsOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="metrics"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-row-group">' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.quota_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.quota_desc')) +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (quotaOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="quota"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-sub-drawer" data-ag-quota-drawer="1" data-open="' +
      (quotaOn ? '1' : '0') +
      '" aria-hidden="' +
      (quotaOn ? 'false' : 'true') +
      '">' +
      '<div class="ag-hud-sub-drawer-inner">' +
      '<div class="ag-hud-sub-list">' +
      '<div class="ag-hud-sub-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.reset_time_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.reset_time_desc')) +
      '</div>' +
      '</div>' +
      '<span class="ag-hud-seg" role="group" aria-label="' +
      escapeStatusHtml(hudT('settings.reset_time_name')) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (quota.resetTimeFormat !== 'timestamp' ? ' is-active' : '') +
      '" data-ag-quota-reset-fmt="countdown">' +
      escapeStatusHtml(hudT('settings.reset_time_countdown')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (quota.resetTimeFormat === 'timestamp' ? ' is-active' : '') +
      '" data-ag-quota-reset-fmt="timestamp">' +
      escapeStatusHtml(hudT('settings.reset_time_timestamp')) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-sub-block">' +
      '<div class="ag-hud-sub-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.budget_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.budget_desc')) +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (db.enabled ? 'true' : 'false') +
      '" data-ag-quota-budget-toggle="1"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-sub-drawer" data-ag-quota-budget-drawer="1" data-open="' +
      (db.enabled ? '1' : '0') +
      '" aria-hidden="' +
      (db.enabled ? 'false' : 'true') +
      '">' +
      '<div class="ag-hud-sub-drawer-inner">' +
      '<div class="ag-hud-quota-budget-panel">' +
      '<div class="ag-hud-quota-budget-mode-row">' +
      '<span class="ag-hud-quota-budget-lbl">' +
      escapeStatusHtml(hudT('settings.budget_mode_lbl')) +
      '</span>' +
      '<span class="ag-hud-seg" role="group" aria-label="' +
      escapeStatusHtml(hudT('settings.budget_mode_aria')) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (db.mode !== 'custom' ? ' is-active' : '') +
      '" data-ag-quota-mode="even">' +
      escapeStatusHtml(hudT('settings.budget_even')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (db.mode === 'custom' ? ' is-active' : '') +
      '" data-ag-quota-mode="custom">' +
      escapeStatusHtml(hudT('settings.budget_custom')) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-sub-drawer" data-ag-quota-custom-drawer="1" data-open="' +
      (db.mode === 'custom' ? '1' : '0') +
      '" aria-hidden="' +
      (db.mode === 'custom' ? 'false' : 'true') +
      '">' +
      '<div class="ag-hud-sub-drawer-inner">' +
      buildDailyWeightsGridHtml(db.weights) +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.pos_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.pos_desc')) +
      '</div>' +
      '</div>' +
      '<span class="ag-hud-seg" role="group" aria-label="' +
      escapeStatusHtml(hudT('settings.pos_name')) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (telemetryPos === 'bottom' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryPosition" data-ag-cfg-val="bottom">' +
      escapeStatusHtml(hudT('settings.pos_bottom')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (telemetryPos === 'top-right' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryPosition" data-ag-cfg-val="top-right">' +
      escapeStatusHtml(hudT('settings.pos_top_right')) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.cache_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.cache_desc')) +
      '</div>' +
      '</div>' +
      '<span class="ag-hud-seg" role="group" aria-label="' +
      escapeStatusHtml(hudT('settings.cache_name')) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (cacheMode === 'session' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="session">' +
      escapeStatusHtml(hudT('settings.cache_session')) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (cacheMode === 'step' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="step">' +
      escapeStatusHtml(hudT('settings.cache_step')) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-row-group">' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.typo_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.typo_desc')) +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (typo.enabled ? 'true' : 'false') +
      '" data-ag-typo-toggle="1"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-sub-drawer" data-ag-typo-drawer="1" data-open="' +
      (typo.enabled ? '1' : '0') +
      '" aria-hidden="' +
      (typo.enabled ? 'false' : 'true') +
      '">' +
      '<div class="ag-hud-sub-drawer-inner">' +
      '<div class="ag-hud-sub-list">' +
      '<div class="ag-hud-sub-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(replyName) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.typo_reply_desc')) +
      '</div>' +
      '</div>' +
      buildFontStepperHtml('replyFontSize', replyName, typo.replyFontSize) +
      '</div>' +
      '<div class="ag-hud-sub-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(uiName) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.typo_ui_desc')) +
      '</div>' +
      '</div>' +
      buildFontStepperHtml('uiFontSize', uiName, typo.uiFontSize) +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.ssh_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(sshSub) +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (sshOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="sshRemote"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.fixes_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.fixes_desc')) +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (fixesOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="deadlockHealer,zoomShortcuts"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.custom_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.custom_desc')) +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (customOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="customCss,customJs"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">' +
      escapeStatusHtml(hudT('settings.updates_name')) +
      '</div>' +
      '<div class="ag-hud-row-desc">' +
      escapeStatusHtml(hudT('settings.updates_desc', [verShort])) +
      '</div>' +
      '</div>' +
      '<a class="ag-hud-ext-link" href="' +
      HUD_RELEASES_URL +
      '" target="_blank" rel="noopener noreferrer"><span>' +
      escapeStatusHtml(hudT('settings.updates_link')) +
      '</span>' +
      AG_ICO_EXT_LINK +
      '</a>' +
      '</div>' +
      '</div>'
    );
  }

  function syncAllHudConfigControls(specificRoot) {
    const cfg = window.__ag_hud_runtime_cfg || {};
    const mods = cfg.modules || MODULES;
    const activeLangPref = getHudLanguagePreference();
    const activeAppLang = getActiveAppLanguage();
    const typo = getHudTypographyConfig();
    const quota = getHudQuotaConfig();
    const quotaOn = mods.quota !== false;
    const db = quota.dailyBudget;
    const roots = specificRoot
      ? [specificRoot]
      : [document.getElementById('ag-hud-plugin-card'), document.getElementById('ag-live-metrics-tooltip')];
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r];
      if (!root) continue;
      const segBtns = root.querySelectorAll('[data-ag-cfg-key][data-ag-cfg-val]');
      for (let i = 0; i < segBtns.length; i++) {
        const btn = segBtns[i];
        const key = btn.getAttribute('data-ag-cfg-key');
        const val = btn.getAttribute('data-ag-cfg-val');
        const cur =
          key === 'language'
            ? activeLangPref
            : key === 'appLanguage'
            ? activeAppLang
            : key
            ? cfg[key]
            : '';
        btn.classList.toggle('is-active', cur === val);
      }
      const modBtns = root.querySelectorAll('[data-ag-cfg-mod]');
      for (let i = 0; i < modBtns.length; i++) {
        const btn = modBtns[i];
        const keys = (btn.getAttribute('data-ag-cfg-mod') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const on = keys.length > 0 && keys.every((k) => Boolean(mods[k]));
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      }
      const typoToggles = root.querySelectorAll('[data-ag-typo-toggle]');
      for (let i = 0; i < typoToggles.length; i++) {
        typoToggles[i].setAttribute('aria-checked', typo.enabled ? 'true' : 'false');
      }
      const typoDrawers = root.querySelectorAll('[data-ag-typo-drawer]');
      for (let i = 0; i < typoDrawers.length; i++) {
        typoDrawers[i].setAttribute('data-open', typo.enabled ? '1' : '0');
        typoDrawers[i].setAttribute('aria-hidden', typo.enabled ? 'false' : 'true');
      }
      const typoVals = root.querySelectorAll('[data-ag-typo-val]');
      for (let i = 0; i < typoVals.length; i++) {
        const field = typoVals[i].getAttribute('data-ag-typo-val');
        if (field && Object.prototype.hasOwnProperty.call(HUD_TYPO_BOUNDS, field)) {
          typoVals[i].textContent = formatFontPxLabel(typo[field]);
        }
      }
      const typoSteps = root.querySelectorAll('[data-ag-typo-step][data-ag-typo-delta]');
      for (let i = 0; i < typoSteps.length; i++) {
        const btn = typoSteps[i];
        const field = btn.getAttribute('data-ag-typo-step');
        const delta = Number(btn.getAttribute('data-ag-typo-delta'));
        const b = field ? HUD_TYPO_BOUNDS[field] : null;
        if (b && Number.isFinite(delta)) {
          const cur = typo[field];
          btn.disabled = delta < 0 ? cur <= b.min : cur >= b.max;
        }
      }
      const quotaDrawers = root.querySelectorAll('[data-ag-quota-drawer]');
      for (let i = 0; i < quotaDrawers.length; i++) {
        quotaDrawers[i].setAttribute('data-open', quotaOn ? '1' : '0');
        quotaDrawers[i].setAttribute('aria-hidden', quotaOn ? 'false' : 'true');
      }
      const resetFmtBtns = root.querySelectorAll('[data-ag-quota-reset-fmt]');
      for (let i = 0; i < resetFmtBtns.length; i++) {
        const fv = resetFmtBtns[i].getAttribute('data-ag-quota-reset-fmt');
        resetFmtBtns[i].classList.toggle('is-active', fv === quota.resetTimeFormat);
      }
      const budgetToggles = root.querySelectorAll('[data-ag-quota-budget-toggle]');
      for (let i = 0; i < budgetToggles.length; i++) {
        budgetToggles[i].setAttribute('aria-checked', db.enabled ? 'true' : 'false');
      }
      const budgetDrawers = root.querySelectorAll('[data-ag-quota-budget-drawer]');
      for (let i = 0; i < budgetDrawers.length; i++) {
        budgetDrawers[i].setAttribute('data-open', db.enabled ? '1' : '0');
        budgetDrawers[i].setAttribute('aria-hidden', db.enabled ? 'false' : 'true');
      }
      const customDrawers = root.querySelectorAll('[data-ag-quota-custom-drawer]');
      for (let i = 0; i < customDrawers.length; i++) {
        customDrawers[i].setAttribute('data-open', db.mode === 'custom' ? '1' : '0');
        customDrawers[i].setAttribute('aria-hidden', db.mode === 'custom' ? 'false' : 'true');
      }
      const modeBtns = root.querySelectorAll('[data-ag-quota-mode]');
      for (let i = 0; i < modeBtns.length; i++) {
        const mv = modeBtns[i].getAttribute('data-ag-quota-mode');
        modeBtns[i].classList.toggle('is-active', mv === db.mode);
      }
      const dayInputs = root.querySelectorAll('[data-ag-quota-day]');
      for (let i = 0; i < dayInputs.length; i++) {
        const inp = dayInputs[i];
        const idx = Number(inp.getAttribute('data-ag-quota-day'));
        if (Number.isInteger(idx) && idx >= 0 && idx < 7 && document.activeElement !== inp) {
          const nextValStr = String(db.weights[idx]);
          if (inp.value !== nextValStr) inp.value = nextValStr;
        }
      }
      const sumEls = root.querySelectorAll('[data-ag-quota-weights-summary]');
      for (let i = 0; i < sumEls.length; i++) {
        sumEls[i].textContent = formatDailyWeightSummary(db.weights);
      }
    }
  }

  window.__ag_sync_hud_controls = syncAllHudConfigControls;

  function isHudNodeVisible(node) {
    if (!node || !node.isConnected) return false;
    if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false;
    const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  }

  function isCustomizationsOverviewVisible(scopeRoot) {
    const root = scopeRoot && scopeRoot.querySelectorAll ? scopeRoot : document.body;
    if (!root) return false;

    const inputs = root.querySelectorAll('input');
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i];
      if (!isHudNodeVisible(inp)) continue;
      const combined =
        String(inp.getAttribute('placeholder') || '') +
        ' ' +
        String(inp.getAttribute('data-ag-orig-placeholder') || '') +
        ' ' +
        String(inp.getAttribute('aria-label') || '');
      if (/search\s+(customizations|plugins)|搜索(自定义项|插件)|搜尋(自訂項目|插件)|(カスタマイズ|プラグイン)を検索/i.test(combined)) {
        return true;
      }
    }

    let hasMarketplaceTab = false;
    let hasInstalledTab = false;
    const controls = root.querySelectorAll('button, [role="tab"], [role="radio"]');
    for (let i = 0; i < controls.length; i++) {
      const ctrl = controls[i];
      if (!isHudNodeVisible(ctrl)) continue;
      if (ctrl.closest('#ag-hud-plugin-card')) continue;
      const txt = String(ctrl.textContent || '').trim();
      if (/^(Marketplace|插件市场|外掛程式市集|插件市集|マーケットプレイス)$/i.test(txt)) hasMarketplaceTab = true;
      else if (/^(Installed|已安装|已安裝|インストール済|インストール済み)$/i.test(txt)) hasInstalledTab = true;
      if (hasMarketplaceTab && hasInstalledTab) return true;
    }

    return false;
  }

  function hasPluginDetailControl(container) {
    if (!container || !container.querySelector) return false;
    if (
      container.querySelector(
        '[role="switch"], button[aria-label*="Delete"], button[aria-label*="删除"], button[aria-label*="刪除"], button[aria-label*="削除"], button[aria-label*="Uninstall"], button[aria-label*="卸载"], button[aria-label*="解除安裝"], button[aria-label*="アンインストール"], [data-testid*="sidecar"], [data-testid*="plugin-detail"], [data-testid*="plugin-toggle"], [data-testid*="plugin-enable"]'
      )
    ) {
      return true;
    }
    const btns = container.querySelectorAll('button');
    for (let i = 0; i < btns.length; i++) {
      const t = String(btns[i].textContent || '').trim();
      if (/^(Disable|Enable|Uninstall|Delete plugin|Start Plugin|禁用|启用|卸载|卸载插件|启动插件|停用|啟用|解除安裝|刪除插件|啟動插件|無効化|有効化|アンインストール|プラグインを削除|プラグインを起動)$/i.test(t)) {
        return true;
      }
    }
    return false;
  }

  function findAgyHudPluginDetailAnchor() {
    if (!document.body || IS_SWARM_PLUGIN_FRAME) return null;
    const candidates = document.body.querySelectorAll('h1, h2, h3, [role="heading"], div, span');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || el.children.length > 2) continue;
      if (
        el.closest(
          '#ag-hud-plugin-card, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .monaco-editor, .xterm, pre, code, [data-markdown-root], [data-testid="conversation-view"], [data-testid="conversation-row-sidebar"], [data-testid="side-question-tab-content"], a, button, [role="button"]'
        )
      ) {
        continue;
      }
      const txt = String(el.textContent || '').trim();
      if (txt !== 'Antigravity HUD' && txt !== 'agy-hud') continue;
      if (!isHudNodeVisible(el)) continue;

      const viewRoot = el.closest('[role="dialog"]') || document.body;
      if (isCustomizationsOverviewVisible(viewRoot)) continue;

      // Walk up to find the plugin detail header/summary container that has the plugin switch or delete button,
      // while avoiding plugin list cards (which link to multiple plugins in a grid/list).
      let cur = el.parentElement;
      for (let depth = 0; depth < 7 && cur && cur !== document.body; depth++, cur = cur.parentElement) {
        if (cur.querySelector('#ag-hud-plugin-card')) continue;
        if (!hasPluginDetailControl(cur)) continue;
        // Make sure this container is a single-plugin detail view rather than a multi-plugin list
        const switches = cur.querySelectorAll('[role="switch"]');
        const headings = cur.querySelectorAll('h1, h2, h3');
        if (switches.length <= 3 && headings.length <= 4) {
          // Prefer inserting after the description block inside the detail view
          let anchor = cur;
          if (cur.parentElement && cur.parentElement !== document.body && cur.offsetHeight < 140) {
            const descSib = cur.nextElementSibling;
            if (descSib && descSib.id !== 'ag-hud-plugin-card' && descSib.offsetHeight < 120) {
              anchor = descSib;
            }
          }
          return anchor;
        }
      }
    }
    return null;
  }

  function mountOrSyncHudPluginCard() {
    if (!ENABLED || IS_SWARM_PLUGIN_FRAME || !document.body) return;
    const anchor = findAgyHudPluginDetailAnchor();
    const existing = document.getElementById('ag-hud-plugin-card');
    if (!anchor) {
      if (existing) existing.remove();
      return;
    }
    if (existing && existing.isConnected && anchor.parentElement === existing.parentElement) {
      syncAllHudConfigControls();
      return;
    }
    if (existing) existing.remove();

    const card = document.createElement('section');
    card.id = 'ag-hud-plugin-card';
    card.className = 'ag-hud-plugin-card';
    card.setAttribute('data-ag-i18n-ignore', '1');
    card.innerHTML = buildHudPluginCardInnerHtml();
    card.addEventListener('click', (e) => {
      handleHudConfigControlClick(e);
    });
    card.addEventListener('input', (e) => {
      handleHudConfigControlInput(e);
    });
    card.addEventListener('change', (e) => {
      handleHudConfigControlInput(e);
    });

    if (anchor.parentElement) {
      anchor.parentElement.insertBefore(card, anchor.nextSibling);
    }
  }

  let _hudCardRaf = 0;
  function scheduleHudPluginCardCheck() {
    if (_hudCardRaf) return;
    _hudCardRaf = requestAnimationFrame(() => {
      _hudCardRaf = 0;
      mountOrSyncHudPluginCard();
    });
  }

  function clickVisibleNavTarget(root, textRe, opts) {
    if (!root || !root.querySelectorAll) return false;
    const o = opts || {};
    const sel = o.selector || 'a, button, [role="tab"], [role="button"], [role="menuitem"], [role="link"]';
    const els = root.querySelectorAll(sel);
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!isHudNodeVisible(el)) continue;
      if (el.closest('#ag-hud-plugin-card, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip')) continue;
      if (o.excludeConversation && el.closest('[data-testid="conversation-view"], [data-testid="side-question-tab-content"], [data-markdown-root]')) {
        continue;
      }
      const txt = String(el.textContent || '').trim();
      const aria = String(el.getAttribute('aria-label') || '').trim();
      if (textRe.test(txt) || (aria && textRe.test(aria))) {
        if (o.skipIfSelected) {
          const selAttr = el.getAttribute('aria-selected') || el.getAttribute('data-state') || el.getAttribute('aria-current');
          if (selAttr === 'true' || selAttr === 'active' || selAttr === 'page') return true;
        }
        try {
          el.click();
          return true;
        } catch (e) {}
      }
    }
    return false;
  }

  function clickAgyHudPluginListItem(root) {
    if (!root || !root.querySelectorAll) return false;
    const nodes = root.querySelectorAll('a, button, [role="button"], #customization-card, [data-testid*="plugin"], [data-testid*="customization"]');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!isHudNodeVisible(el)) continue;
      if (el.closest('#ag-hud-plugin-card, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, [data-testid="conversation-view"], [data-markdown-root]')) {
        continue;
      }
      const txt = String(el.textContent || '').trim();
      if (!txt || txt.length > 260) continue;
      if (/\bAntigravity\s+HUD\b|\bagy-hud\b/i.test(txt)) {
        try {
          el.click();
          return true;
        } catch (e) {}
      }
    }
    return false;
  }

  window.__ag_open_hud_settings = function () {
    if (IS_SWARM_PLUGIN_FRAME || !document.body) return false;
    const existingCard = document.getElementById('ag-hud-plugin-card');
    if (existingCard && isHudNodeVisible(existingCard)) {
      try {
        existingCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (e) {}
      return true;
    }

    const inCustomizations = () =>
      Boolean(
        document.getElementById('customizations-installed') ||
          document.getElementById('customizations-marketplace') ||
          isCustomizationsOverviewVisible(document.body)
      );

    if (!inCustomizations()) {
      const hrefLink = document.querySelector('a[href*="customization"], a[href*="plugin"]');
      if (hrefLink && isHudNodeVisible(hrefLink)) {
        try { hrefLink.click(); } catch (e) {}
      } else {
        clickVisibleNavTarget(
          document.body,
          /^(Plugins|插件|外掛程式|プラグイン|Customizations|自定义|自訂|カスタマイズ)$/i,
          { excludeConversation: true }
        );
      }
    }

    if (window.__ag_open_settings_timer) {
      clearTimeout(window.__ag_open_settings_timer);
      window.__ag_open_settings_timer = null;
    }

    let attempts = 0;
    let clickedInstalled = false;
    let clickedPlugins = false;
    let clickedHudItem = false;

    const step = () => {
      window.__ag_open_settings_timer = null;
      attempts += 1;
      const cardNow = document.getElementById('ag-hud-plugin-card');
      if (cardNow && isHudNodeVisible(cardNow)) {
        try { cardNow.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
        return;
      }

      if (inCustomizations()) {
        if (!clickedInstalled && !document.getElementById('customizations-installed')) {
          clickedInstalled = clickVisibleNavTarget(document.body, /^(Installed|已安装|已安裝|インストール済|インストール済み)$/i, {
            excludeConversation: true,
            skipIfSelected: true
          });
        }
        if (!clickedPlugins) {
          clickedPlugins = clickVisibleNavTarget(document.body, /^(Plugins|插件|外掛程式|プラグイン)$/i, {
            excludeConversation: true,
            skipIfSelected: true
          });
        }
        if (!clickedHudItem) {
          const scope = document.getElementById('customizations-installed') || document.body;
          clickedHudItem = clickAgyHudPluginListItem(scope);
        }
      }

      if (attempts < 18) {
        window.__ag_open_settings_timer = setTimeout(step, 70);
      }
    };

    window.__ag_open_settings_timer = setTimeout(step, 80);
    return true;
  };

  if (!IS_SWARM_PLUGIN_FRAME) {
    if (typeof MutationObserver !== 'undefined') {
      const cardObs = new MutationObserver(() => {
        scheduleHudPluginCardCheck();
      });
      if (document.body) {
        try {
          cardObs.observe(document.body, { childList: true, subtree: true });
        } catch (e) {}
      } else {
        document.addEventListener(
          'DOMContentLoaded',
          () => {
            if (document.body && window.__ag_hud_plugin_card_observer === cardObs) {
              try {
                cardObs.observe(document.body, { childList: true, subtree: true });
              } catch (e) {}
            }
            scheduleHudPluginCardCheck();
          },
          { once: true }
        );
      }
      window.__ag_hud_plugin_card_observer = cardObs;
    }
    window.addEventListener('popstate', scheduleHudPluginCardCheck);
    scheduleHudPluginCardCheck();

    window.__ag_cleanup_fns.push(() => {
      if (_quotaWeightDebounce) {
        clearTimeout(_quotaWeightDebounce);
        _quotaWeightDebounce = null;
      }
      if (window.__ag_open_settings_timer) {
        clearTimeout(window.__ag_open_settings_timer);
        window.__ag_open_settings_timer = null;
      }
      if (_hudCardRaf) {
        cancelAnimationFrame(_hudCardRaf);
        _hudCardRaf = 0;
      }
      window.removeEventListener('popstate', scheduleHudPluginCardCheck);
      if (window.__ag_hud_plugin_card_observer) {
        try {
          window.__ag_hud_plugin_card_observer.disconnect();
        } catch (e) {}
        window.__ag_hud_plugin_card_observer = null;
      }
      const el = document.getElementById('ag-hud-plugin-card');
      if (el) el.remove();
    });
  }
