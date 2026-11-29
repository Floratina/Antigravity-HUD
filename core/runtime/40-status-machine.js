/**
 * Part 40: 4-State Session Status State Machine (Pure / Testable)
 *
 * ZERO DOM/window dependencies so Node unit tests can evaluate this file directly via `node:vm`.
 * Depends optionally on `normalizeModelMatchKey` from Part 30 (provides local fallback if absent).
 *
 * Visual States:
 *   - 'idle'    : Session ready (steady blue indicator)
 *   - 'running' : Active LLM / Compact / Tool step progressing (pulsing blue indicator)
 *   - 'slow'    : Waiting >= 60s without first byte/progress, model retry, or brief disconnect (3s-11s) (pulsing yellow indicator)
 *   - 'error'   : Offline, disconnect >= 12s, API/step failure, or background service timeout (pulsing red indicator)
 */
  const WAIT_DEFAULTS = Object.freeze({
    SLOW_WAIT_SEC: 60,
    UNCONN_WARN_SEC: 3,
    UNCONN_ERROR_SEC: 12,
    HEARTBEAT_STALE_MS: 90000,
    VISIBLE_GRACE_MS: 20000
  });

  function fmtWaitDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + 'm' + (r > 0 ? String(r).padStart(2, '0') + 's' : '');
  }

  function isUserCancelError(msg) {
    const s = String(msg || '').trim();
    if (!s) return false;
    return /(\bcontext\s+canceled\b|\bcancell?ed\s+by\s+user\b|\baborted\s+by\s+user\b|\buser\s+cancell?ed\b)/i.test(
      s
    );
  }

  function escapeStatusHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function _fallbackNormalizeModelKey(label) {
    return String(label || '')
      .toLowerCase()
      .replace(/\(extra\)|\bextra\b/g, 'xhigh')
      .replace(/[^a-z0-9]+/g, '');
  }

  const _SM_FALLBACK_ZH = Object.freeze({
    'status.ready': '状态：就绪',
    'status.generating': '状态：生成中',
    'status.compacting': '状态：压缩上下文',
    'status.compacting_wait': '状态：压缩上下文（{0}）',
    'status.tool_exec': '状态：执行工具',
    'status.tool_wait': '状态：等待工具返回（{0}）',
    'status.connecting_dur': '状态：连接中（{0}）',
    'status.retrying_detail': '状态：重试中 · {0}',
    'status.wait_resp': '状态：等待响应（{0}）',
    'status.error_detail': '状态：异常 · {0}',
    'status.err_offline': '网络已断开',
    'status.err_unconn_timeout': '会话连接超时（{0}）',
    'status.err_daemon_stale': '统计服务无响应（{0}）',
    'status.err_request': '请求异常',
    'status.chip_offline': '离线',
    'status.chip_unconnected': '未连接',
    'status.chip_error': '错误',
    'status.chip_daemon_down': '服务断连',
    'status.chip_connecting': '连接中',
    'status.chip_retrying': '重试中',
    'status.chip_compacting': '压缩中',
    'status.chip_tool_slow': '工具执行',
    'status.chip_tool_running': '工具执行中',
    'status.chip_waiting': '等待响应',
    'status.chip_generating': '生成中',
    'status.note_err_title': '连接异常',
    'status.note_conn_title': '正在连接（{0}）',
    'status.note_conn_desc': '等待会话数据同步。',
    'status.retry_attempt': '第 {0}/{1} 次重试',
    'status.retry_reconnecting': '正在重新连接模型',
    'status.note_retry_title': '正在重试',
    'status.note_compact_title': '压缩上下文（{0}）',
    'status.note_compact_switched': '切换模型或思考强度会重置缓存，耗时可能较长。',
    'status.note_compact_normal': '正在整理对话历史。',
    'status.note_tool_title': '等待工具返回（{0}）',
    'status.note_tool_desc': '正在等待命令或子任务完成。',
    'status.note_wait_title': '等待响应（{0}）',
    'status.note_wait_switched': '切换模型或思考强度会重置缓存，首字响应可能较慢。',
    'status.note_wait_normal': '正在处理上下文或排队中。'
  });

  function _smTranslate(key, vars, explicitDict) {
    if (typeof hudT === 'function') {
      return hudT(key, vars, explicitDict);
    }
    const tpl =
      (explicitDict && typeof explicitDict[key] === 'string' && explicitDict[key]) ||
      _SM_FALLBACK_ZH[key] ||
      key;
    if (vars === undefined || vars === null) return tpl;
    const list = Array.isArray(vars) ? vars : [vars];
    return String(tpl).replace(/\{(\d+)\}/g, (m, idxStr) => {
      const idx = Number(idxStr);
      return idx >= 0 && idx < list.length && list[idx] !== undefined && list[idx] !== null ? String(list[idx]) : m;
    });
  }

  function computeStatusSnapshot({
    now = Date.now(),
    st = null,
    live = null,
    waitSec = 0,
    unconnSec = 0,
    lastHb = 0,
    visibleSince = 0,
    documentHidden = false,
    navigatorOnline = true,
    hasConversation = true,
    curModel = '',
    hudI18n = null,
    limits = WAIT_DEFAULTS
  } = {}) {
    const cfg = Object.assign({}, WAIT_DEFAULTS, limits || {});
    const tr = (k, v) => _smTranslate(k, v, hudI18n);
    const normModelFn =
      typeof normalizeModelMatchKey === 'function' ? normalizeModelMatchKey : _fallbackNormalizeModelKey;

    const liveUsable = Boolean(live && live.matched);
    const hasProvider = Boolean(liveUsable && live.hasProvider);
    const aspStatus = hasProvider ? Number(live.aspStatus || 0) : -1;
    const effRunStatus = hasProvider ? Number(live.effRunStatus || 0) : -1;
    const hasTrajectory = Boolean(hasProvider && live.hasTrajectory);
    const execCase = hasProvider ? String(live.execCase || '') : '';
    const loadingText = liveUsable ? String(live.loadingText || '').trim() : '';
    const loadingRetryMatch = loadingText
      ? loadingText.match(/(?:retrying|Model unavailable|attempt\s*\d+\/\d+|重试|重試|暂不可用|暫不可用|不可用|再試行|利用できません).*$/i)
      : null;
    const stopBtnActive = Boolean(liveUsable && live.stopBtnActive);

    // Explicitly do NOT require live.fullyIdle === true: Antigravity often leaves background flags non-idle after completion.
    const liveDefinitelyStopped = Boolean(
      hasProvider &&
        hasTrajectory &&
        effRunStatus === 1 &&
        !stopBtnActive &&
        execCase !== 'modelRequest' &&
        !loadingRetryMatch
    );

    const stKindRaw = st && st.pendingKind ? String(st.pendingKind) : 'idle';
    const stKind =
      stKindRaw === 'llm' || stKindRaw === 'compact' || stKindRaw === 'tool' ? stKindRaw : 'idle';
    const liveBusy = Boolean(
      hasProvider
        ? effRunStatus === 2 || execCase === 'modelRequest' || loadingRetryMatch || stopBtnActive
        : loadingRetryMatch || stopBtnActive
    );

    let effKind = stKind;
    if (effKind === 'idle' && liveBusy) {
      effKind = 'llm';
    }
    const isExecuting = Boolean(!liveDefinitelyStopped && (effKind === 'llm' || effKind === 'compact' || effKind === 'tool'));
    if (!isExecuting) {
      effKind = 'idle';
    }

    const liveErrRaw = hasProvider && live.lastStepErrorMsg ? String(live.lastStepErrorMsg).trim() : '';
    const isLiveNonCancelErr = Boolean(liveErrRaw && !isUserCancelError(liveErrRaw));

    const stRetrying = Boolean(st && st.pendingRetrying);
    const liveRetrying = Boolean(
      isExecuting &&
        hasProvider &&
        (execCase === 'modelRequest' || Boolean(loadingRetryMatch) || isLiveNonCancelErr)
    );
    const isRetrying = Boolean(isExecuting && !liveDefinitelyStopped && (stRetrying || liveRetrying));

    const isStreamUnconnected = Boolean(hasConversation && hasProvider && aspStatus === 0 && !hasTrajectory);
    const unconnDurSec = Math.max(0, Math.floor(Number(unconnSec) || 0));
    const waitDurSec = Math.max(0, Math.floor(Number(waitSec) || 0));

    const offlineProblem = !navigatorOnline ? tr('status.err_offline') : '';
    const unconnProblem =
      isStreamUnconnected && unconnDurSec >= cfg.UNCONN_ERROR_SEC
        ? tr('status.err_unconn_timeout', [fmtWaitDuration(unconnDurSec)])
        : '';
    const unconnSlow = Boolean(
      isStreamUnconnected && unconnDurSec >= cfg.UNCONN_WARN_SEC && unconnDurSec < cfg.UNCONN_ERROR_SEC
    );

    const stErrRaw = st && st.lastErrorMsg ? String(st.lastErrorMsg).trim() : '';
    const stErrNonCancel = stErrRaw && !isUserCancelError(stErrRaw) ? stErrRaw : '';
    const apiErrMsg = !isExecuting ? stErrNonCancel || (isLiveNonCancelErr ? liveErrRaw : '') : '';

    const hbMs = Number(lastHb) || 0;
    const visMs = Number(visibleSince) || 0;
    const daemonProblem =
      !documentHidden &&
      hbMs > 0 &&
      now - hbMs > cfg.HEARTBEAT_STALE_MS &&
      (visMs === 0 || now - visMs >= cfg.VISIBLE_GRACE_MS)
        ? tr('status.err_daemon_stale', [fmtWaitDuration((now - hbMs) / 1000)])
        : '';

    const curNorm = normModelFn(curModel);
    const lastNorm = st && st.lastModelLabel ? normModelFn(st.lastModelLabel) : '';
    const modelSwitched = Boolean(curNorm && lastNorm && curNorm !== lastNorm);

    const isModelWaiting = Boolean(isExecuting && waitDurSec >= cfg.SLOW_WAIT_SEC);
    const hardErrMsg = offlineProblem || unconnProblem || apiErrMsg;

    let visualState = 'idle';
    if (hardErrMsg) {
      visualState = 'error';
    } else if (unconnSlow || isRetrying || isModelWaiting) {
      visualState = 'slow';
    } else if (isExecuting) {
      visualState = 'running';
    } else if (daemonProblem) {
      visualState = 'error';
    }

    let chipText = '';
    let chipClass = '';
    let dotTitle = tr('status.ready');
    let noteHtml = '';
    let noteClass = '';
    let noteKey = '';

    if (visualState === 'error') {
      const errDetail = hardErrMsg || daemonProblem || tr('status.err_request');
      chipClass = 'is-error';
      if (offlineProblem) {
        chipText = tr('status.chip_offline');
        noteKey = 'error:offline';
      } else if (unconnProblem) {
        chipText = tr('status.chip_unconnected');
        noteKey = 'error:unconn';
      } else if (apiErrMsg) {
        chipText = tr('status.chip_error');
        noteKey = 'error:api';
      } else {
        chipText = tr('status.chip_daemon_down');
        noteKey = 'error:daemon';
      }
      dotTitle = tr('status.error_detail', [errDetail]);
      noteClass = 'is-visible is-error';
      noteHtml = '<strong>' + escapeStatusHtml(tr('status.note_err_title')) + '</strong><br/>' + escapeStatusHtml(errDetail);
    } else if (visualState === 'slow') {
      chipClass = 'is-slow';
      if (unconnSlow) {
        chipText = tr('status.chip_connecting');
        noteKey = 'slow:unconn';
        const durStr = fmtWaitDuration(unconnDurSec);
        dotTitle = tr('status.connecting_dur', [durStr]);
        noteClass = 'is-visible';
        noteHtml =
          '<strong>' +
          escapeStatusHtml(tr('status.note_conn_title', [durStr])) +
          '</strong><br/>' +
          escapeStatusHtml(tr('status.note_conn_desc'));
      } else if (isRetrying) {
        const retryBrief =
          (loadingRetryMatch && loadingRetryMatch[0]) ||
          (st && st.retryReason) ||
          (live && live.execAttempt && live.execMaxAttempts
            ? tr('status.retry_attempt', [live.execAttempt, live.execMaxAttempts])
            : tr('status.retry_reconnecting'));
        chipText = tr('status.chip_retrying');
        noteKey = 'slow:retry';
        dotTitle = tr('status.retrying_detail', [retryBrief]);
        noteClass = 'is-visible';
        noteHtml = '<strong>' + escapeStatusHtml(tr('status.note_retry_title')) + '</strong><br/>' + escapeStatusHtml(retryBrief);
      } else {
        const waitStr = fmtWaitDuration(waitDurSec);
        if (effKind === 'compact') {
          chipText = tr('status.chip_compacting');
          noteKey = modelSwitched ? 'slow:compact:switched' : 'slow:compact';
          dotTitle = tr('status.compacting_wait', [waitStr]);
          noteClass = 'is-visible';
          noteHtml =
            '<strong>' +
            escapeStatusHtml(tr('status.note_compact_title', [waitStr])) +
            '</strong><br/>' +
            escapeStatusHtml(
              modelSwitched ? tr('status.note_compact_switched') : tr('status.note_compact_normal')
            );
        } else if (effKind === 'tool') {
          chipText = tr('status.chip_tool_slow');
          noteKey = 'slow:tool';
          dotTitle = tr('status.tool_wait', [waitStr]);
          noteClass = 'is-visible';
          noteHtml =
            '<strong>' +
            escapeStatusHtml(tr('status.note_tool_title', [waitStr])) +
            '</strong><br/>' +
            escapeStatusHtml(tr('status.note_tool_desc'));
        } else {
          chipText = tr('status.chip_waiting');
          noteKey = modelSwitched ? 'slow:wait:switched' : 'slow:wait';
          dotTitle = tr('status.wait_resp', [waitStr]);
          noteClass = 'is-visible';
          noteHtml =
            '<strong>' +
            escapeStatusHtml(tr('status.note_wait_title', [waitStr])) +
            '</strong><br/>' +
            escapeStatusHtml(
              modelSwitched ? tr('status.note_wait_switched') : tr('status.note_wait_normal')
            );
        }
      }
    } else if (visualState === 'running') {
      if (effKind === 'compact') {
        chipText = tr('status.chip_compacting');
        dotTitle = tr('status.compacting');
      } else if (effKind === 'tool') {
        chipText = tr('status.chip_tool_running');
        dotTitle = tr('status.tool_exec');
      } else {
        chipText = tr('status.chip_generating');
        dotTitle = tr('status.generating');
      }
    } else {
      chipText = '';
      dotTitle = tr('status.ready');
    }

    return {
      visualState,
      effKind,
      isExecuting,
      isModelWaiting,
      isRetrying,
      isStreamUnconnected,
      unconnSlow,
      dotTitle,
      chipText,
      chipClass,
      noteHtml,
      noteClass,
      noteKey,
      shouldStartWaitTimer: Boolean(isExecuting || isStreamUnconnected)
    };
  }
