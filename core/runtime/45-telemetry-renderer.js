/**
 * Part 45: Client-Side Telemetry HTML Renderer
 *
 * Converts structured JSON metrics payloads from Rust Sidecar (or Node daemon)
 * into native-styled Inline Pill HTML, L1/L2 Popover HTML, and Quick Preferences Drawer.
 */
  function fmtTokHud(n) {
    const val = Number(n) || 0;
    if (val <= 0) return '0';
    if (val >= 1000000) return (val / 1000000).toFixed(2) + 'M';
    if (val >= 10000) return Math.round(val / 1000) + 'k';
    if (val >= 1000) return (val / 1000).toFixed(1) + 'k';
    return String(Math.round(val));
  }

  function fmtNumHud(n) {
    return (Number(n) || 0).toLocaleString('en-US');
  }

  function formatContextLimitLabelHud(tokens) {
    const t = Number(tokens) || 0;
    if (t <= 0) return '0k';
    if (t >= 1000000) {
      if (t === 1000000 || t === 1048576) return '1M';
      return (t / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
    }
    return Math.round(t / 1000) + 'k';
  }

  function computeSegPctsHud(values, targetTotalPct, minVisiblePct) {
    const totalTarget = typeof targetTotalPct === 'number' ? targetTotalPct : 100;
    const minVis = typeof minVisiblePct === 'number' ? minVisiblePct : 1.6;
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      if (values[i] > 0) sum += values[i];
    }
    const clampedTotal = Math.max(0, Math.min(100, totalTarget));
    if (sum <= 0 || clampedTotal <= 0) {
      return values.map(() => 0);
    }
    const raw = values.map((v) => (v > 0 ? (v / sum) * clampedTotal : 0));
    const nonZeroIdxs = [];
    for (let i = 0; i < values.length; i++) {
      if (values[i] > 0) nonZeroIdxs.push(i);
    }
    if (nonZeroIdxs.length > 1 && clampedTotal > minVis * nonZeroIdxs.length) {
      let deficit = 0;
      let flexibleSum = 0;
      for (let k = 0; k < nonZeroIdxs.length; k++) {
        const idx = nonZeroIdxs[k];
        if (raw[idx] < minVis) {
          deficit += minVis - raw[idx];
          raw[idx] = minVis;
        } else {
          flexibleSum += raw[idx] - minVis;
        }
      }
      if (deficit > 0 && flexibleSum > 0) {
        const ratio = Math.min(1, deficit / flexibleSum);
        for (let k = 0; k < nonZeroIdxs.length; k++) {
          const idx = nonZeroIdxs[k];
          if (raw[idx] > minVis) {
            raw[idx] -= (raw[idx] - minVis) * ratio;
          }
        }
      }
    }
    return raw.map((pct) => Number(pct.toFixed(1)));
  }

  function stripPercentSuffix(val) {
    const s = String(val == null ? '0.0' : val).trim();
    return s.endsWith('%') ? s.slice(0, -1) : s || '0.0';
  }

  const AG_WEEKDAY_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

  function formatQuotaPctHud(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return '--';
    const clamped = Math.max(0, Math.min(100, num));
    if (clamped >= 99.95) return '100';
    if (clamped <= 0.05) return '0';
    const fixed1 = Math.round(clamped * 10) / 10;
    return Number.isInteger(fixed1) ? String(fixed1) : fixed1.toFixed(1);
  }

  function formatQuotaCountdownHud(resetTime, resetMs, remainingPct, nowMs) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    let targetMs = Number.isFinite(Number(resetMs)) && Number(resetMs) > 0 ? Number(resetMs) : 0;
    if (!targetMs && typeof resetTime === 'string' && resetTime.trim()) {
      const parsed = Date.parse(resetTime);
      if (Number.isFinite(parsed) && parsed > 0) targetMs = parsed;
    }
    if (!targetMs) {
      return Number(remainingPct) >= 99.9 ? '已满额' : '';
    }
    const diffMs = targetMs - now;
    if (diffMs <= 0) {
      return Number(remainingPct) >= 99.9 ? '已满额' : '即将重置';
    }
    const totalMin = Math.floor(diffMs / 60000);
    if (totalMin < 1) return '即将重置';
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days >= 1) {
      return hours > 0 ? days + ' 天 ' + hours + ' 小时后重置' : days + ' 天后重置';
    }
    if (hours >= 1) {
      return mins > 0 ? hours + ' 小时 ' + mins + ' 分钟后重置' : hours + ' 小时后重置';
    }
    return mins + ' 分钟后重置';
  }

  function computeWeeklyBudgetMarkers(dailyBudgetCfg, resetTime, resetMs, nowMs) {
    if (!dailyBudgetCfg || !dailyBudgetCfg.enabled) return null;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    let targetMs = Number.isFinite(Number(resetMs)) && Number(resetMs) > 0 ? Number(resetMs) : 0;
    if (!targetMs && typeof resetTime === 'string' && resetTime.trim()) {
      const parsed = Date.parse(resetTime);
      if (Number.isFinite(parsed) && parsed > 0) targetMs = parsed;
    }

    const weekMs = 7 * 86400000;
    const hasCycleAnchor = targetMs > now - 3600000 && targetMs <= now + weekMs + 86400000;
    const cycleStartMs = hasCycleAnchor ? targetMs - weekMs : 0;
    const startWeekday = hasCycleAnchor ? (new Date(cycleStartMs).getDay() + 6) % 7 : 0;

    const isCustom = dailyBudgetCfg.mode === 'custom';
    const rawWeights =
      isCustom && Array.isArray(dailyBudgetCfg.weights) && dailyBudgetCfg.weights.length === 7
        ? dailyBudgetCfg.weights
        : [1, 1, 1, 1, 1, 1, 1];

    const ordered = [];
    let totalW = 0;
    for (let d = 0; d < 7; d++) {
      const wd = isCustom ? (startWeekday + d) % 7 : d;
      const w = Math.max(0, Number(rawWeights[wd]) || 0);
      ordered.push({ dayIdx: d, weekdayIdx: wd, weekdayLabel: AG_WEEKDAY_ZH[wd], weight: w });
      totalW += w;
    }
    if (totalW <= 0) {
      for (let d = 0; d < 7; d++) {
        ordered[d].weight = 1;
      }
      totalW = 7;
    }

    const ticks = [];
    let accum = 0;
    for (let d = 0; d < 7; d++) {
      const pctShare = (ordered[d].weight / totalW) * 100;
      accum += pctShare;
      ordered[d].cumPct = Math.min(100, accum);
      ordered[d].sharePct = pctShare;
      if (d < 6 && accum > 0.5 && accum < 99.5) {
        ticks.push({
          pct: Number(accum.toFixed(2)),
          dayIndex: d + 1,
          weekdayLabel: ordered[d].weekdayLabel
        });
      }
    }

    let todayDayIdx = -1;
    let todayTargetPct = null;
    let todayWeekdayLabel = '';
    if (hasCycleAnchor) {
      const elapsedDays = Math.floor((now - cycleStartMs) / 86400000);
      todayDayIdx = Math.max(0, Math.min(6, elapsedDays));
      todayTargetPct = Number(ordered[todayDayIdx].cumPct.toFixed(1));
      todayWeekdayLabel = ordered[todayDayIdx].weekdayLabel;
    }

    return {
      isCustom,
      ticks,
      ordered,
      todayDayIdx,
      todayTargetPct,
      todayWeekdayLabel
    };
  }

  function renderQuotaBarItemHtml(bucket, opts) {
    if (!bucket) return '';
    const o = opts || {};
    const winKind = bucket.windowKind === 'monthly' ? 'monthly' : bucket.windowKind === '5h' ? '5h' : 'weekly';
    const defaultLabel = winKind === '5h' ? '5 小时限额' : winKind === 'monthly' ? '每月限额' : '每周限额';
    const labelText = o.labelOverride || defaultLabel;
    const remPct = Math.max(0, Math.min(100, Number(bucket.remainingPct) || 0));
    const usedPct = Math.max(0, Math.min(100, Number(bucket.usedPct != null ? bucket.usedPct : 100 - remPct)));
    const remStr = formatQuotaPctHud(remPct);
    const toneClass = remPct <= 15 ? ' is-crit' : remPct <= 30 ? ' is-warn' : '';

    const trackAcct = Boolean(o.trackAccountUsage);
    const acct = trackAcct && bucket.accountUsage && typeof bucket.accountUsage === 'object' ? bucket.accountUsage : null;

    let segsHtml = '';
    let acctRowHtml = '';
    let trackTipParts = [];

    if (acct) {
      const selfPct = Math.max(0, Math.min(usedPct, Number(acct.selfUsedPct) || 0));
      const otherPct = Math.max(0, Number((usedPct - selfPct).toFixed(1)));
      const extPct = Math.max(0, Number(acct.externalUsedPct) || 0);
      const basePct = Math.max(0, Number(acct.baselineUsedPct) || 0);
      const localTok = Number(acct.localTokens) || 0;
      const localCalls = Number(acct.localCalls) || 0;

      segsHtml =
        '<div class="ag-tt-seg ag-tt-quota-fill ag-tt-quota-fill-self' +
        toneClass +
        '" style="width:' +
        selfPct.toFixed(1) +
        '%"></div>' +
        '<div class="ag-tt-seg ag-tt-quota-fill-other' +
        toneClass +
        '" style="width:' +
        otherPct.toFixed(1) +
        '%"></div>';

      const subPieces = [];
      if (selfPct >= 0.1 || localCalls > 0) {
        subPieces.push('本账号约 ' + formatQuotaPctHud(selfPct) + '%');
      }
      if (otherPct >= 0.1) {
        subPieces.push((extPct >= 0.1 ? '群组其他约 ' : '追踪前 ') + formatQuotaPctHud(otherPct) + '%');
      } else if (localTok > 0) {
        subPieces.push(fmtTokHud(localTok) + ' tok');
      }
      if (subPieces.length === 0 && usedPct < 0.1) {
        subPieces.push('本账号 0%');
      }
      const acctDetailTip =
        '当前账号本机约 ' +
        formatQuotaPctHud(selfPct) +
        '%（' +
        fmtTokHud(localTok) +
        ' tok · ' +
        localCalls +
        ' 次）' +
        (extPct >= 0.1 ? ' · 群组其他约 ' + formatQuotaPctHud(extPct) + '%' : '') +
        (basePct >= 0.1 ? ' · 开启前基线 ' + formatQuotaPctHud(basePct) + '%' : '');
      trackTipParts.push(acctDetailTip);

      if (subPieces.length > 0) {
        acctRowHtml =
          '<div class="ag-tt-quota-acct" title="' +
          escapeStatusHtml(acctDetailTip) +
          '">' +
          escapeStatusHtml(subPieces.join(' · ')) +
          '</div>';
      }
    } else {
      segsHtml =
        '<div class="ag-tt-seg ag-tt-quota-fill' +
        toneClass +
        '" style="width:' +
        usedPct.toFixed(1) +
        '%"></div>';
    }

    let ticksHtml = '';
    if (winKind === 'weekly' && o.dailyBudget && o.dailyBudget.enabled) {
      const markers = computeWeeklyBudgetMarkers(o.dailyBudget, bucket.resetTime, bucket.resetMs, o.nowMs);
      if (markers && markers.ticks.length > 0) {
        let markBits = '';
        for (let i = 0; i < markers.ticks.length; i++) {
          markBits +=
            '<span class="ag-tt-quota-tick" style="left:' + markers.ticks[i].pct + '%"></span>';
        }
        if (markers.todayTargetPct != null && markers.todayTargetPct > 0.5 && markers.todayTargetPct < 99.5) {
          markBits +=
            '<span class="ag-tt-quota-today" style="left:' + markers.todayTargetPct + '%"></span>';
        }
        ticksHtml = '<div class="ag-tt-quota-ticks" aria-hidden="true">' + markBits + '</div>';

        const budgetTip =
          (markers.isCustom ? '周额度每日参考（自定义 · 周一至周日）' : '周额度每日参考（7 天均分）') +
          (markers.todayDayIdx >= 0
            ? ' · 今日第 ' +
              (markers.todayDayIdx + 1) +
              '/7 天（' +
              markers.todayWeekdayLabel +
              '），建议累计 ≤ ' +
              formatQuotaPctHud(markers.todayTargetPct) +
              '%，当前已用 ' +
              formatQuotaPctHud(usedPct) +
              '%'
            : ' · 当前已用 ' + formatQuotaPctHud(usedPct) + '%');
        trackTipParts.push(budgetTip);
      }
    }

    const countdownText = formatQuotaCountdownHud(bucket.resetTime, bucket.resetMs, remPct, o.nowMs);
    const trackTitleAttr =
      trackTipParts.length > 0 ? ' title="' + escapeStatusHtml(trackTipParts.join('\n')) + '"' : '';

    return (
      '<div class="ag-tt-quota-bar-item' +
      (o.isFullRow ? ' is-fullrow' : '') +
      '">' +
      '<div class="ag-tt-quota-bar-top">' +
      '<span class="ag-tt-quota-bar-lbl">' +
      escapeStatusHtml(labelText) +
      '</span>' +
      '<span class="ag-tt-quota-bar-val' +
      toneClass +
      '">' +
      escapeStatusHtml(remStr + '% 剩余') +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-track ag-tt-quota-track' +
      (acct ? ' is-dual' : '') +
      '"' +
      trackTitleAttr +
      '>' +
      segsHtml +
      ticksHtml +
      '</div>' +
      (countdownText ? '<div class="ag-tt-quota-sub">' + escapeStatusHtml(countdownText) + '</div>' : '') +
      acctRowHtml +
      '</div>'
    );
  }

  function renderQuotaSectionHtml(quotaPayload, runtimeCfg, nowMs) {
    const cfg = runtimeCfg || window.__ag_hud_runtime_cfg || {};
    const mods = cfg.modules || (typeof MODULES !== 'undefined' ? MODULES : {});
    if (mods.quota === false) return '';
    if (!quotaPayload || !quotaPayload.available || !Array.isArray(quotaPayload.pools) || quotaPayload.pools.length === 0) {
      return '';
    }

    const quotaCfg = cfg.quota || {};
    const dailyBudget = quotaCfg.dailyBudget || { enabled: false, mode: 'even', weights: [14, 14, 14, 14, 14, 15, 15] };
    const trackAccountUsage = Boolean(quotaCfg.trackAccountUsage);
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

    const pools = quotaPayload.pools;
    const findPool = (k) => {
      for (let i = 0; i < pools.length; i++) {
        if (pools[i] && pools[i].poolKey === k) return pools[i];
      }
      return null;
    };

    const geminiPool = findPool('Gemini');
    const thirdPartyPool = findPool('Claude & GPT');
    const extraFullPools = [];
    for (let i = 0; i < pools.length; i++) {
      const p = pools[i];
      if (!p || !p.isAvailable) continue;
      if (p.poolKey !== 'Gemini' && p.poolKey !== 'Claude & GPT') {
        extraFullPools.push(p);
      }
    }

    const renderColumn = (pool, fallbackTitle) => {
      const title = (pool && pool.poolLabel) || fallbackTitle;
      const bars = [];
      if (pool && pool.longWindow) {
        bars.push(
          renderQuotaBarItemHtml(pool.longWindow, {
            dailyBudget,
            trackAccountUsage,
            nowMs: now
          })
        );
      }
      if (pool && pool.shortWindow) {
        bars.push(
          renderQuotaBarItemHtml(pool.shortWindow, {
            dailyBudget,
            trackAccountUsage,
            nowMs: now
          })
        );
      }
      if (bars.length === 0) {
        bars.push('<div class="ag-tt-quota-empty">暂无数据</div>');
      }
      return (
        '<div class="ag-tt-quota-col">' +
        '<div class="ag-tt-quota-col-hdr">' +
        escapeStatusHtml(title) +
        '</div>' +
        bars.join('') +
        '</div>'
      );
    };

    let fullRowsHtml = '';
    for (let i = 0; i < extraFullPools.length; i++) {
      const ep = extraFullPools[i];
      const bucket = ep.longWindow || ep.shortWindow;
      if (!bucket) continue;
      const winText = bucket.windowKind === 'monthly' ? '每月限额' : bucket.windowKind === '5h' ? '5 小时限额' : '每周限额';
      fullRowsHtml +=
        '<div class="ag-tt-quota-fullrow">' +
        renderQuotaBarItemHtml(bucket, {
          labelOverride: (ep.poolLabel || ep.poolKey) + ' · ' + winText,
          dailyBudget,
          trackAccountUsage,
          nowMs: now,
          isFullRow: true
        }) +
        '</div>';
    }

    const tierBadge = quotaPayload.account && quotaPayload.account.tierBadge ? String(quotaPayload.account.tierBadge) : '';
    const staleTag = quotaPayload.isStale ? ' · 缓存' : '';

    return (
      '<div class="ag-tt-quota">' +
      '<div class="ag-tt-quota-hdr">' +
      '<span class="ag-tt-quota-title">用量' +
      escapeStatusHtml(staleTag) +
      '</span>' +
      (tierBadge ? '<span class="ag-tt-quota-tier">' + escapeStatusHtml(tierBadge) + '</span>' : '') +
      '</div>' +
      '<div class="ag-tt-quota-grid">' +
      renderColumn(geminiPool, 'Gemini 模型') +
      renderColumn(thirdPartyPool, 'Claude 与 GPT 模型') +
      '</div>' +
      fullRowsHtml +
      '</div>'
    );
  }

  function buildDefaultStatusDotHtml(stats) {
    if (stats && typeof stats.statusDotHtml === 'string' && stats.statusDotHtml) {
      return stats.statusDotHtml;
    }
    const lvl = stats && stats.statusLevel ? stats.statusLevel : 'idle';
    const cls =
      lvl === 'error'
        ? 'ag-ctx-pending-dot ag-dot-error'
        : lvl === 'retrying'
        ? 'ag-ctx-pending-dot ag-dot-slow'
        : lvl === 'running'
        ? 'ag-ctx-pending-dot ag-dot-running'
        : 'ag-ctx-pending-dot ag-dot-idle';
    const errMsg = stats && stats.lastErrorMsg ? String(stats.lastErrorMsg).slice(0, 120) : '';
    const retryCnt = stats && stats.pendingRetryCount ? Number(stats.pendingRetryCount) : 0;
    const retryReason = stats && stats.pendingRetryReason ? String(stats.pendingRetryReason).slice(0, 100) : '';
    const title =
      lvl === 'error'
        ? '状态：异常 · ' + errMsg
        : lvl === 'retrying'
        ? '状态：重试中（第 ' + retryCnt + ' 次' + (retryReason ? ' · ' + retryReason : '') + '）'
        : stats && stats.compactingNow
        ? '状态：压缩上下文'
        : stats && stats.generatingPending
        ? '状态：生成中'
        : '状态：就绪';
    return '<span class="' + cls + '" aria-label="' + escapeStatusHtml(title) + '"></span>';
  }

  const AG_ICO_SPEED =
    '<svg class="ag-metric-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M15.6 2.7a10 10 0 1 0 5.7 5.7"/>' +
    '<circle cx="12" cy="12" r="2"/>' +
    '<path d="M13.4 10.6 19 5"/>' +
    '</svg>';

  const AG_ICO_CTX =
    '<svg class="ag-metric-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/>' +
    '<path d="M7 11h10"/><path d="M7 15h6"/><path d="M7 7h8"/>' +
    '</svg>';

  const AG_ICO_CACHE =
    '<svg class="ag-metric-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 2a10 10 0 0 1 7.38 16.75"/>' +
    '<path d="m16 9-5.5 5.5L8 12"/>' +
    '<path d="M2.5 8.875a10 10 0 0 0-.5 3"/>' +
    '<path d="M2.83 16a10 10 0 0 0 2.43 3.4"/>' +
    '<path d="M4.636 5.235a10 10 0 0 1 .891-.857"/>' +
    '<path d="M8.644 21.42a10 10 0 0 0 7.631-.38"/>' +
    '</svg>';

  const AG_ICO_IN =
    '<svg class="ag-metric-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 21V11"/>' +
    '<path d="m16 15-4-4-4 4"/>' +
    '<path d="M8 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3"/>' +
    '</svg>';

  const AG_ICO_OUT =
    '<svg class="ag-metric-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 3v10"/>' +
    '<path d="m8 9 4 4 4-4"/>' +
    '<path d="M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3"/>' +
    '</svg>';

  const AG_CTX_BREAKDOWN_CHANNELS = [
    { key: 'toolResults', label: '工具结果', cls: 'ag-tt-ch-tool-results' },
    { key: 'assistant', label: '模型回复', cls: 'ag-tt-ch-assistant' },
    { key: 'systemPrompt', label: '系统提示词', cls: 'ag-tt-ch-system-prompt' },
    { key: 'systemTools', label: '系统工具', cls: 'ag-tt-ch-system-tools' },
    { key: 'userRules', label: '用户规则', cls: 'ag-tt-ch-user-rules' },
    { key: 'checkpoint', label: '压缩摘要', cls: 'ag-tt-ch-checkpoint' },
    { key: 'skills', label: 'Skills', cls: 'ag-tt-ch-skills' },
    { key: 'subagent', label: '子代理通知', cls: 'ag-tt-ch-subagent' },
    { key: 'userInput', label: '用户消息', cls: 'ag-tt-ch-user-input' },
    { key: 'mcpTools', label: 'MCP 工具', cls: 'ag-tt-ch-mcp-tools' }
  ];

  function buildTooltipQuickPrefsHtml() {
    return (
      '<div class="ag-tt-prefs">' +
      '<div class="ag-tt-prefs-inner">' +
      '<div class="ag-tt-prefs-row">' +
      '<span class="ag-tt-prefs-lbl">状态栏位置</span>' +
      '<span class="ag-hud-seg" role="group" aria-label="状态栏位置">' +
      '<button type="button" class="ag-hud-seg-btn" data-ag-cfg-key="telemetryPosition" data-ag-cfg-val="bottom">底部</button>' +
      '<button type="button" class="ag-hud-seg-btn" data-ag-cfg-key="telemetryPosition" data-ag-cfg-val="top-right">右上角</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-prefs-row">' +
      '<span class="ag-tt-prefs-lbl">缓存命中口径</span>' +
      '<span class="ag-hud-seg" role="group" aria-label="缓存命中口径">' +
      '<button type="button" class="ag-hud-seg-btn" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="session">会话</button>' +
      '<button type="button" class="ag-hud-seg-btn" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="step">单步</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-prefs-row">' +
      '<span class="ag-tt-prefs-lbl">中文界面汉化</span>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="false" data-ag-cfg-mod="i18n"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '<div class="ag-tt-prefs-row">' +
      '<span class="ag-tt-prefs-lbl-wrap"><span class="ag-tt-prefs-lbl">实时统计栏</span><span class="ag-tt-prefs-hint">关闭后可在插件页重新开启</span></span>' +
      '<button type="button" class="ag-hud-switch" role="switch" aria-checked="false" data-ag-cfg-mod="metrics"><span class="ag-hud-switch-thumb"></span></button>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function renderInlineTelemetryFromStats(stats, runtimeCfg) {
    if (!stats) return '';
    const cfg = runtimeCfg || window.__ag_hud_runtime_cfg || {};
    const telemetryCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const statusDotHtml = buildDefaultStatusDotHtml(stats);
    const hasTps = stats.tps != null && Number.isFinite(Number(stats.tps));
    const tpsText = hasTps ? String(Math.round(Number(stats.tps))) : '--';
    const ctxPct = Number(stats.ctxPct) || 0;
    const ctxClass =
      stats.ctxClass || (ctxPct >= 90 ? 'ag-ctx-crit' : ctxPct >= 75 ? 'ag-ctx-warn' : 'ag-ctx-ok');
    const compactedPending = Boolean(stats.compactedPending);
    const compactedCtx = Number(stats.compactedCtx) || 0;
    const compactedCtxPct = Number(stats.compactedCtxPct) || 0;
    const lastCacheRate = stripPercentSuffix(stats.stepCacheRate);
    const sessionCacheRate = stripPercentSuffix(stats.sessionCacheRate);

    const cacheVal = telemetryCacheMode === 'step' ? lastCacheRate : sessionCacheRate;
    const ctxHtml = compactedPending
      ? compactedCtx > 0
        ? '<span class="ag-metric-item" aria-label="上下文状态（已压缩）">' +
          AG_ICO_CTX +
          '<span class="ag-ctx-compacted">已压缩 <span class="ag-inline-num" data-ag-slot="ctx-pct">' +
          compactedCtxPct +
          '%</span></span></span>'
        : '<span class="ag-metric-item" aria-label="上下文状态">' +
          AG_ICO_CTX +
          '<span class="ag-ctx-compacted">已压缩</span></span>'
      : '<span class="ag-metric-item" aria-label="上下文占比">' +
        AG_ICO_CTX +
        '<span class="' +
        ctxClass +
        ' ag-inline-num" data-ag-slot="ctx-pct">' +
        ctxPct +
        '%</span></span>';

    return (
      statusDotHtml +
      '<span class="ag-metric-item" aria-label="生成速度">' +
      AG_ICO_SPEED +
      '<span><span class="ag-inline-num" data-ag-slot="tps">' +
      tpsText +
      '</span> t/s</span></span>' +
      ctxHtml +
      '<span class="ag-metric-item ag-metric-cache" aria-label="缓存命中率">' +
      AG_ICO_CACHE +
      '<span class="ag-inline-num" data-ag-slot="cache">' +
      cacheVal +
      '%</span></span>'
    );
  }

  function renderMetricsTooltipFromStats(stats, runtimeCfg, quotaPayload, nowMs) {
    if (!stats) return '';
    const genIdx = Number(stats.genIdx) || 1;
    const hasStepTps = stats.stepTps != null && Number.isFinite(Number(stats.stepTps));
    const stepTps = hasStepTps ? Number(stats.stepTps) : null;
    const hasSessionAvgTps = stats.sessionAvgTps != null && Number.isFinite(Number(stats.sessionAvgTps));
    const sessionAvgTps = hasSessionAvgTps ? Number(stats.sessionAvgTps) : null;
    const speedReason = stats.speedReason ? String(stats.speedReason) : '';
    const lastCtx = Number(stats.ctx) || 0;
    const inTok = Number(stats.inTok) || 0;
    const cacheWrite = Number(stats.cacheWrite) || 0;
    const cacheRead = Number(stats.cacheRead) || 0;
    const outTok = Number(stats.outTok) || 0;
    const thinkTok = Number(stats.thinkTok) || 0;
    const respTok = Number(stats.respTok) || 0;
    const hasTtft = stats.ttft != null && Number.isFinite(Number(stats.ttft));
    const ttft = hasTtft ? Number(stats.ttft) : 0;
    const streamDur = Number(stats.streamDur) || 0;
    const totDur = Number(stats.totDur) || 0;
    const lastCacheRate = stripPercentSuffix(stats.stepCacheRate);
    const sessionCacheRate = stripPercentSuffix(stats.sessionCacheRate);
    const ctxPct = Number(stats.ctxPct) || 0;
    const contextLimitTokens = Number(stats.contextLimit) || 256000;
    const limitKStr = stats.limitStr || formatContextLimitLabelHud(contextLimitTokens);
    const remainCtx = Number(stats.remainCtx) || 0;
    const compactedPending = Boolean(stats.compactedPending);
    const compactSummaryKb = Number(stats.compactSummaryKb) || 0;
    const compactedCtx = Number(stats.compactedCtx) || 0;
    const compactedStaticCtx = Number(stats.compactedStaticCtx) || 0;
    const compactedSummaryTok = Number(stats.compactedSummaryTok) || 0;
    const compactedCtxPct = Number(stats.compactedCtxPct) || 0;
    const hasCompactedEst = compactedPending && compactedCtx > 0;
    const compactionCount = Number(stats.compactionCount) || 0;
    const compactingNow = Boolean(stats.compactingNow);
    const generatingPending = Boolean(stats.generatingPending);
    const pendingRetrying = Boolean(stats.pendingRetrying);
    const lastErrorMsg = stats.lastErrorMsg ? String(stats.lastErrorMsg) : '';

    const turnSteps = Number(stats.turnSteps) || 0;
    const turnOut = Number(stats.turnOut) || 0;
    const turnThink = Number(stats.turnThink) || 0;
    const turnResp = Number(stats.turnResp) || 0;
    const turnDur = Number(stats.turnDur) || 0;

    const userStepsCount = Number(stats.userStepsCount) || 0;
    const validCount = Number(stats.validCount) || genIdx;
    const totalIn = Number(stats.totalIn) || 0;
    const totalCacheWrite = Number(stats.totalCacheWrite) || 0;
    const totalCache = Number(stats.totalCache) || 0;
    const totalPrompt = Number(stats.totalPrompt) || totalIn + totalCacheWrite + totalCache;
    const totalOut = Number(stats.totalOut) || 0;
    const totalThink = Number(stats.totalThink) || 0;
    const totalResp = Number(stats.totalResp) || 0;

    const ctxLevelClass = compactedPending
      ? 'ag-tt-compacted'
      : ctxPct >= 90
      ? 'ag-tt-crit'
      : ctxPct >= 75
      ? 'ag-tt-warn'
      : 'ag-tt-ok';
    const mainTpsDisplay = hasStepTps ? stepTps.toFixed(1) : '--';
    const speedSub = hasSessionAvgTps
      ? '会话均值 ' + sessionAvgTps.toFixed(1) + ' t/s'
      : hasStepTps
      ? '单步速度'
      : speedReason === 'short_timing'
      ? '耗时过短'
      : speedReason === 'canceled'
      ? '已取消'
      : '暂无样本';
    const hasStepCache = parseFloat(lastCacheRate) > 0;
    const liveChipClass =
      lastErrorMsg && !compactingNow && !generatingPending && !pendingRetrying
        ? ' is-error'
        : pendingRetrying
        ? ' is-slow'
        : '';
    const liveChipText =
      lastErrorMsg && !compactingNow && !generatingPending && !pendingRetrying
        ? '错误'
        : pendingRetrying
        ? '重试中'
        : compactingNow
        ? '压缩中'
        : generatingPending
        ? '生成中'
        : '';
    const liveChipHtml = '<span class="ag-tt-live-chip' + liveChipClass + '">' + liveChipText + '</span>';
    const ctxBentoValHtml = hasCompactedEst
      ? '<span class="ag-tt-pill ag-tt-compacted-val">' + compactedCtxPct + '%</span>'
      : compactedPending
      ? '<span class="ag-tt-pill ag-tt-compacted-val">已压缩</span>'
      : '<span class="ag-tt-pill">' + ctxPct + '%</span>';
    const ctxBentoSubText = hasCompactedEst
      ? '已压缩 · 约 ' + fmtTokHud(compactedCtx) + ' / ' + escapeStatusHtml(limitKStr)
      : compactedPending
      ? generatingPending
        ? '生成完成后更新'
        : '下次调用后更新'
      : '已用 ' + fmtTokHud(lastCtx) + ' / ' + escapeStatusHtml(limitKStr);

    const ctxUsedTargetPct = contextLimitTokens > 0 ? Math.min(100, (lastCtx / contextLimitTokens) * 100) : 0;
    const compactedTargetPct =
      hasCompactedEst && contextLimitTokens > 0
        ? Math.min(100, (compactedCtx / contextLimitTokens) * 100)
        : 0;
    const compactedPcts = hasCompactedEst
      ? computeSegPctsHud([compactedStaticCtx, compactedSummaryTok], compactedTargetPct, 1.6)
      : [0, 0];

    const rawBd = !compactedPending && stats.contextBreakdown && typeof stats.contextBreakdown === 'object'
      ? stats.contextBreakdown
      : null;
    const ctxBreakdownItems = [];
    if (rawBd) {
      for (let i = 0; i < AG_CTX_BREAKDOWN_CHANNELS.length; i++) {
        const ch = AG_CTX_BREAKDOWN_CHANNELS[i];
        const v = Number(rawBd[ch.key]) || 0;
        if (v > 0) {
          ctxBreakdownItems.push({ ch: ch, val: v, order: i });
        }
      }
      ctxBreakdownItems.sort((a, b) => b.val - a.val || a.order - b.order);
    }
    const hasCtxBreakdown = ctxBreakdownItems.length > 0;

    const hasStepWrite = cacheWrite > 0;
    const ctxPcts = hasCtxBreakdown
      ? computeSegPctsHud(
          ctxBreakdownItems.map((it) => it.val),
          ctxUsedTargetPct,
          1.1
        )
      : hasStepWrite
      ? computeSegPctsHud([inTok, cacheWrite, cacheRead], ctxUsedTargetPct, 1.5)
      : computeSegPctsHud([inTok, cacheRead], ctxUsedTargetPct, 1.6);

    const ctxSegsHtml = hasCompactedEst
      ? '<div class="ag-tt-seg ag-tt-c-slate" style="width:' +
        compactedPcts[0] +
        '%"></div><div class="ag-tt-seg ag-tt-c-emerald" style="width:' +
        compactedPcts[1] +
        '%"></div>'
      : compactedPending
      ? '<div class="ag-tt-seg ag-tt-c-emerald" style="width:8%"></div>'
      : hasCtxBreakdown
      ? ctxBreakdownItems
          .map((it, idx) => {
            const winPct = contextLimitTokens > 0 ? ((it.val / contextLimitTokens) * 100).toFixed(1) : '0.0';
            const tip = it.ch.label + ' · ' + fmtNumHud(it.val) + ' (' + winPct + '%)';
            return (
              '<div class="ag-tt-seg ' +
              it.ch.cls +
              '" style="width:' +
              ctxPcts[idx] +
              '%" title="' +
              escapeStatusHtml(tip) +
              '"></div>'
            );
          })
          .join('')
      : hasStepWrite
      ? '<div class="ag-tt-seg ag-tt-c-ctx-new" style="width:' +
        ctxPcts[0] +
        '%"></div><div class="ag-tt-seg ag-tt-c-slate" style="width:' +
        ctxPcts[1] +
        '%"></div><div class="ag-tt-seg ag-tt-c-ctx-cache" style="width:' +
        ctxPcts[2] +
        '%"></div>'
      : '<div class="ag-tt-seg ag-tt-c-ctx-new" style="width:' +
        ctxPcts[0] +
        '%"></div><div class="ag-tt-seg ag-tt-c-ctx-cache" style="width:' +
        ctxPcts[1] +
        '%"></div>';
    const ctxWriteLeg = hasStepWrite
      ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>写缓存 ' + fmtNumHud(cacheWrite) + '</span>'
      : '';
    const ctxBarTopMetaHtml = hasCompactedEst
      ? '<strong>约 ' + fmtNumHud(compactedCtx) + '</strong> / ' + escapeStatusHtml(limitKStr)
      : compactedPending
      ? '<strong>已压缩</strong>' + (compactSummaryKb > 0 ? ' · 摘要 ' + compactSummaryKb + ' KB' : '')
      : '<strong>' + fmtNumHud(lastCtx) + '</strong> / ' + escapeStatusHtml(limitKStr);
    const ctxBarFooterHtml = hasCompactedEst
      ? '<div class="ag-tt-legend">' +
        '<span class="ag-tt-legend-left">' +
        (compactedStaticCtx > 0
          ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>静态 ' +
            fmtNumHud(compactedStaticCtx) +
            '</span>'
          : '') +
        (compactedSummaryTok > 0
          ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>摘要 ' +
            fmtNumHud(compactedSummaryTok) +
            '</span>'
          : '') +
        '</span>' +
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-dot-outline"></span>剩余 ' +
        fmtTokHud(remainCtx) +
        '</span>' +
        '</div>'
      : compactedPending
      ? '<div class="ag-tt-legend"><span class="ag-tt-legend-left"><span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>压缩前 ' +
        fmtNumHud(lastCtx) +
        ' (' +
        ctxPct +
        '%) · 下次调用后更新</span></span></div>'
      : hasCtxBreakdown
      ? '<div class="ag-tt-ctx-grid">' +
        ctxBreakdownItems
          .map((it) => {
            return (
              '<div class="ag-tt-ctx-row" title="' +
              escapeStatusHtml(it.ch.label + ' · ' + fmtNumHud(it.val)) +
              '">' +
              '<span class="ag-tt-ctx-row-l"><span class="ag-tt-swatch ' +
              it.ch.cls +
              '"></span><span class="ag-tt-ctx-lbl">' +
              escapeStatusHtml(it.ch.label) +
              '</span></span>' +
              '<span class="ag-tt-ctx-val">' +
              fmtTokHud(it.val) +
              '</span>' +
              '</div>'
            );
          })
          .join('') +
        '</div>'
      : '<div class="ag-tt-legend"><span class="ag-tt-legend-left">' +
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-ctx-new"></span>新增 ' +
        fmtNumHud(inTok) +
        '</span>' +
        ctxWriteLeg +
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-ctx-cache"></span>缓存 ' +
        fmtNumHud(cacheRead) +
        ' (' +
        lastCacheRate +
        '%)</span>' +
        '</span>' +
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-dot-outline"></span>剩余 ' +
        fmtTokHud(remainCtx) +
        '</span></div>';

    const durLeadSec = hasTtft ? ttft : Math.max(0, totDur - streamDur);
    const durPcts = computeSegPctsHud([durLeadSec, streamDur], 100, 3);
    const ttftLegendText = hasTtft ? 'TTFT ' + ttft.toFixed(2) + 's' : 'TTFT --';
    const isMultiStepTurn = turnSteps > 1;
    const outColLabel = isMultiStepTurn ? '本轮输出（' + turnSteps + ' 步）' : '本次输出';
    const outColTotal = isMultiStepTurn ? turnOut : outTok;
    const outColThink = isMultiStepTurn ? turnThink : thinkTok;
    const outColResp = isMultiStepTurn ? turnResp : respTok;
    const outColPcts = computeSegPctsHud([outColThink, outColResp], 100, 3);
    const hasTotalWrite = totalCacheWrite > 0;
    const totalInPcts = hasTotalWrite
      ? computeSegPctsHud([totalIn, totalCacheWrite, totalCache], 100, 2)
      : computeSegPctsHud([totalIn, totalCache], 100, 2);
    const totalOutPcts = computeSegPctsHud([totalThink, totalResp], 100, 2);
    const sessionCallsBadge =
      userStepsCount +
      ' 轮 · ' +
      validCount +
      ' 次调用' +
      (compactionCount > 0 ? '（含 ' + compactionCount + ' 次压缩）' : '');

    const totalInSegsHtml = hasTotalWrite
      ? '<div class="ag-tt-seg ag-tt-c-mist" style="width:' +
        totalInPcts[0] +
        '%"></div><div class="ag-tt-seg ag-tt-c-slate" style="width:' +
        totalInPcts[1] +
        '%"></div><div class="ag-tt-seg ag-tt-c-emerald" style="width:' +
        totalInPcts[2] +
        '%"></div>'
      : '<div class="ag-tt-seg ag-tt-c-mist" style="width:' +
        totalInPcts[0] +
        '%"></div><div class="ag-tt-seg ag-tt-c-emerald" style="width:' +
        totalInPcts[1] +
        '%"></div>';
    const totalWriteLeg = hasTotalWrite
      ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>写缓存 ' +
        fmtTokHud(totalCacheWrite) +
        '</span>'
      : '';

    const prefsDrawerHtml = buildTooltipQuickPrefsHtml();
    const prefsBtnHtml =
      '<button type="button" class="ag-tt-btn-prefs" data-ag-tt-prefs="1" aria-label="显示偏好">' +
      '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
      '<line x1="2.5" y1="4.5" x2="13.5" y2="4.5"/>' +
      '<circle cx="5.5" cy="4.5" r="1.6" fill="var(--ag-tt-bg, currentColor)"/>' +
      '<line x1="2.5" y1="11.5" x2="13.5" y2="11.5"/>' +
      '<circle cx="10.5" cy="11.5" r="1.6" fill="var(--ag-tt-bg, currentColor)"/>' +
      '</svg>' +
      '</button>';

    const activeQuota = quotaPayload !== undefined ? quotaPayload : window.__ag_quota_payload;
    const quotaSectionHtml = renderQuotaSectionHtml(activeQuota, runtimeCfg, nowMs);

    return (
      '<div class="ag-tt-wrap ' +
      ctxLevelClass +
      '">' +
      '<div class="ag-tt-hdr">' +
      '<span class="ag-tt-hdr-left">最近调用</span>' +
      '<span class="ag-tt-hdr-right">' +
      liveChipHtml +
      '<span class="ag-tt-gen-chip">Gen #' +
      genIdx +
      '</span></span>' +
      '</div>' +
      '<div class="ag-tt-wait-note" id="ag-tt-wait-note"></div>' +
      '<div class="ag-tt-bento">' +
      '<div class="ag-tt-bento-cell">' +
      '<div class="ag-tt-bento-lbl">生成速度</div>' +
      '<div class="ag-tt-bento-val-row">' +
      '<span class="ag-tt-bento-val">' +
      mainTpsDisplay +
      '</span>' +
      '<span class="ag-tt-bento-unit">t/s</span>' +
      '</div>' +
      '<div class="ag-tt-bento-sub">' +
      speedSub +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-bento-cell">' +
      '<div class="ag-tt-bento-lbl">上下文窗口</div>' +
      '<div class="ag-tt-bento-val-row">' +
      ctxBentoValHtml +
      '</div>' +
      '<div class="ag-tt-bento-sub">' +
      ctxBentoSubText +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-bento-cell">' +
      '<div class="ag-tt-bento-lbl">缓存命中</div>' +
      '<div class="ag-tt-bento-val-row">' +
      '<span class="ag-tt-bento-val' +
      (hasStepCache ? ' ag-tt-val-good' : '') +
      '">' +
      lastCacheRate +
      '%</span>' +
      '</div>' +
      '<div class="ag-tt-bento-sub">会话累计 ' +
      sessionCacheRate +
      '%</div>' +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-bar-blk ag-tt-none">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">当前上下文</span>' +
      '<span class="ag-tt-bar-meta">' +
      ctxBarTopMetaHtml +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-track">' +
      ctxSegsHtml +
      '</div>' +
      ctxBarFooterHtml +
      '</div>' +
      '<div class="ag-tt-l2">' +
      '<div class="ag-tt-l2-inner">' +
      '<div class="ag-tt-grid-2">' +
      '<div class="ag-tt-grid-2-col">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">响应耗时</span>' +
      '<span class="ag-tt-bar-meta"><strong>' +
      totDur.toFixed(2) +
      's</strong></span>' +
      '</div>' +
      '<div class="ag-tt-track">' +
      '<div class="ag-tt-seg ag-tt-c-slate" style="width:' +
      durPcts[0] +
      '%"></div>' +
      '<div class="ag-tt-seg ag-tt-c-brand" style="width:' +
      durPcts[1] +
      '%"></div>' +
      '</div>' +
      '<div class="ag-tt-legend">' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>' +
      ttftLegendText +
      '</span>' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>流式 ' +
      streamDur.toFixed(2) +
      's</span>' +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-grid-2-col">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">' +
      outColLabel +
      '</span>' +
      '<span class="ag-tt-bar-meta"><strong>' +
      fmtNumHud(outColTotal) +
      '</strong></span>' +
      '</div>' +
      '<div class="ag-tt-track">' +
      '<div class="ag-tt-seg ag-tt-c-indigo" style="width:' +
      outColPcts[0] +
      '%"></div>' +
      '<div class="ag-tt-seg ag-tt-c-brand" style="width:' +
      outColPcts[1] +
      '%"></div>' +
      '</div>' +
      '<div class="ag-tt-legend">' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-indigo"></span>思考 ' +
      fmtNumHud(outColThink) +
      '</span>' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>正文 ' +
      fmtNumHud(outColResp) +
      '</span>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-sec-hdr">' +
      '<span>会话累计</span>' +
      '<span class="ag-tt-badge-inline">' +
      sessionCallsBadge +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-grid-2 ag-tt-none">' +
      '<div class="ag-tt-grid-2-col">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">累计输入</span>' +
      '<span class="ag-tt-bar-meta"><strong>' +
      fmtTokHud(totalPrompt) +
      '</strong></span>' +
      '</div>' +
      '<div class="ag-tt-track">' +
      totalInSegsHtml +
      '</div>' +
      '<div class="ag-tt-legend">' +
      (hasTotalWrite
        ? '<span class="ag-tt-legend-left">' +
          '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-mist"></span>新增 ' +
          fmtTokHud(totalIn) +
          '</span>' +
          totalWriteLeg +
          '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>缓存 ' +
          fmtTokHud(totalCache) +
          '</span>' +
          '</span>'
        : '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-mist"></span>新增 ' +
          fmtTokHud(totalIn) +
          '</span>' +
          '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>缓存 ' +
          fmtTokHud(totalCache) +
          '</span>') +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-grid-2-col">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">累计输出</span>' +
      '<span class="ag-tt-bar-meta"><strong>' +
      fmtTokHud(totalOut) +
      '</strong></span>' +
      '</div>' +
      '<div class="ag-tt-track">' +
      '<div class="ag-tt-seg ag-tt-c-indigo" style="width:' +
      totalOutPcts[0] +
      '%"></div>' +
      '<div class="ag-tt-seg ag-tt-c-brand" style="width:' +
      totalOutPcts[1] +
      '%"></div>' +
      '</div>' +
      '<div class="ag-tt-legend">' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-indigo"></span>思考 ' +
      fmtTokHud(totalThink) +
      '</span>' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>正文/工具 ' +
      fmtTokHud(totalResp) +
      '</span>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '</div>' +
      quotaSectionHtml +
      prefsDrawerHtml +
      '<div class="ag-tt-footer-clip">' +
      '<div class="ag-tt-footer">' +
      '<span class="ag-tt-footer-summary">' +
      userStepsCount +
      ' 轮 · ' +
      validCount +
      ' 次 · ' +
      totDur.toFixed(2) +
      's</span>' +
      '<span class="ag-tt-footer-actions">' +
      prefsBtnHtml +
      '<button type="button" class="ag-tt-btn-toggle" data-ag-tt-toggle="1">' +
      '<span class="ag-tt-toggle-lbl ag-tt-lbl-expand">展开</span>' +
      '<span class="ag-tt-toggle-lbl ag-tt-lbl-collapse">收起</span>' +
      '<svg class="ag-tt-chevron" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>' +
      '</button>' +
      '</span>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function hydrateTelemetryHtmlInPlace(payload, runtimeCfg, quotaPayload, nowMs) {
    if (!payload || !payload.hasData || !payload.stats) return payload;
    payload.inlineHtml = renderInlineTelemetryFromStats(payload.stats, runtimeCfg);
    payload.tooltipHtml = renderMetricsTooltipFromStats(
      payload.stats,
      runtimeCfg,
      quotaPayload !== undefined ? quotaPayload : window.__ag_quota_payload,
      nowMs
    );
    return payload;
  }
