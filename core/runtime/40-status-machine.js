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
    limits = WAIT_DEFAULTS
  } = {}) {
    const cfg = Object.assign({}, WAIT_DEFAULTS, limits || {});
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
      ? loadingText.match(/(?:retrying|Model unavailable|attempt\s*\d+\/\d+|重试|暂不可用|不可用).*$/i)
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

    const offlineProblem = !navigatorOnline ? '网络已断开' : '';
    const unconnProblem =
      isStreamUnconnected && unconnDurSec >= cfg.UNCONN_ERROR_SEC
        ? '会话连接超时（' + fmtWaitDuration(unconnDurSec) + '）'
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
        ? '统计服务无响应（' + fmtWaitDuration((now - hbMs) / 1000) + '）'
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
    let dotTitle = '状态：就绪';
    let noteHtml = '';
    let noteClass = '';
    let noteKey = '';

    if (visualState === 'error') {
      const errDetail = hardErrMsg || daemonProblem || '请求异常';
      chipClass = 'is-error';
      if (offlineProblem) {
        chipText = '离线';
        noteKey = 'error:offline';
      } else if (unconnProblem) {
        chipText = '未连接';
        noteKey = 'error:unconn';
      } else if (apiErrMsg) {
        chipText = '错误';
        noteKey = 'error:api';
      } else {
        chipText = '服务断连';
        noteKey = 'error:daemon';
      }
      dotTitle = '状态：异常 · ' + errDetail;
      noteClass = 'is-visible is-error';
      noteHtml = '<strong>连接异常</strong><br/>' + escapeStatusHtml(errDetail);
    } else if (visualState === 'slow') {
      chipClass = 'is-slow';
      if (unconnSlow) {
        chipText = '连接中';
        noteKey = 'slow:unconn';
        dotTitle = '状态：连接中（' + fmtWaitDuration(unconnDurSec) + '）';
        noteClass = 'is-visible';
        noteHtml =
          '<strong>正在连接（' +
          escapeStatusHtml(fmtWaitDuration(unconnDurSec)) +
          '）</strong><br/>等待会话数据同步。';
      } else if (isRetrying) {
        const retryBrief =
          (loadingRetryMatch && loadingRetryMatch[0]) ||
          (st && st.retryReason) ||
          (live && live.execAttempt && live.execMaxAttempts
            ? '第 ' + live.execAttempt + '/' + live.execMaxAttempts + ' 次重试'
            : '正在重新连接模型');
        chipText = '重试中';
        noteKey = 'slow:retry';
        dotTitle = '状态：重试中 · ' + retryBrief;
        noteClass = 'is-visible';
        noteHtml = '<strong>正在重试</strong><br/>' + escapeStatusHtml(retryBrief);
      } else {
        const waitStr = fmtWaitDuration(waitDurSec);
        if (effKind === 'compact') {
          chipText = '压缩中';
          noteKey = modelSwitched ? 'slow:compact:switched' : 'slow:compact';
          dotTitle = '状态：压缩上下文（' + waitStr + '）';
          noteClass = 'is-visible';
          noteHtml =
            '<strong>压缩上下文（' +
            escapeStatusHtml(waitStr) +
            '）</strong>' +
            (modelSwitched
              ? '<br/>切换模型或思考强度会重置缓存，耗时可能较长。'
              : '<br/>正在整理对话历史。');
        } else if (effKind === 'tool') {
          chipText = '工具执行';
          noteKey = 'slow:tool';
          dotTitle = '状态：等待工具返回（' + waitStr + '）';
          noteClass = 'is-visible';
          noteHtml =
            '<strong>等待工具返回（' +
            escapeStatusHtml(waitStr) +
            '）</strong><br/>正在等待命令或子任务完成。';
        } else {
          chipText = '等待响应';
          noteKey = modelSwitched ? 'slow:wait:switched' : 'slow:wait';
          dotTitle = '状态：等待响应（' + waitStr + '）';
          noteClass = 'is-visible';
          noteHtml =
            '<strong>等待响应（' +
            escapeStatusHtml(waitStr) +
            '）</strong>' +
            (modelSwitched
              ? '<br/>切换模型或思考强度会重置缓存，首字响应可能较慢。'
              : '<br/>正在处理上下文或排队中。');
        }
      }
    } else if (visualState === 'running') {
      if (effKind === 'compact') {
        chipText = '压缩中';
        dotTitle = '状态：压缩上下文';
      } else if (effKind === 'tool') {
        chipText = '工具执行中';
        dotTitle = '状态：执行工具';
      } else {
        chipText = '生成中';
        dotTitle = '状态：生成中';
      }
    } else {
      chipText = '';
      dotTitle = '状态：就绪';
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
