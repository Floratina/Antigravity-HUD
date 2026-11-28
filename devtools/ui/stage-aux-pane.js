/* ============================================================================
 * devtools/ui/stage-aux-pane.js — Right Aux Pane ("重启并启用 HUD") Full State Lab
 * Drives the REAL HTML extracted from `rust-daemon/src/web_ui.rs` via safe mock APIs.
 * ============================================================================ */
(function () {
  var SAMPLE_CFG_PATHS = [
    'C:\\Users\\FloratinaSounds\\Desktop\\Antigravity.lnk',
    'C:\\Users\\FloratinaSounds\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Antigravity.lnk',
    'HKCU:Run:Antigravity'
  ];
  var SAMPLE_RO_PATHS = [
    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Antigravity.lnk',
    'HKLM:Class:Software\\Classes\\antigravity\\shell\\open\\command'
  ];

  var AUX_PRESETS = [
    {
      id: 'checking',
      label: '初始检测中',
      tone: 'neutral',
      status: {
        version: '2.0.0',
        cdpConnected: false,
        attachedTargets: 0,
        launcher: {
          platform: 'win32',
          checked: false,
          configured: false,
          hasReadOnlyShortcuts: false,
          configuredPaths: [],
          readOnlyPaths: []
        }
      }
    },
    {
      id: 'disabled-configured',
      label: '未启用 · 已自动配置',
      tone: 'warn',
      status: {
        version: '2.0.0',
        cdpConnected: false,
        attachedTargets: 0,
        launcher: {
          platform: 'win32',
          checked: true,
          configured: true,
          hasReadOnlyShortcuts: false,
          configuredPaths: SAMPLE_CFG_PATHS,
          readOnlyPaths: []
        }
      }
    },
    {
      id: 'disabled-readonly',
      label: '未启用 · 需管理员权限',
      tone: 'warn',
      status: {
        version: '2.0.0',
        cdpConnected: false,
        attachedTargets: 0,
        launcher: {
          platform: 'win32',
          checked: true,
          configured: true,
          hasReadOnlyShortcuts: true,
          configuredPaths: SAMPLE_CFG_PATHS.slice(0, 1),
          readOnlyPaths: SAMPLE_RO_PATHS
        }
      }
    },
    {
      id: 'disabled-empty',
      label: '未启用 · 无快捷方式',
      tone: 'warn',
      status: {
        version: '2.0.0',
        cdpConnected: false,
        attachedTargets: 0,
        launcher: {
          platform: 'win32',
          checked: true,
          configured: false,
          hasReadOnlyShortcuts: false,
          configuredPaths: [],
          readOnlyPaths: []
        }
      }
    },
    {
      id: 'disabled-macos',
      label: '未启用 · macOS 签名受限',
      tone: 'warn',
      status: {
        version: '2.0.0',
        cdpConnected: false,
        attachedTargets: 0,
        launcher: {
          platform: 'darwin',
          checked: true,
          configured: false,
          hasReadOnlyShortcuts: false,
          configuredPaths: [],
          readOnlyPaths: []
        }
      }
    },
    {
      id: 'enabled-ok',
      label: '已启用 · 正常运行 (2 窗口)',
      tone: 'ok',
      status: {
        version: '2.0.0',
        cdpConnected: true,
        attachedTargets: 2,
        launcher: {
          platform: 'win32',
          checked: true,
          configured: true,
          hasReadOnlyShortcuts: false,
          configuredPaths: SAMPLE_CFG_PATHS,
          readOnlyPaths: []
        }
      }
    },
    {
      id: 'enabled-readonly',
      label: '已启用 · 公共快捷方式待授权',
      tone: 'ok',
      status: {
        version: '2.0.0',
        cdpConnected: true,
        attachedTargets: 1,
        launcher: {
          platform: 'win32',
          checked: true,
          configured: true,
          hasReadOnlyShortcuts: true,
          configuredPaths: SAMPLE_CFG_PATHS.slice(0, 1),
          readOnlyPaths: SAMPLE_RO_PATHS
        }
      }
    },
    {
      id: 'enabled-macos',
      label: '已启用 · macOS 正常运行',
      tone: 'ok',
      status: {
        version: '2.0.0',
        cdpConnected: true,
        attachedTargets: 1,
        launcher: {
          platform: 'darwin',
          checked: true,
          configured: false,
          hasReadOnlyShortcuts: false,
          configuredPaths: [],
          readOnlyPaths: []
        }
      }
    }
  ];

  var cfg = {
    presetId: 'disabled-configured',
    width: 380,
    disclosureOpen: false,
    relaunchOutcome: 'ok',
    provisionOutcome: 'configured',
    status: JSON.parse(JSON.stringify(AUX_PRESETS[1].status))
  };

  var ready = false;

  function sendThemeToAux() {
    var frame = document.getElementById('frame-aux');
    if (!frame || !frame.contentWindow || !window.StudioApp) return;
    var mode = window.StudioApp.getTheme();
    frame.contentWindow.postMessage({
      type: 'theme-change',
      payload: { cssVariables: window.StudioApp.getThemeCssVars(mode) }
    }, '*');
  }

  function postState(extra) {
    if (!ready) return;
    var frame = document.getElementById('frame-aux');
    if (!frame || !frame.contentWindow) return;
    sendThemeToAux();
    var msg = Object.assign(
      {
        type: 'studio-aux-state',
        status: cfg.status,
        actions: {
          relaunchOutcome: cfg.relaunchOutcome,
          provisionOutcome: cfg.provisionOutcome
        },
        disclosureOpen: cfg.disclosureOpen
      },
      extra || {}
    );
    frame.contentWindow.postMessage(msg, '*');
  }

  function renderControls() {
    var root = document.getElementById('controls-aux');
    if (!root) return;
    var st = cfg.status;
    var l = st.launcher || {};

    var presetHtml = AUX_PRESETS.map(function (p) {
      return (
        '<button type="button" class="preset-btn' + (cfg.presetId === p.id ? ' is-active' : '') + '" data-aux-preset="' + p.id + '">' +
        '<span class="tone-dot" data-tone="' + p.tone + '"></span>' +
        '<span>' + p.label + '</span>' +
        '</button>'
      );
    }).join('');

    root.innerHTML =
      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>页面全分支状态预设</span><span>8 态</span></div>' +
        '<div class="preset-grid">' + presetHtml + '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>字段组合微调</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">主窗口已连接 (cdpConnected)</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (st.cdpConnected ? 'true' : 'false') + '" id="sw-aux-cdp"><span class="switch-thumb"></span></button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">已挂载窗口数</span>' +
          '<input type="number" class="ctrl-input" style="width:88px;" id="inp-aux-targets" min="0" max="9" value="' + (st.attachedTargets || 0) + '" />' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">运行平台</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (l.platform === 'win32' ? ' is-active' : '') + '" data-aux-plat="win32">Win</button>' +
            '<button type="button" class="seg-btn' + (l.platform === 'darwin' ? ' is-active' : '') + '" data-aux-plat="darwin">macOS</button>' +
            '<button type="button" class="seg-btn' + (l.platform === 'linux' ? ' is-active' : '') + '" data-aux-plat="linux">Linux</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">存在需提权快捷方式</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (l.hasReadOnlyShortcuts ? 'true' : 'false') + '" id="sw-aux-ro"><span class="switch-thumb"></span></button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">展开「查看启动项」列表</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.disclosureOpen ? 'true' : 'false') + '" id="sw-aux-disc"><span class="switch-thumb"></span></button>' +
        '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>按钮交互结果模拟（安全拦截，不操作真进程）</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">点击「重启」返回</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.relaunchOutcome === 'ok' ? ' is-active' : '') + '" data-aux-relaunch="ok">成功</button>' +
            '<button type="button" class="seg-btn' + (cfg.relaunchOutcome === 'fail' ? ' is-active' : '') + '" data-aux-relaunch="fail">失败</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">点击「重新检测」返回</span>' +
          '<select class="ctrl-select" style="width:162px;" id="sel-aux-prov">' +
            '<option value="updated"' + (cfg.provisionOutcome === 'updated' ? ' selected' : '') + '>更新了 1 项 (ok)</option>' +
            '<option value="configured"' + (cfg.provisionOutcome === 'configured' ? ' selected' : '') + '>全部已配置 (info)</option>' +
            '<option value="readonly"' + (cfg.provisionOutcome === 'readonly' ? ' selected' : '') + '>需管理员权限 (info)</option>' +
            '<option value="empty"' + (cfg.provisionOutcome === 'empty' ? ' selected' : '') + '>未检测到快捷方式 (info)</option>' +
            '<option value="error"' + (cfg.provisionOutcome === 'error' ? ' selected' : '') + '>检测失败 (err)</option>' +
          '</select>' +
        '</div>' +
        '<div class="ctrl-btn-row">' +
          '<button type="button" class="btn-subtle" id="btn-aux-reset-lock">重置重启锁定态</button>' +
        '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>直接预览 3 种底部 Toast</span></div>' +
        '<div class="ctrl-btn-row">' +
          '<button type="button" class="btn-subtle" data-aux-toast="info">常规 (info)</button>' +
          '<button type="button" class="btn-subtle" data-aux-toast="ok">成功 (ok)</button>' +
          '<button type="button" class="btn-subtle" data-aux-toast="err">异常 (err)</button>' +
          '<button type="button" class="btn-ghost" id="btn-aux-toast-clear">隐藏</button>' +
        '</div>' +
      '</div>';

    root.querySelectorAll('[data-aux-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var pid = btn.getAttribute('data-aux-preset');
        var found = AUX_PRESETS.find(function (p) { return p.id === pid; });
        if (!found) return;
        cfg.presetId = pid;
        cfg.status = JSON.parse(JSON.stringify(found.status));
        renderControls();
        postState();
      });
    });

    var swCdp = document.getElementById('sw-aux-cdp');
    if (swCdp) {
      swCdp.addEventListener('click', function () {
        cfg.status.cdpConnected = !cfg.status.cdpConnected;
        cfg.status.attachedTargets = cfg.status.cdpConnected ? Math.max(1, cfg.status.attachedTargets || 1) : 0;
        renderControls();
        postState();
      });
    }
    var inpTargets = document.getElementById('inp-aux-targets');
    if (inpTargets) {
      inpTargets.addEventListener('input', function () {
        cfg.status.attachedTargets = Math.max(0, Number(inpTargets.value) || 0);
        cfg.status.cdpConnected = cfg.status.attachedTargets > 0;
        postState();
      });
    }
    root.querySelectorAll('[data-aux-plat]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.status.launcher.platform = btn.getAttribute('data-aux-plat');
        renderControls();
        postState();
      });
    });
    var swRo = document.getElementById('sw-aux-ro');
    if (swRo) {
      swRo.addEventListener('click', function () {
        var next = !cfg.status.launcher.hasReadOnlyShortcuts;
        cfg.status.launcher.hasReadOnlyShortcuts = next;
        cfg.status.launcher.readOnlyPaths = next ? SAMPLE_RO_PATHS.slice() : [];
        renderControls();
        postState();
      });
    }
    var swDisc = document.getElementById('sw-aux-disc');
    if (swDisc) {
      swDisc.addEventListener('click', function () {
        cfg.disclosureOpen = !cfg.disclosureOpen;
        renderControls();
        postState();
      });
    }
    root.querySelectorAll('[data-aux-relaunch]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.relaunchOutcome = btn.getAttribute('data-aux-relaunch');
        renderControls();
        postState();
      });
    });
    var selProv = document.getElementById('sel-aux-prov');
    if (selProv) {
      selProv.addEventListener('change', function () {
        cfg.provisionOutcome = selProv.value;
        postState();
      });
    }
    var btnResetLock = document.getElementById('btn-aux-reset-lock');
    if (btnResetLock) {
      btnResetLock.addEventListener('click', function () {
        window.StageAuxPane.reloadFrame();
      });
    }
    root.querySelectorAll('[data-aux-toast]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tone = btn.getAttribute('data-aux-toast');
        var texts = {
          info: '所有启动项均已配置完成。',
          ok: '正在关闭并重新打开 Antigravity…',
          err: '重启失败，请完全退出 Antigravity 后手动打开。'
        };
        postState({ toast: { tone: tone, text: texts[tone] } });
      });
    });
    var btnClearT = document.getElementById('btn-aux-toast-clear');
    if (btnClearT) btnClearT.addEventListener('click', function () { postState({ clearToast: true }); });
  }

  window.StageAuxPane = {
    init: function () {
      renderControls();
      document.querySelectorAll('[data-aux-width]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          cfg.width = Number(btn.getAttribute('data-aux-width')) || 380;
          var shell = document.getElementById('aux-shell');
          if (shell) shell.style.width = cfg.width + 'px';
          document.querySelectorAll('[data-aux-width]').forEach(function (b) {
            b.classList.toggle('is-active', b === btn);
          });
        });
      });
      var btnRel = document.getElementById('btn-reload-aux');
      if (btnRel) btnRel.addEventListener('click', function () { window.StageAuxPane.reloadFrame(); });
    },
    onReady: function () {
      ready = true;
      postState();
    },
    onThemeChange: function () { sendThemeToAux(); },
    onAuxEvent: function (ev) {
      if (window.StudioApp) {
        window.StudioApp.showToast('已拦截侧边栏模拟动作：' + ev.action + ' (' + ev.outcome + ')', 'info', 2200);
      }
    },
    sync: function () { postState(); },
    reloadFrame: function () {
      ready = false;
      var frame = document.getElementById('frame-aux');
      if (frame) frame.src = '/live/aux-pane?t=' + Date.now();
    },
    getCaptureSpec: function () {
      var theme = window.StudioApp ? window.StudioApp.getTheme() : 'light';
      return {
        stage: 'aux',
        label: '右侧辅助边栏',
        supportsCrop: false,
        boxWidth: cfg.width,
        filename: 'agy-hud-aux-' + theme + '-' + cfg.presetId,
        state: {
          theme: theme,
          themeVars: window.StudioApp ? window.StudioApp.getThemeCssVars(theme) : {},
          status: cfg.status,
          disclosureOpen: cfg.disclosureOpen
        }
      };
    }
  };
})();
