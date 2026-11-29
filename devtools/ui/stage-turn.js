/* ============================================================================
 * devtools/ui/stage-turn.js — Per-Turn Footer Badge & Hover Breakdown Card Lab
 * ============================================================================ */
(function () {
  var TURN_PRESETS = [
    {
      id: 'standard',
      label: '标准单步回复',
      tone: 'ok',
      turn: {
        steps: 1,
        model: 'Gemini 4 Neon (High)',
        lastCtx: 64200,
        limitStr: '256k',
        ctxPct: 25,
        promptTok: 64200,
        promptStr: '64k',
        inTok: 8400,
        cacheWrite: 0,
        cacheRead: 55800,
        cacheRate: '86.9%',
        outTok: 1280,
        outStr: '1.3k',
        thinkTok: 420,
        respTok: 860,
        streamDur: 14.2,
        totDur: 15.8,
        tps: 81,
        e2eTps: 81.0
      }
    },
    {
      id: 'multi-step',
      label: '多步工具链 (XHigh→Xhigh)',
      tone: 'run',
      turn: {
        steps: 6,
        model: 'Gemini 4 Neon (XHigh)',
        lastCtx: 148500,
        limitStr: '256k',
        ctxPct: 58,
        promptTok: 682000,
        promptStr: '682k',
        inTok: 42100,
        cacheWrite: 0,
        cacheRead: 639900,
        cacheRate: '93.8%',
        outTok: 6840,
        outStr: '6.8k',
        thinkTok: 2910,
        respTok: 3930,
        streamDur: 54.6,
        totDur: 68.4,
        tps: 100,
        e2eTps: 100.0
      }
    },
    {
      id: 'orchestrator',
      label: 'Orchestrator 多模型接力',
      tone: 'run',
      turn: {
        steps: 4,
        model: 'Orchestrator → Gemini 4 Flash (Medium)',
        lastCtx: 112000,
        limitStr: '512k',
        ctxPct: 22,
        promptTok: 294000,
        promptStr: '294k',
        inTok: 38200,
        cacheWrite: 0,
        cacheRead: 255800,
        cacheRate: '87.0%',
        outTok: 3420,
        outStr: '3.4k',
        thinkTok: 1120,
        respTok: 2300,
        streamDur: 24.5,
        totDur: 29.1,
        tps: 118,
        e2eTps: 117.5
      }
    },
    {
      id: 'cache-write',
      label: '含写缓存 (Claude 风格)',
      tone: 'ok',
      turn: {
        steps: 3,
        model: 'Claude Sonnet 4.6 (Thinking)',
        lastCtx: 96400,
        limitStr: '200k',
        ctxPct: 48,
        promptTok: 184200,
        promptStr: '184k',
        inTok: 14200,
        cacheWrite: 38600,
        cacheRead: 131400,
        cacheRate: '71.3%',
        outTok: 2950,
        outStr: '3.0k',
        thinkTok: 1210,
        respTok: 1740,
        streamDur: 32.1,
        totDur: 37.8,
        tps: 78,
        e2eTps: 78.0
      }
    },
    {
      id: 'ctx-warn',
      label: '上下文偏高警告 (82%)',
      tone: 'warn',
      turn: {
        steps: 2,
        model: 'Gemini 4 Neon (High)',
        lastCtx: 209920,
        limitStr: '256k',
        ctxPct: 82,
        promptTok: 392000,
        promptStr: '392k',
        inTok: 28000,
        cacheWrite: 0,
        cacheRead: 364000,
        cacheRate: '92.9%',
        outTok: 2180,
        outStr: '2.2k',
        thinkTok: 790,
        respTok: 1390,
        streamDur: 27.4,
        totDur: 31.2,
        tps: 70,
        e2eTps: 69.9
      }
    },
    {
      id: 'ctx-crit',
      label: '上下文临界 (95%)',
      tone: 'err',
      turn: {
        steps: 5,
        model: 'Claude Opus 4.6 (Thinking)',
        lastCtx: 190000,
        limitStr: '200k',
        ctxPct: 95,
        promptTok: 890000,
        promptStr: '890k',
        inTok: 54000,
        cacheWrite: 24000,
        cacheRead: 812000,
        cacheRate: '91.2%',
        outTok: 5420,
        outStr: '5.4k',
        thinkTok: 2840,
        respTok: 2580,
        streamDur: 78.2,
        totDur: 89.5,
        tps: 61,
        e2eTps: 60.6
      }
    },
    {
      id: 'no-speed',
      label: '无速度样本 (耗时过短)',
      tone: 'warn',
      turn: {
        steps: 1,
        model: 'Gemini 4 Flash',
        lastCtx: 12400,
        limitStr: '1M',
        ctxPct: 1,
        promptTok: 12400,
        promptStr: '12k',
        inTok: 2400,
        cacheWrite: 0,
        cacheRead: 10000,
        cacheRate: '80.6%',
        outTok: 32,
        outStr: '32',
        thinkTok: 0,
        respTok: 32,
        streamDur: 0.21,
        totDur: 0.42,
        tps: null,
        e2eTps: null
      }
    },
    {
      id: 'million-scale',
      label: '1M 大窗口超大数值',
      tone: 'ok',
      turn: {
        steps: 14,
        model: 'Gemini 4 Neon (High)',
        lastCtx: 742000,
        limitStr: '1M',
        ctxPct: 74,
        promptTok: 4820000,
        promptStr: '4.82M',
        inTok: 312000,
        cacheWrite: 0,
        cacheRead: 4508000,
        cacheRate: '93.5%',
        outTok: 24800,
        outStr: '25k',
        thinkTok: 10600,
        respTok: 14200,
        streamDur: 184.5,
        totDur: 212.4,
        tps: 117,
        e2eTps: 116.8
      }
    },
    {
      id: 'zero-cache',
      label: '零缓存冷启动 (0.0%)',
      tone: 'warn',
      turn: {
        steps: 1,
        model: 'Gemini 4 Argon (High)',
        lastCtx: 48600,
        limitStr: '256k',
        ctxPct: 19,
        promptTok: 48600,
        promptStr: '49k',
        inTok: 48600,
        cacheWrite: 0,
        cacheRead: 0,
        cacheRate: '0.0%',
        outTok: 1840,
        outStr: '1.8k',
        thinkTok: 640,
        respTok: 1200,
        streamDur: 22.8,
        totDur: 26.4,
        tps: 70,
        e2eTps: 69.7
      }
    },
    {
      id: 'no-model',
      label: '无模型名边界 (无顶栏)',
      tone: 'ok',
      turn: {
        steps: 2,
        model: '',
        lastCtx: 52000,
        limitStr: '256k',
        ctxPct: 20,
        promptTok: 98000,
        promptStr: '98k',
        inTok: 12000,
        cacheWrite: 0,
        cacheRead: 86000,
        cacheRate: '87.8%',
        outTok: 940,
        outStr: '940',
        thinkTok: 280,
        respTok: 660,
        streamDur: 11.4,
        totDur: 13.1,
        tps: 72,
        e2eTps: 71.8
      }
    }
  ];

  var STORAGE_KEY = 'ag-studio-cfg-turn-v1';

  function createDefaultCfg() {
    return {
      presetId: 'standard',
      boxWidth: 680,
      pinTooltip: true,
      placement: 'above',
      turn: JSON.parse(JSON.stringify(TURN_PRESETS[0].turn))
    };
  }

  function loadSavedCfg() {
    var base = createDefaultCfg();
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return base;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return base;
      if (typeof saved.presetId === 'string' && TURN_PRESETS.some(function (p) { return p.id === saved.presetId; })) {
        base.presetId = saved.presetId;
      }
      if (saved.boxWidth === 360 || saved.boxWidth === 680) base.boxWidth = saved.boxWidth;
      if (typeof saved.pinTooltip === 'boolean') base.pinTooltip = saved.pinTooltip;
      if (saved.placement === 'above' || saved.placement === 'below') base.placement = saved.placement;
      if (saved.turn && typeof saved.turn === 'object') {
        base.turn = Object.assign(base.turn, saved.turn);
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

  function fmtTokShort(n) {
    var val = Number(n) || 0;
    if (val <= 0) return '0';
    if (val >= 1000000) return (val / 1000000).toFixed(2) + 'M';
    if (val >= 10000) return Math.round(val / 1000) + 'k';
    if (val >= 1000) return (val / 1000).toFixed(1) + 'k';
    return String(Math.round(val));
  }

  function parseLimitTokens(limitStr) {
    var s = String(limitStr || '256k').trim().toLowerCase();
    if (s.endsWith('m')) return Math.round(parseFloat(s) * 1000000) || 1000000;
    if (s.endsWith('k')) return Math.round(parseFloat(s) * 1000) || 256000;
    return Number(s) || 256000;
  }

  function recalcDerived(syncLastCtxFromPct) {
    var t = cfg.turn;
    if (syncLastCtxFromPct) {
      var lim = parseLimitTokens(t.limitStr);
      t.lastCtx = Math.round((lim * (Number(t.ctxPct) || 0)) / 100);
    }
    t.promptTok = (Number(t.inTok) || 0) + (Number(t.cacheWrite) || 0) + (Number(t.cacheRead) || 0);
    t.promptStr = fmtTokShort(t.promptTok);
    t.outTok = (Number(t.thinkTok) || 0) + (Number(t.respTok) || 0);
    t.outStr = fmtTokShort(t.outTok);
    t.cacheRate = t.promptTok > 0 ? ((Number(t.cacheRead) / t.promptTok) * 100).toFixed(1) + '%' : '0.0%';
  }

  function syncTopStageBarButtons() {
    document.querySelectorAll('[data-turn-width]').forEach(function (b) {
      b.classList.toggle('is-active', Number(b.getAttribute('data-turn-width')) === cfg.boxWidth);
    });
  }

  function postState() {
    saveCfg();
    syncTopStageBarButtons();
    if (!ready) return;
    var frame = document.getElementById('frame-turn');
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage({
      type: 'studio-apply-state',
      state: {
        theme: window.StudioApp ? window.StudioApp.getTheme() : 'light',
        language: window.StudioApp && window.StudioApp.getLanguage ? window.StudioApp.getLanguage() : 'zh-CN',
        boxWidth: cfg.boxWidth,
        pinTooltip: cfg.pinTooltip,
        placement: cfg.placement,
        turn: cfg.turn
      }
    }, '*');
    var badge = document.getElementById('turn-state-badge');
    var found = TURN_PRESETS.find(function (p) { return p.id === cfg.presetId; });
    if (badge && found) badge.textContent = found.label;
  }

  function renderControls() {
    var root = document.getElementById('controls-turn');
    if (!root) return;
    var t = cfg.turn;

    var presetHtml = TURN_PRESETS.map(function (p) {
      return (
        '<button type="button" class="preset-btn' + (cfg.presetId === p.id ? ' is-active' : '') + '" data-turn-preset="' + p.id + '">' +
        '<span class="tone-dot" data-tone="' + p.tone + '"></span>' +
        '<span>' + p.label + '</span>' +
        '</button>'
      );
    }).join('');

    root.innerHTML =
      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>浮窗交互与位置</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">常驻固定展开浮窗</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.pinTooltip ? 'true' : 'false') + '" id="sw-turn-pin"><span class="switch-thumb"></span></button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">浮窗弹出方向</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.placement === 'above' ? ' is-active' : '') + '" data-turn-place="above">上方 (above)</button>' +
            '<button type="button" class="seg-btn' + (cfg.placement === 'below' ? ' is-active' : '') + '" data-turn-place="below">下方 (below)</button>' +
          '</div>' +
        '</div>' +
        '<p class="ctrl-note">关闭「常驻固定展开」后，可把鼠标悬停到左侧消息末尾统计条上测试真实 Hover 触发与收起延迟；切换窄栏 360px 可测试模型名省略截断。</p>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>典型与边界场景预设</span><span>' + TURN_PRESETS.length + ' 态</span></div>' +
        '<div class="preset-grid">' + presetHtml + '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>字段实时微调</span></div>' +
        '<div class="field-blk">' +
          '<label class="field-lbl">模型名称（清空可测无模型名边界；XHigh 会自动规范为 Xhigh）</label>' +
          '<input type="text" class="ctrl-input" id="inp-turn-model" value="' + String(t.model || '').replace(/"/g, '&quot;') + '" />' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">调用步数 (steps)</span>' +
          '<input type="number" class="ctrl-input" style="width:96px;" id="inp-turn-steps" min="1" max="99" value="' + (t.steps || 1) + '" />' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">上下文窗口上限</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (t.limitStr === '200k' ? ' is-active' : '') + '" data-turn-limit="200k">200k</button>' +
            '<button type="button" class="seg-btn' + (t.limitStr === '256k' ? ' is-active' : '') + '" data-turn-limit="256k">256k</button>' +
            '<button type="button" class="seg-btn' + (t.limitStr === '512k' ? ' is-active' : '') + '" data-turn-limit="512k">512k</button>' +
            '<button type="button" class="seg-btn' + (t.limitStr === '1M' ? ' is-active' : '') + '" data-turn-limit="1M">1M</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">上下文占比 (%)</span>' +
          '<input type="number" class="ctrl-input" style="width:96px;" id="inp-turn-ctxpct" min="0" max="100" value="' + (t.ctxPct || 0) + '" />' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">写缓存 Token</span>' +
          '<input type="number" class="ctrl-input" style="width:116px;" id="inp-turn-cw" min="0" step="1000" value="' + (t.cacheWrite || 0) + '" />' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">思考 Token</span>' +
          '<input type="number" class="ctrl-input" style="width:116px;" id="inp-turn-think" min="0" step="100" value="' + (t.thinkTok || 0) + '" />' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">正文 / 工具 Token</span>' +
          '<input type="number" class="ctrl-input" style="width:116px;" id="inp-turn-resp" min="0" step="100" value="' + (t.respTok || 0) + '" />' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">生成速度 (t/s，留空隐藏)</span>' +
          '<input type="number" class="ctrl-input" style="width:96px;" id="inp-turn-tps" min="0" value="' + (t.tps != null ? t.tps : '') + '" />' +
        '</div>' +
      '</div>';

    var swPin = document.getElementById('sw-turn-pin');
    if (swPin) {
      swPin.addEventListener('click', function () {
        cfg.pinTooltip = !cfg.pinTooltip;
        renderControls();
        postState();
      });
    }

    root.querySelectorAll('[data-turn-place]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.placement = btn.getAttribute('data-turn-place');
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-turn-limit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.turn.limitStr = btn.getAttribute('data-turn-limit');
        recalcDerived(true);
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-turn-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var pid = btn.getAttribute('data-turn-preset');
        var found = TURN_PRESETS.find(function (p) { return p.id === pid; });
        if (!found) return;
        cfg.presetId = pid;
        cfg.turn = JSON.parse(JSON.stringify(found.turn));
        renderControls();
        postState();
      });
    });

    var bindInput = function (id, fn, syncCtx) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('input', function () { fn(el.value); recalcDerived(Boolean(syncCtx)); postState(); });
    };
    bindInput('inp-turn-model', function (v) { cfg.turn.model = v; });
    bindInput('inp-turn-steps', function (v) { cfg.turn.steps = Math.max(1, Number(v) || 1); });
    bindInput('inp-turn-ctxpct', function (v) { cfg.turn.ctxPct = Math.max(0, Math.min(100, Number(v) || 0)); }, true);
    bindInput('inp-turn-cw', function (v) { cfg.turn.cacheWrite = Math.max(0, Number(v) || 0); });
    bindInput('inp-turn-think', function (v) { cfg.turn.thinkTok = Math.max(0, Number(v) || 0); });
    bindInput('inp-turn-resp', function (v) { cfg.turn.respTok = Math.max(0, Number(v) || 0); });
    bindInput('inp-turn-tps', function (v) {
      if (v === '') { cfg.turn.tps = null; cfg.turn.e2eTps = null; }
      else { cfg.turn.tps = Number(v); cfg.turn.e2eTps = Number(v); }
    });
  }

  window.StageTurn = {
    init: function () {
      renderControls();
      syncTopStageBarButtons();
      document.querySelectorAll('[data-turn-width]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          cfg.boxWidth = Number(btn.getAttribute('data-turn-width')) || 680;
          syncTopStageBarButtons();
          postState();
        });
      });
      var btnReset = document.getElementById('btn-reset-turn');
      if (btnReset) {
        btnReset.addEventListener('click', function () {
          cfg = createDefaultCfg();
          try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
          renderControls();
          postState();
          if (window.StudioApp) window.StudioApp.showToast('已将消息末尾浮窗调试设置恢复默认', 'info', 2000);
        });
      }
      var btnRel = document.getElementById('btn-reload-turn');
      if (btnRel) btnRel.addEventListener('click', function () { window.StageTurn.reloadFrame(); });
      try {
        var frame = document.getElementById('frame-turn');
        if (frame && frame.contentWindow && typeof frame.contentWindow.__AG_STUDIO_APPLY_STATE__ === 'function') {
          ready = true;
          postState();
        }
      } catch (e) {}
    },
    onReady: function () { ready = true; postState(); },
    onThemeChange: function () { postState(); },
    onLanguageChange: function () { postState(); },
    sync: function () { postState(); },
    hotCss: function () {
      var frame = document.getElementById('frame-turn');
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'studio-hot-css' }, '*');
    },
    reloadFrame: function () {
      ready = false;
      var frame = document.getElementById('frame-turn');
      if (frame) frame.src = '/live/turn-stage.html?t=' + Date.now();
    },
    getCaptureSpec: function () {
      var theme = window.StudioApp ? window.StudioApp.getTheme() : 'light';
      var lang = window.StudioApp && window.StudioApp.getLanguage ? window.StudioApp.getLanguage() : 'zh-CN';
      return {
        stage: 'turn',
        label: '消息末尾统计与浮窗',
        supportsCrop: false,
        boxWidth: cfg.boxWidth,
        filename: 'agy-hud-turn-' + theme + '-' + lang + '-' + cfg.presetId,
        state: {
          theme: theme,
          language: lang,
          boxWidth: cfg.boxWidth,
          pinTooltip: cfg.pinTooltip,
          placement: cfg.placement,
          turn: cfg.turn
        }
      };
    }
  };
})();
