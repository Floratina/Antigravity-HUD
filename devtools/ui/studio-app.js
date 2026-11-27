/* ============================================================================
 * devtools/ui/studio-app.js — Top-Level Tab Router, Theme Sync & SSE Hot-Reload
 * ============================================================================ */
(function () {
  var state = {
    tab: localStorage.getItem('ag-studio-tab') || 'composer',
    theme: localStorage.getItem('ag-studio-theme') || 'light'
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
    getThemeCssVars: getAntigravityThemeCssVars,
    showToast: showToast,
    setTab: setTab
  };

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
    var valid = ['composer', 'turn', 'aux', 'plugin-card', 'i18n'];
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
  }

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

  // Route iframe messages
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'studio-stage-ready') {
      if (d.stage === 'composer' && window.StageComposer) window.StageComposer.onReady();
      if (d.stage === 'turn' && window.StageTurn) window.StageTurn.onReady();
      if (d.stage === 'aux' && window.StageAuxPane) window.StageAuxPane.onReady();
      if (d.stage === 'plugin-card' && window.StagePluginCard) window.StagePluginCard.onReady();
    } else if (d.type === 'studio-config-patch') {
      if (window.StageComposer) window.StageComposer.onConfigPatch(d.patch);
      if (window.StagePluginCard) window.StagePluginCard.onConfigPatch(d.patch);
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
          flashReloaded('词典已同步刷新');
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

  setTheme(state.theme);
  setTab(state.tab);
  connectSse();
})();
