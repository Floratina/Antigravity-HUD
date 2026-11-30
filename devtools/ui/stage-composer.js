/* ============================================================================
 * devtools/ui/stage-composer.js — Status Pill (Bottom / Top-Right) & L1/L2
 * Popover Full State Lab
 * Covers all 4-state status machine branches, top-right & bottom placements,
 * 10-channel context breakdown + realistic randomizer, legacy bar fallback,
 * full model quota presets/tones/daily ticks/family tracking, odometer rolling,
 * and SVG status icon morphing.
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
    { id: 'fallback-nodata', label: '边界 · 无数据活跃降级', tone: 'run' },
    { id: 'fallback-nodata-err', label: '边界 · 无数据异常降级', tone: 'err' }
  ];

  var BREAKDOWN_KEYS = [
    'toolResults',
    'assistant',
    'systemPrompt',
    'systemTools',
    'userRules',
    'checkpoint',
    'skills',
    'subagent',
    'userInput',
    'mcpTools'
  ];

  var DEFAULT_BREAKDOWN_BASE = {
    toolResults: 50800,
    assistant: 19800,
    systemPrompt: 10200,
    systemTools: 8900,
    userRules: 7400,
    checkpoint: 6800,
    skills: 2900,
    subagent: 2200,
    userInput: 1900,
    mcpTools: 1400
  };

  var STORAGE_KEY = 'ag-studio-cfg-composer-v1';

  var DEFAULT_CFG = {
    presetId: 'idle',
    telemetryPosition: 'bottom', // bottom | top-right
    popoverMode: 'l1',           // hidden | l1 | l2 | prefs | l2+prefs
    boxWidth: 640,
    cacheMode: 'session',
    i18nOn: true,
    contextLimit: 256000,        // 200000 | 256000 | 512000 | 1000000
    ctxMode: 'normal',           // normal | warn | crit | compacted-est | compacted-pending
    ctxBreakdownMode: 'channels',// channels | legacy
    customBreakdownRatios: null, // null = default baseline, or { key: fraction } summing to 1
    customBreakdownTag: '',      // brief human-readable profile tag after randomization
    hasCacheWrite: false,
    multiStepTurn: true,
    speedMode: 'normal',         // normal | step-only | short_timing | canceled | none
    hasTtft: true,
    zeroCache: false,
    compactionCount: 1,
    quotaPreset: 'pro',          // pro | pro-extra-2 | pro-extra-3 | ultra-5x | ultra-20x | free-monthly | partial-empty | off
    quotaHealth: 'healthy',      // healthy | mixed | warn | crit | exhausted
    quotaStale: false,
    quotaResetTimeFormat: 'countdown', // countdown | timestamp
    quotaDailyMode: 'even',      // off | even | custom
    quotaTrackAcct: false,
    tps: 68,
    ctxPct: 52,
    cachePct: 89.5,
    waitSec: 78,
    unconnSec: 6,
    retryReason: 'Model unavailable · 第 2/5 次重试',
    apiErrorText: 'HTTP 429: Resource exhausted (quota exceeded)'
  };

  function createDefaultCfg() {
    return JSON.parse(JSON.stringify(DEFAULT_CFG));
  }

  function loadSavedCfg() {
    var base = createDefaultCfg();
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return base;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return base;
      Object.keys(base).forEach(function (k) {
        if (!Object.prototype.hasOwnProperty.call(saved, k)) return;
        var val = saved[k];
        if (k === 'customBreakdownRatios') {
          if (val === null || (val && typeof val === 'object' && !Array.isArray(val))) {
            base[k] = val;
          }
          return;
        }
        if (typeof base[k] === typeof val) {
          if (typeof val === 'number' && !Number.isFinite(val)) return;
          base[k] = val;
        }
      });
      if (!STATUS_PRESETS.some(function (p) { return p.id === base.presetId; })) {
        base.presetId = DEFAULT_CFG.presetId;
      }
      if (base.telemetryPosition !== 'top-right') base.telemetryPosition = 'bottom';
      if (['hidden', 'l1', 'l2', 'prefs', 'l2+prefs'].indexOf(base.popoverMode) < 0) {
        base.popoverMode = 'l1';
      }
      if ([290, 360, 640, 860].indexOf(base.boxWidth) < 0) base.boxWidth = 640;
      if ([200000, 256000, 512000, 1000000].indexOf(base.contextLimit) < 0) base.contextLimit = 256000;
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
  var morphTimer = 0;

  function randBetween(min, max) {
    return min + Math.random() * (max - min);
  }

  function formatLimitStr(limit) {
    if (limit >= 1000000) return '1M';
    return Math.round(limit / 1000) + 'k';
  }

  function getEffectiveCtxPct() {
    if (cfg.ctxMode === 'crit') return 94;
    if (cfg.ctxMode === 'warn') return 81;
    return cfg.ctxPct;
  }

  // Generate realistic 10-channel proportions anchored to current lastCtx so
  // static overhead stays within believable token bounds while dynamic channels
  // reflect real agent sessions (tool-heavy, discussion-heavy, or multi-subagent).
  function randomizeContextBreakdown() {
    var total = Math.max(2000, Math.round((cfg.contextLimit * getEffectiveCtxPct()) / 100));

    var rawStatic = {
      systemPrompt: randBetween(7800, 14200),
      systemTools: randBetween(6200, 13200),
      userRules: randBetween(2000, 10800),
      skills: Math.random() < 0.85 ? randBetween(1100, 5200) : 0,
      mcpTools: Math.random() < 0.72 ? randBetween(600, 4200) : 0
    };
    var rawStaticSum =
      rawStatic.systemPrompt +
      rawStatic.systemTools +
      rawStatic.userRules +
      rawStatic.skills +
      rawStatic.mcpTools;

    var staticCap = total < 65000 ? Math.min(total * 0.56, 40000) : Math.min(total * 0.38, 46000);
    var staticScale = rawStaticSum > staticCap && rawStaticSum > 0 ? (staticCap * randBetween(0.76, 0.97)) / rawStaticSum : 1;

    var alloc = {};
    var staticSum = 0;
    ['systemPrompt', 'systemTools', 'userRules', 'skills', 'mcpTools'].forEach(function (k) {
      var v = Math.round(rawStatic[k] * staticScale);
      alloc[k] = v;
      staticSum += v;
    });

    var dynBudget = Math.max(0, total - staticSum);
    var roll = Math.random();
    var archetypeTag = '工具密集型';
    var dynW;

    if (roll < 0.52) {
      archetypeTag = '工具密集型';
      dynW = {
        toolResults: randBetween(0.48, 0.68),
        assistant: randBetween(0.18, 0.32),
        userInput: randBetween(0.03, 0.09),
        subagent: Math.random() < 0.62 ? randBetween(0.02, 0.10) : 0,
        checkpoint: cfg.compactionCount > 0 ? randBetween(0.06, 0.15) : 0
      };
    } else if (roll < 0.80) {
      archetypeTag = '长回复讨论型';
      dynW = {
        toolResults: randBetween(0.24, 0.42),
        assistant: randBetween(0.36, 0.54),
        userInput: randBetween(0.06, 0.16),
        subagent: Math.random() < 0.45 ? randBetween(0.02, 0.08) : 0,
        checkpoint: cfg.compactionCount > 0 ? randBetween(0.06, 0.15) : 0
      };
    } else {
      archetypeTag = '子代理协作型';
      dynW = {
        toolResults: randBetween(0.34, 0.50),
        assistant: randBetween(0.20, 0.32),
        userInput: randBetween(0.03, 0.09),
        subagent: randBetween(0.10, 0.22),
        checkpoint: cfg.compactionCount > 0 ? randBetween(0.05, 0.13) : 0
      };
    }

    var dynWSum = 0;
    Object.keys(dynW).forEach(function (k) { dynWSum += dynW[k]; });
    Object.keys(dynW).forEach(function (k) {
      alloc[k] = dynWSum > 0 ? Math.round((dynW[k] / dynWSum) * dynBudget) : 0;
    });

    var ratios = {};
    var actualSum = 0;
    BREAKDOWN_KEYS.forEach(function (k) { actualSum += alloc[k] || 0; });
    if (actualSum <= 0) actualSum = 1;
    BREAKDOWN_KEYS.forEach(function (k) {
      ratios[k] = (alloc[k] || 0) / actualSum;
    });

    cfg.customBreakdownRatios = ratios;
    cfg.customBreakdownTag = archetypeTag;
    cfg.ctxBreakdownMode = 'channels';
    if (cfg.ctxMode === 'compacted-est' || cfg.ctxMode === 'compacted-pending') {
      cfg.ctxMode = 'normal';
    }
  }

  function buildContextBreakdown(lastCtx, compactedPending) {
    if (compactedPending || cfg.ctxBreakdownMode === 'legacy' || lastCtx <= 0) {
      return null;
    }

    var rawWeights = {};
    var sumW = 0;
    if (cfg.customBreakdownRatios) {
      BREAKDOWN_KEYS.forEach(function (k) {
        var w = Number(cfg.customBreakdownRatios[k]) || 0;
        if (k === 'checkpoint' && cfg.compactionCount <= 0) w = 0;
        rawWeights[k] = w;
        sumW += w;
      });
    } else {
      BREAKDOWN_KEYS.forEach(function (k) {
        var w = Number(DEFAULT_BREAKDOWN_BASE[k]) || 0;
        if (k === 'checkpoint' && cfg.compactionCount <= 0) w = 0;
        rawWeights[k] = w;
        sumW += w;
      });
    }
    if (sumW <= 0) return null;

    var out = {};
    var acc = 0;
    var maxKey = 'toolResults';
    var maxVal = -1;
    BREAKDOWN_KEYS.forEach(function (k) {
      var v = rawWeights[k] > 0 ? Math.round((rawWeights[k] / sumW) * lastCtx) : 0;
      out[k] = v;
      acc += v;
      if (v > maxVal) {
        maxVal = v;
        maxKey = k;
      }
    });
    // Reconcile rounding residual so sum(channels) === lastCtx exactly
    if (acc !== lastCtx) {
      out[maxKey] = Math.max(0, (out[maxKey] || 0) + (lastCtx - acc));
    }
    return out;
  }

  function makeAcctUsage(usedPct, kind) {
    if (!cfg.quotaTrackAcct) return null;
    var u = Math.max(0, Math.min(100, Number(usedPct) || 0));
    if (u < 0.1) {
      return {
        selfUsedPct: 0,
        externalUsedPct: 0,
        baselineUsedPct: 0,
        localTokens: 0,
        localCalls: 0,
        externalDetected: false
      };
    }
    if (kind === 'self-only') {
      return {
        selfUsedPct: Number(u.toFixed(1)),
        externalUsedPct: 0,
        baselineUsedPct: 0,
        localTokens: Math.round(u * 8200),
        localCalls: Math.max(1, Math.round(u * 0.6)),
        externalDetected: false
      };
    }
    if (kind === 'baseline') {
      var selfB = Number((u * 0.42).toFixed(1));
      var baseB = Number(Math.max(0, u - selfB).toFixed(1));
      return {
        selfUsedPct: selfB,
        externalUsedPct: 0,
        baselineUsedPct: baseB,
        localTokens: Math.round(selfB * 9400),
        localCalls: Math.max(1, Math.round(selfB * 0.7)),
        externalDetected: false
      };
    }
    var selfP = Number((u * 0.48).toFixed(1));
    var extP = Number(Math.max(0, u - selfP).toFixed(1));
    return {
      selfUsedPct: selfP,
      externalUsedPct: extP,
      baselineUsedPct: 0,
      localTokens: Math.round(selfP * 11200),
      localCalls: Math.max(1, Math.round(selfP * 0.85)),
      externalDetected: extP >= 0.1
    };
  }

  function buildMockQuotaPayload() {
    if (cfg.quotaPreset === 'off') return null;
    var now = Date.now();
    var wkReset = new Date(now + (4 * 24 + 21) * 3600000).toISOString();
    var h5Reset = new Date(now + (4 * 60 + 13) * 60000).toISOString();
    var moReset = new Date(now + 22 * 86400000).toISOString();
    var argonReset = new Date(now + (3 * 24 + 18) * 3600000).toISOString();
    var soonReset = new Date(now + 28 * 60000).toISOString();

    // Determine remaining percentages across the health modes so all 3 CSS tones
    // (normal / is-warn <=30% / is-crit <=15% / 0% exhausted / 100% full) can be inspected.
    var levels = {
      gemLong: 74,
      gem5h: 95,
      tpLong: 100,
      tp5h: 100,
      argonLong: 66,
      freeMo: 82,
      freeWk: 60
    };
    if (cfg.quotaHealth === 'mixed') {
      levels = {
        gemLong: 24,
        gem5h: 12,
        tpLong: 78,
        tp5h: 100,
        argonLong: 8.5,
        freeMo: 26,
        freeWk: 11
      };
    } else if (cfg.quotaHealth === 'warn') {
      levels = {
        gemLong: 26,
        gem5h: 22,
        tpLong: 29.5,
        tp5h: 18,
        argonLong: 21,
        freeMo: 28,
        freeWk: 19
      };
    } else if (cfg.quotaHealth === 'crit') {
      levels = {
        gemLong: 12,
        gem5h: 6.5,
        tpLong: 14,
        tp5h: 9,
        argonLong: 4,
        freeMo: 10,
        freeWk: 7
      };
    } else if (cfg.quotaHealth === 'exhausted') {
      levels = {
        gemLong: 0,
        gem5h: 0,
        tpLong: 0,
        tp5h: 0,
        argonLong: 0,
        freeMo: 0,
        freeWk: 0
      };
    }

    var makeBucket = function (kind, periodDays, remPct, resetIso, acctKind) {
      var used = Number(Math.max(0, Math.min(100, 100 - remPct)).toFixed(1));
      var effectiveReset = remPct >= 99.9 ? null : (cfg.quotaHealth === 'exhausted' && kind === '5h' ? soonReset : resetIso);
      return {
        windowKind: kind,
        periodDays: periodDays || undefined,
        remainingPct: remPct,
        usedPct: used,
        resetTime: effectiveReset,
        accountUsage: makeAcctUsage(used, acctKind)
      };
    };

    var makePool = function (key, label, windows) {
      var shortW = null;
      var longW = null;
      for (var i = 0; i < windows.length; i++) {
        if (windows[i].windowKind === '5h' && !shortW) shortW = windows[i];
        else if (windows[i].windowKind !== '5h' && !longW) longW = windows[i];
      }
      return {
        poolKey: key,
        poolLabel: label,
        isAvailable: windows.length > 0,
        has5h: Boolean(shortW),
        hasLong: Boolean(longW),
        shortWindow: shortW,
        longWindow: longW,
        windows: windows
      };
    };

    if (cfg.quotaPreset === 'free-monthly') {
      return {
        available: true,
        isStale: cfg.quotaStale,
        fetchedAtMs: now,
        trackAccountUsage: cfg.quotaTrackAcct,
        account: { tierBadge: 'Google AI Free', emailMasked: 'al***ra@example.com' },
        pools: [
          makePool('Gemini', 'Gemini 模型', [makeBucket('monthly', 30, levels.freeMo, moReset, 'family')]),
          makePool('Claude & GPT', 'Claude 与 GPT 模型', [makeBucket('weekly', 7, levels.freeWk, wkReset, 'baseline')])
        ]
      };
    }

    if (cfg.quotaPreset === 'partial-empty') {
      return {
        available: true,
        isStale: cfg.quotaStale,
        fetchedAtMs: now,
        trackAccountUsage: cfg.quotaTrackAcct,
        account: { tierBadge: 'Google AI Free', emailMasked: 'al***ra@example.com' },
        pools: [
          makePool('Gemini', 'Gemini 模型', [
            makeBucket('weekly', 7, levels.gemLong, wkReset, 'family'),
            makeBucket('5h', null, levels.gem5h, h5Reset, 'self-only')
          ])
        ]
      };
    }

    var pools = [
      makePool('Gemini', 'Gemini 模型', [
        makeBucket('weekly', 7, levels.gemLong, wkReset, 'family'),
        makeBucket('5h', null, levels.gem5h, h5Reset, 'self-only')
      ]),
      makePool('Claude & GPT', 'Claude 与 GPT 模型', [
        makeBucket('weekly', 7, levels.tpLong, wkReset, 'baseline'),
        makeBucket('5h', null, levels.tp5h, h5Reset, 'self-only')
      ])
    ];

    if (cfg.quotaPreset === 'pro') {
      pools.push(
        makePool('Gemini 4 Argon', 'Gemini 4 Argon', [
          makeBucket('weekly', 7, levels.argonLong, argonReset, 'family')
        ])
      );
    } else if (cfg.quotaPreset === 'pro-extra-2') {
      pools.push(
        makePool('Gemini 4 Carbon', 'Gemini 4 Carbon', [
          makeBucket('weekly', 7, levels.argonLong, argonReset, 'family'),
          makeBucket('5h', null, levels.gem5h, h5Reset, 'self-only')
        ])
      );
    } else if (cfg.quotaPreset === 'pro-extra-3') {
      pools.push(
        makePool('Gemini 4 Carbon', 'Gemini 4 Carbon', [
          makeBucket('monthly', 30, levels.freeMo, moReset, 'baseline'),
          makeBucket('weekly', 7, levels.argonLong, argonReset, 'family'),
          makeBucket('5h', null, levels.gem5h, h5Reset, 'self-only')
        ])
      );
    }

    var tierBadge =
      cfg.quotaPreset === 'ultra-20x'
        ? 'Google AI Ultra · 20x'
        : cfg.quotaPreset === 'ultra-5x'
        ? 'Google AI Ultra · 5x'
        : 'Google AI Pro';

    return {
      available: true,
      isStale: cfg.quotaStale,
      fetchedAtMs: now,
      trackAccountUsage: cfg.quotaTrackAcct,
      account: {
        tierBadge: tierBadge,
        emailMasked: 'al***ra@example.com'
      },
      pools: pools
    };
  }

  function buildPayloadState() {
    var limit = cfg.contextLimit || 256000;
    var limitStr = formatLimitStr(limit);
    var ctxPct = getEffectiveCtxPct();
    var lastCtx = Math.round((limit * ctxPct) / 100);
    var remainCtx = Math.max(0, limit - lastCtx);
    var cacheRateNum = cfg.zeroCache ? 0 : cfg.cachePct;
    var stepCacheNum = cfg.zeroCache ? 0 : Math.min(99.5, Math.max(0, Number((cacheRateNum + 4.2).toFixed(1))));
    var cacheRead = Math.round((lastCtx * stepCacheNum) / 100);
    var cacheWrite = cfg.hasCacheWrite ? Math.round(lastCtx * 0.14) : 0;
    var inTok = Math.max(400, lastCtx - cacheRead - cacheWrite);

    var compactedPending = cfg.ctxMode === 'compacted-est' || cfg.ctxMode === 'compacted-pending';
    var compactedCtx = cfg.ctxMode === 'compacted-est' ? Math.round(limit * 0.15) : 0;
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
      case 'fallback-nodata-err':
        noDataFallback = true;
        probe.live.lastStepErrorMsg = cfg.apiErrorText;
        break;
      default:
        break;
    }

    var contextBreakdown = buildContextBreakdown(lastCtx, compactedPending);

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
      limitStr: limitStr,
      remainCtx: compactedPending && compactedCtx > 0 ? limit - compactedCtx : remainCtx,
      ctxPct: ctxPct,
      compactedPending: compactedPending,
      compactSummaryKb: compactedPending ? 18.4 : 0,
      compactedCtx: compactedCtx,
      compactedStaticCtx: compactedCtx > 0 ? Math.round(compactedCtx * 0.63) : 0,
      compactedSummaryTok: compactedCtx > 0 ? Math.round(compactedCtx * 0.37) : 0,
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

    var curLang = window.StudioApp && window.StudioApp.getLanguage ? window.StudioApp.getLanguage() : 'zh-CN';
    return {
      theme: window.StudioApp ? window.StudioApp.getTheme() : 'light',
      language: curLang,
      telemetryPosition: cfg.telemetryPosition,
      boxWidth: cfg.boxWidth,
      curModel: probe.curModel,
      cacheMode: cfg.cacheMode,
      i18nOn: curLang !== 'en',
      quotaOn: cfg.quotaPreset !== 'off',
      quotaConfig: {
        resetTimeFormat: cfg.quotaResetTimeFormat === 'timestamp' ? 'timestamp' : 'countdown',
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

  function syncTopStageBarButtons() {
    document.querySelectorAll('[data-composer-pos]').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-composer-pos') === cfg.telemetryPosition);
    });
    document.querySelectorAll('[data-composer-width]').forEach(function (b) {
      b.classList.toggle('is-active', Number(b.getAttribute('data-composer-width')) === cfg.boxWidth);
    });
  }

  function postState() {
    saveCfg();
    syncTopStageBarButtons();
    if (!ready) return;
    var frame = document.getElementById('frame-composer');
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage({ type: 'studio-apply-state', state: buildPayloadState() }, '*');
    var badge = document.getElementById('composer-state-badge');
    var found = STATUS_PRESETS.find(function (p) { return p.id === cfg.presetId; });
    if (badge && found) {
      badge.textContent = (cfg.telemetryPosition === 'top-right' ? '右上角 · ' : '底部栏 · ') + found.label;
    }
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

    var effCtxPct = getEffectiveCtxPct();
    var effCtxTok = Math.round(((cfg.contextLimit || 256000) * effCtxPct) / 100).toLocaleString('en-US');

    root.innerHTML =
      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>位置与浮窗形态</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">仪表盘显示位置</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.telemetryPosition === 'bottom' ? ' is-active' : '') + '" data-pos-ctrl="bottom">对话框底部</button>' +
            '<button type="button" class="seg-btn' + (cfg.telemetryPosition === 'top-right' ? ' is-active' : '') + '" data-pos-ctrl="top-right">窗口右上角</button>' +
          '</div>' +
        '</div>' +
        '<div class="seg" style="width:100%;justify-content:space-between;">' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'hidden' ? ' is-active' : '') + '" data-pop="hidden">收起</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'l1' ? ' is-active' : '') + '" data-pop="l1">L1 摘要</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'l2' ? ' is-active' : '') + '" data-pop="l2">L2 详情</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'prefs' ? ' is-active' : '') + '" data-pop="prefs">偏好</button>' +
          '<button type="button" class="seg-btn' + (cfg.popoverMode === 'l2+prefs' ? ' is-active' : '') + '" data-pop="l2+prefs">全开</button>' +
        '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>四态状态机（全部分支）</span><span>' + STATUS_PRESETS.length + ' 态</span></div>' +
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
        '<div class="ctrl-sec-title"><span>模型额度显示（全状态）</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">订阅与池形态</span>' +
          '<select class="ctrl-select" style="width:184px;" id="sel-quota-preset">' +
            '<option value="pro"' + (cfg.quotaPreset === 'pro' ? ' selected' : '') + '>Pro（双列 + 额外单窗口池）</option>' +
            '<option value="pro-extra-2"' + (cfg.quotaPreset === 'pro-extra-2' ? ' selected' : '') + '>动态额外池（2 窗口并排）</option>' +
            '<option value="pro-extra-3"' + (cfg.quotaPreset === 'pro-extra-3' ? ' selected' : '') + '>动态额外池（3 窗口 2+1）</option>' +
            '<option value="ultra-5x"' + (cfg.quotaPreset === 'ultra-5x' ? ' selected' : '') + '>Ultra 5x（双列 4 条）</option>' +
            '<option value="ultra-20x"' + (cfg.quotaPreset === 'ultra-20x' ? ' selected' : '') + '>Ultra 20x（双列 4 条）</option>' +
            '<option value="free-monthly"' + (cfg.quotaPreset === 'free-monthly' ? ' selected' : '') + '>Free（双列：月限+周限）</option>' +
            '<option value="partial-empty"' + (cfg.quotaPreset === 'partial-empty' ? ' selected' : '') + '>Free 仅 Gemini（独占一行）</option>' +
            '<option value="off"' + (cfg.quotaPreset === 'off' ? ' selected' : '') + '>关闭额度区块</option>' +
          '</select>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">额度水位样本</span>' +
          '<select class="ctrl-select" style="width:184px;" id="sel-quota-health">' +
            '<option value="healthy"' + (cfg.quotaHealth === 'healthy' ? ' selected' : '') + '>充裕（高余量 + 满额）</option>' +
            '<option value="mixed"' + (cfg.quotaHealth === 'mixed' ? ' selected' : '') + '>混合水位（高 / 中 / 低）</option>' +
            '<option value="warn"' + (cfg.quotaHealth === 'warn' ? ' selected' : '') + '>偏低（20%–30%）</option>' +
            '<option value="crit"' + (cfg.quotaHealth === 'crit' ? ' selected' : '') + '>低余量（≤15%）</option>' +
            '<option value="exhausted"' + (cfg.quotaHealth === 'exhausted' ? ' selected' : '') + '>已耗尽（0% 剩余）</option>' +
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
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">重置时间显示</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.quotaResetTimeFormat !== 'timestamp' ? ' is-active' : '') + '" data-quota-reset-fmt="countdown">倒计时</button>' +
            '<button type="button" class="seg-btn' + (cfg.quotaResetTimeFormat === 'timestamp' ? ' is-active' : '') + '" data-quota-reset-fmt="timestamp">具体时间</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">缓存过期标记（用量 · 缓存）</span>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (cfg.quotaStale ? 'true' : 'false') + '" data-toggle="quotaStale"><span class="switch-thumb"></span></button>' +
        '</div>' +
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>上下文构成与数据变体</span></div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">窗口上限</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.contextLimit === 200000 ? ' is-active' : '') + '" data-ctx-limit="200000">200k</button>' +
            '<button type="button" class="seg-btn' + (cfg.contextLimit === 256000 ? ' is-active' : '') + '" data-ctx-limit="256000">256k</button>' +
            '<button type="button" class="seg-btn' + (cfg.contextLimit === 512000 ? ' is-active' : '') + '" data-ctx-limit="512000">512k</button>' +
            '<button type="button" class="seg-btn' + (cfg.contextLimit === 1000000 ? ' is-active' : '') + '" data-ctx-limit="1000000">1M</button>' +
          '</div>' +
        '</div>' +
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
          '<span class="ctrl-row-label">上下文展示视图</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.ctxBreakdownMode === 'channels' ? ' is-active' : '') + '" data-ctx-view="channels">10 通道细分</button>' +
            '<button type="button" class="seg-btn' + (cfg.ctxBreakdownMode === 'legacy' ? ' is-active' : '') + '" data-ctx-view="legacy">新增/缓存回退</button>' +
          '</div>' +
        '</div>' +
        '<div class="ctrl-slider-wrap">' +
          '<div class="ctrl-slider-top"><span>上下文占比 (%)</span><span class="ctrl-row-val" id="val-ctx">' + effCtxPct + '% · ' + effCtxTok + '</span></div>' +
          '<input type="range" class="ctrl-slider" id="rng-ctx" min="2" max="98" value="' + effCtxPct + '" />' +
        '</div>' +
        '<div class="ctrl-btn-row">' +
          '<button type="button" class="btn-subtle" id="btn-randomize-ctx">随机各项成分占比</button>' +
          (cfg.customBreakdownRatios
            ? '<button type="button" class="btn-ghost" id="btn-reset-ctx">恢复默认比例</button>'
            : '') +
        '</div>' +
        '<p class="ctrl-note" id="note-ctx-breakdown">' +
          (cfg.customBreakdownRatios
            ? '当前随机档位：' + cfg.customBreakdownTag + ' · 总量严格对齐 ' + effCtxTok + ' (' + effCtxPct + '%)。'
            : '以当前上下文占比（' + effCtxTok + ' / ' + formatLimitStr(cfg.contextLimit) + '）为总量基准，按真实会话成分范围随机分配各通道。') +
        '</p>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-row-label">会话压缩次数</span>' +
          '<div class="seg">' +
            '<button type="button" class="seg-btn' + (cfg.compactionCount === 0 ? ' is-active' : '') + '" data-compact-cnt="0">0 次</button>' +
            '<button type="button" class="seg-btn' + (cfg.compactionCount === 1 ? ' is-active' : '') + '" data-compact-cnt="1">1 次</button>' +
            '<button type="button" class="seg-btn' + (cfg.compactionCount === 2 ? ' is-active' : '') + '" data-compact-cnt="2">2 次</button>' +
          '</div>' +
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
      '</div>' +

      '<div class="ctrl-sec">' +
        '<div class="ctrl-sec-title"><span>数值微调</span></div>' +
        '<div class="ctrl-slider-wrap">' +
          '<div class="ctrl-slider-top"><span>生成速度 (t/s)</span><span class="ctrl-row-val" id="val-tps">' + cfg.tps + '</span></div>' +
          '<input type="range" class="ctrl-slider" id="rng-tps" min="8" max="240" value="' + cfg.tps + '" />' +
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

    root.querySelectorAll('[data-pos-ctrl]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.telemetryPosition = btn.getAttribute('data-pos-ctrl') === 'top-right' ? 'top-right' : 'bottom';
        renderControls();
        postState();
      });
    });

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

    root.querySelectorAll('[data-ctx-limit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.contextLimit = Number(btn.getAttribute('data-ctx-limit')) || 256000;
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-ctx-view]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.ctxBreakdownMode = btn.getAttribute('data-ctx-view') === 'legacy' ? 'legacy' : 'channels';
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-compact-cnt]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.compactionCount = Number(btn.getAttribute('data-compact-cnt')) || 0;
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
    if (selCtx) {
      selCtx.addEventListener('change', function () {
        cfg.ctxMode = selCtx.value;
        renderControls();
        postState();
      });
    }
    var selSpd = document.getElementById('sel-speed-mode');
    if (selSpd) selSpd.addEventListener('change', function () { cfg.speedMode = selSpd.value; postState(); });
    var selQuota = document.getElementById('sel-quota-preset');
    if (selQuota) selQuota.addEventListener('change', function () { cfg.quotaPreset = selQuota.value; postState(); });
    var selQuotaHealth = document.getElementById('sel-quota-health');
    if (selQuotaHealth) selQuotaHealth.addEventListener('change', function () { cfg.quotaHealth = selQuotaHealth.value; postState(); });

    root.querySelectorAll('[data-quota-daily]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.quotaDailyMode = btn.getAttribute('data-quota-daily');
        renderControls();
        postState();
      });
    });

    root.querySelectorAll('[data-quota-reset-fmt]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        cfg.quotaResetTimeFormat = btn.getAttribute('data-quota-reset-fmt') === 'timestamp' ? 'timestamp' : 'countdown';
        renderControls();
        postState();
      });
    });

    var btnRandCtx = document.getElementById('btn-randomize-ctx');
    if (btnRandCtx) {
      btnRandCtx.addEventListener('click', function () {
        randomizeContextBreakdown();
        renderControls();
        postState();
      });
    }
    var btnResetCtx = document.getElementById('btn-reset-ctx');
    if (btnResetCtx) {
      btnResetCtx.addEventListener('click', function () {
        cfg.customBreakdownRatios = null;
        cfg.customBreakdownTag = '';
        renderControls();
        postState();
      });
    }

    var bindRange = function (id, valId, key, suffix) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', function () {
        cfg[key] = Number(el.value);
        if (key === 'ctxPct') {
          cfg.ctxMode = 'normal';
          var selEl = document.getElementById('sel-ctx-mode');
          if (selEl) selEl.value = 'normal';
        }
        var vEl = document.getElementById(valId);
        if (vEl) {
          if (key === 'ctxPct') {
            var tok = Math.round(((cfg.contextLimit || 256000) * Number(el.value)) / 100).toLocaleString('en-US');
            vEl.textContent = el.value + '% · ' + tok;
            var noteEl = document.getElementById('note-ctx-breakdown');
            if (noteEl) {
              noteEl.textContent = cfg.customBreakdownRatios
                ? '当前随机档位：' + cfg.customBreakdownTag + ' · 总量严格对齐 ' + tok + ' (' + el.value + '%)。'
                : '以当前上下文占比（' + tok + ' / ' + formatLimitStr(cfg.contextLimit) + '）为总量基准，按真实会话成分范围随机分配各通道。';
            }
          } else {
            vEl.textContent = el.value + (suffix || '');
          }
        }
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

  function syncLiveUiIntoState(st) {
    if (!st || st.noDataFallback) return st;
    try {
      var frame = document.getElementById('frame-composer');
      var win = frame && frame.contentWindow;
      if (win && typeof win.__AG_STUDIO_READ_LIVE_UI__ === 'function') {
        var liveUi = win.__AG_STUDIO_READ_LIVE_UI__();
        if (liveUi && ['hidden', 'l1', 'l2', 'prefs', 'l2+prefs'].indexOf(liveUi.popoverMode) >= 0) {
          st.popoverMode = liveUi.popoverMode;
        }
      }
    } catch (e) {}
    return st;
  }

  window.StageComposer = {
    init: function () {
      renderControls();
      syncTopStageBarButtons();
      document.querySelectorAll('[data-composer-pos]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          cfg.telemetryPosition = btn.getAttribute('data-composer-pos') === 'top-right' ? 'top-right' : 'bottom';
          renderControls();
          postState();
        });
      });
      document.querySelectorAll('[data-composer-width]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          cfg.boxWidth = Number(btn.getAttribute('data-composer-width')) || 640;
          syncTopStageBarButtons();
          postState();
        });
      });
      var btnReset = document.getElementById('btn-reset-composer');
      if (btnReset) {
        btnReset.addEventListener('click', function () {
          stopMorphCycle();
          cfg = createDefaultCfg();
          try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
          renderControls();
          postState();
          if (window.StudioApp) window.StudioApp.showToast('已将输入框浮窗调试设置恢复默认', 'info', 2000);
        });
      }
      var btnRel = document.getElementById('btn-reload-composer');
      if (btnRel) btnRel.addEventListener('click', function () { window.StageComposer.reloadFrame(); });
      try {
        var frame = document.getElementById('frame-composer');
        if (frame && frame.contentWindow && typeof frame.contentWindow.__AG_STUDIO_APPLY_STATE__ === 'function') {
          ready = true;
          postState();
        }
      } catch (e) {}
    },
    onReady: function () {
      ready = true;
      postState();
    },
    onThemeChange: function () { postState(); },
    onLanguageChange: function (lang) {
      cfg.i18nOn = lang !== 'en';
      renderControls();
      postState();
    },
    onUiSync: function (info) {
      if (!info || typeof info !== 'object') return;
      if (['hidden', 'l1', 'l2', 'prefs', 'l2+prefs'].indexOf(info.popoverMode) >= 0 && cfg.popoverMode !== info.popoverMode) {
        cfg.popoverMode = info.popoverMode;
        saveCfg();
        var root = document.getElementById('controls-composer');
        if (root) {
          root.querySelectorAll('[data-pop]').forEach(function (btn) {
            btn.classList.toggle('is-active', btn.getAttribute('data-pop') === cfg.popoverMode);
          });
        }
      }
    },
    onConfigPatch: function (patch) {
      if (!patch || typeof patch !== 'object') return;
      // Pull latest popoverMode from live iframe before re-posting so prefs/L2 drawer stays open!
      syncLiveUiIntoState(cfg);
      if (patch.telemetryPosition) {
        cfg.telemetryPosition = patch.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
      }
      if (patch.telemetryCacheMode) cfg.cacheMode = patch.telemetryCacheMode;
      if (patch.modules && typeof patch.modules.i18n === 'boolean') cfg.i18nOn = patch.modules.i18n;
      if (patch.quota && typeof patch.quota.resetTimeFormat === 'string') {
        cfg.quotaResetTimeFormat = patch.quota.resetTimeFormat === 'timestamp' ? 'timestamp' : 'countdown';
      }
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
    },
    getCaptureSpec: function () {
      var st = syncLiveUiIntoState(buildPayloadState());
      var posTag = cfg.telemetryPosition === 'top-right' ? 'topbar' : 'composer';
      return {
        stage: 'composer',
        label: cfg.telemetryPosition === 'top-right' ? '右上角顶栏与浮窗' : '输入框底栏与浮窗',
        supportsCrop: true,
        boxWidth: cfg.boxWidth,
        filename: 'agy-hud-' + posTag + '-' + st.theme + '-' + cfg.presetId,
        state: st
      };
    }
  };
})();
