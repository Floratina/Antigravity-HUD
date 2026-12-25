/* ============================================================================
 * devtools/ui/stage-plugin-card.js — Native Plugin Detail Settings Card Lab
 * Renders real `#ag-hud-plugin-card` from `core/runtime/70-hud-settings-ui.js`
 * ============================================================================ */
(function () {
  var STORAGE_KEY = 'ag-studio-cfg-plugin-card-v1';

  function normalizeAppLang(raw) {
    if (raw === 'zh-CN' || raw === 'zh-HK' || raw === 'ja') return raw;
    return 'off';
  }

  function createDefaultCfg() {
    return {
      backend: 'rust-sidecar',
      version: '2.0.4',
      languagePreference: 'auto',
      appLanguage: 'off',
      telemetryCacheMode: 'session',
      telemetryPosition: 'bottom',
      sshHostsCount: 0,
      modules: {
        i18n: false,
        metrics: true,
        quota: true,
        sshRemote: false,
        deadlockHealer: true,
        zoomShortcuts: true,
        customCss: true,
        customJs: true
      },
      typography: {
        enabled: false,
        replyFontSize: 15,
        uiFontSize: 14
      },
      quota: {
        resetTimeFormat: 'countdown',
        dailyBudget: {
          enabled: false,
          mode: 'even',
          weights: [14, 14, 14, 14, 14, 15, 15]
        }
      }
    };
  }

  function loadSavedCfg() {
    var base = createDefaultCfg();
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return base;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return base;
      if (saved.backend === 'rust-sidecar' || saved.backend === 'node-daemon') base.backend = saved.backend;
      if (['auto', 'zh-CN', 'zh-HK', 'ja', 'en'].indexOf(saved.languagePreference) >= 0) {
        base.languagePreference = saved.languagePreference;
      }
      if (typeof saved.appLanguage === 'string') {
        base.appLanguage = normalizeAppLang(saved.appLanguage);
      }
      if (saved.telemetryCacheMode === 'step' || saved.telemetryCacheMode === 'session') {
        base.telemetryCacheMode = saved.telemetryCacheMode;
      }
      if (saved.telemetryPosition === 'top-right' || saved.telemetryPosition === 'bottom') {
        base.telemetryPosition = saved.telemetryPosition;
      }
      if (typeof saved.sshHostsCount === 'number' && Number.isFinite(saved.sshHostsCount)) {
        base.sshHostsCount = saved.sshHostsCount;
      }
      if (saved.modules && typeof saved.modules === 'object') {
        Object.assign(base.modules, saved.modules);
      }
      base.modules.i18n = base.appLanguage !== 'off';
      if (saved.typography && typeof saved.typography === 'object') {
        Object.assign(base.typography, saved.typography);
      }
      if (saved.quota && typeof saved.quota === 'object') {
        if (saved.quota.resetTimeFormat === 'timestamp' || saved.quota.resetTimeFormat === 'countdown') {
          base.quota.resetTimeFormat = saved.quota.resetTimeFormat;
        }
        if (saved.quota.dailyBudget && typeof saved.quota.dailyBudget === 'object') {
          Object.assign(base.quota.dailyBudget, saved.quota.dailyBudget);
        }
      }
    } catch (e) {}
    return base;
  }

  function saveCfg() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch (e) {}
  }

  var cfg = loadSavedCfg();

  var ready = false;

  function postState() {
    saveCfg();
    if (!ready) return;
    var frame = document.getElementById('frame-plugin-card');
    if (!frame || !frame.contentWindow) return;
    var curLang = window.StudioApp && window.StudioApp.getLanguage ? window.StudioApp.getLanguage() : 'zh-CN';
    var langPref = cfg.languagePreference === 'auto' ? 'auto' : curLang;
    cfg.modules.i18n = cfg.appLanguage !== 'off';
    frame.contentWindow.postMessage({
      type: 'studio-apply-state',
      state: Object.assign(
        {
          theme: window.StudioApp ? window.StudioApp.getTheme() : 'light',
          language: curLang,
          languagePreference: langPref,
          appLanguage: cfg.appLanguage
        },
        cfg
      )
    }, '*');
  }

  function formatLangDisplayName(lang) {
    if (lang === 'zh-HK') return '繁體（香港）';
    if (lang === 'ja') return '日本語';
    if (lang === 'en') return 'English';
    return '简体中文';
  }

  function formatAppLangDisplayName(lang) {
    if (lang === 'zh-CN') return '简体中文';
    if (lang === 'zh-HK') return '繁體（香港）';
    if (lang === 'ja') return '日本語';
    return '关闭（原生）';
  }

  function renderControls() {
    var root = document.getElementById('controls-plugin-card');
    if (!root) return;

    root.innerHTML =
      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>运行环境模拟</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">后台引擎标识</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.backend === 'rust-sidecar' ? ' is-active' : '') + '" data-pc-backend="rust-sidecar">Rust Sidecar</button>' +
            '<button type="button" class="seg-btn' + (cfg.backend === 'node-daemon' ? ' is-active' : '') + '" data-pc-backend="node-daemon">本地守护</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">已配置 SSH 主机数</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.sshHostsCount === 0 ? ' is-active' : '') + '" data-pc-ssh="0">0 台</button>' +
            '<button type="button" class="seg-btn' + (cfg.sshHostsCount === 3 ? ' is-active' : '') + '" data-pc-ssh="3">3 台</button>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>卡片当前配置态（双向联动）</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">仪表盘显示位置</span>' +
          '<span class="ctrl-row-val">' + (cfg.telemetryPosition === 'top-right' ? '窗口右上角' : '对话框底部') + '</span>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">缓存命中口径</span>' +
          '<span class="ctrl-row-val">' + (cfg.telemetryCacheMode === 'step' ? '单步调用' : '会话累计') + '</span>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">面板语言</span>' +
          '<span class="ctrl-row-val">' +
            (cfg.languagePreference === 'auto'
              ? '自动（' + formatLangDisplayName(window.StudioApp && window.StudioApp.getLanguage ? window.StudioApp.getLanguage() : 'zh-CN') + '）'
              : formatLangDisplayName(window.StudioApp && window.StudioApp.getLanguage ? window.StudioApp.getLanguage() : 'zh-CN')) +
          '</span>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">界面语言</span>' +
          '<span class="ctrl-row-val">' + formatAppLangDisplayName(cfg.appLanguage) + '</span>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">实时状态与 Token 仪表盘</span>' +
          '<span class="ctrl-row-val">' + (cfg.modules.metrics ? '开启' : '关闭') + '</span>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">自定义字号</span>' +
          '<span class="ctrl-row-val">' +
            (cfg.typography.enabled
              ? '回答 ' + cfg.typography.replyFontSize + 'px · 界面 ' + cfg.typography.uiFontSize + 'px'
              : '关闭（原生）') +
          '</span>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">模型额度监控</span>' +
          '<span class="ctrl-row-val">' +
            (cfg.modules.quota !== false
              ? (cfg.quota.resetTimeFormat === 'timestamp' ? '具体时间 · ' : '倒计时 · ') +
                (cfg.quota.dailyBudget.enabled
                  ? (cfg.quota.dailyBudget.mode === 'custom' ? '自定义参考线' : '均分参考线')
                  : '无参考线')
              : '关闭') +
          '</span>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">SSH 远程会话统计</span>' +
          '<span class="ctrl-row-val">' + (cfg.modules.sshRemote ? '开启' : '关闭') + '</span>' +
        '</div>' +
        '<p class="ctrl-note">可以直接在左侧卡片里点击任意开关或分段按钮，配置变更会通过模拟回调回传到此处，不会改动你真实的 user/config.json。</p>' +
      '</div>';

    root.querySelectorAll('[data-pc-backend]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.backend = btn.getAttribute('data-pc-backend');
        renderControls();
        postState();
      });
    });
    root.querySelectorAll('[data-pc-ssh]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.sshHostsCount = Number(btn.getAttribute('data-pc-ssh')) || 0;
        renderControls();
        postState();
      });
    });
  }

  window.StagePluginCard = {
    init: function () {
      renderControls();
      var btnReset = document.getElementById('btn-reset-plugin-card');
      if (btnReset) {
        btnReset.addEventListener('click', function () {
          cfg = createDefaultCfg();
          try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
          renderControls();
          postState();
          if (window.StudioApp) window.StudioApp.showToast('已将插件设置卡调试设置恢复默认', 'info', 2000);
        });
      }
      var btnRel = document.getElementById('btn-reload-plugin-card');
      if (btnRel) btnRel.addEventListener('click', function () { window.StagePluginCard.reloadFrame(); });
      try {
        var frame = document.getElementById('frame-plugin-card');
        if (frame && frame.contentWindow && typeof frame.contentWindow.__AG_STUDIO_APPLY_STATE__ === 'function') {
          ready = true;
          postState();
        }
      } catch (e) {}
    },
    onReady: function () { ready = true; postState(); },
    onThemeChange: function () { postState(); },
    onLanguageChange: function (lang) {
      cfg.languagePreference = lang;
      renderControls();
      postState();
    },
    onConfigPatch: function (patch) {
      if (!patch || typeof patch !== 'object') return;
      if (typeof patch.language === 'string') {
        cfg.languagePreference = patch.language === 'auto' ? 'auto' : patch.language;
      }
      if (typeof patch.appLanguage === 'string') {
        cfg.appLanguage = normalizeAppLang(patch.appLanguage);
        cfg.modules.i18n = cfg.appLanguage !== 'off';
      }
      if (patch.telemetryCacheMode) cfg.telemetryCacheMode = patch.telemetryCacheMode;
      if (patch.telemetryPosition) cfg.telemetryPosition = patch.telemetryPosition;
      if (patch.modules) {
        var nextMods = Object.assign({}, patch.modules);
        delete nextMods.i18n;
        Object.assign(cfg.modules, nextMods);
      }
      cfg.modules.i18n = cfg.appLanguage !== 'off';
      if (patch.typography) Object.assign(cfg.typography, patch.typography);
      if (patch.quota) {
        if (patch.quota.resetTimeFormat === 'timestamp' || patch.quota.resetTimeFormat === 'countdown') {
          cfg.quota.resetTimeFormat = patch.quota.resetTimeFormat;
        }
        if (patch.quota.dailyBudget) {
          Object.assign(cfg.quota.dailyBudget, patch.quota.dailyBudget);
        }
      }
      saveCfg();
      renderControls();
    },
    sync: function () { postState(); },
    hotCss: function () {
      var frame = document.getElementById('frame-plugin-card');
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'studio-hot-css' }, '*');
    },
    reloadFrame: function () {
      ready = false;
      var frame = document.getElementById('frame-plugin-card');
      if (frame) frame.src = '/live/plugin-card-stage.html?t=' + Date.now();
    },
    getCaptureSpec: function () {
      var theme = window.StudioApp ? window.StudioApp.getTheme() : 'light';
      var curLang = window.StudioApp && window.StudioApp.getLanguage ? window.StudioApp.getLanguage() : 'zh-CN';
      var snap = JSON.parse(JSON.stringify(cfg));
      snap.language = curLang;
      snap.languagePreference = cfg.languagePreference === 'auto' ? 'auto' : curLang;
      snap.appLanguage = cfg.appLanguage;
      try {
        var frame = document.getElementById('frame-plugin-card');
        var win = frame && frame.contentWindow;
        var liveCfg = win && win.__ag_hud_runtime_cfg;
        if (liveCfg && typeof liveCfg === 'object') {
          if (typeof liveCfg.languagePreference === 'string') snap.languagePreference = liveCfg.languagePreference;
          if (typeof liveCfg.appLanguage === 'string') snap.appLanguage = normalizeAppLang(liveCfg.appLanguage);
          if (liveCfg.telemetryCacheMode) snap.telemetryCacheMode = liveCfg.telemetryCacheMode;
          if (liveCfg.telemetryPosition) snap.telemetryPosition = liveCfg.telemetryPosition;
          if (liveCfg.modules) snap.modules = Object.assign(snap.modules, liveCfg.modules);
          if (liveCfg.typography) snap.typography = Object.assign(snap.typography, liveCfg.typography);
          if (liveCfg.quota) {
            if (liveCfg.quota.resetTimeFormat === 'timestamp' || liveCfg.quota.resetTimeFormat === 'countdown') {
              snap.quota.resetTimeFormat = liveCfg.quota.resetTimeFormat;
            }
            if (liveCfg.quota.dailyBudget) {
              snap.quota.dailyBudget = Object.assign(snap.quota.dailyBudget, liveCfg.quota.dailyBudget);
            }
          }
        }
        var doc = frame && frame.contentDocument;
        if (doc) {
          var dayInputs = doc.querySelectorAll('input[data-ag-quota-day]');
          if (dayInputs && dayInputs.length === 7) {
            var weights = [];
            for (var i = 0; i < 7; i++) {
              var n = Number(dayInputs[i].value);
              weights.push(Number.isFinite(n) && n >= 0 ? Math.round(n) : 14);
            }
            snap.quota.dailyBudget.weights = weights;
          }
        }
      } catch (e) {}
      return {
        stage: 'plugin-card',
        label: '插件详情设置卡',
        supportsCrop: true,
        boxWidth: 660,
        filename: 'agy-hud-settings-' + theme,
        state: Object.assign({ theme: theme }, snap)
      };
    }
  };
})();
