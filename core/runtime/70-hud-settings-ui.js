/**
 * Part 70: Native Plugin Page Embedded Card & Bidirectional Config Sync
 *
 * Mounts a quiet, native-styled status & sub-feature settings panel on Antigravity's
 * `agy-hud` plugin detail page (`customization://agy-hud`), and synchronizes changes
 * back to `user/config.json` via CDP `Runtime.addBinding` (`__agHudUpdateConfig`).
 */
  function sendHudConfigPatch(patch) {
    if (!patch || typeof patch !== 'object') return;
    const cfg = window.__ag_hud_runtime_cfg || (window.__ag_hud_runtime_cfg = {});
    const prevCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const prevMetrics = MODULES.metrics !== false;
    const prevI18n = MODULES.i18n !== false;

    if (typeof patch.telemetryCacheMode === 'string') {
      cfg.telemetryCacheMode = patch.telemetryCacheMode === 'step' ? 'step' : 'session';
    }
    if (patch.modules && typeof patch.modules === 'object') {
      cfg.modules = Object.assign({}, cfg.modules || MODULES, patch.modules);
      Object.assign(MODULES, patch.modules);
    }

    const nextCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const nextMetrics = MODULES.metrics !== false;
    const nextI18n = MODULES.i18n !== false;

    syncAllHudConfigControls();

    if (nextI18n !== prevI18n && typeof window.__ag_set_i18n_enabled === 'function') {
      try {
        if (!nextI18n) {
          window.__ag_set_i18n_enabled(false);
        } else if (typeof window.__ag_i18n_has_dict === 'function' && window.__ag_i18n_has_dict()) {
          window.__ag_set_i18n_enabled(true);
        }
      } catch (e) {}
    }

    if (
      (nextCacheMode !== prevCacheMode || nextMetrics !== prevMetrics) &&
      typeof window.__ag_rerender_cached_telemetry === 'function'
    ) {
      try {
        window.__ag_rerender_cached_telemetry();
      } catch (e) {}
    }

    if (typeof window.__agHudUpdateConfig === 'function') {
      try {
        window.__agHudUpdateConfig(JSON.stringify(patch));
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

    const cfg = window.__ag_hud_runtime_cfg || (window.__ag_hud_runtime_cfg = {});
    const prevCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const prevMetrics = MODULES.metrics !== false;
    const prevI18n = MODULES.i18n !== false;
    const hadI18nDict = typeof window.__ag_i18n_has_dict === 'function' && window.__ag_i18n_has_dict();

    if (typeof cfgUpdate.telemetryCacheMode === 'string') {
      cfg.telemetryCacheMode = cfgUpdate.telemetryCacheMode === 'step' ? 'step' : 'session';
    }
    if (cfgUpdate.modules && typeof cfgUpdate.modules === 'object') {
      Object.assign(MODULES, cfgUpdate.modules);
      cfg.modules = Object.assign({}, MODULES);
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

    const nextCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const nextMetrics = MODULES.metrics !== false;
    const nextI18n = MODULES.i18n !== false;

    syncAllHudConfigControls();

    if (typeof window.__ag_set_i18n_enabled === 'function') {
      const incomingDict =
        cfgUpdate.i18nDict && typeof cfgUpdate.i18nDict === 'object' && Object.keys(cfgUpdate.i18nDict).length > 0
          ? cfgUpdate.i18nDict
          : null;
      const incomingSkip = Array.isArray(cfgUpdate.i18nSkip) ? cfgUpdate.i18nSkip : null;
      if (nextI18n !== prevI18n) {
        try {
          window.__ag_set_i18n_enabled(nextI18n, incomingDict, incomingSkip);
        } catch (e) {}
      } else if (nextI18n && (incomingDict || incomingSkip) && (!hadI18nDict || !window.__ag_i18n_observer)) {
        try {
          window.__ag_set_i18n_enabled(true, incomingDict, incomingSkip);
        } catch (e) {}
      }
    }

    if (
      (nextCacheMode !== prevCacheMode || nextMetrics !== prevMetrics) &&
      typeof window.__ag_rerender_cached_telemetry === 'function'
    ) {
      try {
        window.__ag_rerender_cached_telemetry();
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

    return false;
  }

  window.__ag_handle_hud_cfg_click = handleHudConfigControlClick;

  function buildHudPluginCardInnerHtml() {
    const cfg = window.__ag_hud_runtime_cfg || {};
    const mods = cfg.modules || MODULES;
    const cacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const i18nOn = mods.i18n !== false;
    const metricsOn = mods.metrics !== false;
    const sshOn = Boolean(mods.sshRemote);
    const fixesOn = mods.deadlockHealer !== false && mods.zoomShortcuts !== false;
    const customOn = mods.customCss !== false || mods.customJs !== false;
    const isRust = cfg.backend === 'rust-sidecar';
    const verShort = String(cfg.version || PATCH_VERSION).replace(/^([0-9.]+).*$/, '$1');
    const engineLabel = isRust ? 'Rust Sidecar 已连接 · v' + verShort : '本地守护已连接 · v' + verShort;
    const sshSub =
      cfg.sshHostsCount > 0
        ? '已配置 ' + cfg.sshHostsCount + ' 台远程主机（只读脱敏）'
        : '在 user/config.json 的 sshHosts 中配置主机后生效';

    return (
      '<div class="ag-hud-card-hdr">' +
      '<span class="ag-hud-card-title">运行状态与功能配置</span>' +
      '<span class="ag-hud-card-status"><span class="ag-hud-status-dot"></span>' +
      escapeStatusHtml(engineLabel) +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-card-rows">' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">中文界面本地化</div>' +
      '<div class="ag-hud-row-desc">原地替换界面文本节点，支持 user/i18n.override.json 自定义覆盖</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (i18nOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="i18n"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">实时状态与 Token 仪表盘</div>' +
      '<div class="ag-hud-row-desc">输入框底栏状态摘要、两级用量浮窗与每轮回复尾部统计</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (metricsOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="metrics"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">缓存命中率口径</div>' +
      '<div class="ag-hud-row-desc">切换底栏展示整场会话累计命中率或最近单步命中率</div>' +
      '</div>' +
      '<span class="ag-hud-seg" role="group" aria-label="缓存命中率口径">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (cacheMode === 'session' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="session">会话累计</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (cacheMode === 'step' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="step">单步调用</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">SSH 远程会话统计</div>' +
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
      '<div class="ag-hud-row-name">快捷键缩放与设置修复</div>' +
      '<div class="ag-hud-row-desc">启用 Ctrl/Cmd + -/=/0 界面缩放与设置弹窗路由死锁自动恢复</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (fixesOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="deadlockHealer,zoomShortcuts"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-hud-row">' +
      '<div class="ag-hud-row-text">' +
      '<div class="ag-hud-row-name">自定义样式与脚本</div>' +
      '<div class="ag-hud-row-desc">自动热重载插件目录下 user/custom.css 与 user/custom.js（约 1 秒生效）</div>' +
      '</div>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="' +
      (customOn ? 'true' : 'false') +
      '" data-ag-cfg-mod="customCss,customJs"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '</div>'
    );
  }

  function syncAllHudConfigControls(specificRoot) {
    const cfg = window.__ag_hud_runtime_cfg || {};
    const mods = cfg.modules || MODULES;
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
        const cur = key ? cfg[key] : '';
        btn.classList.toggle('is-active', cur === val);
      }
      const modBtns = root.querySelectorAll('[data-ag-cfg-mod]');
      for (let i = 0; i < modBtns.length; i++) {
        const btn = modBtns[i];
        const keys = (btn.getAttribute('data-ag-cfg-mod') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const on = keys.length > 0 && keys.every((k) => Boolean(mods[k]));
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      }
    }
  }

  window.__ag_sync_hud_controls = syncAllHudConfigControls;

  function findAgyHudPluginDetailAnchor() {
    if (!document.body || IS_SWARM_PLUGIN_FRAME) return null;
    const candidates = document.body.querySelectorAll('h1, h2, h3, [role="heading"], div, span');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || el.children.length > 2) continue;
      if (
        el.closest(
          '#ag-hud-plugin-card, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .monaco-editor, .xterm, pre, code, [data-markdown-root], [data-testid="conversation-view"], [data-testid="conversation-row-sidebar"], [data-testid="side-question-tab-content"]'
        )
      ) {
        continue;
      }
      const txt = String(el.textContent || '').trim();
      if (txt !== 'Antigravity HUD' && txt !== 'agy-hud') continue;

      // Walk up to find the plugin detail header/summary container that has the plugin switch or delete button,
      // while avoiding plugin list cards (which link to multiple plugins in a grid/list).
      let cur = el.parentElement;
      for (let depth = 0; depth < 7 && cur && cur !== document.body; depth++, cur = cur.parentElement) {
        const hasSwitchOrDelete = Boolean(
          cur.querySelector(
            '[role="switch"], button[aria-label*="Delete"], button[aria-label*="删除"], [data-testid*="plugin"], [data-testid*="sidecar"]'
          )
        );
        if (!hasSwitchOrDelete) continue;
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
