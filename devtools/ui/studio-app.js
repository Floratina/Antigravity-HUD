/* ============================================================================
 * devtools/ui/studio-app.js — Top-Level Tab Router, Theme Sync & SSE Hot-Reload
 * ============================================================================ */
(function () {
  function normalizeStudioLang(raw) {
    if (raw === 'zh-HK' || raw === 'ja' || raw === 'en') return raw;
    return 'zh-CN';
  }

  var state = {
    tab: localStorage.getItem('ag-studio-tab') || 'composer',
    theme: localStorage.getItem('ag-studio-theme') || 'light',
    lang: normalizeStudioLang(localStorage.getItem('ag-studio-lang') || 'zh-CN')
  };

  var toastTimer = 0;
  function showToast(text, tone, ms) {
    var el = document.getElementById('studio-toast');
    if (!el) return;
    if (toastTimer) clearTimeout(toastTimer);
    el.textContent = text;
    el.setAttribute('data-tone', tone || 'info');
    el.setAttribute('data-show', '1');
    toastTimer = setTimeout(function () {
      el.setAttribute('data-show', '0');
    }, ms || 2800);
  }

  function getAntigravityThemeCssVars(mode) {
    if (mode === 'dark') {
      return {
        '--background': '#0b121c',
        '--foreground': '#eaf2f2',
        '--secondary-foreground': '#b8c4ce',
        '--muted-foreground': '#8593a1',
        '--border': 'rgba(255, 255, 255, 0.10)',
        '--primary': '#4d8df6',
        '--primary-foreground': '#ffffff',
        '--error': '#f87171'
      };
    }
    return {
      '--background': '#ffffff',
      '--foreground': '#14171a',
      '--secondary-foreground': '#454c54',
      '--muted-foreground': '#6b7280',
      '--border': 'rgba(15, 23, 42, 0.10)',
      '--primary': '#2b7fff',
      '--primary-foreground': '#ffffff',
      '--error': '#c83333'
    };
  }

  window.StudioApp = {
    getTheme: function () { return state.theme; },
    getLanguage: function () { return state.lang; },
    setLanguage: setLanguage,
    getThemeCssVars: getAntigravityThemeCssVars,
    showToast: showToast,
    setTab: setTab
  };

  function setLanguage(nextLang) {
    state.lang = normalizeStudioLang(nextLang);
    localStorage.setItem('ag-studio-lang', state.lang);
    document.querySelectorAll('[data-lang-btn]').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-lang-btn') === state.lang);
    });
    if (window.StageComposer && window.StageComposer.onLanguageChange) window.StageComposer.onLanguageChange(state.lang);
    if (window.StageTurn && window.StageTurn.onLanguageChange) window.StageTurn.onLanguageChange(state.lang);
    if (window.StageAuxPane && window.StageAuxPane.onLanguageChange) window.StageAuxPane.onLanguageChange(state.lang);
    if (window.StagePluginCard && window.StagePluginCard.onLanguageChange) window.StagePluginCard.onLanguageChange(state.lang);
  }

  function setTheme(mode) {
    state.theme = mode === 'dark' ? 'dark' : 'light';
    localStorage.setItem('ag-studio-theme', state.theme);
    document.documentElement.setAttribute('data-theme', state.theme);
    document.querySelectorAll('[data-theme-btn]').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-theme-btn') === state.theme);
    });
    if (window.StageComposer) window.StageComposer.onThemeChange(state.theme);
    if (window.StageTurn) window.StageTurn.onThemeChange(state.theme);
    if (window.StageAuxPane) window.StageAuxPane.onThemeChange(state.theme);
    if (window.StagePluginCard) window.StagePluginCard.onThemeChange(state.theme);
  }

  function setTab(tabName) {
    var valid = ['composer', 'turn', 'aux', 'plugin-card', 'i18n', 'hud-i18n'];
    if (valid.indexOf(tabName) < 0) tabName = 'composer';
    state.tab = tabName;
    localStorage.setItem('ag-studio-tab', tabName);
    document.querySelectorAll('.tab-btn[data-tab]').forEach(function (btn) {
      var active = btn.getAttribute('data-tab') === tabName;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-panel[data-panel]').forEach(function (p) {
      p.classList.toggle('is-active', p.getAttribute('data-panel') === tabName);
    });
    if (tabName === 'composer' && window.StageComposer) window.StageComposer.sync();
    if (tabName === 'turn' && window.StageTurn) window.StageTurn.sync();
    if (tabName === 'aux' && window.StageAuxPane) window.StageAuxPane.sync();
    if (tabName === 'plugin-card' && window.StagePluginCard) window.StagePluginCard.sync();
    if (tabName === 'i18n' && window.StageI18n) window.StageI18n.ensureLoaded();
    if (tabName === 'hud-i18n' && window.StageHudI18n) window.StageHudI18n.ensureLoaded();
    updateCaptureAvailability();
  }

  // ==========================================================================
  // HD PNG Screenshot Capture Controller (adjustable padding, 2x/3x Retina)
  // ==========================================================================
  var capCfg = {
    padding: Number(localStorage.getItem('ag-studio-cap-pad') || 36),
    scale: Number(localStorage.getItem('ag-studio-cap-scale') || 2) === 3 ? 3 : 2,
    cropMode: localStorage.getItem('ag-studio-cap-crop') === 'full' ? 'full' : 'smart',
    bgMode: localStorage.getItem('ag-studio-cap-bg') === 'transparent' ? 'transparent' : 'native',
    busy: false
  };
  if (!Number.isFinite(capCfg.padding) || capCfg.padding < 0 || capCfg.padding > 120) capCfg.padding = 36;

  function getActiveCaptureSpec() {
    if (state.tab === 'composer' && window.StageComposer && window.StageComposer.getCaptureSpec) {
      return window.StageComposer.getCaptureSpec();
    }
    if (state.tab === 'turn' && window.StageTurn && window.StageTurn.getCaptureSpec) {
      return window.StageTurn.getCaptureSpec();
    }
    if (state.tab === 'plugin-card' && window.StagePluginCard && window.StagePluginCard.getCaptureSpec) {
      return window.StagePluginCard.getCaptureSpec();
    }
    if (state.tab === 'aux' && window.StageAuxPane && window.StageAuxPane.getCaptureSpec) {
      return window.StageAuxPane.getCaptureSpec();
    }
    return null;
  }

  function setCapturePopoverOpen(open) {
    var pop = document.getElementById('capture-popover');
    var btn = document.getElementById('btn-open-capture');
    if (!pop || !btn) return;
    var next = Boolean(open);
    pop.setAttribute('data-open', next ? '1' : '0');
    btn.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (next) syncCaptureControls();
  }

  function syncCaptureControls() {
    var spec = getActiveCaptureSpec();
    var lbl = document.getElementById('capture-target-label');
    if (lbl) lbl.textContent = spec ? spec.label : '当前标签页不支持';
    var cropRow = document.getElementById('cap-crop-row');
    if (cropRow) cropRow.style.display = spec && !spec.supportsCrop ? 'none' : '';

    var rng = document.getElementById('rng-cap-pad');
    var valEl = document.getElementById('val-cap-pad');
    if (rng) rng.value = String(capCfg.padding);
    if (valEl) valEl.textContent = capCfg.padding + 'px';

    document.querySelectorAll('[data-cap-pad]').forEach(function (b) {
      b.classList.toggle('is-active', Number(b.getAttribute('data-cap-pad')) === capCfg.padding);
    });
    document.querySelectorAll('[data-cap-scale]').forEach(function (b) {
      b.classList.toggle('is-active', Number(b.getAttribute('data-cap-scale')) === capCfg.scale);
    });
    document.querySelectorAll('[data-cap-crop]').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-cap-crop') === capCfg.cropMode);
    });
    document.querySelectorAll('[data-cap-bg]').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-cap-bg') === capCfg.bgMode);
    });
  }

  function updateCaptureAvailability() {
    var btn = document.getElementById('btn-open-capture');
    var spec = getActiveCaptureSpec();
    if (btn) {
      btn.disabled = !spec;
      btn.title = spec
        ? '将当前调试画框导出为高分辨率 PNG 大图（支持自定义周围留白）'
        : '请切换到界面预览标签页后使用拍照导出';
    }
    if (!spec) setCapturePopoverOpen(false);
    else syncCaptureControls();
  }

  function base64ToPngBlob(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var arr = new Uint8Array(len);
    for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: 'image/png' });
  }

  async function runCapture(action) {
    if (capCfg.busy) return;
    var spec = getActiveCaptureSpec();
    if (!spec) {
      showToast('当前标签页不支持拍照导出', 'warn', 2400);
      return;
    }
    var btnDl = document.getElementById('btn-cap-download');
    var btnCp = document.getElementById('btn-cap-copy');
    capCfg.busy = true;
    if (btnDl) { btnDl.disabled = true; btnDl.textContent = action === 'download' ? '渲染拍摄中…' : '下载 PNG'; }
    if (btnCp) { btnCp.disabled = true; btnCp.textContent = action === 'copy' ? '渲染拍摄中…' : '复制图片'; }

    try {
      var res = await fetch('/api/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stage: spec.stage,
          state: spec.state,
          boxWidth: spec.boxWidth,
          padding: capCfg.padding,
          scale: capCfg.scale,
          cropMode: spec.supportsCrop ? capCfg.cropMode : 'smart',
          bgMode: capCfg.bgMode
        })
      });
      var data = await res.json();
      if (!res.ok || !data.ok || !data.pngBase64) {
        throw new Error(data.error || '截图生成失败');
      }
      var blob = base64ToPngBlob(data.pngBase64);
      var dimText = data.width + ' × ' + data.height + ' px · ' + data.scale + 'x · 留白 ' + data.padding + 'px';

      if (action === 'copy') {
        if (!navigator.clipboard || typeof window.ClipboardItem !== 'function') {
          throw new Error('当前浏览器不支持直接复制图片，请点击「下载 PNG」');
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showToast('已复制高清 PNG 到剪贴板（' + dimText + '）', 'ok', 3600);
      } else {
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (spec.filename || 'agy-hud-shot') + '-' + data.scale + 'x.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
        showToast('已导出高清 PNG（' + dimText + '）', 'ok', 3600);
      }
      setCapturePopoverOpen(false);
    } catch (err) {
      showToast('拍照失败：' + (err && err.message ? err.message : String(err)), 'err', 4000);
    } finally {
      capCfg.busy = false;
      if (btnDl) { btnDl.disabled = false; btnDl.textContent = '下载 PNG'; }
      if (btnCp) { btnCp.disabled = false; btnCp.textContent = '复制图片'; }
    }
  }

  (function bindCaptureUi() {
    var btnOpen = document.getElementById('btn-open-capture');
    var pop = document.getElementById('capture-popover');
    var wrap = document.getElementById('capture-wrap');
    if (btnOpen && pop) {
      btnOpen.addEventListener('click', function (e) {
        e.stopPropagation();
        var isOpen = pop.getAttribute('data-open') === '1';
        setCapturePopoverOpen(!isOpen);
      });
      document.addEventListener('click', function (e) {
        if (pop.getAttribute('data-open') !== '1') return;
        if (wrap && wrap.contains(e.target)) return;
        setCapturePopoverOpen(false);
      });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && pop.getAttribute('data-open') === '1') {
          setCapturePopoverOpen(false);
        }
      });
    }

    var rngPad = document.getElementById('rng-cap-pad');
    if (rngPad) {
      rngPad.addEventListener('input', function () {
        capCfg.padding = Math.max(0, Math.min(120, Number(rngPad.value) || 0));
        localStorage.setItem('ag-studio-cap-pad', String(capCfg.padding));
        syncCaptureControls();
      });
    }
    document.querySelectorAll('[data-cap-pad]').forEach(function (b) {
      b.addEventListener('click', function () {
        capCfg.padding = Number(b.getAttribute('data-cap-pad')) || 0;
        localStorage.setItem('ag-studio-cap-pad', String(capCfg.padding));
        syncCaptureControls();
      });
    });
    document.querySelectorAll('[data-cap-scale]').forEach(function (b) {
      b.addEventListener('click', function () {
        capCfg.scale = Number(b.getAttribute('data-cap-scale')) === 3 ? 3 : 2;
        localStorage.setItem('ag-studio-cap-scale', String(capCfg.scale));
        syncCaptureControls();
      });
    });
    document.querySelectorAll('[data-cap-crop]').forEach(function (b) {
      b.addEventListener('click', function () {
        capCfg.cropMode = b.getAttribute('data-cap-crop') === 'full' ? 'full' : 'smart';
        localStorage.setItem('ag-studio-cap-crop', capCfg.cropMode);
        syncCaptureControls();
      });
    });
    document.querySelectorAll('[data-cap-bg]').forEach(function (b) {
      b.addEventListener('click', function () {
        capCfg.bgMode = b.getAttribute('data-cap-bg') === 'transparent' ? 'transparent' : 'native';
        localStorage.setItem('ag-studio-cap-bg', capCfg.bgMode);
        syncCaptureControls();
      });
    });

    var btnDl = document.getElementById('btn-cap-download');
    var btnCp = document.getElementById('btn-cap-copy');
    if (btnDl) btnDl.addEventListener('click', function () { runCapture('download'); });
    if (btnCp) btnCp.addEventListener('click', function () { runCapture('copy'); });
  })();

  // Bind topbar tabs & theme buttons
  document.querySelectorAll('.tab-btn[data-tab]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      setTab(btn.getAttribute('data-tab'));
    });
  });

  document.querySelectorAll('[data-theme-btn]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      setTheme(btn.getAttribute('data-theme-btn'));
    });
  });

  document.querySelectorAll('[data-lang-btn]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      setLanguage(btn.getAttribute('data-lang-btn'));
    });
  });

  // Sync all core assets to deployed plugin dir
  var btnSyncAll = document.getElementById('btn-sync-all');
  if (btnSyncAll) {
    btnSyncAll.addEventListener('click', async function () {
      btnSyncAll.disabled = true;
      btnSyncAll.textContent = '同步中…';
      try {
        var res = await fetch('/api/i18n/sync-plugin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ i18nOnly: false })
        });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '同步失败');
        showToast('已同步 ' + data.copied.length + ' 个前端文件到插件目录，约 1 秒后生效', 'ok', 3400);
        if (window.StageI18n && window.StageI18n.markSynced) window.StageI18n.markSynced();
        if (window.StageHudI18n && window.StageHudI18n.markSynced) window.StageHudI18n.markSynced();
      } catch (err) {
        showToast(err.message || '同步失败', 'err', 3600);
      } finally {
        btnSyncAll.disabled = false;
        btnSyncAll.textContent = '同步到插件';
      }
    });
  }

  // Stop local Dev Studio server cleanly from the UI
  var btnStopStudio = document.getElementById('btn-stop-studio');
  if (btnStopStudio) {
    btnStopStudio.addEventListener('click', async function () {
      btnStopStudio.disabled = true;
      btnStopStudio.textContent = '正在停止…';
      try {
        await fetch('/api/shutdown', { method: 'POST' });
        var pill = document.getElementById('sse-status');
        var txt = document.getElementById('sse-text');
        if (pill) pill.setAttribute('data-state', 'error');
        if (txt) txt.textContent = '服务已停止';
        btnStopStudio.textContent = '已停止';
        showToast('本地调试服务已停止，可直接关闭此标签页', 'info', 5000);
      } catch (err) {
        btnStopStudio.disabled = false;
        btnStopStudio.textContent = '停止服务';
        showToast('停止失败：' + (err.message || '请稍后重试'), 'err', 3000);
      }
    });
  }

  // Route iframe messages (strictly scoped by source iframe to avoid cross-tab interference)
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    var compWin = (document.getElementById('frame-composer') || {}).contentWindow;
    var pcWin = (document.getElementById('frame-plugin-card') || {}).contentWindow;
    var auxWin = (document.getElementById('frame-aux') || {}).contentWindow;
    if (d.type === 'studio-stage-ready') {
      if (d.stage === 'composer' && window.StageComposer) window.StageComposer.onReady();
      if (d.stage === 'turn' && window.StageTurn) window.StageTurn.onReady();
      if (d.stage === 'aux' && window.StageAuxPane) window.StageAuxPane.onReady();
      if (d.stage === 'plugin-card' && window.StagePluginCard) window.StagePluginCard.onReady();
    } else if (d.type === 'studio-config-patch') {
      if (d.patch && typeof d.patch.language === 'string' && d.patch.language !== 'auto') {
        setLanguage(d.patch.language);
      }
      if (ev.source === compWin && window.StageComposer) {
        window.StageComposer.onConfigPatch(d.patch);
      } else if (ev.source === pcWin && window.StagePluginCard) {
        window.StagePluginCard.onConfigPatch(d.patch);
      } else {
        if (window.StageComposer) window.StageComposer.onConfigPatch(d.patch);
        if (window.StagePluginCard) window.StagePluginCard.onConfigPatch(d.patch);
      }
    } else if (d.type === 'studio-composer-ui-sync') {
      if (window.StageComposer && window.StageComposer.onUiSync) {
        window.StageComposer.onUiSync(d);
      }
    } else if (d.type === 'studio-aux-sync') {
      if (ev.source === auxWin && window.StageAuxPane && window.StageAuxPane.onAuxSync) {
        window.StageAuxPane.onAuxSync(d);
      }
    } else if (d.type === 'studio-aux-event') {
      if (window.StageAuxPane) window.StageAuxPane.onAuxEvent(d);
    }
  });

  // SSE Live File-Watcher Hot Reload
  function connectSse() {
    var pill = document.getElementById('sse-status');
    var txt = document.getElementById('sse-text');
    var flashTimer = 0;

    function flashReloaded(msg) {
      if (!pill || !txt) return;
      if (flashTimer) clearTimeout(flashTimer);
      pill.setAttribute('data-state', 'reloaded');
      txt.textContent = msg;
      flashTimer = setTimeout(function () {
        pill.setAttribute('data-state', 'connected');
        txt.textContent = '热刷新就绪';
      }, 2400);
    }

    var es = new EventSource('/events');
    es.addEventListener('connected', function () {
      if (pill) pill.setAttribute('data-state', 'connected');
      if (txt) txt.textContent = '热刷新就绪';
    });
    es.addEventListener('reload', function (ev) {
      try {
        var info = JSON.parse(ev.data || '{}');
        var shortName = String(info.file || '').split('/').pop() || '源码';
        if (info.kind === 'css') {
          if (window.StageComposer) window.StageComposer.hotCss();
          if (window.StageTurn) window.StageTurn.hotCss();
          if (window.StagePluginCard) window.StagePluginCard.hotCss();
          flashReloaded('已热更新 ' + shortName);
        } else if (info.kind === 'runtime') {
          if (window.StageComposer) window.StageComposer.reloadFrame();
          if (window.StageTurn) window.StageTurn.reloadFrame();
          if (window.StagePluginCard) window.StagePluginCard.reloadFrame();
          if (window.StageI18n && window.StageI18n.reloadTester) window.StageI18n.reloadTester();
          flashReloaded('已刷新 ' + shortName);
        } else if (info.kind === 'aux') {
          if (window.StageAuxPane) window.StageAuxPane.reloadFrame();
          flashReloaded('已刷新侧边栏');
        } else if (info.kind === 'i18n') {
          if (window.StageI18n) window.StageI18n.refresh(true);
          flashReloaded('程序词典已刷新');
        } else if (info.kind === 'hud-i18n') {
          if (window.StageHudI18n) window.StageHudI18n.refresh(true);
          if (window.StageComposer) window.StageComposer.reloadFrame();
          if (window.StageTurn) window.StageTurn.reloadFrame();
          if (window.StageAuxPane) window.StageAuxPane.reloadFrame();
          if (window.StagePluginCard) window.StagePluginCard.reloadFrame();
          flashReloaded('面板词典已同步刷新');
        } else if (info.kind === 'studio') {
          window.location.reload();
        }
      } catch (e) {}
    });
    es.onerror = function () {
      if (pill) pill.setAttribute('data-state', 'error');
      if (txt) txt.textContent = '热刷新重连中';
    };
  }

  // Initialize all sub-stages
  if (window.StageComposer) window.StageComposer.init();
  if (window.StageTurn) window.StageTurn.init();
  if (window.StageAuxPane) window.StageAuxPane.init();
  if (window.StagePluginCard) window.StagePluginCard.init();
  if (window.StageI18n) window.StageI18n.init();
  if (window.StageHudI18n) window.StageHudI18n.init();

  setLanguage(state.lang);
  setTheme(state.theme);
  setTab(state.tab);
  connectSse();
})();
