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

  function formatQuotaPctHud(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return '--';
    const clamped = Math.max(0, Math.min(100, num));
    if (clamped >= 99.95) return '100';
    if (clamped <= 0.05) return '0';
    const fixed1 = Math.round(clamped * 10) / 10;
    return Number.isInteger(fixed1) ? String(fixed1) : fixed1.toFixed(1);
  }

  const HUD_EN_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function formatQuotaResetTimestampHud(targetMs, runtimeCfg) {
    const dt = new Date(targetMs);
    if (!Number.isFinite(dt.getTime())) return '';
    const lang = getActiveHudLanguage(runtimeCfg);
    const monthNum = dt.getMonth() + 1;
    const dayNum = dt.getDate();
    const hh = String(dt.getHours()).padStart(2, '0');
    const mm = String(dt.getMinutes()).padStart(2, '0');
    const monthStr =
      lang === 'en'
        ? HUD_EN_MONTH_SHORT[dt.getMonth()] || String(monthNum)
        : lang === 'zh-HK'
        ? String(monthNum).padStart(2, '0')
        : String(monthNum);
    const dayStr = lang === 'zh-HK' ? String(dayNum).padStart(2, '0') : String(dayNum);
    return hudT('quota.reset_at', [monthStr, dayStr, hh + ':' + mm], runtimeCfg);
  }

  function formatQuotaCountdownHud(resetTime, resetMs, remainingPct, nowMs, runtimeCfg) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    let targetMs = Number.isFinite(Number(resetMs)) && Number(resetMs) > 0 ? Number(resetMs) : 0;
    if (!targetMs && typeof resetTime === 'string' && resetTime.trim()) {
      const parsed = Date.parse(resetTime);
      if (Number.isFinite(parsed) && parsed > 0) targetMs = parsed;
    }
    if (!targetMs) {
      return Number(remainingPct) >= 99.9 ? hudT('quota.full', null, runtimeCfg) : '';
    }
    const diffMs = targetMs - now;
    if (diffMs <= 0) {
      return Number(remainingPct) >= 99.9
        ? hudT('quota.full', null, runtimeCfg)
        : hudT('quota.reset_soon', null, runtimeCfg);
    }
    const resetFmt =
      runtimeCfg && runtimeCfg.quota && runtimeCfg.quota.resetTimeFormat === 'timestamp'
        ? 'timestamp'
        : 'countdown';
    if (resetFmt === 'timestamp') {
      const absStr = formatQuotaResetTimestampHud(targetMs, runtimeCfg);
      if (absStr) return absStr;
    }
    const totalMin = Math.floor(diffMs / 60000);
    if (totalMin < 1) return hudT('quota.reset_soon', null, runtimeCfg);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days >= 1) {
      return hours > 0
        ? hudT('quota.reset_dh', [days, hours], runtimeCfg)
        : hudT('quota.reset_d', [days], runtimeCfg);
    }
    if (hours >= 1) {
      return mins > 0
        ? hudT('quota.reset_hm', [hours, mins], runtimeCfg)
        : hudT('quota.reset_h', [hours], runtimeCfg);
    }
    return hudT('quota.reset_m', [mins], runtimeCfg);
  }

  function computeWeeklyBudgetMarkers(dailyBudgetCfg, resetTime, resetMs, nowMs, runtimeCfg) {
    if (!dailyBudgetCfg || !dailyBudgetCfg.enabled) return null;
    const weekdayLabels = getHudWeekdayLabels(runtimeCfg);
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
      ordered.push({ dayIdx: d, weekdayIdx: wd, weekdayLabel: weekdayLabels[wd], weight: w });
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

  function getQuotaWindowLabelHud(bucket, runtimeCfg) {
    if (!bucket) return hudT('quota.win_weekly', null, runtimeCfg);
    const k = String(bucket.windowKind || '').toLowerCase();
    if (k === '5h') return hudT('quota.win_5h', null, runtimeCfg);
    if (k === 'daily') return hudT('quota.win_daily', null, runtimeCfg);
    if (k === 'monthly') return hudT('quota.win_monthly', null, runtimeCfg);
    if (k === 'weekly') return hudT('quota.win_weekly', null, runtimeCfg);
    if (bucket.windowLabel && String(bucket.windowLabel).trim()) {
      return String(bucket.windowLabel).trim();
    }
    return k ? k : hudT('quota.win_cycle', null, runtimeCfg);
  }

  function resolveQuotaPoolTitleHud(pool, fallbackKey, runtimeCfg) {
    if (!pool || typeof pool !== 'object') {
      return hudT(fallbackKey || 'quota.pool_extra', null, runtimeCfg);
    }
    const pk = String(pool.poolKey || '');
    const pl = String(pool.poolLabel || '').trim();
    if (pk === 'Gemini' || pl === 'Gemini 模型') {
      return hudT('quota.pool_gemini', null, runtimeCfg);
    }
    if (pk === 'Claude & GPT' || pl === 'Claude 与 GPT 模型') {
      return hudT('quota.pool_claude_gpt', null, runtimeCfg);
    }
    if (
      !pl ||
      pl === '专项额度' ||
      pl === 'Dedicated Quota' ||
      pk === 'Dedicated' ||
      pk.startsWith('Dedicated#') ||
      pk === 'Dedicated 3P' ||
      pk.startsWith('Dedicated 3P#')
    ) {
      return hudT(fallbackKey || 'quota.pool_extra', null, runtimeCfg);
    }
    return pl;
  }

  function formatQuotaPoolModelsTipHud(pool, runtimeCfg) {
    if (!pool || !Array.isArray(pool.models) || pool.models.length === 0) return '';
    const cleaned = [];
    for (let i = 0; i < pool.models.length; i++) {
      const m = String(pool.models[i] || '').trim();
      if (m && cleaned.indexOf(m) === -1) cleaned.push(m);
    }
    if (cleaned.length === 0) return '';
    return hudT('quota.pool_models_tip', [cleaned.join(', ')], runtimeCfg);
  }

  function getQuotaPoolWindowsHud(pool) {
    if (!pool || typeof pool !== 'object') return [];
    if (Array.isArray(pool.windows) && pool.windows.length > 0) {
      return pool.windows.filter((w) => w && typeof w === 'object');
    }
    const out = [];
    if (pool.longWindow && typeof pool.longWindow === 'object') out.push(pool.longWindow);
    if (pool.shortWindow && typeof pool.shortWindow === 'object') out.push(pool.shortWindow);
    return out;
  }

  function renderQuotaBarItemHtml(bucket, opts) {
    if (!bucket) return '';
    const o = opts || {};
    const cfg = o.runtimeCfg;
    const winKind = String(bucket.windowKind || 'weekly').toLowerCase();
    const defaultLabel = getQuotaWindowLabelHud(bucket, cfg);
    const labelText = o.labelOverride || defaultLabel;
    const remPct = Math.max(0, Math.min(100, Number(bucket.remainingPct) || 0));
    const usedPct = Math.max(0, Math.min(100, Number(bucket.usedPct != null ? bucket.usedPct : 100 - remPct)));
    const remStr = formatQuotaPctHud(remPct);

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
        '<div class="ag-tt-seg ag-tt-quota-fill ag-tt-quota-fill-self" style="width:' +
        selfPct.toFixed(1) +
        '%"></div>' +
        '<div class="ag-tt-seg ag-tt-quota-fill-other" style="width:' +
        otherPct.toFixed(1) +
        '%"></div>';

      const subPieces = [];
      if (selfPct >= 0.1 || localCalls > 0) {
        subPieces.push(hudT('quota.acct_self_approx', [formatQuotaPctHud(selfPct)], cfg));
      }
      if (otherPct >= 0.1) {
        subPieces.push(
          hudT(extPct >= 0.1 ? 'quota.acct_group_other' : 'quota.acct_pre_track', [formatQuotaPctHud(otherPct)], cfg)
        );
      } else if (localTok > 0) {
        subPieces.push(fmtTokHud(localTok) + ' tok');
      }
      if (subPieces.length === 0 && usedPct < 0.1) {
        subPieces.push(hudT('quota.acct_self_zero', null, cfg));
      }
      const acctDetailTip =
        hudT('quota.acct_tip_main', [formatQuotaPctHud(selfPct), fmtTokHud(localTok), localCalls], cfg) +
        (extPct >= 0.1 ? hudT('quota.acct_tip_ext', [formatQuotaPctHud(extPct)], cfg) : '') +
        (basePct >= 0.1 ? hudT('quota.acct_tip_base', [formatQuotaPctHud(basePct)], cfg) : '');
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
        '<div class="ag-tt-seg ag-tt-quota-fill" style="width:' +
        usedPct.toFixed(1) +
        '%"></div>';
    }

    let ticksHtml = '';
    if (winKind === 'weekly' && o.dailyBudget && o.dailyBudget.enabled) {
      const markers = computeWeeklyBudgetMarkers(o.dailyBudget, bucket.resetTime, bucket.resetMs, o.nowMs, cfg);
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
          hudT(markers.isCustom ? 'quota.budget_tip_custom' : 'quota.budget_tip_even', null, cfg) +
          (markers.todayDayIdx >= 0
            ? hudT(
                'quota.budget_tip_today',
                [
                  markers.todayDayIdx + 1,
                  markers.todayWeekdayLabel,
                  formatQuotaPctHud(markers.todayTargetPct),
                  formatQuotaPctHud(usedPct)
                ],
                cfg
              )
            : hudT('quota.budget_tip_used', [formatQuotaPctHud(usedPct)], cfg));
        trackTipParts.push(budgetTip);
      }
    }

    const countdownText = formatQuotaCountdownHud(bucket.resetTime, bucket.resetMs, remPct, o.nowMs, cfg);
    const trackTitleAttr =
      trackTipParts.length > 0 ? ' title="' + escapeStatusHtml(trackTipParts.join('\n')) + '"' : '';

    return (
      '<div class="ag-tt-quota-bar-item' +
      (o.isFullRow ? ' is-fullrow' : '') +
      (o.isSpanFull ? ' is-span-full' : '') +
      '">' +
      '<div class="ag-tt-quota-bar-top">' +
      '<span class="ag-tt-quota-bar-lbl"' +
      (o.labelTitle ? ' title="' + escapeStatusHtml(o.labelTitle) + '"' : '') +
      '>' +
      escapeStatusHtml(labelText) +
      '</span>' +
      '<span class="ag-tt-quota-bar-val">' +
      escapeStatusHtml(hudT('quota.pct_left', [remStr], cfg)) +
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

  function renderQuotaSubgridWindowsHtml(windows, sharedOpts) {
    const isOdd = windows.length % 2 === 1;
    let html = '<div class="ag-tt-quota-subgrid">';
    for (let i = 0; i < windows.length; i++) {
      const spanFull = isOdd && i === windows.length - 1;
      html += renderQuotaBarItemHtml(windows[i], {
        runtimeCfg: sharedOpts.runtimeCfg,
        dailyBudget: sharedOpts.dailyBudget,
        trackAccountUsage: sharedOpts.trackAccountUsage,
        nowMs: sharedOpts.nowMs,
        isFullRow: spanFull,
        isSpanFull: spanFull
      });
    }
    html += '</div>';
    return html;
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
    const sharedOpts = { runtimeCfg: cfg, dailyBudget, trackAccountUsage, nowMs: now };

    const pools = quotaPayload.pools;
    let geminiPool = null;
    let thirdPartyPool = null;
    const extraPools = [];

    for (let i = 0; i < pools.length; i++) {
      const p = pools[i];
      if (!p || p.isAvailable === false) continue;
      const wins = getQuotaPoolWindowsHud(p);
      if (wins.length === 0) continue;
      if (p.poolKey === 'Gemini' && !geminiPool) {
        geminiPool = { pool: p, windows: wins };
      } else if (p.poolKey === 'Claude & GPT' && !thirdPartyPool) {
        thirdPartyPool = { pool: p, windows: wins };
      } else {
        extraPools.push({ pool: p, windows: wins });
      }
    }

    if (!geminiPool && !thirdPartyPool && extraPools.length === 0) {
      return '';
    }

    const renderPrimaryColumn = (entry, fallbackKey) => {
      const title = resolveQuotaPoolTitleHud(entry.pool, fallbackKey, cfg);
      const bars = [];
      for (let i = 0; i < entry.windows.length; i++) {
        bars.push(renderQuotaBarItemHtml(entry.windows[i], sharedOpts));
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

    const renderSoloPrimary = (entry, fallbackKey) => {
      const title = resolveQuotaPoolTitleHud(entry.pool, fallbackKey, cfg);
      const bodyHtml =
        entry.windows.length === 1
          ? renderQuotaBarItemHtml(entry.windows[0], {
              runtimeCfg: cfg,
              dailyBudget,
              trackAccountUsage,
              nowMs: now,
              isFullRow: true
            })
          : renderQuotaSubgridWindowsHtml(entry.windows, sharedOpts);
      return (
        '<div class="ag-tt-quota-solo">' +
        '<div class="ag-tt-quota-col-hdr">' +
        escapeStatusHtml(title) +
        '</div>' +
        bodyHtml +
        '</div>'
      );
    };

    let primaryHtml = '';
    if (geminiPool && thirdPartyPool) {
      primaryHtml =
        '<div class="ag-tt-quota-grid">' +
        renderPrimaryColumn(geminiPool, 'quota.pool_gemini') +
        renderPrimaryColumn(thirdPartyPool, 'quota.pool_claude_gpt') +
        '</div>';
    } else if (geminiPool) {
      primaryHtml = renderSoloPrimary(geminiPool, 'quota.pool_gemini');
    } else if (thirdPartyPool) {
      primaryHtml = renderSoloPrimary(thirdPartyPool, 'quota.pool_claude_gpt');
    }

    let fullRowsHtml = '';
    for (let i = 0; i < extraPools.length; i++) {
      const ep = extraPools[i].pool;
      const wins = extraPools[i].windows;
      const poolTitle = resolveQuotaPoolTitleHud(ep, 'quota.pool_extra', cfg);
      const poolModelsTip = formatQuotaPoolModelsTipHud(ep, cfg);
      const isFirstBlock = !primaryHtml && i === 0;
      if (wins.length === 1) {
        const winText = getQuotaWindowLabelHud(wins[0], cfg);
        fullRowsHtml +=
          '<div class="ag-tt-quota-fullrow' +
          (isFirstBlock ? ' is-first' : '') +
          '">' +
          renderQuotaBarItemHtml(wins[0], {
            labelOverride: poolTitle + ' · ' + winText,
            labelTitle: poolModelsTip,
            runtimeCfg: cfg,
            dailyBudget,
            trackAccountUsage,
            nowMs: now,
            isFullRow: true
          }) +
          '</div>';
      } else {
        fullRowsHtml +=
          '<div class="ag-tt-quota-fullrow is-multi' +
          (isFirstBlock ? ' is-first' : '') +
          '">' +
          '<div class="ag-tt-quota-col-hdr"' +
          (poolModelsTip ? ' title="' + escapeStatusHtml(poolModelsTip) + '"' : '') +
          '>' +
          escapeStatusHtml(poolTitle) +
          '</div>' +
          renderQuotaSubgridWindowsHtml(wins, sharedOpts) +
          '</div>';
      }
    }

    const tierBadge = quotaPayload.account && quotaPayload.account.tierBadge ? String(quotaPayload.account.tierBadge) : '';
    const staleTag = quotaPayload.isStale ? hudT('quota.stale_tag', null, cfg) : '';

    return (
      '<div class="ag-tt-quota">' +
      '<div class="ag-tt-quota-hdr">' +
      '<span class="ag-tt-quota-title">' +
      escapeStatusHtml(hudT('quota.title', null, cfg) + staleTag) +
      '</span>' +
      (tierBadge ? '<span class="ag-tt-quota-tier">' + escapeStatusHtml(tierBadge) + '</span>' : '') +
      '</div>' +
      primaryHtml +
      fullRowsHtml +
      '</div>'
    );
  }

  function buildDefaultStatusDotHtml(stats, runtimeCfg) {
    const lvl = stats && stats.statusLevel ? stats.statusLevel : 'idle';
    const cls =
      lvl === 'error'
        ? 'ag-ctx-pending-dot ag-dot-error'
        : lvl === 'retrying'
        ? 'ag-ctx-pending-dot ag-dot-slow'
        : lvl === 'running'
        ? 'ag-ctx-pending-dot ag-dot-running'
        : 'ag-ctx-pending-dot ag-dot-idle';
    const rawErr = stats && stats.lastErrorMsg ? String(stats.lastErrorMsg).slice(0, 120) : '';
    const errMsg =
      rawErr === '执行失败' || rawErr === '请求失败'
        ? hudT('status.err_request', null, runtimeCfg)
        : rawErr;
    const retryCnt = stats && stats.pendingRetryCount ? Number(stats.pendingRetryCount) : 0;
    const retryReason = stats && stats.pendingRetryReason ? String(stats.pendingRetryReason).slice(0, 100) : '';
    const title =
      lvl === 'error'
        ? hudT('status.error_detail', [errMsg], runtimeCfg)
        : lvl === 'retrying'
        ? hudT('status.retrying_count', [retryCnt, retryReason ? ' · ' + retryReason : ''], runtimeCfg)
        : stats && stats.compactingNow
        ? hudT('status.compacting', null, runtimeCfg)
        : stats && stats.generatingPending
        ? hudT('status.generating', null, runtimeCfg)
        : hudT('status.ready', null, runtimeCfg);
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
    '<path d="m5 12 7-7 7 7"/>' +
    '<path d="M12 19V5"/>' +
    '</svg>';

  const AG_ICO_OUT =
    '<svg class="ag-metric-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 5v14"/>' +
    '<path d="m19 12-7 7-7-7"/>' +
    '</svg>';

  const AG_CTX_BREAKDOWN_CHANNELS = [
    { key: 'toolResults', labelKey: 'tooltip.ch_tool_results', cls: 'ag-tt-ch-tool-results' },
    { key: 'assistant', labelKey: 'tooltip.ch_assistant', cls: 'ag-tt-ch-assistant' },
    { key: 'systemPrompt', labelKey: 'tooltip.ch_system_prompt', cls: 'ag-tt-ch-system-prompt' },
    { key: 'systemTools', labelKey: 'tooltip.ch_system_tools', cls: 'ag-tt-ch-system-tools' },
    { key: 'userRules', labelKey: 'tooltip.ch_user_rules', cls: 'ag-tt-ch-user-rules' },
    { key: 'checkpoint', labelKey: 'tooltip.ch_checkpoint', cls: 'ag-tt-ch-checkpoint' },
    { key: 'skills', labelKey: 'tooltip.ch_skills', cls: 'ag-tt-ch-skills' },
    { key: 'subagent', labelKey: 'tooltip.ch_subagent', cls: 'ag-tt-ch-subagent' },
    { key: 'userInput', labelKey: 'tooltip.ch_user_input', cls: 'ag-tt-ch-user-input' },
    { key: 'mcpTools', labelKey: 'tooltip.ch_mcp_tools', cls: 'ag-tt-ch-mcp-tools' }
  ];

  function buildTooltipQuickPrefsHtml(runtimeCfg) {
    const cfg = runtimeCfg || (typeof window !== 'undefined' && window.__ag_hud_runtime_cfg) || {};
    const curLang = normalizeHudLanguage(cfg.language, cfg.modules && cfg.modules.i18n);
    const curPos = cfg.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
    const curCache = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const quotaOn = !cfg.modules || cfg.modules.quota !== false;
    const curResetFmt =
      cfg.quota && cfg.quota.resetTimeFormat === 'timestamp' ? 'timestamp' : 'countdown';
    const resetFmtRowHtml = quotaOn
      ? '<div class="ag-tt-prefs-row">' +
        '<span class="ag-tt-prefs-lbl">' +
        escapeStatusHtml(hudT('prefs.reset_time_label', null, cfg)) +
        '</span>' +
        '<span class="ag-hud-seg ag-tt-prefs-seg-lang" role="group" aria-label="' +
        escapeStatusHtml(hudT('prefs.reset_time_label', null, cfg)) +
        '">' +
        '<button type="button" class="ag-hud-seg-btn' +
        (curResetFmt !== 'timestamp' ? ' is-active' : '') +
        '" data-ag-quota-reset-fmt="countdown">' +
        escapeStatusHtml(hudT('prefs.reset_time_countdown', null, cfg)) +
        '</button>' +
        '<button type="button" class="ag-hud-seg-btn' +
        (curResetFmt === 'timestamp' ? ' is-active' : '') +
        '" data-ag-quota-reset-fmt="timestamp">' +
        escapeStatusHtml(hudT('prefs.reset_time_timestamp', null, cfg)) +
        '</button>' +
        '</span>' +
        '</div>'
      : '';
    return (
      '<div class="ag-tt-prefs">' +
      '<div class="ag-tt-prefs-inner">' +
      '<div class="ag-tt-prefs-row">' +
      '<span class="ag-tt-prefs-lbl">' +
      escapeStatusHtml(hudT('prefs.language', null, cfg)) +
      '</span>' +
      '<span class="ag-hud-seg ag-tt-prefs-seg-lang" role="group" aria-label="' +
      escapeStatusHtml(hudT('prefs.language', null, cfg)) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curLang === 'zh-CN' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="zh-CN" aria-label="' +
      escapeStatusHtml(hudT('lang.opt_zh_cn', null, cfg)) +
      '">' +
      escapeStatusHtml(hudT('lang.short_zh_cn', null, cfg)) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curLang === 'zh-HK' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="zh-HK" aria-label="' +
      escapeStatusHtml(hudT('lang.opt_zh_hk', null, cfg)) +
      '">' +
      escapeStatusHtml(hudT('lang.short_zh_hk', null, cfg)) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curLang === 'ja' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="ja" aria-label="' +
      escapeStatusHtml(hudT('lang.opt_ja', null, cfg)) +
      '">' +
      escapeStatusHtml(hudT('lang.short_ja', null, cfg)) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curLang === 'en' ? ' is-active' : '') +
      '" data-ag-cfg-key="language" data-ag-cfg-val="en" aria-label="' +
      escapeStatusHtml(hudT('lang.opt_en', null, cfg)) +
      '">' +
      escapeStatusHtml(hudT('lang.short_en', null, cfg)) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-prefs-row">' +
      '<span class="ag-tt-prefs-lbl">' +
      escapeStatusHtml(hudT('prefs.pos_label', null, cfg)) +
      '</span>' +
      '<span class="ag-hud-seg ag-tt-prefs-seg-lang" role="group" aria-label="' +
      escapeStatusHtml(hudT('prefs.pos_label', null, cfg)) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curPos === 'bottom' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryPosition" data-ag-cfg-val="bottom">' +
      escapeStatusHtml(hudT('prefs.pos_bottom', null, cfg)) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curPos === 'top-right' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryPosition" data-ag-cfg-val="top-right">' +
      escapeStatusHtml(hudT('prefs.pos_top_right', null, cfg)) +
      '</button>' +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-prefs-row">' +
      '<span class="ag-tt-prefs-lbl">' +
      escapeStatusHtml(hudT('prefs.cache_label', null, cfg)) +
      '</span>' +
      '<span class="ag-hud-seg ag-tt-prefs-seg-lang" role="group" aria-label="' +
      escapeStatusHtml(hudT('prefs.cache_label', null, cfg)) +
      '">' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curCache === 'session' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="session">' +
      escapeStatusHtml(hudT('prefs.cache_session', null, cfg)) +
      '</button>' +
      '<button type="button" class="ag-hud-seg-btn' +
      (curCache === 'step' ? ' is-active' : '') +
      '" data-ag-cfg-key="telemetryCacheMode" data-ag-cfg-val="step">' +
      escapeStatusHtml(hudT('prefs.cache_step', null, cfg)) +
      '</button>' +
      '</span>' +
      '</div>' +
      resetFmtRowHtml +
      '</div>' +
      '</div>'
    );
  }

  function renderInlineTelemetryFromStats(stats, runtimeCfg) {
    if (!stats) return '';
    const cfg = runtimeCfg || (typeof window !== 'undefined' && window.__ag_hud_runtime_cfg) || {};
    const telemetryCacheMode = cfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const statusDotHtml = buildDefaultStatusDotHtml(stats, cfg);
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
    const compactedWord = escapeStatusHtml(hudT('pill.compacted', null, cfg));
    const ctxHtml = compactedPending
      ? compactedCtx > 0
        ? '<span class="ag-metric-item" aria-label="' +
          escapeStatusHtml(hudT('pill.aria_ctx_compacted', null, cfg)) +
          '">' +
          AG_ICO_CTX +
          '<span class="ag-ctx-compacted">' +
          compactedWord +
          ' <span class="ag-inline-num" data-ag-slot="ctx-pct">' +
          compactedCtxPct +
          '%</span></span></span>'
        : '<span class="ag-metric-item" aria-label="' +
          escapeStatusHtml(hudT('pill.aria_ctx_status', null, cfg)) +
          '">' +
          AG_ICO_CTX +
          '<span class="ag-ctx-compacted">' +
          compactedWord +
          '</span></span>'
      : '<span class="ag-metric-item" aria-label="' +
        escapeStatusHtml(hudT('pill.aria_ctx_pct', null, cfg)) +
        '">' +
        AG_ICO_CTX +
        '<span class="' +
        ctxClass +
        ' ag-inline-num" data-ag-slot="ctx-pct">' +
        ctxPct +
        '%</span></span>';

    return (
      statusDotHtml +
      '<span class="ag-metric-item" aria-label="' +
      escapeStatusHtml(hudT('pill.aria_speed', null, cfg)) +
      '">' +
      AG_ICO_SPEED +
      '<span><span class="ag-inline-num" data-ag-slot="tps">' +
      tpsText +
      '</span> t/s</span></span>' +
      ctxHtml +
      '<span class="ag-metric-item ag-metric-cache" aria-label="' +
      escapeStatusHtml(hudT('pill.aria_cache', null, cfg)) +
      '">' +
      AG_ICO_CACHE +
      '<span class="ag-inline-num" data-ag-slot="cache">' +
      cacheVal +
      '%</span></span>'
    );
  }

  function renderMetricsTooltipFromStats(stats, runtimeCfg, quotaPayload, nowMs) {
    if (!stats) return '';
    const cfg = runtimeCfg || (typeof window !== 'undefined' && window.__ag_hud_runtime_cfg) || {};
    const tr = (k, v) => hudT(k, v, cfg);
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
    const generatingPending = Boolean(stats.generatingPending);

    const turnSteps = Number(stats.turnSteps) || 0;
    const turnOut = Number(stats.turnOut) || 0;
    const turnThink = Number(stats.turnThink) || 0;
    const turnResp = Number(stats.turnResp) || 0;

    const userStepsCount = Number(stats.userStepsCount) || 0;
    const validCount = Number(stats.validCount) || Number(stats.genIdx) || 1;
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
      ? tr('tooltip.speed_session_avg', [sessionAvgTps.toFixed(1)])
      : hasStepTps
      ? tr('tooltip.speed_step_only')
      : speedReason === 'short_timing'
      ? tr('tooltip.speed_short')
      : speedReason === 'canceled'
      ? tr('tooltip.speed_canceled')
      : tr('tooltip.speed_no_sample');
    const hasStepCache = parseFloat(lastCacheRate) > 0;
    // Live status chip is owned by syncTooltipLiveOverlay so state transitions never rebuild the tooltip DOM
    const liveChipHtml = '<span class="ag-tt-live-chip" data-visible="0"></span>';
    const compactedLabel = escapeStatusHtml(tr('pill.compacted'));
    const ctxBentoValHtml = hasCompactedEst
      ? '<span class="ag-tt-pill ag-tt-compacted-val">' + compactedCtxPct + '%</span>'
      : compactedPending
      ? '<span class="ag-tt-pill ag-tt-compacted-val">' + compactedLabel + '</span>'
      : '<span class="ag-tt-pill">' + ctxPct + '%</span>';
    const ctxBentoSubText = hasCompactedEst
      ? escapeStatusHtml(tr('tooltip.ctx_compacted_est', [fmtTokHud(compactedCtx), limitKStr]))
      : compactedPending
      ? escapeStatusHtml(generatingPending ? tr('tooltip.ctx_update_after_gen') : tr('tooltip.ctx_update_next_call'))
      : escapeStatusHtml(tr('tooltip.ctx_used_of', [fmtTokHud(lastCtx), limitKStr]));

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
          ctxBreakdownItems.push({ ch: ch, label: tr(ch.labelKey), val: v, order: i });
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
            const tip = it.label + ' · ' + fmtNumHud(it.val) + ' (' + winPct + '%)';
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
      ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>' +
        escapeStatusHtml(tr('tooltip.leg_cache_write', [fmtNumHud(cacheWrite)])) +
        '</span>'
      : '';
    const ctxBarTopMetaHtml = hasCompactedEst
      ? '<strong>' +
        escapeStatusHtml(tr('tooltip.meta_approx', [fmtNumHud(compactedCtx)])) +
        '</strong> / ' +
        escapeStatusHtml(limitKStr)
      : compactedPending
      ? '<strong>' +
        compactedLabel +
        '</strong>' +
        (compactSummaryKb > 0 ? escapeStatusHtml(tr('tooltip.meta_summary_kb', [compactSummaryKb])) : '')
      : '<strong>' + fmtNumHud(lastCtx) + '</strong> / ' + escapeStatusHtml(limitKStr);
    const ctxBarFooterHtml = hasCompactedEst
      ? '<div class="ag-tt-legend">' +
        '<span class="ag-tt-legend-left">' +
        (compactedStaticCtx > 0
          ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>' +
            escapeStatusHtml(tr('tooltip.leg_static', [fmtNumHud(compactedStaticCtx)])) +
            '</span>'
          : '') +
        (compactedSummaryTok > 0
          ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>' +
            escapeStatusHtml(tr('tooltip.leg_summary', [fmtNumHud(compactedSummaryTok)])) +
            '</span>'
          : '') +
        '</span>' +
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-dot-outline"></span>' +
        escapeStatusHtml(tr('tooltip.leg_remain', [fmtTokHud(remainCtx)])) +
        '</span>' +
        '</div>'
      : compactedPending
      ? '<div class="ag-tt-legend"><span class="ag-tt-legend-left"><span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>' +
        escapeStatusHtml(tr('tooltip.leg_before_compact', [fmtNumHud(lastCtx), ctxPct])) +
        '</span></span></div>'
      : hasCtxBreakdown
      ? '<div class="ag-tt-ctx-grid">' +
        ctxBreakdownItems
          .map((it) => {
            return (
              '<div class="ag-tt-ctx-row" title="' +
              escapeStatusHtml(it.label + ' · ' + fmtNumHud(it.val)) +
              '">' +
              '<span class="ag-tt-ctx-row-l"><span class="ag-tt-swatch ' +
              it.ch.cls +
              '"></span><span class="ag-tt-ctx-lbl">' +
              escapeStatusHtml(it.label) +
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
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-ctx-new"></span>' +
        escapeStatusHtml(tr('tooltip.leg_new', [fmtNumHud(inTok)])) +
        '</span>' +
        ctxWriteLeg +
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-ctx-cache"></span>' +
        escapeStatusHtml(tr('tooltip.leg_cache_read_pct', [fmtNumHud(cacheRead), lastCacheRate])) +
        '</span>' +
        '</span>' +
        '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-dot-outline"></span>' +
        escapeStatusHtml(tr('tooltip.leg_remain', [fmtTokHud(remainCtx)])) +
        '</span></div>';

    const durLeadSec = hasTtft ? ttft : Math.max(0, totDur - streamDur);
    const durPcts = computeSegPctsHud([durLeadSec, streamDur], 100, 3);
    const ttftLegendText = hasTtft ? 'TTFT ' + ttft.toFixed(2) + 's' : 'TTFT --';
    const isMultiStepTurn = turnSteps > 1;
    const outColLabel = isMultiStepTurn
      ? tr('tooltip.bar_turn_out_multi', [turnSteps])
      : tr('tooltip.bar_step_out');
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
      tr('tooltip.session_badge', [userStepsCount, validCount]) +
      (compactionCount > 0 ? tr('tooltip.session_badge_compact', [compactionCount]) : '');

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
      ? '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>' +
        escapeStatusHtml(tr('tooltip.leg_cache_write', [fmtTokHud(totalCacheWrite)])) +
        '</span>'
      : '';

    const prefsDrawerHtml = buildTooltipQuickPrefsHtml(cfg);
    const prefsBtnHtml =
      '<button type="button" class="ag-tt-btn-prefs" data-ag-tt-prefs="1" aria-label="' +
      escapeStatusHtml(tr('tooltip.aria_prefs')) +
      '">' +
      '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
      '<line x1="2.5" y1="4.5" x2="13.5" y2="4.5"/>' +
      '<circle cx="5.5" cy="4.5" r="1.6" fill="var(--ag-tt-bg, currentColor)"/>' +
      '<line x1="2.5" y1="11.5" x2="13.5" y2="11.5"/>' +
      '<circle cx="10.5" cy="11.5" r="1.6" fill="var(--ag-tt-bg, currentColor)"/>' +
      '</svg>' +
      '</button>';

    const activeQuota =
      quotaPayload !== undefined
        ? quotaPayload
        : typeof window !== 'undefined'
        ? window.__ag_quota_payload
        : null;
    const quotaSectionHtml = renderQuotaSectionHtml(activeQuota, cfg, nowMs);

    return (
      '<div class="ag-tt-wrap ' +
      ctxLevelClass +
      '">' +
      '<div class="ag-tt-hdr">' +
      '<span class="ag-tt-hdr-left">' +
      escapeStatusHtml(tr('tooltip.hdr_recent')) +
      '</span>' +
      '<span class="ag-tt-hdr-right">' +
      liveChipHtml +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-wait-note" id="ag-tt-wait-note" data-open="0">' +
      '<div class="ag-tt-wait-note-inner">' +
      '<div class="ag-tt-wait-note-card"></div>' +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-bento">' +
      '<div class="ag-tt-bento-cell">' +
      '<div class="ag-tt-bento-lbl">' +
      escapeStatusHtml(tr('tooltip.bento_speed')) +
      '</div>' +
      '<div class="ag-tt-bento-val-row">' +
      '<span class="ag-tt-bento-val">' +
      mainTpsDisplay +
      '</span>' +
      '<span class="ag-tt-bento-unit">t/s</span>' +
      '</div>' +
      '<div class="ag-tt-bento-sub">' +
      escapeStatusHtml(speedSub) +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-bento-cell">' +
      '<div class="ag-tt-bento-lbl">' +
      escapeStatusHtml(tr('tooltip.bento_ctx')) +
      '</div>' +
      '<div class="ag-tt-bento-val-row">' +
      ctxBentoValHtml +
      '</div>' +
      '<div class="ag-tt-bento-sub">' +
      ctxBentoSubText +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-bento-cell">' +
      '<div class="ag-tt-bento-lbl">' +
      escapeStatusHtml(tr('tooltip.bento_cache')) +
      '</div>' +
      '<div class="ag-tt-bento-val-row">' +
      '<span class="ag-tt-bento-val' +
      (hasStepCache ? ' ag-tt-val-good' : '') +
      '">' +
      lastCacheRate +
      '%</span>' +
      '</div>' +
      '<div class="ag-tt-bento-sub">' +
      escapeStatusHtml(tr('tooltip.cache_session_cum', [sessionCacheRate])) +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-bar-blk ag-tt-none">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">' +
      escapeStatusHtml(tr('tooltip.bar_cur_ctx')) +
      '</span>' +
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
      '<span class="ag-tt-bar-name">' +
      escapeStatusHtml(tr('tooltip.bar_latency')) +
      '</span>' +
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
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>' +
      escapeStatusHtml(tr('tooltip.leg_stream', [streamDur.toFixed(2)])) +
      '</span>' +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-grid-2-col">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">' +
      escapeStatusHtml(outColLabel) +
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
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-indigo"></span>' +
      escapeStatusHtml(tr('tooltip.leg_think', [fmtNumHud(outColThink)])) +
      '</span>' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>' +
      escapeStatusHtml(tr('tooltip.leg_resp', [fmtNumHud(outColResp)])) +
      '</span>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-sec-hdr">' +
      '<span>' +
      escapeStatusHtml(tr('tooltip.sec_session')) +
      '</span>' +
      '<span class="ag-tt-badge-inline">' +
      escapeStatusHtml(sessionCallsBadge) +
      '</span>' +
      '</div>' +
      '<div class="ag-tt-grid-2 ag-tt-none">' +
      '<div class="ag-tt-grid-2-col">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">' +
      escapeStatusHtml(tr('tooltip.bar_total_in')) +
      '</span>' +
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
          '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-mist"></span>' +
          escapeStatusHtml(tr('tooltip.leg_new', [fmtTokHud(totalIn)])) +
          '</span>' +
          totalWriteLeg +
          '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>' +
          escapeStatusHtml(tr('tooltip.leg_cache_read', [fmtTokHud(totalCache)])) +
          '</span>' +
          '</span>'
        : '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-mist"></span>' +
          escapeStatusHtml(tr('tooltip.leg_new', [fmtTokHud(totalIn)])) +
          '</span>' +
          '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>' +
          escapeStatusHtml(tr('tooltip.leg_cache_read', [fmtTokHud(totalCache)])) +
          '</span>') +
      '</div>' +
      '</div>' +
      '<div class="ag-tt-grid-2-col">' +
      '<div class="ag-tt-bar-top">' +
      '<span class="ag-tt-bar-name">' +
      escapeStatusHtml(tr('tooltip.bar_total_out')) +
      '</span>' +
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
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-indigo"></span>' +
      escapeStatusHtml(tr('tooltip.leg_think', [fmtTokHud(totalThink)])) +
      '</span>' +
      '<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>' +
      escapeStatusHtml(tr('tooltip.leg_resp_tools', [fmtTokHud(totalResp)])) +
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
      escapeStatusHtml(tr('tooltip.footer_summary', [userStepsCount, validCount, totDur.toFixed(2)])) +
      '</span>' +
      '<span class="ag-tt-footer-actions">' +
      prefsBtnHtml +
      '<button type="button" class="ag-tt-btn-toggle" data-ag-tt-toggle="1">' +
      '<span class="ag-tt-toggle-lbl ag-tt-lbl-expand">' +
      escapeStatusHtml(tr('tooltip.btn_expand')) +
      '</span>' +
      '<span class="ag-tt-toggle-lbl ag-tt-lbl-collapse">' +
      escapeStatusHtml(tr('tooltip.btn_collapse')) +
      '</span>' +
      '<svg class="ag-tt-chevron" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>' +
      '</button>' +
      '</span>' +
      '</div>' +
      '</div>' +
      '</div>' +
      '<button type="button" class="ag-tt-scroll-cue" data-ag-tt-scroll-down="1" data-visible="0" aria-label="' +
      escapeStatusHtml(tr('tooltip.aria_scroll_more')) +
      '">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="m6 9 6 6 6-6"/>' +
      '</svg>' +
      '</button>'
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
