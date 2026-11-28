/* ============================================================================
 * devtools/ui/stage-composer.js — Input Bar Pill & L1/L2 Popover Full State Lab
 * Covers all 4-state status machine branches, context modes, speed/TTFT edge
 * cases, odometer rolling animation, and SVG status icon morphing.
 * ============================================================================ */
(function () {
  var STATUS_PRESETS = [
    { id: 'idle', label: '就绪 (idle)', tone: 'ok' },
    { id: 'running-llm', label: '运行中 · 生成中', tone: 'run' },
    { id: 'running-compact', label: '运行中 · 压缩上下文', tone: 'run' },
    { id: 'running-tool', label: '运行中 · 工具执行', tone: 'run' },
    { id: 'slow-unconn', label: '警告 · 正在连接 (6s)', tone: 'warn' },
    { id: 'slow-retry', label: '警告 · 模型重试中', tone: 'warn' },
    { id: 'slow-wait-llm', label: '警告 · 等待响应 ≥60s', tone: 'warn' },
    { id: 'slow-wait-switched', label: '警告 · 换模型等待 ≥60s', tone: 'warn' },
    { id: 'slow-wait-compact', label: '警告 · 压缩耗时 ≥60s', tone: 'warn' },
    { id: 'slow-wait-tool', label: '警告 · 工具等待 ≥60s', tone: 'warn' },
    { id: 'error-offline', label: '异常 · 网络已断开', tone: 'err' },
    { id: 'error-unconn', label: '异常 · 连接超时 ≥12s', tone: 'err' },
    { id: 'error-api', label: '异常 · API 报错 (429)', tone: 'err' },
    { id: 'error-daemon', label: '异常 · 统计服务断连', tone: 'err' },
    { id: 'fallback-nodata', label: '边界 · 无数据活跃降级', tone: 'run' }
  ];

  var cfg = {
    presetId: 'idle',
    popoverMode: 'l1',
    boxWidth: 640,
    cacheMode: 'session',
    i18nOn: true,
    ctxMode: 'normal',       // normal | warn | crit | compacted-est | compacted-pending
    hasCacheWrite: false,
    multiStepTurn: true,
    speedMode: 'normal',     // normal | step-only | short_timing | canceled | none
    hasTtft: true,
    zeroCache: false,
    compactionCount: 1,
    quotaPreset: 'pro',      // pro | ultra | free-monthly | off
    quotaDailyMode: 'even',  // off | even | custom
    quotaTrackAcct: false,
    tps: 68,
    ctxPct: 42,
    cachePct: 87.4,
    waitSec: 78,
    unconnSec: 6,
    retryReason: 'Model unavailable · 第 2/5 次重试',
    apiErrorText: 'HTTP 429: Resource exhausted (quota exceeded)'
  };

  var ready = false;
  var morphTimer = 0;

  function buildPayloadState() {
    var limit = 256000;
    var ctxPct = cfg.ctxMode === 'crit' ? 94 : cfg.ctxMode === 'warn' ? 81 : cfg.ctxPct;
    var lastCtx = Math.round((limit * ctxPct) / 100);
    var remainCtx = Math.max(0, limit - lastCtx);
    var cacheRateNum = cfg.zeroCache ? 0 : cfg.cachePct;
    var stepCacheNum = cfg.zeroCache ? 0 : Math.min(99.5, Math.max(0, Number((cacheRateNum + 4.2).toFixed(1))));
    var cacheRead = Math.round((lastCtx * stepCacheNum) / 100);
    var cacheWrite = cfg.hasCacheWrite ? Math.round(lastCtx * 0.14) : 0;
    var inTok = Math.max(400, lastCtx - cacheRead - cacheWrite);

    var compactedPending = cfg.ctxMode === 'compacted-est' || cfg.ctxMode === 'compacted-pending';
    var compactedCtx = cfg.ctxMode === 'compacted-est' ? 38400 : 0;
    var compactedCtxPct = cfg.ctxMode === 'compacted-est' ? 15 : 0;

    var stepTps =
      cfg.speedMode === 'normal' || cfg.speedMode === 'step-only' ? Number(cfg.tps) + 0.4 : null;
    var sessionAvgTps = cfg.speedMode === 'normal' ? Math.max(12, Number((cfg.tps * 0.88).toFixed(1))) : null;
    var speedReason =
      cfg.speedMode === 'short_timing'
        ? 'short_timing'
        : cfg.speedMode === 'canceled'
        ? 'canceled'
        : '';

    var st = {
      pendingKind: 'idle',
      pendingRetrying: false,
      retryReason: '',
      lastErrorMsg: '',
      totalSteps: 18,
      totalGenerations: 12,
      lastModelLabel: 'Gemini 4 Neon (High)'
    };
    var probe = {
      live: {
        hasProvider: true,
        matched: true,
        aspStatus: 1,
        effRunStatus: 1,
        hasTrajectory: true,
        execCase: '',
        loadingText: '',
        stopBtnActive: false,
        lastStepErrorMsg: ''
      },
      curModel: 'Gemini 4 Neon (High)',
      forceWaitSec: 0,
      forceUnconnSec: 0,
      forceLastHbOffsetMs: 0,
      forceOnline: true
    };
    var noDataFallback = false;

    switch (cfg.presetId) {
      case 'running-llm':
        st.pendingKind = 'llm';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = 8;
        break;
      case 'running-compact':
        st.pendingKind = 'compact';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = 12;
        break;
      case 'running-tool':
        st.pendingKind = 'tool';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = 9;
        break;
      case 'slow-unconn':
        probe.live.aspStatus = 0;
        probe.live.hasTrajectory = false;
        probe.forceUnconnSec = Math.max(3, Math.min(11, cfg.unconnSec));
        break;
      case 'slow-retry':
        st.pendingKind = 'llm';
        st.pendingRetrying = true;
        st.retryReason = cfg.retryReason;
        probe.live.effRunStatus = 2;
        probe.live.execCase = 'modelRequest';
        probe.live.execAttempt = 2;
        probe.live.execMaxAttempts = 5;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = 19;
        break;
      case 'slow-wait-llm':
        st.pendingKind = 'llm';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = Math.max(60, cfg.waitSec);
        break;
      case 'slow-wait-switched':
        st.pendingKind = 'llm';
        probe.curModel = 'Claude Sonnet 4.6 (Thinking)';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = Math.max(60, cfg.waitSec);
        break;
      case 'slow-wait-compact':
        st.pendingKind = 'compact';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = Math.max(60, cfg.waitSec);
        break;
      case 'slow-wait-tool':
        st.pendingKind = 'tool';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = Math.max(60, cfg.waitSec);
        break;
      case 'error-offline':
        probe.forceOnline = false;
        break;
      case 'error-unconn':
        probe.live.aspStatus = 0;
        probe.live.hasTrajectory = false;
        probe.forceUnconnSec = Math.max(12, cfg.unconnSec < 12 ? 18 : cfg.unconnSec);
        break;
      case 'error-api':
        st.lastErrorMsg = cfg.apiErrorText;
        break;
      case 'error-daemon':
        probe.forceLastHbOffsetMs = 125000;
        break;
      case 'fallback-nodata':
        noDataFallback = true;
        st.pendingKind = 'llm';
        probe.live.effRunStatus = 2;
        probe.live.stopBtnActive = true;
        probe.forceWaitSec = 6;
        break;
      default:
        break;
    }

    var bdScale = lastCtx > 0 ? lastCtx / 112300 : 0;
    var contextBreakdown = !compactedPending && lastCtx > 0
      ? {
          toolResults: Math.round(50800 * bdScale),
          assistant: Math.round(19800 * bdScale),
          systemPrompt: Math.round(10200 * bdScale),
          systemTools: Math.round(8900 * bdScale),
          userRules: Math.round(7400 * bdScale),
          checkpoint: cfg.compactionCount > 0 ? Math.round(6800 * bdScale) : 0,
          skills: Math.round(2900 * bdScale),
          subagent: Math.round(2200 * bdScale),
          userInput: Math.round(1900 * bdScale),
          mcpTools: Math.round(1400 * bdScale)
        }
      : null;

    var stats = {
      genIdx: 12,
      tps: stepTps != null ? Math.round(stepTps) : null,
      stepTps: stepTps,
      sessionAvgTps: sessionAvgTps,
      speedReason: speedReason,
      ttft: cfg.hasTtft ? 1.42 : null,
      streamDur: 11.84,
      totDur: 13.26,
      ctx: lastCtx,
      contextBreakdown: contextBreakdown,
      inTok: inTok,
      cacheWrite: cacheWrite,
      cacheRead: cacheRead,
      outTok: 1640,
      thinkTok: 580,
      respTok: 1060,
      contextLimit: limit,
      limitStr: '256k',
      remainCtx: compactedPending && compactedCtx > 0 ? limit - compactedCtx : remainCtx,
      ctxPct: ctxPct,
      compactedPending: compactedPending,
      compactSummaryKb: compactedPending ? 18.4 : 0,
      compactedCtx: compactedCtx,
      compactedStaticCtx: compactedCtx > 0 ? 24200 : 0,
      compactedSummaryTok: compactedCtx > 0 ? 14200 : 0,
      compactedCtxPct: compactedCtxPct,
      compactionCount: cfg.compactionCount,
      compactingNow: st.pendingKind === 'compact',
      generatingPending: st.pendingKind !== 'idle',
      pendingRetrying: st.pendingRetrying,
      lastErrorMsg: st.lastErrorMsg,
      stepCacheRate: stepCacheNum.toFixed(1) + '%',
      sessionCacheRate: cacheRateNum.toFixed(1) + '%',
      turnSteps: cfg.multiStepTurn ? 5 : 1,
      turnOut: 4920,
      turnThink: 1840,
      turnResp: 3080,
      turnDur: 34.6,
      userStepsCount: 4,
      validCount: 12,
      totalIn: cfg.zeroCache ? 186000 : 82400,
      totalCacheWrite: cfg.hasCacheWrite ? 46200 : 0,
      totalCache: cfg.zeroCache ? 0 : 614800,
      totalPrompt: cfg.zeroCache ? 186000 : 697200 + (cfg.hasCacheWrite ? 46200 : 0),
      totalOut: 19840,
      totalThink: 7120,
      totalResp: 12720
    };

    function buildMockQuotaPayload() {
      if (cfg.quotaPreset === 'off') return null;
      var now = Date.now();
      var wkReset = new Date(now + (4 * 24 + 21) * 3600000).toISOString();
      var h5Reset = new Date(now + (4 * 60 + 13) * 60000).toISOString();
      var moReset = new Date(now + 22 * 86400000).toISOString();
      var argonReset = new Date(now + (3 * 24 + 18) * 3600000).toISOString();
      var acctGemWk = cfg.quotaTrackAcct
        ? { selfUsedPct: 12.4, externalUsedPct: 13.6, baselineUsedPct: 0, localTokens: 184000, localCalls: 14, externalDetected: true }
        : null;
      var acctGem5h = cfg.quotaTrackAcct
        ? { selfUsedPct: 5.0, externalUsedPct: 0, baselineUsedPct: 0, localTokens: 42000, localCalls: 4, externalDetected: false }
        : null;
      var acctArgon = cfg.quotaTrackAcct
        ? { selfUsedPct: 20.0, externalUsedPct: 14.0, baselineUsedPct: 0, localTokens: 96000, localCalls: 6, externalDetected: true }
        : null;

      if (cfg.quotaPreset === 'free-monthly') {
        return {
          available: true,
          isStale: false,
          fetchedAtMs: now,
          trackAccountUsage: cfg.quotaTrackAcct,
          account: { tierBadge: 'Google AI Free', emailMasked: 'fl***na@gmail.com' },
          pools: [
            {
              poolKey: 'Gemini',
              poolLabel: 'Gemini 模型',
              isAvailable: true,
              has5h: false,
              hasLong: true,
              shortWindow: null,
              longWindow: {
                windowKind: 'monthly',
                periodDays: 30,
                remainingPct: 82,
                usedPct: 18,
                resetTime: moReset,
                accountUsage: acctGemWk
              }
            },
            {
              poolKey: 'Claude & GPT',
              poolLabel: 'Claude 与 GPT 模型',
              isAvailable: true,
              has5h: false,
              hasLong: true,
              shortWindow: null,
              longWindow: {
                windowKind: 'weekly',
                periodDays: 7,
                remainingPct: 60,
                usedPct: 40,
                resetTime: wkReset
              }
            }
          ]
        };
      }

      var pools = [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini 模型',
          isAvailable: true,
          has5h: true,
          hasLong: true,
          longWindow: {
            windowKind: 'weekly',
            periodDays: 7,
            remainingPct: 74,
            usedPct: 26,
            resetTime: wkReset,
            accountUsage: acctGemWk
          },
          shortWindow: {
            windowKind: '5h',
            remainingPct: 95,
            usedPct: 5,
            resetTime: h5Reset,
            accountUsage: acctGem5h
          }
        },
        {
          poolKey: 'Claude & GPT',
          poolLabel: 'Claude 与 GPT 模型',
          isAvailable: true,
          has5h: true,
          hasLong: true,
          longWindow: {
            windowKind: 'weekly',
            periodDays: 7,
            remainingPct: 100,
            usedPct: 0,
            resetTime: null
          },
          shortWindow: {
            windowKind: '5h',
            remainingPct: 100,
            usedPct: 0,
            resetTime: null
          }
        }
      ];

      if (cfg.quotaPreset === 'pro') {
        pools.push({
          poolKey: 'Argon',
          poolLabel: 'Gemini 4 Argon',
          isAvailable: true,
          has5h: false,
          hasLong: true,
          shortWindow: null,
          longWindow: {
            windowKind: 'weekly',
            periodDays: 7,
            remainingPct: 66,
            usedPct: 34,
            resetTime: argonReset,
            accountUsage: acctArgon
          }
        });
      }

      return {
        available: true,
        isStale: false,
        fetchedAtMs: now,
        trackAccountUsage: cfg.quotaTrackAcct,
        account: {
          tierBadge: cfg.quotaPreset === 'ultra' ? 'Google AI Ultra · 5x' : 'Google AI Pro',
          emailMasked: 'fl***na@gmail.com'
        },
        pools: pools
      };
    }

    return {
      theme: window.StudioApp ? window.StudioApp.getTheme() : 'light',
      boxWidth: cfg.boxWidth,
      curModel: probe.curModel,
      cacheMode: cfg.cacheMode,
      i18nOn: cfg.i18nOn,
      quotaOn: cfg.quotaPreset !== 'off',
      quotaConfig: {
        dailyBudget: {
          enabled: cfg.quotaDailyMode !== 'off',
          mode: cfg.quotaDailyMode === 'custom' ? 'custom' : 'even',
          weights: [10, 10, 10, 10, 10, 25, 25]
        },
        trackAccountUsage: cfg.quotaTrackAcct
      },
      quotaPayload: buildMockQuotaPayload(),
      popoverMode: cfg.popoverMode,
      noDataFallback: noDataFallback,
      status: st,
      stats: stats,
      probe: probe
    };
  }

  function postState() {
    if (!ready) return;
    var frame = document.getElementById('frame-composer');
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage({ type: 'studio-apply-state', state: buildPayloadState() }, '*');
    var badge = document.getElementById('composer-state-badge');
    var found = STATUS_PRESETS.find(function (p) { return p.id === cfg.presetId; });
    if (badge && found) badge.textContent = found.label;
  }

  function renderControls() {
    var root = document.getElementById('controls-composer');
    if (!root) return;

    var presetBtnsHtml = STATUS_PRESETS.map(function (p) {
      return (
        '<button type="button" class="preset-btn' + (cfg.presetId === p.id ? ' is-active' : '') + '" data-preset="' + p.id + '">' +
        '<span class="tone-dot" data-tone="' + p.tone + '"></span>' +
        '<span>' + p.label + '</span>' +
        '</button>'
      );
    }).join('');

    root.innerHTML =
      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>浮窗展示形态</span></div>' +
        '<div class="seg" style="width:100%;justify-content:space-between;">' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'hidden' ? ' is-active' : '') + '" data-pop="hidden">收起</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'l1' ? ' is-active' : '') + '" data-pop="l1">L1 摘要</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'l2' ? ' is-active' : '') + '" data-pop="l2">L2 详情</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'prefs' ? ' is-active' : '') + '" data-pop="prefs">偏好</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'l2+prefs' ? ' is-active' : '') + '" data-pop="l2+prefs">全开</button>' +
        '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>四态状态机（全部分支）</span><span>15 态</span></div>' +
        '<div class="preset-grid">' + presetBtnsHtml + '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>动效专项测试</span></div>' +
        '<div class="ctrl-btn-row">' +
          '<button type="button" class="btn-primary" id="btn-roll-up">滚动数字 ↑</button>' +
          '<button type="button" class="btn-subtle" id="btn-roll-down">滚动数字 ↓</button>' +
          '<button type="button" class="btn-subtle" id="btn-morph-cycle">' + (morphTimer ? '停止图标形变' : '四态图标形变巡检') + '</button>' +
        '</div>' +
        '<p class="ctrl-note">点击上方按钮可实时观察 Odometer 逐位上下滚动、进度条分段过渡与同拓扑 SVG 状态图标连续形变。</p>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>上下文与数据变体</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">上下文状态</span>' +
          '<select class="ctrl-select" style="width:176px;" id="sel-ctx-mode">' +
            '<option value="normal"' + (cfg.ctxMode === 'normal' ? ' selected' : '') + '>正常水位</option>' +
            '<option value="warn"' + (cfg.ctxMode === 'warn' ? ' selected' : '') + '>偏高警告 (81%)</option>' +
            '<option value="crit"' + (cfg.ctxMode === 'crit' ? ' selected' : '') + '>临界告警 (94%)</option>' +
            '<option value="compacted-est"' + (cfg.ctxMode === 'compacted-est' ? ' selected' : '') + '>已压缩（含估算）</option>' +
            '<option value="compacted-pending"' + (cfg.ctxMode === 'compacted-pending' ? ' selected' : '') + '>已压缩（待更新）</option>' +
          '</select>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">速度样本状态</span>' +
          '<select class="ctrl-select" style="width:176px;" id="sel-speed-mode">' +
            '<option value="normal"' + (cfg.speedMode === 'normal' ? ' selected' : '') + '>单步 + 会话均速</option>' +
            '<option value="step-only"' + (cfg.speedMode === 'step-only' ? ' selected' : '') + '>仅单步速度</option>' +
            '<option value="short_timing"' + (cfg.speedMode === 'short_timing' ? ' selected' : '') + '>耗时过短 (--)</option>' +
            '<option value="canceled"' + (cfg.speedMode === 'canceled' ? ' selected' : '') + '>已取消 (--)</option>' +
            '<option value="none"' + (cfg.speedMode === 'none' ? ' selected' : '') + '>暂无样本 (--)</option>' +
          '</select>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">缓存命中口径</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.cacheMode === 'session' ? ' is-active' : '') + '" data-cache-mode="session">会话</button>' +
            '<button type="button" class="seg-btn' + (cfg.cacheMode === 'step' ? ' is-active' : '') + '" data-cache-mode="step">单步</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">含写缓存分段 (3 段条)</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.hasCacheWrite ? 'true' : 'false') + '" data-toggle="hasCacheWrite"><span class="switch-thumb"></span></button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">多步本轮合计条 (5 步)</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.multiStepTurn ? 'true' : 'false') + '" data-toggle="multiStepTurn"><span class="switch-thumb"></span></button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">展示 TTFT 耗时</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.hasTtft ? 'true' : 'false') + '" data-toggle="hasTtft"><span class="switch-thumb"></span></button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">零缓存命中 (0.0%)</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.zeroCache ? 'true' : 'false') + '" data-toggle="zeroCache"><span class="switch-thumb"></span></button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">模型额度订阅预设</span>' +
          '<select class="ctrl-select" style="width:176px;" id="sel-quota-preset">' +
            '<option value="pro"' + (cfg.quotaPreset === 'pro' ? ' selected' : '') + '>Pro（4 条 + Argon 整行）</option>' +
            '<option value="ultra"' + (cfg.quotaPreset === 'ultra' ? ' selected' : '') + '>Ultra 5x（双列 4 条）</option>' +
            '<option value="free-monthly"' + (cfg.quotaPreset === 'free-monthly' ? ' selected' : '') + '>免费/月限（自动隐藏 5h）</option>' +
            '<option value="off"' + (cfg.quotaPreset === 'off' ? ' selected' : '') + '>关闭额度区块</option>' +
          '</select>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">周额度每日参考线</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.quotaDailyMode === 'off' ? ' is-active' : '') + '" data-quota-daily="off">关闭</button>' +
            '<button type="button" class="seg-btn' + (cfg.quotaDailyMode === 'even' ? ' is-active' : '') + '" data-quota-daily="even">均分</button>' +
            '<button type="button" class="seg-btn' + (cfg.quotaDailyMode === 'custom' ? ' is-active' : '') + '" data-quota-daily="custom">自定义</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">追踪当前账号（家人群组）</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.quotaTrackAcct ? 'true' : 'false') + '" data-toggle="quotaTrackAcct"><span class="switch-thumb"></span></button>' +
        '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>数值微调</span></div>' +
        '<div class="ctrl-slider-wrap">' +
          '<div class="ctrl-slider-top"><span>生成速度 (t/s)</span><span class="ctrl-row-val" id="val-tps">' + cfg.tps + '</span></div>' +
          '<input type="range" class="ctrl-slider" id="rng-tps" min="8" max="240" value="' + cfg.tps + '" />' +
        '</div>' +
        '<div class="ctrl-slider-wrap">' +
          '<div class="ctrl-slider-top"><span>上下文占比 (%)</span><span class="ctrl-row-val" id="val-ctx">' + cfg.ctxPct + '%</span></div>' +
          '<input type="range" class="ctrl-slider" id="rng-ctx" min="2" max="98" value="' + cfg.ctxPct + '" />' +
        '</div>' +
        '<div class="ctrl-slider-wrap">' +
          '<div class="ctrl-slider-top"><span>会话缓存命中率 (%)</span><span class="ctrl-row-val" id="val-cache">' + cfg.cachePct + '%</span></div>' +
          '<input type="range" class="ctrl-slider" id="rng-cache" min="0" max="99" step="0.5" value="' + cfg.cachePct + '" />' +
        '</div>' +
        '<div class="ctrl-slider-wrap">' +
          '<div class="ctrl-slider-top"><span>等待时长 (秒)</span><span class="ctrl-row-val" id="val-wait">' + cfg.waitSec + 's</span></div>' +
          '<input type="range" class="ctrl-slider" id="rng-wait" min="60" max="240" value="' + cfg.waitSec + '" />' +
        '</div>' +
      '</div>';

    root.querySelectorAll('[data-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        stopMorphCycle();
        cfg.presetId = btn.getAttribute('data-preset');
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-pop]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.popoverMode = btn.getAttribute('data-pop');
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-cache-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.cacheMode = btn.getAttribute('data-cache-mode');
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-toggle]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var k = btn.getAttribute('data-toggle');
        cfg[k] = !cfg[k];
        renderControls();
        postState();
      });
    });

    var selCtx = document.getElementById('sel-ctx-mode');
    if (selCtx) selCtx.addEventListener('change', function () { cfg.ctxMode = selCtx.value; postState(); });
    var selSpd = document.getElementById('sel-speed-mode');
    if (selSpd) selSpd.addEventListener('change', function () { cfg.speedMode = selSpd.value; postState(); });
    var selQuota = document.getElementById('sel-quota-preset');
    if (selQuota) selQuota.addEventListener('change', function () { cfg.quotaPreset = selQuota.value; postState(); });
    root.querySelectorAll('[data-quota-daily]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.quotaDailyMode = btn.getAttribute('data-quota-daily');
        renderControls();
        postState();
      });
    });

    var bindRange = function (id, valId, key, suffix) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', function () {
        cfg[key] = Number(el.value);
        if (key === 'ctxPct') cfg.ctxMode = 'normal';
        var vEl = document.getElementById(valId);
        if (vEl) vEl.textContent = el.value + (suffix || '');
        postState();
      });
    };
    bindRange('rng-tps', 'val-tps', 'tps', '');
    bindRange('rng-ctx', 'val-ctx', 'ctxPct', '%');
    bindRange('rng-cache', 'val-cache', 'cachePct', '%');
    bindRange('rng-wait', 'val-wait', 'waitSec', 's');

    var btnUp = document.getElementById('btn-roll-up');
    if (btnUp) {
      btnUp.addEventListener('click', function () {
        cfg.speedMode = 'normal';
        cfg.ctxMode = 'normal';
        cfg.zeroCache = false;
        cfg.tps = Math.min(220, cfg.tps + Math.floor(14 + Math.random() * 28));
        cfg.ctxPct = Math.min(96, cfg.ctxPct + Math.floor(6 + Math.random() * 14));
        cfg.cachePct = Number(Math.min(99.2, cfg.cachePct + 3.4).toFixed(1));
        renderControls();
        postState();
      });
    }
    var btnDown = document.getElementById('btn-roll-down');
    if (btnDown) {
      btnDown.addEventListener('click', function () {
        cfg.speedMode = 'normal';
        cfg.ctxMode = 'normal';
        cfg.zeroCache = false;
        cfg.tps = Math.max(14, cfg.tps - Math.floor(12 + Math.random() * 26));
        cfg.ctxPct = Math.max(8, cfg.ctxPct - Math.floor(6 + Math.random() * 14));
        cfg.cachePct = Number(Math.max(12.5, cfg.cachePct - 5.2).toFixed(1));
        renderControls();
        postState();
      });
    }
    var btnMorph = document.getElementById('btn-morph-cycle');
    if (btnMorph) {
      btnMorph.addEventListener('click', function () {
        if (morphTimer) {
          stopMorphCycle();
        } else {
          startMorphCycle();
        }
        renderControls();
      });
    }
  }

  function stopMorphCycle() {
    if (morphTimer) {
      clearInterval(morphTimer);
      morphTimer = 0;
    }
  }

  function startMorphCycle() {
    stopMorphCycle();
    var seq = ['idle', 'running-llm', 'slow-retry', 'error-api', 'running-compact', 'idle'];
    var idx = 0;
    var step = function () {
      cfg.presetId = seq[idx % seq.length];
      idx++;
      renderControls();
      postState();
    };
    step();
    morphTimer = setInterval(step, 1500);
  }

  window.StageComposer = {
    init: function () {
      renderControls();
      document.querySelectorAll('[data-composer-width]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          cfg.boxWidth = Number(btn.getAttribute('data-composer-width')) || 640;
          document.querySelectorAll('[data-composer-width]').forEach(function (b) {
            b.classList.toggle('is-active', b === btn);
          });
          postState();
        });
      });
      var btnRel = document.getElementById('btn-reload-composer');
      if (btnRel) btnRel.addEventListener('click', function () { window.StageComposer.reloadFrame(); });
    },
    onReady: function () {
      ready = true;
      postState();
    },
    onThemeChange: function () { postState(); },
    onConfigPatch: function (patch) {
      if (!patch || typeof patch !== 'object') return;
      if (patch.telemetryCacheMode) cfg.cacheMode = patch.telemetryCacheMode;
      if (patch.modules && typeof patch.modules.i18n === 'boolean') cfg.i18nOn = patch.modules.i18n;
      renderControls();
      postState();
    },
    sync: function () { postState(); },
    hotCss: function () {
      var frame = document.getElementById('frame-composer');
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'studio-hot-css' }, '*');
    },
    reloadFrame: function () {
      ready = false;
      var frame = document.getElementById('frame-composer');
      if (frame) frame.src = '/live/composer-stage.html?t=' + Date.now();
    }
  };
})();
