/**
 * Part 50: Telemetry Pill, Hover Bento Tooltip, Per-Turn Badges & Live 4-State Probe Loop
 * Supports both the main conversation pane and the right-hand Side Question (旁路提问) pane.
 */
  // Snapshot open popover UI state before cleaning up stale DOM nodes on hot-reload
  let _preservedTtState = null;
  try {
    const prevTt = document.getElementById('ag-live-metrics-tooltip');
    if (MODULES.metrics && prevTt && prevTt.getAttribute('data-visible') === '1') {
      _preservedTtState = {
        pinned: prevTt.getAttribute('data-ag-pinned') === '1',
        expanded: prevTt.getAttribute('data-expanded') === '1',
        prefs: prevTt.getAttribute('data-prefs') === '1',
        ownerPane: prevTt.getAttribute('data-ag-owner-pane') || window.__ag_tt_owner_pane || 'main',
        placement: prevTt.getAttribute('data-placement') || '',
        left: prevTt.style.left || '',
        top: prevTt.style.top || '',
        bottom: prevTt.style.bottom || '',
        lastBoxSig: prevTt.__agLastBoxSig || ''
      };
    }
    for (const staleId of ['ag-live-metrics-pill', 'ag-side-metrics-pill', 'ag-live-metrics-tooltip', 'ag-turn-metrics-tooltip']) {
      const staleEl = document.getElementById(staleId);
      if (staleEl) staleEl.remove();
    }
    document.querySelectorAll('.ag-live-metrics-pill').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-topbar-host]').forEach((el) => el.removeAttribute('data-ag-topbar-host'));
    document.querySelectorAll('[data-ag-row-mode]').forEach((el) => el.removeAttribute('data-ag-row-mode'));
    if (window.__ag_pane_states && typeof window.__ag_pane_states === 'object') {
      for (const k of Object.keys(window.__ag_pane_states)) {
        const ps = window.__ag_pane_states[k];
        if (ps && ps.ro) {
          try { ps.ro.disconnect(); } catch (e) {}
        }
      }
    }
    if (window.__ag_turn_metrics_observer) {
      try { window.__ag_turn_metrics_observer.disconnect(); } catch (e) {}
      window.__ag_turn_metrics_observer = null;
    }
  } catch (e) {}

  const AG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const metricsByCid = (window.__ag_metrics_by_cid =
    window.__ag_metrics_by_cid && typeof window.__ag_metrics_by_cid === 'object'
      ? window.__ag_metrics_by_cid
      : {});
  const paneStates = (window.__ag_pane_states = {});

  function getOrCreatePaneState(key) {
    if (!paneStates[key]) {
      paneStates[key] = {
        cid: '',
        unconnStartMs: 0,
        pendingKind: 'idle',
        waitStartMs: 0,
        lastSteps: 0,
        lastGens: 0,
        lastStreamLen: 0,
        rowMode: '',
        layoutSig: '',
        ro: null,
        roObserved: null,
        lastToolbarRow: null,
        lastTopbarHost: null,
        lastSnap: null
      };
    }
    return paneStates[key];
  }

  function getTelemetryPositionMode() {
    const cfg = window.__ag_hud_runtime_cfg;
    return cfg && cfg.telemetryPosition === 'top-right' ? 'top-right' : 'bottom';
  }

  function clearPaneHostMarkers(ps) {
    if (!ps) return;
    if (ps.lastToolbarRow) {
      try { ps.lastToolbarRow.removeAttribute('data-ag-row-mode'); } catch (e) {}
      ps.lastToolbarRow = null;
    }
    if (ps.lastTopbarHost) {
      try { ps.lastTopbarHost.removeAttribute('data-ag-topbar-host'); } catch (e) {}
      ps.lastTopbarHost = null;
    }
  }

  function syncActivePillOpenAttr() {
    const tt = document.getElementById('ag-live-metrics-tooltip');
    const isVisible = Boolean(tt && tt.getAttribute('data-visible') === '1');
    const ownerKey = isVisible ? window.__ag_tt_owner_pane || 'main' : '';
    for (const [k, pid] of [['main', 'ag-live-metrics-pill'], ['side', 'ag-side-metrics-pill']]) {
      const p = document.getElementById(pid);
      if (!p) continue;
      if (ownerKey === k) p.setAttribute('data-ag-tt-open', '1');
      else p.removeAttribute('data-ag-tt-open');
    }
  }

  function storeMetricsPayload(cid, payload) {
    if (!cid || !payload) return;
    if (Object.prototype.hasOwnProperty.call(metricsByCid, cid)) {
      delete metricsByCid[cid];
    }
    metricsByCid[cid] = payload;
    const keys = Object.keys(metricsByCid);
    if (keys.length > 12) {
      delete metricsByCid[keys[0]];
    }
  }

  function extractCascadeId() {
    try {
      const pathStr = String(window.location && window.location.pathname ? window.location.pathname : '');
      const mRoute = pathStr.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-zA-Z_-]{8,})/i);
      if (mRoute && mRoute[1]) return mRoute[1];
      const mainView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      const viewCid = mainView ? String(mainView.getAttribute('data-cascade-id') || '').trim() : '';
      if (AG_UUID_RE.test(viewCid)) return viewCid;
      if (!document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]')) {
        const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
        const selCid = selRow ? selRow.getAttribute('data-cascade-id') || '' : '';
        if (selCid) return selCid;
      }
    } catch (e) {}
    return '';
  }

  function extractSideCascadeId(sideContent) {
    try {
      if (!sideContent) return '';
      const convEl = sideContent.querySelector('[data-testid="side-question-tab-conversation"][data-cascade-id]');
      const attrCid = convEl ? String(convEl.getAttribute('data-cascade-id') || '').trim() : '';
      if (AG_UUID_RE.test(attrCid)) return attrCid;
    } catch (e) {}
    return '';
  }

  function discoverConversationPanes() {
    const panes = [];
    try {
      const boxes = document.querySelectorAll('[id="' + SELECTORS.inputBoxId + '"]');
      let mainFound = false;
      let sideFound = false;
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        const sideContent = box.closest ? box.closest('[data-testid="side-question-tab-content"]') : null;
        const inSide = Boolean(
          sideContent || (box.closest && box.closest('[data-testid="side-question-tab-composer"]'))
        );
        if (inSide) {
          if (sideFound) continue;
          sideFound = true;
          panes.push({
            key: 'side',
            pillId: 'ag-side-metrics-pill',
            inputBox: box,
            container: sideContent || box.parentElement || document,
            cid: extractSideCascadeId(sideContent)
          });
        } else {
          if (mainFound) continue;
          mainFound = true;
          panes.push({
            key: 'main',
            pillId: 'ag-live-metrics-pill',
            inputBox: box,
            container: (box.closest && box.closest('[data-testid="conversation-view"]')) || document,
            cid: extractCascadeId()
          });
        }
      }
    } catch (e) {}
    return panes;
  }

  function getPaneByKey(paneKey) {
    const panes = discoverConversationPanes();
    for (let i = 0; i < panes.length; i++) {
      if (panes[i].key === paneKey) return panes[i];
    }
    return null;
  }

  function getWatchedCascadeIds() {
    const out = [];
    const add = (id) => {
      const s = String(id || '').trim();
      if (AG_UUID_RE.test(s) && !out.includes(s)) out.push(s);
    };
    add(extractCascadeId());
    try {
      document.querySelectorAll('[data-testid="side-question-tab-content"]').forEach((sc) => {
        add(extractSideCascadeId(sc));
      });
    } catch (e) {}
    return out;
  }

  window.__ag_get_watched_cascade_ids = getWatchedCascadeIds;

  function isMetricsRouteActive(pane) {
    if (!MODULES.metrics) return false;
    if (!pane) return false;
    if (pane.cid) return true;
    return Boolean(pane.inputBox);
  }

  function positionMetricsTooltip(pill, tt, inputBox, opts) {
    if (!pill || !tt) return;
    try {
      const rect = pill.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const ttW = tt.offsetWidth || tt.getBoundingClientRect().width || 388;
      const wrap = tt.querySelector('.ag-tt-wrap');
      const isTopbar = pill.getAttribute('data-ag-row-mode') === 'topbar';

      if (isTopbar) {
        const anchorBottom = rect.height > 0 ? rect.bottom : 48;
        const topPx = Math.max(12, Math.round(anchorBottom + 8));
        if (wrap) {
          wrap.style.maxHeight = Math.max(180, Math.round(vh - topPx - 16)) + 'px';
          wrap.style.overflowY = 'auto';
        }
        tt.setAttribute('data-placement', 'below');
        tt.style.bottom = 'auto';
        tt.style.top = topPx + 'px';
        const anchorRight = rect.width > 0 ? rect.right : vw - 12;
        const left = Math.max(12, Math.min(Math.round(anchorRight - ttW), vw - ttW - 12));
        tt.style.left = left + 'px';
        tt.__agLastBoxSig = 'topbar:' + Math.round(anchorRight);
        scheduleTooltipScrollCueSync(tt);
        return;
      }

      tt.setAttribute('data-placement', 'above');
      const box = inputBox || pill.closest('[id="' + SELECTORS.inputBoxId + '"]') || document.getElementById(SELECTORS.inputBoxId);
      const boxRect = box ? box.getBoundingClientRect() : null;
      const anchorTop = rect.height > 0 ? rect.top : boxRect ? boxRect.top : 0;
      const boxSig = boxRect ? Math.round(boxRect.left) + ':' + Math.round(boxRect.width) : '';
      const isVisible = tt.getAttribute('data-visible') === '1';
      const preserveLeft = Boolean(
        tt.style.left &&
          isVisible &&
          ((opts && opts.preserveLeft) || (boxSig && tt.__agLastBoxSig === boxSig))
      );
      const bottomPx = Math.max(12, Math.round(vh - anchorTop + 10));
      if (wrap) {
        wrap.style.maxHeight = Math.max(180, Math.round(anchorTop - 24)) + 'px';
        wrap.style.overflowY = 'auto';
      }
      tt.style.top = 'auto';
      tt.style.bottom = bottomPx + 'px';
      if (!preserveLeft) {
        const anchorLeft =
          boxRect && boxRect.width > 0
            ? boxRect.left + boxRect.width / 2
            : rect.width > 0
            ? rect.left + rect.width / 2
            : vw / 2;
        const left = Math.max(12, Math.min(Math.round(anchorLeft - ttW / 2), vw - ttW - 12));
        tt.style.left = left + 'px';
        tt.__agLastBoxSig = boxSig;
      }
      scheduleTooltipScrollCueSync(tt);
    } catch (e) {}
  }

  function clearTooltipScrollCueTimer(tt) {
    if (!tt) return;
    if (tt.__agScrollCueTimer) {
      clearTimeout(tt.__agScrollCueTimer);
      tt.__agScrollCueTimer = null;
    }
    if (tt.__agScrollCueRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(tt.__agScrollCueRaf);
      tt.__agScrollCueRaf = 0;
    }
  }

  function syncTooltipScrollCue(tt) {
    if (!tt) return;
    try {
      const wrap = tt.querySelector('.ag-tt-wrap');
      const cue = tt.querySelector('.ag-tt-scroll-cue');
      if (!wrap || !cue) return;
      if (!wrap.__agScrollCueBound && typeof wrap.addEventListener === 'function') {
        wrap.__agScrollCueBound = true;
        wrap.addEventListener(
          'scroll',
          () => {
            syncTooltipScrollCue(tt);
          },
          { passive: true }
        );
      }
      const isCapture = Boolean(document.body && document.body.classList && document.body.classList.contains('is-capture-mode'));
      if (isCapture) {
        if (cue.getAttribute('data-visible') !== '0') cue.setAttribute('data-visible', '0');
        return;
      }
      const remaining = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight;
      const show = wrap.clientHeight > 0 && remaining > 6;
      const target = show ? '1' : '0';
      if (cue.getAttribute('data-visible') !== target) {
        cue.setAttribute('data-visible', target);
      }
    } catch (e) {}
  }

  function scheduleTooltipScrollCueSync(tt, delayMs = 380) {
    if (!tt) return;
    syncTooltipScrollCue(tt);
    if (typeof requestAnimationFrame === 'function') {
      if (tt.__agScrollCueRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(tt.__agScrollCueRaf);
      }
      tt.__agScrollCueRaf = requestAnimationFrame(() => {
        tt.__agScrollCueRaf = 0;
        if (tt.isConnected) syncTooltipScrollCue(tt);
      });
    }
    if (delayMs > 0) {
      if (tt.__agScrollCueTimer) clearTimeout(tt.__agScrollCueTimer);
      tt.__agScrollCueTimer = setTimeout(() => {
        tt.__agScrollCueTimer = null;
        if (tt.isConnected) syncTooltipScrollCue(tt);
      }, delayMs);
    }
  }

  function clearLiveOverlayTimers(tt) {
    if (!tt || !tt.__agLiveOverlay) return;
    const ov = tt.__agLiveOverlay;
    if (ov.chipTimer) {
      clearTimeout(ov.chipTimer);
      ov.chipTimer = null;
    }
    if (ov.noteTimer) {
      clearTimeout(ov.noteTimer);
      ov.noteTimer = null;
    }
  }

  function writeChipDomInstant(chipEl, text, toneClass) {
    if (!chipEl) return;
    const cls = 'ag-tt-live-chip' + (toneClass ? ' ' + toneClass : '');
    chipEl.removeAttribute('data-switching');
    if (chipEl.className !== cls) chipEl.className = cls;
    if (chipEl.textContent !== text) chipEl.textContent = text;
    chipEl.setAttribute('data-visible', text ? '1' : '0');
  }

  function writeNoteDomInstant(noteEl, open, toneClass, html) {
    if (!noteEl) return;
    const cardEl = noteEl.querySelector('.ag-tt-wait-note-card') || noteEl;
    const cls = 'ag-tt-wait-note' + (open ? ' is-visible' + (toneClass ? ' ' + toneClass : '') : '');
    noteEl.removeAttribute('data-switching');
    if (noteEl.className !== cls) noteEl.className = cls;
    noteEl.setAttribute('data-open', open ? '1' : '0');
    const targetHtml = open ? html : '';
    if (noteEl.getAttribute('data-ag-note-html') !== targetHtml) {
      noteEl.setAttribute('data-ag-note-html', targetHtml);
      cardEl.innerHTML = targetHtml;
    }
  }

  function restoreLiveOverlayDomInstant(tt) {
    if (!tt || !tt.__agLiveOverlay || !tt.__agLiveOverlay.initialized) return;
    clearLiveOverlayTimers(tt);
    const ov = tt.__agLiveOverlay;
    const prevNoAnim = tt.getAttribute('data-ag-no-expand-anim');
    tt.setAttribute('data-ag-no-expand-anim', '1');
    writeChipDomInstant(tt.querySelector('.ag-tt-live-chip'), ov.chipText, ov.chipClass);
    writeNoteDomInstant(tt.querySelector('.ag-tt-wait-note'), ov.noteOpen, ov.noteTone, ov.noteHtml);
    void tt.offsetHeight;
    if (prevNoAnim == null) tt.removeAttribute('data-ag-no-expand-anim');
    else tt.setAttribute('data-ag-no-expand-anim', prevNoAnim);
  }

  function syncTooltipLiveOverlay(tt, snap, ownerPill, ownerBox) {
    if (!tt || !snap) return;
    const chipEl = tt.querySelector('.ag-tt-live-chip');
    const noteEl = tt.querySelector('.ag-tt-wait-note');
    const isCapture = Boolean(document.body && document.body.classList && document.body.classList.contains('is-capture-mode'));
    const canAnimate = Boolean(
      tt.getAttribute('data-visible') === '1' && !document.hidden && !isCapture
    );

    const nextChipText = String(snap.chipText || '');
    const nextChipTone = String(snap.chipClass || '').trim();
    const nextNoteHtml = String(snap.noteHtml || '');
    const rawNoteClass = String(snap.noteClass || '');
    const nextNoteOpen = Boolean(nextNoteHtml && /\bis-visible\b/.test(rawNoteClass));
    const nextNoteTone = nextNoteOpen ? rawNoteClass.replace(/\bis-visible\b/g, '').trim() : '';
    const nextNoteKey = nextNoteOpen
      ? String(snap.noteKey || (nextNoteTone + '|' + nextNoteHtml.split('<br')[0]))
      : '';

    let ov = tt.__agLiveOverlay;
    if (!ov || !ov.initialized) {
      ov = {
        initialized: true,
        chipText: nextChipText,
        chipClass: nextChipTone,
        chipTimer: null,
        noteKey: nextNoteKey,
        noteTone: nextNoteTone,
        noteHtml: nextNoteHtml,
        noteOpen: nextNoteOpen,
        noteTimer: null
      };
      tt.__agLiveOverlay = ov;
      const prevNoAnim = tt.getAttribute('data-ag-no-expand-anim');
      tt.setAttribute('data-ag-no-expand-anim', '1');
      writeChipDomInstant(chipEl, nextChipText, nextChipTone);
      writeNoteDomInstant(noteEl, nextNoteOpen, nextNoteTone, nextNoteHtml);
      void tt.offsetHeight;
      if (prevNoAnim == null) tt.removeAttribute('data-ag-no-expand-anim');
      else tt.setAttribute('data-ag-no-expand-anim', prevNoAnim);
      return;
    }

    if (!canAnimate) {
      clearLiveOverlayTimers(tt);
      ov.chipText = nextChipText;
      ov.chipClass = nextChipTone;
      ov.noteKey = nextNoteKey;
      ov.noteTone = nextNoteTone;
      ov.noteHtml = nextNoteHtml;
      ov.noteOpen = nextNoteOpen;
      const prevNoAnim = tt.getAttribute('data-ag-no-expand-anim');
      tt.setAttribute('data-ag-no-expand-anim', '1');
      writeChipDomInstant(chipEl, nextChipText, nextChipTone);
      writeNoteDomInstant(noteEl, nextNoteOpen, nextNoteTone, nextNoteHtml);
      void tt.offsetHeight;
      if (prevNoAnim == null) tt.removeAttribute('data-ag-no-expand-anim');
      else tt.setAttribute('data-ag-no-expand-anim', prevNoAnim);
      return;
    }

    // 1. Top-right status chip: fade in/out on appear/disappear; fast sequential fade-out -> fade-in on switch
    if (chipEl) {
      const prevChipText = ov.chipText;
      const prevChipTone = ov.chipClass;
      const chipChanged = prevChipText !== nextChipText || prevChipTone !== nextChipTone;
      if (chipChanged) {
        if (ov.chipTimer) {
          clearTimeout(ov.chipTimer);
          ov.chipTimer = null;
        }
        ov.chipText = nextChipText;
        ov.chipClass = nextChipTone;

        if (!prevChipText && nextChipText) {
          // Appear: smooth fade-in
          chipEl.removeAttribute('data-switching');
          chipEl.setAttribute('data-visible', '0');
          chipEl.className = 'ag-tt-live-chip' + (nextChipTone ? ' ' + nextChipTone : '');
          chipEl.textContent = nextChipText;
          void chipEl.offsetWidth;
          chipEl.setAttribute('data-visible', '1');
        } else if (prevChipText && !nextChipText) {
          // Disappear: keep text while fading out, then clear
          chipEl.removeAttribute('data-switching');
          chipEl.setAttribute('data-visible', '0');
          ov.chipTimer = setTimeout(() => {
            ov.chipTimer = null;
            if (!tt.isConnected || ov.chipText) return;
            const curChip = tt.querySelector('.ag-tt-live-chip');
            if (curChip) {
              curChip.textContent = '';
              curChip.className = 'ag-tt-live-chip';
            }
          }, 195);
        } else {
          // Switch between two active chips: fast fade-out, swap at opacity 0, fast fade-in (no crossfade)
          chipEl.setAttribute('data-visible', '1');
          chipEl.setAttribute('data-switching', 'out');
          ov.chipTimer = setTimeout(() => {
            ov.chipTimer = null;
            if (!tt.isConnected) return;
            const curChip = tt.querySelector('.ag-tt-live-chip');
            if (!curChip) return;
            if (!ov.chipText) {
              curChip.removeAttribute('data-switching');
              curChip.setAttribute('data-visible', '0');
              curChip.textContent = '';
              curChip.className = 'ag-tt-live-chip';
              return;
            }
            curChip.className = 'ag-tt-live-chip' + (ov.chipClass ? ' ' + ov.chipClass : '');
            curChip.textContent = ov.chipText;
            void curChip.offsetWidth;
            curChip.setAttribute('data-switching', 'in');
            ov.chipTimer = setTimeout(() => {
              ov.chipTimer = null;
              if (!tt.isConnected) return;
              const settledChip = tt.querySelector('.ag-tt-live-chip');
              if (settledChip && settledChip.getAttribute('data-switching') === 'in') {
                settledChip.removeAttribute('data-switching');
              }
            }, 145);
          }, 28);
        }
      }
    }

    // 2. Status toast: Grid expand/collapse on appear/disappear; fast sequential fade-out -> fade-in on switch
    if (noteEl) {
      const cardEl = noteEl.querySelector('.ag-tt-wait-note-card') || noteEl;
      const prevOpen = ov.noteOpen;
      const prevKey = ov.noteKey;
      const prevHtml = ov.noteHtml;
      const prevTone = ov.noteTone;

      if (!prevOpen && nextNoteOpen) {
        // Appear: populate while collapsed, then expand smoothly
        if (ov.noteTimer) {
          clearTimeout(ov.noteTimer);
          ov.noteTimer = null;
        }
        ov.noteOpen = true;
        ov.noteKey = nextNoteKey;
        ov.noteTone = nextNoteTone;
        ov.noteHtml = nextNoteHtml;

        noteEl.removeAttribute('data-switching');
        noteEl.className = 'ag-tt-wait-note is-visible' + (nextNoteTone ? ' ' + nextNoteTone : '');
        noteEl.setAttribute('data-ag-note-html', nextNoteHtml);
        cardEl.innerHTML = nextNoteHtml;
        noteEl.setAttribute('data-open', '0');
        void noteEl.offsetHeight;
        noteEl.setAttribute('data-open', '1');
        scheduleTooltipScrollCueSync(tt, 320);
      } else if (prevOpen && !nextNoteOpen) {
        // Disappear: preserve content during collapse animation, then clear
        if (ov.noteTimer) {
          clearTimeout(ov.noteTimer);
          ov.noteTimer = null;
        }
        ov.noteOpen = false;
        ov.noteKey = '';
        ov.noteTone = '';
        ov.noteHtml = '';

        noteEl.removeAttribute('data-switching');
        noteEl.setAttribute('data-open', '0');
        scheduleTooltipScrollCueSync(tt, 280);
        ov.noteTimer = setTimeout(() => {
          ov.noteTimer = null;
          if (!tt.isConnected || ov.noteOpen) return;
          const curNote = tt.querySelector('.ag-tt-wait-note');
          if (!curNote) return;
          const curCard = curNote.querySelector('.ag-tt-wait-note-card') || curNote;
          curNote.className = 'ag-tt-wait-note';
          curNote.setAttribute('data-ag-note-html', '');
          curCard.innerHTML = '';
        }, 260);
      } else if (prevOpen && nextNoteOpen && prevKey !== nextNoteKey) {
        // Switch between two distinct toasts: fast fade-out, swap at opacity 0, fast fade-in (no crossfade)
        if (ov.noteTimer) {
          clearTimeout(ov.noteTimer);
          ov.noteTimer = null;
        }
        ov.noteOpen = true;
        ov.noteKey = nextNoteKey;
        ov.noteTone = nextNoteTone;
        ov.noteHtml = nextNoteHtml;

        noteEl.setAttribute('data-open', '1');
        noteEl.setAttribute('data-switching', 'out');
        ov.noteTimer = setTimeout(() => {
          ov.noteTimer = null;
          if (!tt.isConnected) return;
          const curNote = tt.querySelector('.ag-tt-wait-note');
          if (!curNote) return;
          const curCard = curNote.querySelector('.ag-tt-wait-note-card') || curNote;
          if (!ov.noteOpen) {
            curNote.removeAttribute('data-switching');
            curNote.setAttribute('data-open', '0');
            return;
          }
          curNote.className = 'ag-tt-wait-note is-visible' + (ov.noteTone ? ' ' + ov.noteTone : '');
          curNote.setAttribute('data-ag-note-html', ov.noteHtml);
          curCard.innerHTML = ov.noteHtml;
          void curCard.offsetWidth;
          curNote.setAttribute('data-switching', 'in');
          ov.noteTimer = setTimeout(() => {
            ov.noteTimer = null;
            if (!tt.isConnected) return;
            const settledNote = tt.querySelector('.ag-tt-wait-note');
            if (settledNote && settledNote.getAttribute('data-switching') === 'in') {
              settledNote.removeAttribute('data-switching');
            }
          }, 145);
        }, 28);
      } else if (prevOpen && nextNoteOpen && (prevHtml !== nextNoteHtml || prevTone !== nextNoteTone)) {
        // Same toast updating in place (e.g. live elapsed seconds tick): no flicker
        ov.noteTone = nextNoteTone;
        ov.noteHtml = nextNoteHtml;
        if (noteEl.getAttribute('data-switching') !== 'out') {
          const targetClass = 'ag-tt-wait-note is-visible' + (nextNoteTone ? ' ' + nextNoteTone : '');
          if (noteEl.className !== targetClass) noteEl.className = targetClass;
          if (noteEl.getAttribute('data-ag-note-html') !== nextNoteHtml) {
            noteEl.setAttribute('data-ag-note-html', nextNoteHtml);
            cardEl.innerHTML = nextNoteHtml;
          }
        }
      }
    }
  }

  function getTooltipHeroElements(tt) {
    if (!tt) return [];
    const cells = tt.querySelectorAll('.ag-tt-bento-cell');
    const out = [];
    for (let i = 0; i < 3; i++) {
      const cell = cells[i];
      if (!cell) {
        out.push(null);
        continue;
      }
      out.push(cell.querySelector('.ag-tt-bento-val, .ag-tt-pill'));
    }
    return out;
  }

  function splitMetricTokenParts(str) {
    const m = String(str || '').trim().match(/^([^0-9]*)(\d+)(?:\.(\d+))?(.*)$/);
    if (!m) return null;
    return { prefix: m[1] || '', intPart: m[2] || '', fracPart: m[3] || '', suffix: m[4] || '' };
  }

  function buildOdometerHtml(prevStr, nextStr) {
    const a = splitMetricTokenParts(prevStr);
    const b = splitMetricTokenParts(nextStr);
    if (!a || !b) return null;
    const prevNum = parseFloat(a.intPart + (a.fracPart ? '.' + a.fracPart : ''));
    const nextNum = parseFloat(b.intPart + (b.fracPart ? '.' + b.fracPart : ''));
    const dir = Number.isFinite(prevNum) && Number.isFinite(nextNum) && nextNum < prevNum ? 'down' : 'up';

    const pairs = [];
    if (b.prefix) {
      pairs.push({ oldCh: a.prefix === b.prefix ? a.prefix : '', newCh: b.prefix, roll: a.prefix !== b.prefix });
    }
    const maxInt = Math.max(a.intPart.length, b.intPart.length);
    const aIntPad = a.intPart.padStart(maxInt, ' ');
    const bIntPad = b.intPart.padStart(maxInt, ' ');
    for (let i = 0; i < maxInt; i++) {
      const oc = aIntPad[i] === ' ' ? '' : aIntPad[i];
      const nc = bIntPad[i] === ' ' ? '' : bIntPad[i];
      if (!nc) continue;
      pairs.push({ oldCh: oc, newCh: nc, roll: oc !== nc });
    }
    if (b.fracPart) {
      pairs.push({ oldCh: '.', newCh: '.', roll: false });
      const maxFrac = Math.max(a.fracPart.length, b.fracPart.length);
      for (let i = 0; i < maxFrac; i++) {
        const oc = a.fracPart[i] || '';
        const nc = b.fracPart[i] || '';
        if (!nc) continue;
        pairs.push({ oldCh: oc, newCh: nc, roll: oc !== nc });
      }
    }
    if (b.suffix) {
      pairs.push({ oldCh: a.suffix === b.suffix ? a.suffix : '', newCh: b.suffix, roll: a.suffix !== b.suffix });
    }

    let changedCount = 0;
    for (let i = pairs.length - 1; i >= 0; i--) {
      if (pairs[i].roll) {
        pairs[i].delayMs = Math.min(changedCount * 22, 90);
        changedCount++;
      }
    }
    if (changedCount === 0) return null;

    let html = '<span class="ag-roll-wrap">';
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[i];
      if (!p.roll) {
        html += '<span class="ag-roll-static">' + escapeStatusHtml(p.newCh) + '</span>';
      } else {
        html +=
          '<span class="ag-roll-slot" data-dir="' +
          dir +
          '" style="--ag-roll-delay:' +
          (p.delayMs || 0) +
          'ms">' +
          '<span class="ag-roll-old" aria-hidden="true">' +
          escapeStatusHtml(p.oldCh || '\u00a0') +
          '</span>' +
          '<span class="ag-roll-new">' +
          escapeStatusHtml(p.newCh) +
          '</span>' +
          '</span>';
      }
    }
    html += '</span>';
    return html;
  }

  function applyInlineMetricsHtml(textEl, html, cid, allowAnim = true) {
    if (!textEl) return;
    if (textEl.__agRollSettleTimer) {
      clearTimeout(textEl.__agRollSettleTimer);
      textEl.__agRollSettleTimer = null;
    }
    const sameCid = Boolean(cid && textEl.__agInlineCid === cid);
    const prevSlots = sameCid && textEl.__agPrevInlineSlots ? textEl.__agPrevInlineSlots : null;

    textEl.setAttribute('data-ag-raw-html', html);
    textEl.innerHTML = html;

    const slotEls = textEl.querySelectorAll('.ag-inline-num[data-ag-slot]');
    const nextSlots = {};
    for (let i = 0; i < slotEls.length; i++) {
      const el = slotEls[i];
      const key = el.getAttribute('data-ag-slot') || String(i);
      nextSlots[key] = String(el.textContent || '').trim();
    }
    textEl.__agInlineCid = cid || '';
    textEl.__agPrevInlineSlots = nextSlots;

    if (allowAnim && prevSlots) {
      const toSettle = [];
      for (let i = 0; i < slotEls.length; i++) {
        const el = slotEls[i];
        const key = el.getAttribute('data-ag-slot') || String(i);
        const prevStr = prevSlots[key] || '';
        const nextStr = nextSlots[key] || '';
        if (prevStr && nextStr && prevStr !== nextStr) {
          const rolledHtml = buildOdometerHtml(prevStr, nextStr);
          if (rolledHtml) {
            el.innerHTML = rolledHtml;
            toSettle.push({ el, text: nextStr });
          }
        }
      }
      if (toSettle.length > 0) {
        textEl.__agRollSettleTimer = setTimeout(() => {
          textEl.__agRollSettleTimer = null;
          if (!textEl.isConnected) return;
          for (let i = 0; i < toSettle.length; i++) {
            const item = toSettle[i];
            if (item.el && item.el.isConnected) {
              item.el.textContent = item.text;
            }
          }
        }, 490);
      }
    }
  }

  function snapshotTooltipBarWidths(tt) {
    if (!tt) return null;
    const tracks = tt.querySelectorAll('.ag-tt-track');
    if (!tracks || tracks.length === 0) return null;
    const out = [];
    for (let i = 0; i < tracks.length; i++) {
      const segs = tracks[i].querySelectorAll('.ag-tt-seg');
      const row = [];
      for (let j = 0; j < segs.length; j++) {
        row.push(segs[j].style.width || '');
      }
      out.push(row);
    }
    return out;
  }

  function applyTooltipHtml(tt, html, cid) {
    if (!tt) return;
    if (tt.__agRollSettleTimer) {
      clearTimeout(tt.__agRollSettleTimer);
      tt.__agRollSettleTimer = null;
    }
    const sameCid = Boolean(cid && tt.__agHeroCid === cid);
    const prevVals = sameCid && Array.isArray(tt.__agPrevHeroVals) ? tt.__agPrevHeroVals : null;
    const prevBars = sameCid && Array.isArray(tt.__agPrevBarWidths) ? tt.__agPrevBarWidths : null;
    const isVisible = tt.getAttribute('data-visible') === '1';

    tt.setAttribute('data-ag-raw-tt', html);
    tt.innerHTML = html;
    if (sameCid && isVisible) {
      restoreLiveOverlayDomInstant(tt);
    } else {
      clearLiveOverlayTimers(tt);
      tt.__agLiveOverlay = null;
    }
    if (typeof window.__ag_sync_hud_controls === 'function') {
      window.__ag_sync_hud_controls(tt);
    }
    scheduleTooltipScrollCueSync(tt, 0);

    const heroEls = getTooltipHeroElements(tt);
    const nextVals = heroEls.map((el) => (el ? String(el.textContent || '').trim() : ''));
    const nextBars = snapshotTooltipBarWidths(tt);
    tt.__agHeroCid = cid || '';
    tt.__agPrevHeroVals = nextVals;
    tt.__agPrevBarWidths = nextBars;

    if (isVisible && prevVals) {
      const toSettle = [];
      for (let i = 0; i < heroEls.length; i++) {
        const el = heroEls[i];
        const prevStr = prevVals[i] || '';
        const nextStr = nextVals[i] || '';
        if (el && prevStr && nextStr && prevStr !== nextStr) {
          const rolledHtml = buildOdometerHtml(prevStr, nextStr);
          if (rolledHtml) {
            el.innerHTML = rolledHtml;
            toSettle.push({ el, text: nextStr });
          }
        }
      }
      if (toSettle.length > 0) {
        tt.__agRollSettleTimer = setTimeout(() => {
          tt.__agRollSettleTimer = null;
          if (!tt.isConnected) return;
          for (let i = 0; i < toSettle.length; i++) {
            const item = toSettle[i];
            if (item.el && item.el.isConnected) {
              item.el.textContent = item.text;
            }
          }
        }, 490);
      }
    }

    if (isVisible && prevBars && nextBars) {
      const newTracks = tt.querySelectorAll('.ag-tt-track');
      const toAnimate = [];
      for (let ti = 0; ti < newTracks.length && ti < prevBars.length; ti++) {
        const prevRow = prevBars[ti];
        const segs = newTracks[ti].querySelectorAll('.ag-tt-seg');
        if (!prevRow || segs.length !== prevRow.length) continue;
        for (let si = 0; si < segs.length; si++) {
          const targetW = segs[si].style.width || '';
          const prevW = prevRow[si] || '';
          if (prevW && targetW && prevW !== targetW) {
            segs[si].style.transition = 'none';
            segs[si].style.width = prevW;
            toAnimate.push({ seg: segs[si], targetW });
          }
        }
      }
      if (toAnimate.length > 0) {
        void tt.offsetWidth;
        for (let k = 0; k < toAnimate.length; k++) {
          toAnimate[k].seg.style.transition = '';
          toAnimate[k].seg.style.width = toAnimate[k].targetW;
        }
      }
    }
  }

  function setTooltipPinned(pinned) {
    window.__ag_tt_pinned = Boolean(pinned);
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt) {
      if (window.__ag_tt_pinned) tt.setAttribute('data-ag-pinned', '1');
      else tt.removeAttribute('data-ag-pinned');
    }
  }

  function cancelMetricsDisableRemoveTimer() {
    if (window.__ag_metrics_disable_timer) {
      clearTimeout(window.__ag_metrics_disable_timer);
      window.__ag_metrics_disable_timer = null;
    }
  }

  function cancelTooltipResetExpandTimer() {
    if (window.__ag_tt_reset_expand_timer) {
      clearTimeout(window.__ag_tt_reset_expand_timer);
      window.__ag_tt_reset_expand_timer = null;
    }
  }

  function closeMetricsTooltipGracefully(tt, immediate = false) {
    if (!tt) return;
    cancelTooltipResetExpandTimer();
    tt.removeAttribute('data-visible');
    syncActivePillOpenAttr();
    if (immediate) {
      tt.setAttribute('data-ag-no-expand-anim', '1');
      tt.removeAttribute('data-expanded');
      tt.removeAttribute('data-prefs');
      void tt.offsetHeight;
      tt.removeAttribute('data-ag-no-expand-anim');
      return;
    }
    if (tt.getAttribute('data-expanded') === '1' || tt.getAttribute('data-prefs') === '1') {
      window.__ag_tt_reset_expand_timer = setTimeout(() => {
        window.__ag_tt_reset_expand_timer = null;
        if (tt && tt.getAttribute('data-visible') !== '1') {
          tt.setAttribute('data-ag-no-expand-anim', '1');
          tt.removeAttribute('data-expanded');
          tt.removeAttribute('data-prefs');
          void tt.offsetHeight;
          tt.removeAttribute('data-ag-no-expand-anim');
        }
      }, 220);
    }
  }

  function ensureMetricsTooltipEl() {
    let tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-live-metrics-tooltip';
      document.body.appendChild(tt);
      tt.addEventListener('mouseenter', () => {
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
        cancelTooltipResetExpandTimer();
      });
      tt.addEventListener('mouseleave', () => {
        if (window.__ag_tt_pinned) return;
        if (window.__ag_tt_hide_timer) clearTimeout(window.__ag_tt_hide_timer);
        window.__ag_tt_hide_timer = setTimeout(() => {
          const curTt = document.getElementById('ag-live-metrics-tooltip');
          if (curTt && !window.__ag_tt_pinned) {
            closeMetricsTooltipGracefully(curTt, false);
            window.__ag_tt_hover_opened_at = 0;
          }
        }, 180);
      });
      tt.addEventListener('click', (e) => {
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
        cancelTooltipResetExpandTimer();
        if (typeof window.__ag_handle_hud_cfg_click === 'function' && window.__ag_handle_hud_cfg_click(e)) {
          if (MODULES.metrics) setTooltipPinned(true);
          return;
        }
        const scrollDownBtn = e.target && e.target.closest ? e.target.closest('[data-ag-tt-scroll-down="1"]') : null;
        if (scrollDownBtn) {
          e.preventDefault();
          e.stopPropagation();
          const wrap = tt.querySelector('.ag-tt-wrap');
          if (wrap) {
            const step = Math.max(140, Math.round(wrap.clientHeight * 0.75));
            const remaining = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight;
            const targetTop = remaining <= step + 40 ? wrap.scrollHeight : wrap.scrollTop + step;
            if (typeof wrap.scrollTo === 'function') {
              wrap.scrollTo({ top: targetTop, behavior: 'smooth' });
            } else {
              wrap.scrollTop = targetTop;
            }
          }
          return;
        }
        const prefsBtn = e.target && e.target.closest ? e.target.closest('[data-ag-tt-prefs="1"]') : null;
        if (prefsBtn) {
          e.preventDefault();
          e.stopPropagation();
          const hasPrefs = tt.getAttribute('data-prefs') === '1';
          if (hasPrefs) {
            tt.removeAttribute('data-prefs');
          } else {
            tt.setAttribute('data-prefs', '1');
            setTooltipPinned(true);
          }
          const ownerKey = window.__ag_tt_owner_pane || 'main';
          const ownerPane = getPaneByKey(ownerKey);
          const pill = document.getElementById(ownerKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill');
          if (pill) positionMetricsTooltip(pill, tt, ownerPane ? ownerPane.inputBox : null);
          else scheduleTooltipScrollCueSync(tt);
          return;
        }
        const btn = e.target && e.target.closest ? e.target.closest('.ag-tt-btn-toggle') : null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const expanded = tt.getAttribute('data-expanded') === '1';
        if (expanded) {
          tt.removeAttribute('data-expanded');
        } else {
          tt.setAttribute('data-expanded', '1');
          setTooltipPinned(true);
        }
        const ownerKey = window.__ag_tt_owner_pane || 'main';
        const ownerPane = getPaneByKey(ownerKey);
        const pill = document.getElementById(ownerKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill');
        if (pill) positionMetricsTooltip(pill, tt, ownerPane ? ownerPane.inputBox : null);
        else scheduleTooltipScrollCueSync(tt);
      });
    }
    return tt;
  }

  function hydrateTooltipForPane(paneKey) {
    const tt = ensureMetricsTooltipEl();
    if (!tt) return null;
    const pane = getPaneByKey(paneKey);
    const cid = pane ? pane.cid : paneKey === 'main' ? extractCascadeId() : '';
    const m = cid ? metricsByCid[cid] : null;
    if (m && m.hasData && m.stats && typeof hydrateTelemetryHtmlInPlace === 'function') {
      hydrateTelemetryHtmlInPlace(m, window.__ag_hud_runtime_cfg);
    }
    if (!m || !m.tooltipHtml) return null;
    window.__ag_tt_owner_pane = paneKey;
    tt.setAttribute('data-ag-owner-pane', paneKey);
    if (tt.getAttribute('data-ag-raw-tt') !== m.tooltipHtml) {
      applyTooltipHtml(tt, m.tooltipHtml, cid);
    } else if (typeof window.__ag_sync_hud_controls === 'function') {
      window.__ag_sync_hud_controls(tt);
    }
    const ps = paneStates[paneKey];
    if (ps && ps.lastSnap) {
      const pill = document.getElementById(pane ? pane.pillId : 'ag-live-metrics-pill');
      syncTooltipLiveOverlay(tt, ps.lastSnap, pill, pane ? pane.inputBox : null);
    }
    return { tt, pane };
  }

  function findInputToolbarContext(inputBox) {
    if (!inputBox) return null;
    const modelTrigger = inputBox.querySelector('[data-testid="model-selector-trigger"]');
    if (!modelTrigger) return null;

    let row = modelTrigger.parentElement;
    for (let i = 0; i < 6 && row && row !== inputBox; i++, row = row.parentElement) {
      if (row.children && row.children.length >= 2) {
        const leftGroup = row.firstElementChild;
        const rightGroup = row.lastElementChild;
        if (leftGroup && rightGroup && leftGroup !== rightGroup && leftGroup.contains(modelTrigger)) {
          return { row, leftGroup, rightGroup };
        }
      }
    }
    return null;
  }

  function findMainTopbarContext(pane) {
    try {
      let titlebar = null;
      let cur = pane && pane.container && pane.container !== document ? pane.container : null;
      for (let i = 0; i < 8 && cur && cur !== document.body; i++, cur = cur.parentElement) {
        const tb = cur.querySelector ? cur.querySelector('[class*="@container/titlebar"]') : null;
        if (tb) {
          const r = tb.getBoundingClientRect ? tb.getBoundingClientRect() : null;
          if (!r || (r.width > 0 && r.height > 0)) {
            titlebar = tb;
            break;
          }
        }
      }
      if (!titlebar) {
        const tbs = document.querySelectorAll('[class*="@container/titlebar"]');
        for (let i = 0; i < tbs.length; i++) {
          const r = tbs[i].getBoundingClientRect ? tbs[i].getBoundingClientRect() : null;
          if (r && r.width > 0 && r.height > 0) {
            titlebar = tbs[i];
            break;
          }
        }
      }
      if (!titlebar) return null;
      const toolbar =
        titlebar.querySelector('[data-testid="pane-titlebar-toolbar"]') ||
        titlebar.querySelector(':scope > div.shrink-0') ||
        (titlebar.children.length >= 2 ? titlebar.lastElementChild : null);
      if (!toolbar) return null;
      return {
        headerRow: titlebar,
        targetContainer: toolbar,
        prependToContainer: true
      };
    } catch (e) {
      return null;
    }
  }

  function isVisibleDomEl(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function resolveSideHeaderRowFromAnchor(anchor, sideContent) {
    if (!anchor) return null;
    let cur = anchor.parentElement;
    let fallbackRow = null;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++, cur = cur.parentElement) {
      if (sideContent && (cur === sideContent || cur.contains(sideContent))) break;
      const hasTitle = Boolean(
        cur.querySelector && cur.querySelector('[data-testid="side-question-tab-header-title"]')
      );
      const hasActions = Boolean(
        cur.querySelector &&
          cur.querySelector('[data-testid="side-question-tab-promote"], [data-testid="side-question-tab-delete"]')
      );
      if (hasTitle && hasActions) {
        return cur;
      }
      if (!fallbackRow && cur.children && cur.children.length >= 2) {
        const r = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
        if (r && r.width >= 180 && r.height >= 24 && r.height <= 68) {
          fallbackRow = cur;
        }
      }
    }
    return fallbackRow;
  }

  function findSideTopbarContext(pane) {
    try {
      const sideContent =
        (pane && pane.container && pane.container !== document ? pane.container : null) ||
        document.querySelector('[data-testid="side-question-tab-content"]');
      const sideBox = (pane && pane.inputBox) || sideContent;
      const sideRect = sideBox && sideBox.getBoundingClientRect ? sideBox.getBoundingClientRect() : null;

      const anchorSelector =
        '[data-testid="side-question-tab-header-title"], [data-testid="side-question-tab-promote"], [data-testid="side-question-tab-delete"]';

      let sideHdr = null;

      // 1. Walk up from sideContent (up to 16 levels) to match the header inside the same pane subtree
      let cur = sideContent ? sideContent.parentElement : null;
      for (let i = 0; i < 16 && cur && cur !== document.body; i++, cur = cur.parentElement) {
        const anchors = cur.querySelectorAll ? cur.querySelectorAll(anchorSelector) : [];
        for (let j = 0; j < anchors.length; j++) {
          const a = anchors[j];
          if (!isVisibleDomEl(a)) continue;
          const row = resolveSideHeaderRowFromAnchor(a, sideContent);
          if (row && isVisibleDomEl(row)) {
            sideHdr = row;
            break;
          }
        }
        if (sideHdr) break;
      }

      // 2. Fallback: find visible side-question header across document (preferring horizontal alignment with side pane)
      if (!sideHdr) {
        const allAnchors = document.querySelectorAll(anchorSelector);
        let bestRow = null;
        let bestDist = Infinity;
        for (let i = 0; i < allAnchors.length; i++) {
          const a = allAnchors[i];
          if (!isVisibleDomEl(a)) continue;
          const row = resolveSideHeaderRowFromAnchor(a, sideContent);
          if (!row || !isVisibleDomEl(row)) continue;
          if (sideRect && sideRect.width > 0) {
            const rr = row.getBoundingClientRect();
            const dist = Math.abs(rr.left - sideRect.left);
            if (dist < bestDist) {
              bestDist = dist;
              bestRow = row;
            }
          } else {
            bestRow = row;
            break;
          }
        }
        sideHdr = bestRow;
      }

      if (!sideHdr) return null;

      let actionsWrap = null;
      const actionBtn = sideHdr.querySelector(
        '[data-testid="side-question-tab-promote"], [data-testid="side-question-tab-delete"]'
      );
      if (actionBtn) {
        let w = actionBtn;
        while (w && w.parentElement && w.parentElement !== sideHdr) {
          w = w.parentElement;
        }
        if (w && w.parentElement === sideHdr) {
          actionsWrap = w;
        }
      }
      if (!actionsWrap && sideHdr.children.length >= 2) {
        const lastCh = sideHdr.lastElementChild;
        if (lastCh && !lastCh.querySelector('[data-testid="side-question-tab-header-title"]')) {
          actionsWrap = lastCh;
        }
      }

      if (actionsWrap) {
        return {
          headerRow: sideHdr,
          targetContainer: actionsWrap,
          prependToContainer: true
        };
      }
      return {
        headerRow: sideHdr,
        targetContainer: sideHdr,
        prependToContainer: false
      };
    } catch (e) {
      return null;
    }
  }

  function findTopbarContextForPane(pane) {
    if (!pane) return null;
    return pane.key === 'side' ? findSideTopbarContext(pane) : findMainTopbarContext(pane);
  }

  function getFirstNativeChild(container, excludeEl) {
    if (!container || !container.children) return null;
    for (let i = 0; i < container.children.length; i++) {
      const ch = container.children[i];
      if (ch && ch !== excludeEl) return ch;
    }
    return null;
  }

  function ensureMetricsPillForPane(pane, forceLayout = false, resetHysteresis = false) {
    if (!pane || !pane.inputBox) return null;
    const { key: paneKey, pillId, inputBox, cid } = pane;
    const posMode = getTelemetryPositionMode();
    const topbarCtx = posMode === 'top-right' ? findTopbarContextForPane(pane) : null;
    const inputCtx = topbarCtx ? null : findInputToolbarContext(inputBox);
    if (!topbarCtx && !inputCtx) return null;
    const ps = getOrCreatePaneState(paneKey);

    let pill = document.getElementById(pillId);
    if (!pill) {
      pill = document.createElement('div');
      pill.id = pillId;
      pill.className = 'ag-live-metrics-pill';
      pill.setAttribute('data-ag-pane', paneKey);
      const statusIcoHtml =
        '<span class="ag-status-ico" data-state="idle" aria-hidden="true">' +
        '<svg viewBox="0 0 16 16" width="14" height="14" fill="none">' +
        '<path class="ag-ico-frame" d="M 8 2.25 C 10.05 2.25 11.95 3.35 12.98 5.13 C 14.01 6.9 14.01 9.1 12.98 10.88 C 11.95 12.65 10.05 13.75 8 13.75 C 5.95 13.75 4.05 12.65 3.02 10.88 C 1.99 9.1 1.99 6.9 3.02 5.13 C 4.05 3.35 5.95 2.25 8 2.25 Z"/>' +
        '<circle class="ag-ico-arc" cx="8" cy="8" r="5.75" pathLength="100"/>' +
        '<path class="ag-ico-s1" d="M 8 8 L 8 8"/>' +
        '<path class="ag-ico-s2" d="M 8 8 L 8 8"/>' +
        '</svg></span>';
      const textSpanId = paneKey === 'main' ? ' id="ag-live-metrics-text"' : '';
      pill.innerHTML = statusIcoHtml + '<span' + textSpanId + ' class="ag-live-metrics-text"><span class="ag-ctx-pending-dot ag-dot-idle"></span></span>';
      const cachedM = cid ? metricsByCid[cid] : null;
      if (cachedM && cachedM.inlineHtml) {
        const textEl = pill.querySelector('.ag-live-metrics-text');
        if (textEl) {
          textEl.setAttribute('data-ag-raw-html', cachedM.inlineHtml);
          textEl.innerHTML = cachedM.inlineHtml;
        }
      }

      pill.addEventListener('mouseenter', () => {
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
        if (window.__ag_tt_pinned && window.__ag_tt_owner_pane && window.__ag_tt_owner_pane !== paneKey) {
          return;
        }
        if (MODULES.quota !== false && typeof window.__agRequestQuotaRefresh === 'function') {
          try { window.__agRequestQuotaRefresh(''); } catch (e) {}
        }
        if (window.__ag_tt_show_timer) clearTimeout(window.__ag_tt_show_timer);
        window.__ag_tt_show_timer = setTimeout(() => {
          const res = hydrateTooltipForPane(paneKey);
          if (!res || !res.tt || !res.tt.innerHTML.trim()) return;
          cancelTooltipResetExpandTimer();
          if (res.tt.getAttribute('data-visible') !== '1') {
            res.tt.setAttribute('data-ag-no-expand-anim', '1');
            res.tt.removeAttribute('data-expanded');
            void res.tt.offsetHeight;
            res.tt.removeAttribute('data-ag-no-expand-anim');
            window.__ag_tt_hover_opened_at = Date.now();
          }
          positionMetricsTooltip(pill, res.tt, res.pane ? res.pane.inputBox : inputBox);
          res.tt.setAttribute('data-visible', '1');
          syncActivePillOpenAttr();
        }, 85);
      });

      pill.addEventListener('mouseleave', () => {
        if (window.__ag_tt_show_timer) {
          clearTimeout(window.__ag_tt_show_timer);
          window.__ag_tt_show_timer = null;
        }
        if (window.__ag_tt_pinned) return;
        if (window.__ag_tt_hide_timer) clearTimeout(window.__ag_tt_hide_timer);
        window.__ag_tt_hide_timer = setTimeout(() => {
          const tt = document.getElementById('ag-live-metrics-tooltip');
          if (tt && !window.__ag_tt_pinned) {
            closeMetricsTooltipGracefully(tt, false);
            window.__ag_tt_hover_opened_at = 0;
          }
        }, 180);
      });

      pill.addEventListener('click', (e) => {
        e.stopPropagation();
        if (window.__ag_tt_show_timer) {
          clearTimeout(window.__ag_tt_show_timer);
          window.__ag_tt_show_timer = null;
        }
        if (window.__ag_tt_hide_timer) {
          clearTimeout(window.__ag_tt_hide_timer);
          window.__ag_tt_hide_timer = null;
        }
        cancelTooltipResetExpandTimer();
        if (MODULES.quota !== false && typeof window.__agRequestQuotaRefresh === 'function') {
          try { window.__agRequestQuotaRefresh(''); } catch (e) {}
        }
        const prevOwner = window.__ag_tt_owner_pane || '';
        const res = hydrateTooltipForPane(paneKey);
        if (!res || !res.tt || !res.tt.innerHTML.trim()) return;
        const tt = res.tt;
        const isVisible = tt.getAttribute('data-visible') === '1';
        const isExpanded = tt.getAttribute('data-expanded') === '1';
        const switchedOwner = prevOwner && prevOwner !== paneKey;

        if (!isVisible || !window.__ag_tt_pinned || switchedOwner) {
          // 1st click (or switching from the other pane): open & pin L1 summary panel
          if (!isVisible || switchedOwner) {
            tt.setAttribute('data-ag-no-expand-anim', '1');
            tt.removeAttribute('data-expanded');
            void tt.offsetHeight;
            tt.removeAttribute('data-ag-no-expand-anim');
          } else {
            tt.removeAttribute('data-expanded');
          }
          tt.setAttribute('data-visible', '1');
          setTooltipPinned(true);
          window.__ag_tt_hover_opened_at = 0;
        } else if (!isExpanded) {
          // 2nd click: expand L2 detail breakdown
          tt.setAttribute('data-expanded', '1');
          tt.setAttribute('data-visible', '1');
          setTooltipPinned(true);
        } else {
          // 3rd click: close panel directly from expanded state
          closeMetricsTooltipGracefully(tt, false);
          setTooltipPinned(false);
          window.__ag_tt_hover_opened_at = 0;
        }
        if (tt.getAttribute('data-visible') === '1') {
          positionMetricsTooltip(pill, tt, res.pane ? res.pane.inputBox : inputBox);
        }
        syncActivePillOpenAttr();
      });
    }

    if (topbarCtx) {
      const { headerRow, targetContainer, prependToContainer } = topbarCtx;
      if (ps.lastToolbarRow) {
        try { ps.lastToolbarRow.removeAttribute('data-ag-row-mode'); } catch (e) {}
        ps.lastToolbarRow = null;
      }
      if (ps.lastTopbarHost && ps.lastTopbarHost !== targetContainer) {
        try { ps.lastTopbarHost.removeAttribute('data-ag-topbar-host'); } catch (e) {}
      }
      ps.lastTopbarHost = targetContainer;
      targetContainer.setAttribute('data-ag-topbar-host', paneKey);

      const hdrRect = headerRow.getBoundingClientRect ? headerRow.getBoundingClientRect() : null;
      const hdrWidth = Math.round((hdrRect && hdrRect.width) || 0);
      const density = hdrWidth > 0 && hdrWidth < 310 ? 'tight' : hdrWidth > 0 && hdrWidth < 400 ? 'compact' : 'normal';
      const sig = 'topbar:' + density + ':' + Math.round(hdrWidth / 12);

      const firstNative = prependToContainer ? getFirstNativeChild(targetContainer, pill) : null;
      const alreadyPlaced = prependToContainer
        ? pill.parentElement === targetContainer && pill.nextElementSibling === firstNative
        : pill.parentElement === targetContainer && targetContainer.lastElementChild === pill;

      if (forceLayout || ps.layoutSig !== sig || !pill.isConnected || !alreadyPlaced) {
        ps.rowMode = 'topbar';
        ps.layoutSig = sig;
        pill.setAttribute('data-ag-row-mode', 'topbar');
        pill.setAttribute('data-ag-topbar-density', density);
        if (!alreadyPlaced) {
          if (prependToContainer && firstNative) {
            targetContainer.insertBefore(pill, firstNative);
          } else {
            targetContainer.appendChild(pill);
          }
        }
      }

      if (ps.roObserved !== headerRow && typeof ResizeObserver !== 'undefined') {
        if (ps.ro) {
          try { ps.ro.disconnect(); } catch (e) {}
        }
        ps.roObserved = headerRow;
        ps.ro = new ResizeObserver(() => {
          const curPane = getPaneByKey(paneKey);
          if (!curPane) return;
          ensureMetricsPillForPane(curPane, false, false);
          const tt = document.getElementById('ag-live-metrics-tooltip');
          const p = document.getElementById(pillId);
          if (tt && p && tt.getAttribute('data-visible') === '1' && (window.__ag_tt_owner_pane || 'main') === paneKey) {
            positionMetricsTooltip(p, tt, curPane.inputBox);
          }
        });
        try { ps.ro.observe(headerRow); } catch (e) {}
      }

      return pill;
    }

    if (ps.lastTopbarHost) {
      try { ps.lastTopbarHost.removeAttribute('data-ag-topbar-host'); } catch (e) {}
      ps.lastTopbarHost = null;
    }
    pill.removeAttribute('data-ag-topbar-density');

    const { row, leftGroup, rightGroup } = inputCtx;
    if (ps.lastToolbarRow && ps.lastToolbarRow !== row) {
      try { ps.lastToolbarRow.removeAttribute('data-ag-row-mode'); } catch (e) {}
    }
    ps.lastToolbarRow = row;

    const boxRect = inputBox.getBoundingClientRect();
    const rowWidth = Math.round(boxRect.width || 0);
    if (resetHysteresis) ps.rowMode = '';
    const prevMode = ps.rowMode || '';

    let leftUsed = 0;
    for (let i = 0; i < leftGroup.children.length; i++) {
      const ch = leftGroup.children[i];
      if (ch === pill) continue;
      leftUsed += Math.ceil(ch.getBoundingClientRect().width || 0);
    }
    const rightUsed = Math.ceil(rightGroup.getBoundingClientRect().width || 0);
    const freeWidth = rowWidth - leftUsed - rightUsed - 32;

    const threshold = prevMode === 'middle' ? 168 : 198;
    const mode = rowWidth > 0 && freeWidth >= threshold ? 'middle' : 'bottom';
    const sig = mode + ':' + Math.round(rowWidth / 8);

    if (forceLayout || ps.layoutSig !== sig || !pill.isConnected || !inputBox.contains(pill)) {
      ps.rowMode = mode;
      ps.layoutSig = sig;
      row.setAttribute('data-ag-row-mode', mode);
      pill.setAttribute('data-ag-row-mode', mode);
      if (mode === 'middle') {
        if (pill.parentElement !== leftGroup) {
          leftGroup.appendChild(pill);
        }
      } else if (row.parentElement) {
        if (pill.parentElement !== row.parentElement || row.nextElementSibling !== pill) {
          row.parentElement.insertBefore(pill, row.nextSibling);
        }
      }
    }

    if (ps.roObserved !== inputBox && typeof ResizeObserver !== 'undefined') {
      if (ps.ro) {
        try { ps.ro.disconnect(); } catch (e) {}
      }
      ps.roObserved = inputBox;
      ps.ro = new ResizeObserver(() => {
        const curPane = getPaneByKey(paneKey);
        if (!curPane) return;
        ensureMetricsPillForPane(curPane, false, false);
        const tt = document.getElementById('ag-live-metrics-tooltip');
        const p = document.getElementById(pillId);
        if (tt && p && tt.getAttribute('data-visible') === '1' && (window.__ag_tt_owner_pane || 'main') === paneKey) {
          positionMetricsTooltip(p, tt, curPane.inputBox);
        }
      });
      try { ps.ro.observe(inputBox); } catch (e) {}
    }

    return pill;
  }

  function pruneStalePills(activePanes) {
    const activeKeys = new Set(activePanes.map((p) => p.key));
    for (const [k, pid] of [['main', 'ag-live-metrics-pill'], ['side', 'ag-side-metrics-pill']]) {
      if (activeKeys.has(k)) continue;
      const stale = document.getElementById(pid);
      if (stale) stale.remove();
      const ps = paneStates[k];
      if (ps) {
        clearPaneHostMarkers(ps);
        if (ps.ro) {
          try { ps.ro.disconnect(); } catch (e) {}
          ps.ro = null;
          ps.roObserved = null;
        }
        ps.cid = '';
        ps.layoutSig = '';
        ps.rowMode = '';
      }
      if ((window.__ag_tt_owner_pane || '') === k) {
        window.__ag_tt_pinned = false;
        window.__ag_tt_hover_opened_at = 0;
        const tt = document.getElementById('ag-live-metrics-tooltip');
        if (tt) {
          tt.removeAttribute('data-visible');
          tt.removeAttribute('data-expanded');
        }
        syncActivePillOpenAttr();
      }
    }
  }

  function ensureMetricsPill(forceLayout = false, resetHysteresis = false) {
    const panes = discoverConversationPanes();
    pruneStalePills(panes);
    let mainPill = null;
    for (let i = 0; i < panes.length; i++) {
      const pill = ensureMetricsPillForPane(panes[i], forceLayout, resetHysteresis);
      if (panes[i].key === 'main') mainPill = pill;
    }
    return mainPill;
  }

  function applyPendingWaitVisualsForPane(pane, now) {
    const { key: paneKey, pillId, inputBox, container, cid: curCid } = pane;
    const ps = getOrCreatePaneState(paneKey);
    const m = curCid && metricsByCid[curCid] ? metricsByCid[curCid] : null;
    const st = m && m.status ? m.status : null;
    const live =
      typeof readLiveCascadeRuntimeState === 'function'
        ? readLiveCascadeRuntimeState(curCid, inputBox, container)
        : null;

    if (ps.cid !== curCid) {
      ps.cid = curCid;
      ps.unconnStartMs = 0;
      ps.waitStartMs = 0;
      ps.pendingKind = 'idle';
      ps.lastSteps = 0;
      ps.lastGens = 0;
      ps.lastStreamLen = 0;
    }

    const isUnconnNow = Boolean(
      curCid && live && live.matched && live.hasProvider && Number(live.aspStatus) === 0 && !live.hasTrajectory
    );
    if (isUnconnNow) {
      if (!ps.unconnStartMs) ps.unconnStartMs = now;
    } else {
      ps.unconnStartMs = 0;
    }
    const unconnSec = ps.unconnStartMs ? Math.max(0, Math.floor((now - ps.unconnStartMs) / 1000)) : 0;

    const stKind = st && st.pendingKind ? String(st.pendingKind) : 'idle';
    const stSteps = st && typeof st.totalSteps === 'number' ? st.totalSteps : 0;
    const stGens = st && typeof st.totalGenerations === 'number' ? st.totalGenerations : 0;
    const curStreamLen =
      typeof readActiveStreamProgressLen === 'function' ? readActiveStreamProgressLen(container) : 0;

    const activeProbe = Boolean(
      stKind !== 'idle' ||
        (live &&
          live.matched &&
          (live.stopBtnActive || (live.hasProvider && (Number(live.effRunStatus) === 2 || live.execCase === 'modelRequest'))))
    );

    if (activeProbe) {
      const progressed =
        stSteps > ps.lastSteps ||
        stGens > ps.lastGens ||
        curStreamLen > ps.lastStreamLen + 1;
      if (!ps.waitStartMs || ps.pendingKind !== stKind || progressed) {
        ps.waitStartMs = now;
      }
      ps.pendingKind = stKind;
      ps.lastSteps = Math.max(ps.lastSteps, stSteps);
      ps.lastGens = Math.max(ps.lastGens, stGens);
      ps.lastStreamLen = Math.max(ps.lastStreamLen, curStreamLen);
    } else {
      ps.waitStartMs = 0;
      ps.pendingKind = 'idle';
      ps.lastSteps = stSteps;
      ps.lastGens = stGens;
      ps.lastStreamLen = curStreamLen;
    }

    const waitSec = ps.waitStartMs ? Math.max(0, Math.floor((now - ps.waitStartMs) / 1000)) : 0;
    const snap = computeStatusSnapshot({
      now,
      st,
      live,
      waitSec,
      unconnSec,
      lastHb: window.__ag_last_daemon_hb || 0,
      visibleSince: window.__ag_visible_since || 0,
      documentHidden: Boolean(document.hidden),
      navigatorOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      hasConversation: Boolean(curCid),
      curModel: typeof getSelectedModelLabel === 'function' ? getSelectedModelLabel(inputBox) : ''
    });
    ps.lastSnap = snap;

    const hasInlineData = Boolean(m && m.hasData && m.inlineHtml);
    const hasActiveConversation = Boolean(curCid);
    const hasActiveState = Boolean(snap.visualState === 'error' || snap.visualState === 'slow' || snap.isExecuting);
    const showPill = Boolean(hasInlineData || (hasActiveConversation && hasActiveState));

    let pill = document.getElementById(pillId);
    if (showPill && !pill) {
      pill = ensureMetricsPillForPane(pane, false, false);
    }

    if (pill) {
      pill.style.display = showPill ? 'inline-flex' : 'none';

      const textEl = pill.querySelector('.ag-live-metrics-text');
      if (textEl && hasInlineData) {
        if (textEl.getAttribute('data-ag-raw-html') !== m.inlineHtml) {
          applyInlineMetricsHtml(textEl, m.inlineHtml, curCid, true);
        }
      } else if (textEl && !hasInlineData && showPill) {
        const fallbackLabel =
          snap.visualState === 'error'
            ? snap.chipText || hudT('status.fallback_error')
            : snap.visualState === 'slow'
            ? snap.chipText || hudT('status.chip_waiting')
            : snap.isExecuting
            ? snap.chipText || hudT('status.chip_generating')
            : '';
        const fallbackHtml = fallbackLabel
          ? '<span class="ag-ctx-pending-dot ag-dot-idle"></span><span>' + escapeStatusHtml(fallbackLabel) + '</span>'
          : '';
        if (textEl.getAttribute('data-ag-raw-html') !== fallbackHtml) {
          textEl.setAttribute('data-ag-raw-html', fallbackHtml);
          textEl.innerHTML = fallbackHtml;
        }
      }

      const icoEl = pill.querySelector('.ag-status-ico');
      if (icoEl) {
        const nextVisual =
          snap.visualState === 'error' || snap.visualState === 'slow' || snap.visualState === 'running'
            ? snap.visualState
            : 'idle';
        if (icoEl.getAttribute('data-state') !== nextVisual) {
          icoEl.setAttribute('data-state', nextVisual);
        }
      }

      const dotEl = pill.querySelector('.ag-ctx-pending-dot');
      if (dotEl) {
        const targetClass =
          'ag-ctx-pending-dot ' +
          (snap.visualState === 'error'
            ? 'ag-dot-error'
            : snap.visualState === 'slow'
            ? 'ag-dot-slow'
            : snap.visualState === 'running'
            ? 'ag-dot-running'
            : 'ag-dot-idle');
        if (dotEl.className !== targetClass) {
          dotEl.className = targetClass;
        }
        if (dotEl.hasAttribute('title')) dotEl.removeAttribute('title');
        if (dotEl.getAttribute('aria-label') !== snap.dotTitle) {
          dotEl.setAttribute('aria-label', snap.dotTitle);
        }
      }
      if (pill.hasAttribute('title')) pill.removeAttribute('title');
      if (pill.getAttribute('aria-label') !== snap.dotTitle) {
        pill.setAttribute('aria-label', snap.dotTitle);
      }
    }

    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt && (window.__ag_tt_owner_pane || 'main') === paneKey) {
      syncTooltipLiveOverlay(tt, snap, pill, inputBox);
      if (window.__ag_wait_tick_timer) {
        clearTimeout(window.__ag_wait_tick_timer);
        window.__ag_wait_tick_timer = null;
      }
      if (tt.getAttribute('data-visible') === '1' && !document.hidden && snap.noteHtml) {
        const anchorMs =
          snap.isStreamUnconnected && ps.unconnStartMs > 0
            ? ps.unconnStartMs
            : ps.waitStartMs > 0
            ? ps.waitStartMs
            : Number(window.__ag_daemon_last_hb) || 0;
        if (anchorMs > 0) {
          const elapsedMs = Math.max(0, Date.now() - anchorMs);
          const nextInMs = 1000 - (elapsedMs % 1000) + 16;
          window.__ag_wait_tick_timer = setTimeout(() => {
            window.__ag_wait_tick_timer = null;
            if (!document.hidden) applyPendingWaitVisuals();
          }, nextInMs);
        }
      }
    }

    return snap;
  }

  function applyPendingWaitVisuals() {
    if (!MODULES.metrics) return null;
    const now = Date.now();
    const panes = discoverConversationPanes();
    pruneStalePills(panes);
    let mainSnap = null;
    for (let i = 0; i < panes.length; i++) {
      const snap = applyPendingWaitVisualsForPane(panes[i], now);
      if (panes[i].key === 'main') mainSnap = snap;
    }
    return mainSnap;
  }

  window.__ag_refresh_wait_ui = applyPendingWaitVisuals;

  function extractToolbarStepMeta(tb) {
    try {
      const domCidEl = tb.closest ? tb.closest('[data-cascade-id]') : null;
      const domCid = domCidEl ? String(domCidEl.getAttribute('data-cascade-id') || '').trim() : '';

      const fk = Object.keys(tb).find(
        (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
      );
      if (!fk) return null;
      let f = tb[fk];
      let nrcProps = null;
      let iEcProps = null;
      let sliceProps = null;
      for (let i = 0; i < 20 && f; i++) {
        const p = f.memoizedProps;
        if (p) {
          if (!nrcProps && Array.isArray(p.steps) && 'showThumbsUpDown' in p) nrcProps = p;
          if (!iEcProps && p.cascadeId && Array.isArray(p.trajectorySteps) && typeof p.trajectoryLength === 'number') {
            iEcProps = p;
          }
          if (!sliceProps && p.trajectorySlice && Array.isArray(p.trajectorySlice.stepsInSlice)) {
            sliceProps = p;
          }
        }
        if (nrcProps && (iEcProps || sliceProps)) break;
        f = f.return;
      }
      if (!nrcProps) return null;

      const tSteps = iEcProps
        ? iEcProps.trajectorySteps
        : sliceProps && sliceProps.trajectorySlice
        ? sliceProps.trajectorySlice.stepsInSlice
        : [];
      const base = iEcProps
        ? iEcProps.trajectoryLength - tSteps.length
        : sliceProps && sliceProps.trajectorySlice && typeof sliceProps.trajectorySlice.totalStepsLength === 'number'
        ? sliceProps.trajectorySlice.totalStepsLength - tSteps.length
        : 0;

      let maxStep = -1;
      let maxMeta = -1;
      for (let i = 0; i < nrcProps.steps.length; i++) {
        const s = nrcProps.steps[i];
        if (!s) continue;
        const srcInfo = s.metadata && s.metadata.sourceTrajectoryStepInfo;
        let si = srcInfo && typeof srcInfo.stepIndex === 'number' ? srcInfo.stepIndex : -1;
        if (si < 0 && tSteps.length > 0) {
          const pos = tSteps.indexOf(s);
          if (pos >= 0) si = base + pos;
        }
        if (si > maxStep) maxStep = si;
        if (srcInfo && typeof srcInfo.metadataIndex === 'number' && srcInfo.metadataIndex > maxMeta) {
          maxMeta = srcInfo.metadataIndex;
        }
      }
      const fiberCid = iEcProps && iEcProps.cascadeId ? String(iEcProps.cascadeId).trim() : '';
      const resolvedCid = AG_UUID_RE.test(domCid) ? domCid : fiberCid;
      if (!resolvedCid && maxStep < 0 && maxMeta < 0) return null;
      return {
        cascadeId: resolvedCid,
        maxStep,
        maxMeta
      };
    } catch {
      return null;
    }
  }

  function matchTurnForToolbar(turns, meta) {
    if (!turns || turns.length === 0 || !meta) return null;
    if (meta.maxStep >= 0) {
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        if (meta.maxStep >= t.startStepIdx && (t.endStepIdx < 0 || meta.maxStep <= t.endStepIdx)) {
          return t;
        }
      }
    }
    if (meta.maxMeta >= 0) {
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        if (meta.maxMeta >= t.minGenIdx && meta.maxMeta <= t.maxGenIdx) {
          return t;
        }
      }
    }
    return null;
  }

  function formatTurnModelLabel(model) {
    return String(model || '').replace(/\bXHigh\b/g, 'Xhigh');
  }

  function formatTurnBadgeData(t, runtimeCfg) {
    const cfg = runtimeCfg || (typeof window !== 'undefined' && window.__ag_hud_runtime_cfg) || {};
    const tr = (k, v) => hudT(k, v, cfg);
    const parts = [];
    const displayModel = formatTurnModelLabel(t.model);
    if (displayModel) parts.push('<span class="ag-turn-model">' + escapeStatusHtml(displayModel) + '</span>');
    const promptTok = typeof t.promptTok === 'number' ? t.promptTok : t.inTok + t.cacheWrite + t.cacheRead;
    const promptStr = t.promptStr || '';
    if (promptTok > 0 && promptStr) {
      parts.push(
        '<span class="ag-metric-item" aria-label="' +
          escapeStatusHtml(tr('turn.aria_in')) +
          '">' +
          AG_ICO_IN +
          '<span>' +
          escapeStatusHtml(promptStr) +
          '</span></span>'
      );
    }
    if (t.outTok > 0) {
      parts.push(
        '<span class="ag-metric-item" aria-label="' +
          escapeStatusHtml(tr('turn.aria_out')) +
          '">' +
          AG_ICO_OUT +
          '<span>' +
          escapeStatusHtml(t.outStr) +
          '</span></span>'
      );
    }
    if (promptTok > 0 && t.cacheRate) {
      parts.push(
        '<span class="ag-metric-item" aria-label="' +
          escapeStatusHtml(tr('pill.aria_cache')) +
          '">' +
          AG_ICO_CACHE +
          '<span>' +
          escapeStatusHtml(t.cacheRate) +
          '</span></span>'
      );
    }
    const hasTurnTps = t.tps != null && Number.isFinite(Number(t.tps)) && Number(t.tps) > 0;
    const turnE2eVal =
      t.e2eTps != null && Number.isFinite(Number(t.e2eTps))
        ? Number(t.e2eTps)
        : hasTurnTps
        ? Number(t.tps)
        : null;
    if (hasTurnTps) {
      parts.push(
        '<span class="ag-metric-item" aria-label="' +
          escapeStatusHtml(tr('pill.aria_speed')) +
          '">' +
          AG_ICO_SPEED +
          '<span>' +
          Math.round(Number(t.tps)) +
          ' t/s</span></span>'
      );
    }
    const html = parts.join('');

    const rows = [];
    if (t.lastCtx > 0) {
      const ctxCls = t.ctxPct >= 90 ? 'ag-tmt-ctx-crit' : t.ctxPct >= 75 ? 'ag-tmt-ctx-warn' : '';
      const ctxVal =
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(t.lastCtx.toLocaleString('en-US')) +
        ' / ' +
        escapeStatusHtml(t.limitStr) +
        ' <span class="' +
        ctxCls +
        '">(' +
        escapeStatusHtml(String(t.ctxPct)) +
        '%)</span></span>';
      rows.push(
        '<div class="ag-tmt-row"><span class="ag-tmt-lbl">' +
          escapeStatusHtml(tr('turn.row_ctx')) +
          '</span><span class="ag-tmt-val">' +
          ctxVal +
          '</span></div>'
      );
    }
    if (t.outTok > 0) {
      const outVal =
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(t.outTok.toLocaleString('en-US')) +
        '</span> <span class="ag-tmt-nowrap ag-tmt-sub">' +
        escapeStatusHtml(
          tr('turn.out_detail', [t.thinkTok.toLocaleString('en-US'), t.respTok.toLocaleString('en-US')])
        ) +
        '</span>';
      rows.push(
        '<div class="ag-tmt-row"><span class="ag-tmt-lbl">' +
          escapeStatusHtml(tr('turn.row_out')) +
          '</span><span class="ag-tmt-val">' +
          outVal +
          '</span></div>'
      );
    }
    const promptSum = t.inTok + t.cacheWrite + t.cacheRead;
    if (promptSum > 0) {
      const inVal =
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(tr('turn.in_new', [t.inTok.toLocaleString('en-US')])) +
        '</span>' +
        (t.cacheWrite > 0
          ? ' <span class="ag-tmt-nowrap">' +
            escapeStatusHtml(tr('turn.in_write', [t.cacheWrite.toLocaleString('en-US')])) +
            '</span>'
          : '') +
        ' <span class="ag-tmt-nowrap">' +
        escapeStatusHtml(tr('turn.in_cache', [t.cacheRead.toLocaleString('en-US')])) +
        '</span> <span class="ag-tmt-nowrap ag-tmt-sub">' +
        escapeStatusHtml(tr('turn.in_hit', [t.cacheRate])) +
        '</span>';
      rows.push(
        '<div class="ag-tmt-row"><span class="ag-tmt-lbl">' +
          escapeStatusHtml(tr('turn.row_in')) +
          '</span><span class="ag-tmt-val">' +
          inVal +
          '</span></div>'
      );
    }
    if (turnE2eVal !== null || t.totDur > 0) {
      const spdVal =
        (turnE2eVal !== null
          ? '<span class="ag-tmt-nowrap">' + escapeStatusHtml(turnE2eVal.toFixed(1)) + ' t/s</span> · '
          : '') +
        '<span class="ag-tmt-nowrap">' +
        escapeStatusHtml(tr('turn.speed_detail', [t.streamDur, t.totDur])) +
        '</span>';
      rows.push(
        '<div class="ag-tmt-row"><span class="ag-tmt-lbl">' +
          escapeStatusHtml(tr('turn.row_speed')) +
          '</span><span class="ag-tmt-val">' +
          spdVal +
          '</span></div>'
      );
    }

    const hdrHtml = displayModel
      ? '<div class="ag-tmt-hdr"><span class="ag-tmt-model">' +
        escapeStatusHtml(displayModel) +
        '</span><span class="ag-tmt-chip">' +
        escapeStatusHtml(tr('turn.steps_chip', [t.steps || 1])) +
        '</span></div>'
      : '';
    const tooltipHtml = hdrHtml || rows.length > 0 ? hdrHtml + '<div class="ag-tmt-grid">' + rows.join('') + '</div>' : '';
    return { html, tooltipHtml };
  }

  let activeTurnBadgeEl = null;

  function clearTurnTooltipTimers() {
    if (window.__ag_turn_tt_show_timer) {
      clearTimeout(window.__ag_turn_tt_show_timer);
      window.__ag_turn_tt_show_timer = null;
    }
    if (window.__ag_turn_tt_hide_timer) {
      clearTimeout(window.__ag_turn_tt_hide_timer);
      window.__ag_turn_tt_hide_timer = null;
    }
  }

  function hideTurnMetricsTooltip(immediate = false) {
    if (window.__ag_turn_tt_show_timer) {
      clearTimeout(window.__ag_turn_tt_show_timer);
      window.__ag_turn_tt_show_timer = null;
    }
    const doHide = () => {
      window.__ag_turn_tt_hide_timer = null;
      activeTurnBadgeEl = null;
      const tt = document.getElementById('ag-turn-metrics-tooltip');
      if (tt) tt.removeAttribute('data-visible');
    };
    if (immediate) {
      if (window.__ag_turn_tt_hide_timer) {
        clearTimeout(window.__ag_turn_tt_hide_timer);
        window.__ag_turn_tt_hide_timer = null;
      }
      doHide();
      return;
    }
    if (window.__ag_turn_tt_hide_timer) clearTimeout(window.__ag_turn_tt_hide_timer);
    window.__ag_turn_tt_hide_timer = setTimeout(doHide, 110);
  }

  function ensureTurnMetricsTooltipEl() {
    let tt = document.getElementById('ag-turn-metrics-tooltip');
    if (!tt && document.body) {
      tt = document.createElement('div');
      tt.id = 'ag-turn-metrics-tooltip';
      document.body.appendChild(tt);
      tt.addEventListener('mouseenter', () => {
        if (window.__ag_turn_tt_hide_timer) {
          clearTimeout(window.__ag_turn_tt_hide_timer);
          window.__ag_turn_tt_hide_timer = null;
        }
      });
      tt.addEventListener('mouseleave', () => {
        hideTurnMetricsTooltip(false);
      });
    }
    return tt;
  }

  function positionTurnMetricsTooltip(badge, tt) {
    if (!badge || !tt) return;
    try {
      const rect = badge.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      tt.style.left = '12px';
      const ttRect = tt.getBoundingClientRect();
      const ttW = tt.offsetWidth || ttRect.width || 320;
      const ttH = tt.offsetHeight || ttRect.height || 130;

      const preferAbove = rect.top >= ttH + 16 || rect.top >= vh - rect.bottom;
      const left = Math.max(12, Math.min(Math.round(rect.left), vw - ttW - 12));
      if (preferAbove) {
        const top = Math.max(12, Math.round(rect.top - ttH - 8));
        tt.setAttribute('data-placement', 'above');
        tt.style.top = top + 'px';
      } else {
        const top = Math.min(vh - ttH - 12, Math.round(rect.bottom + 8));
        tt.setAttribute('data-placement', 'below');
        tt.style.top = Math.max(12, top) + 'px';
      }
      tt.style.left = left + 'px';
    } catch (e) {}
  }

  function scheduleShowTurnMetricsTooltip(badge) {
    if (!badge || !badge.__agTurnTtHtml) return;
    if (window.__ag_turn_tt_hide_timer) {
      clearTimeout(window.__ag_turn_tt_hide_timer);
      window.__ag_turn_tt_hide_timer = null;
    }
    if (activeTurnBadgeEl === badge) {
      const existingTt = document.getElementById('ag-turn-metrics-tooltip');
      if (existingTt && existingTt.getAttribute('data-visible') === '1') return;
    }
    if (window.__ag_turn_tt_show_timer) clearTimeout(window.__ag_turn_tt_show_timer);
    window.__ag_turn_tt_show_timer = setTimeout(() => {
      window.__ag_turn_tt_show_timer = null;
      if (!badge.isConnected || !badge.__agTurnTtHtml) return;
      const tt = ensureTurnMetricsTooltipEl();
      if (!tt) return;
      activeTurnBadgeEl = badge;
      if (tt.getAttribute('data-ag-turn-tt-raw') !== badge.__agTurnTtHtml) {
        tt.setAttribute('data-ag-turn-tt-raw', badge.__agTurnTtHtml);
        tt.innerHTML = badge.__agTurnTtHtml;
      }
      positionTurnMetricsTooltip(badge, tt);
      tt.setAttribute('data-visible', '1');
    }, 80);
  }

  function renderTurnMetrics(optionalPayload, optionalCid) {
    try {
      if (optionalPayload && typeof optionalPayload === 'object') {
        const pCid = optionalCid || optionalPayload.cid || optionalPayload.cascadeId || '';
        if (pCid) storeMetricsPayload(pCid, optionalPayload);
      }
      const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
      if (!toolbars || toolbars.length === 0) return;

      for (let i = 0; i < toolbars.length; i++) {
        const tb = toolbars[i];
        tb.querySelectorAll(':scope > button > .ag-turn-metrics').forEach((el) => el.remove());
        const row = tb.querySelector(':scope > div') || tb.lastElementChild;
        if (!row) continue;
        let badge = row.querySelector(':scope > .ag-turn-metrics');
        if (!MODULES.metrics) {
          if (badge) badge.remove();
          continue;
        }
        const meta = extractToolbarStepMeta(tb);
        if (!meta) {
          if (badge) badge.remove();
          continue;
        }
        const tbCid = meta.cascadeId || '';
        const payload = tbCid ? metricsByCid[tbCid] : null;
        const turns =
          payload && payload.hasData && Array.isArray(payload.turns) && payload.turns.length > 0
            ? payload.turns
            : null;
        if (!turns) {
          if (badge) badge.remove();
          continue;
        }
        const turn = matchTurnForToolbar(turns, meta);
        if (!turn) {
          if (badge) badge.remove();
          continue;
        }
        const { html, tooltipHtml } = formatTurnBadgeData(turn);
        if (!html) {
          if (badge) badge.remove();
          continue;
        }
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'ag-turn-metrics';
          badge.setAttribute('data-ag-turn-metrics', '1');
          row.prepend(badge);
        } else if (row.firstElementChild !== badge) {
          row.prepend(badge);
        }
        if (badge.getAttribute('data-ag-turn-html') !== html) {
          badge.setAttribute('data-ag-turn-html', html);
          badge.innerHTML = html;
        }
        if (badge.hasAttribute('title')) badge.removeAttribute('title');
        badge.__agTurnTtHtml = tooltipHtml;
        if (activeTurnBadgeEl === badge) {
          const tt = document.getElementById('ag-turn-metrics-tooltip');
          if (tt && tt.getAttribute('data-visible') === '1' && tt.getAttribute('data-ag-turn-tt-raw') !== tooltipHtml) {
            tt.setAttribute('data-ag-turn-tt-raw', tooltipHtml);
            tt.innerHTML = tooltipHtml;
            positionTurnMetricsTooltip(badge, tt);
          }
        }
      }
    } catch (e) {}
  }

  function ensureTurnMetricsObserver() {
    if (!MODULES.metrics || !document.body || typeof MutationObserver === 'undefined') return;
    if (window.__ag_turn_metrics_observer) return;
    const scheduleSync = (withPaneCheck) => {
      if (withPaneCheck) window.__ag_turn_sync_needs_pane = true;
      if (window.__ag_turn_sync_raf) return;
      window.__ag_turn_sync_raf = requestAnimationFrame(() => {
        window.__ag_turn_sync_raf = null;
        const needPane = Boolean(window.__ag_turn_sync_needs_pane);
        window.__ag_turn_sync_needs_pane = false;
        if (needPane) {
          checkRouteAndMountMetrics();
        } else {
          renderTurnMetrics();
        }
      });
    };
    window.__ag_turn_metrics_observer = new MutationObserver((mutations) => {
      let hitToolbar = false;
      let hitPane = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'attributes') {
          if (m.attributeName === 'data-cascade-id') {
            hitPane = true;
            break;
          }
          continue;
        }
        const checkList = (nodes) => {
          if (!nodes || nodes.length === 0) return;
          for (let j = 0; j < nodes.length; j++) {
            const n = nodes[j];
            if (n.nodeType !== 1) continue;
            const tid = n.getAttribute ? n.getAttribute('data-testid') || '' : '';
            const isTopbarMode = getTelemetryPositionMode() === 'top-right';
            if (
              n.id === SELECTORS.inputBoxId ||
              tid === 'side-question-tab-content' ||
              tid === 'side-question-tab-composer' ||
              tid === 'side-question-tab-conversation' ||
              (isTopbarMode &&
                (tid === 'pane-titlebar-toolbar' ||
                  tid === 'side-question-tab-header-title' ||
                  tid === 'side-question-tab-promote' ||
                  tid === 'side-question-tab-delete')) ||
              (n.querySelector &&
                n.querySelector(
                  isTopbarMode
                    ? '[data-testid="side-question-tab-content"], [data-testid="pane-titlebar-toolbar"], [data-testid="side-question-tab-header-title"], [id="' +
                        SELECTORS.inputBoxId +
                        '"]'
                    : '[data-testid="side-question-tab-content"], [id="' + SELECTORS.inputBoxId + '"]'
                ))
            ) {
              hitPane = true;
              return;
            }
            if (
              tid === 'cascade-system-message-toolbar' ||
              (n.querySelector && n.querySelector('[data-testid="cascade-system-message-toolbar"]'))
            ) {
              hitToolbar = true;
            }
          }
        };
        checkList(m.addedNodes);
        if (!hitPane) checkList(m.removedNodes);
        if (hitPane) break;
      }
      if (hitPane) {
        scheduleSync(true);
      } else if (hitToolbar) {
        scheduleSync(false);
      }
    });
    try {
      window.__ag_turn_metrics_observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-cascade-id']
      });
    } catch (e) {}
  }

  function startMetricsRuntimeLoops() {
    if (!window.__ag_visible_since) window.__ag_visible_since = Date.now();
    if (!window.__ag_metrics_route_watcher) {
      window.__ag_metrics_route_watcher = setInterval(() => {
        if (!document.hidden) checkRouteAndMountMetrics();
      }, 2000);
    }
    if (!window.__ag_live_probe_timer) {
      window.__ag_live_probe_timer = setInterval(() => {
        if (!document.hidden) applyPendingWaitVisuals();
      }, 1000);
    }
    if (!window.__ag_quota_tick_timer) {
      window.__ag_quota_tick_timer = setInterval(() => {
        if (document.hidden || MODULES.quota === false || !window.__ag_quota_payload) return;
        const tt = document.getElementById('ag-live-metrics-tooltip');
        if (tt && tt.getAttribute('data-visible') === '1') {
          hydrateTooltipForPane(window.__ag_tt_owner_pane || 'main');
        }
      }, 30000);
    }
  }

  function stopMetricsRuntimeLoops() {
    if (window.__ag_metrics_route_watcher) {
      clearInterval(window.__ag_metrics_route_watcher);
      window.__ag_metrics_route_watcher = null;
    }
    if (window.__ag_live_probe_timer) {
      clearInterval(window.__ag_live_probe_timer);
      window.__ag_live_probe_timer = null;
    }
    if (window.__ag_quota_tick_timer) {
      clearInterval(window.__ag_quota_tick_timer);
      window.__ag_quota_tick_timer = null;
    }
    if (window.__ag_wait_tick_timer) {
      clearTimeout(window.__ag_wait_tick_timer);
      window.__ag_wait_tick_timer = null;
    }
    if (window.__ag_tt_show_timer) {
      clearTimeout(window.__ag_tt_show_timer);
      window.__ag_tt_show_timer = null;
    }
    if (window.__ag_tt_hide_timer) {
      clearTimeout(window.__ag_tt_hide_timer);
      window.__ag_tt_hide_timer = null;
    }
    if (window.__ag_turn_metrics_observer) {
      try { window.__ag_turn_metrics_observer.disconnect(); } catch (e) {}
      window.__ag_turn_metrics_observer = null;
    }
    for (const k of Object.keys(paneStates)) {
      const ps = paneStates[k];
      if (ps && ps.ro) {
        try { ps.ro.disconnect(); } catch (e) {}
        ps.ro = null;
        ps.roObserved = null;
      }
    }
  }

  window.__ag_rerender_cached_telemetry = function (positionChanged = false) {
    const cids = Object.keys(metricsByCid);
    for (let i = 0; i < cids.length; i++) {
      const item = metricsByCid[cids[i]];
      if (item && item.hasData && item.stats && typeof hydrateTelemetryHtmlInPlace === 'function') {
        hydrateTelemetryHtmlInPlace(item, window.__ag_hud_runtime_cfg);
      }
    }
    if (!MODULES.metrics) {
      stopMetricsRuntimeLoops();
      hideTurnMetricsTooltip(true);
      for (const k of Object.keys(paneStates)) {
        clearPaneHostMarkers(paneStates[k]);
      }
      document.querySelectorAll('.ag-turn-metrics, .ag-live-metrics-pill').forEach((el) => el.remove());
      const tt = document.getElementById('ag-live-metrics-tooltip');
      if (tt) {
        setTooltipPinned(false);
        window.__ag_tt_hover_opened_at = 0;
        cancelMetricsDisableRemoveTimer();
        if (tt.getAttribute('data-visible') === '1') {
          window.__ag_metrics_disable_timer = setTimeout(() => {
            window.__ag_metrics_disable_timer = null;
            if (MODULES.metrics) return;
            const curTt = document.getElementById('ag-live-metrics-tooltip');
            if (!curTt) return;
            closeMetricsTooltipGracefully(curTt, false);
            window.__ag_metrics_disable_timer = setTimeout(() => {
              window.__ag_metrics_disable_timer = null;
              if (MODULES.metrics) return;
              const staleTt = document.getElementById('ag-live-metrics-tooltip');
              if (staleTt) staleTt.remove();
            }, 240);
          }, 150);
        } else {
          tt.remove();
        }
      }
      return;
    }
    cancelMetricsDisableRemoveTimer();
    startMetricsRuntimeLoops();
    const panes = discoverConversationPanes();
    let missingData = false;
    const ownerKey = window.__ag_tt_owner_pane || 'main';
    let relocatedOwner = null;
    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      const pill = ensureMetricsPillForPane(pane, true, Boolean(positionChanged));
      if (pane.key === ownerKey && pill) {
        relocatedOwner = { pill, pane };
      }
      const payload = pane.cid ? metricsByCid[pane.cid] : null;
      if (!payload || !payload.hasData) {
        if (pane.cid) missingData = true;
        continue;
      }
      if (pill && payload.inlineHtml) {
        const textEl = pill.querySelector('.ag-live-metrics-text');
        if (textEl && textEl.getAttribute('data-ag-raw-html') !== payload.inlineHtml) {
          applyInlineMetricsHtml(textEl, payload.inlineHtml, pane.cid, true);
        }
      }
      if (payload.tooltipHtml && ownerKey === pane.key) {
        const tt = document.getElementById('ag-live-metrics-tooltip');
        if (tt && tt.getAttribute('data-ag-raw-tt') !== payload.tooltipHtml) {
          applyTooltipHtml(tt, payload.tooltipHtml, pane.cid);
          if (pill && tt.getAttribute('data-visible') === '1') {
            positionMetricsTooltip(pill, tt, pane.inputBox, { preserveLeft: !positionChanged });
          }
        }
      }
    }
    if (positionChanged && relocatedOwner) {
      const tt = document.getElementById('ag-live-metrics-tooltip');
      if (tt && tt.getAttribute('data-visible') === '1') {
        tt.__agLastBoxSig = '';
        positionMetricsTooltip(relocatedOwner.pill, tt, relocatedOwner.pane.inputBox, { preserveLeft: false });
      }
    }
    if (missingData) {
      window.__ag_last_watched_sig = '';
      checkRouteAndMountMetrics();
    } else {
      ensureTurnMetricsObserver();
      renderTurnMetrics();
      applyPendingWaitVisuals();
    }
    syncActivePillOpenAttr();
  };

  window.__ag_render_quota = function (quotaPayload) {
    if (!quotaPayload || typeof quotaPayload !== 'object') return;
    window.__ag_quota_payload = quotaPayload;
    if (!MODULES.metrics || MODULES.quota === false) return;

    const ownerKey = window.__ag_tt_owner_pane || 'main';
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt && tt.getAttribute('data-visible') === '1') {
      const res = hydrateTooltipForPane(ownerKey);
      if (res && res.tt) {
        const pill = document.getElementById(ownerKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill');
        if (pill) {
          positionMetricsTooltip(pill, res.tt, res.pane ? res.pane.inputBox : null, { preserveLeft: true });
        }
      }
    }
  };

  window.__ag_render_metrics = function (payload) {
    window.__ag_last_daemon_hb = Date.now();
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      window.__ag_last_hb_mono = performance.now();
    }
    if (!payload || typeof payload !== 'object') return;
    const payloadCid = String(payload.cid || payload.cascadeId || '').trim();
    const watched = getWatchedCascadeIds();
    if (!payloadCid || !watched.includes(payloadCid)) return;

    if (payload.hasData && payload.stats && typeof hydrateTelemetryHtmlInPlace === 'function') {
      hydrateTelemetryHtmlInPlace(payload, window.__ag_hud_runtime_cfg);
    }

    storeMetricsPayload(payloadCid, payload);
    const mainCid = extractCascadeId();
    if (payloadCid === mainCid) {
      window.__ag_last_metrics = payload;
    }
    if (!MODULES.metrics) return;

    const panes = discoverConversationPanes();
    pruneStalePills(panes);
    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      if (pane.cid !== payloadCid) continue;
      const pill = ensureMetricsPillForPane(pane, false, false);
      if (pill && payload.inlineHtml) {
        const textEl = pill.querySelector('.ag-live-metrics-text');
        if (textEl && textEl.getAttribute('data-ag-raw-html') !== payload.inlineHtml) {
          applyInlineMetricsHtml(textEl, payload.inlineHtml, pane.cid, true);
        }
      }
      if (payload.tooltipHtml && (window.__ag_tt_owner_pane || 'main') === pane.key) {
        const tt = ensureMetricsTooltipEl();
        if (tt && tt.getAttribute('data-ag-raw-tt') !== payload.tooltipHtml) {
          applyTooltipHtml(tt, payload.tooltipHtml, pane.cid);
          if (pill && tt.getAttribute('data-visible') === '1') {
            positionMetricsTooltip(pill, tt, pane.inputBox, { preserveLeft: true });
          }
        }
      }
    }

    ensureTurnMetricsObserver();
    renderTurnMetrics();
    applyPendingWaitVisuals();
    restorePreservedTooltipIfNeeded();
  };

  function restorePreservedTooltipIfNeeded() {
    if (!_preservedTtState || !MODULES.metrics) return;
    const snapState = _preservedTtState;
    const ownerKey = snapState.ownerPane || 'main';
    const res = hydrateTooltipForPane(ownerKey);
    if (!res || !res.tt || !res.tt.innerHTML.trim()) return;
    _preservedTtState = null;
    const tt = res.tt;
    tt.setAttribute('data-ag-no-expand-anim', '1');
    if (snapState.expanded) tt.setAttribute('data-expanded', '1');
    if (snapState.prefs) tt.setAttribute('data-prefs', '1');
    if (snapState.placement) tt.setAttribute('data-placement', snapState.placement);
    if (snapState.left) tt.style.left = snapState.left;
    if (snapState.top) tt.style.top = snapState.top;
    if (snapState.bottom) tt.style.bottom = snapState.bottom;
    if (snapState.lastBoxSig) tt.__agLastBoxSig = snapState.lastBoxSig;
    const pill = document.getElementById(ownerKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill');
    if (pill) {
      positionMetricsTooltip(pill, tt, res.pane ? res.pane.inputBox : null, {
        preserveLeft: Boolean(snapState.left)
      });
    }
    tt.setAttribute('data-visible', '1');
    setTooltipPinned(snapState.pinned);
    syncActivePillOpenAttr();
    void tt.offsetHeight;
    tt.removeAttribute('data-ag-no-expand-anim');
  }

  function checkRouteAndMountMetrics() {
    if (!MODULES.metrics) return;
    const mainCid = extractCascadeId();
    const panes = discoverConversationPanes();
    pruneStalePills(panes);

    const watchedIds = getWatchedCascadeIds();
    const watchedSig = watchedIds.join(',');
    window.__ag_watched_cascade_id = mainCid || '';
    if (window.__ag_last_watched_sig !== watchedSig) {
      window.__ag_last_watched_sig = watchedSig;
      if (typeof window.__agRequestMetrics === 'function') {
        try { window.__agRequestMetrics(watchedSig); } catch (e) {}
      }
    }

    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      const ps = getOrCreatePaneState(pane.key);
      if (ps.cid !== pane.cid) {
        ps.cid = pane.cid;
        ps.unconnStartMs = 0;
        ps.waitStartMs = 0;
        ps.pendingKind = 'idle';
        ps.lastSteps = 0;
        ps.lastGens = 0;
        ps.lastStreamLen = 0;
        if (pane.key === 'main') {
          window.__ag_last_metrics = pane.cid && metricsByCid[pane.cid] ? metricsByCid[pane.cid] : null;
        }
        if ((window.__ag_tt_owner_pane || 'main') === pane.key) {
          setTooltipPinned(false);
          window.__ag_tt_hover_opened_at = 0;
          const tt = document.getElementById('ag-live-metrics-tooltip');
          if (tt) {
            clearLiveOverlayTimers(tt);
            tt.__agLiveOverlay = null;
            tt.removeAttribute('data-visible');
            tt.removeAttribute('data-expanded');
            tt.removeAttribute('data-ag-raw-tt');
            tt.innerHTML = '';
          }
          syncActivePillOpenAttr();
        }
        hideTurnMetricsTooltip(true);
        try {
          const scopeRoot = pane.container && pane.container.querySelectorAll ? pane.container : document;
          scopeRoot.querySelectorAll('.ag-turn-metrics').forEach((el) => el.remove());
        } catch (e) {}
        const pill = document.getElementById(pane.pillId);
        const textEl = pill && pill.querySelector('.ag-live-metrics-text');
        if (textEl) {
          const cachedM = pane.cid ? metricsByCid[pane.cid] : null;
          if (cachedM && cachedM.hasData && cachedM.inlineHtml) {
            applyInlineMetricsHtml(textEl, cachedM.inlineHtml, pane.cid, false);
          } else {
            textEl.removeAttribute('data-ag-raw-html');
            textEl.__agInlineCid = '';
            textEl.__agPrevInlineSlots = null;
            textEl.innerHTML = '';
            if (pill) pill.style.display = 'none';
          }
        }
      }
      ensureMetricsPillForPane(pane, false, false);
    }

    ensureTurnMetricsObserver();
    renderTurnMetrics();
    applyPendingWaitVisuals();
    restorePreservedTooltipIfNeeded();
  }

  window.__ag_on_route_change = checkRouteAndMountMetrics;

  if (!window.__ag_history_hooked) {
    window.__ag_history_hooked = true;
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function () {
      const res = origPush.apply(this, arguments);
      setTimeout(() => window.__ag_on_route_change && window.__ag_on_route_change(), 40);
      return res;
    };
    history.replaceState = function () {
      const res = origReplace.apply(this, arguments);
      setTimeout(() => window.__ag_on_route_change && window.__ag_on_route_change(), 40);
      return res;
    };
  }

  const _onPopState = () => setTimeout(() => checkRouteAndMountMetrics(), 40);
  const _onVisibility = () => {
    if (!document.hidden) {
      window.__ag_visible_since = Date.now();
      applyPendingWaitVisuals();
    }
  };
  const _onNetworkChange = () => applyPendingWaitVisuals();
  const _closeMetricsTooltip = () => {
    setTooltipPinned(false);
    window.__ag_tt_hover_opened_at = 0;
    hideTurnMetricsTooltip(true);
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt) {
      closeMetricsTooltipGracefully(tt, false);
    }
  };
  const _onEscapeKey = (e) => {
    if (e && e.key === 'Escape') {
      _closeMetricsTooltip();
    }
  };
  const _onDocClick = (e) => {
    const t = e && e.target;
    if (!t || !t.closest) return;
    if (
      t.closest('.ag-live-metrics-pill') ||
      t.closest('#ag-live-metrics-pill') ||
      t.closest('#ag-live-metrics-tooltip') ||
      t.closest('#ag-turn-metrics-tooltip')
    ) {
      return;
    }
    _closeMetricsTooltip();
  };
  const _onTurnMouseOver = (e) => {
    if (!MODULES.metrics) return;
    const t = e && e.target;
    if (!t || !t.closest) return;
    const badge = t.closest('.ag-turn-metrics');
    if (!badge) return;
    scheduleShowTurnMetricsTooltip(badge);
  };
  const _onTurnMouseOut = (e) => {
    const t = e && e.target;
    if (!t || !t.closest) return;
    const badge = t.closest('.ag-turn-metrics');
    if (!badge) return;
    const rel = e.relatedTarget;
    if (rel && rel.closest && (rel.closest('.ag-turn-metrics') === badge || rel.closest('#ag-turn-metrics-tooltip'))) {
      return;
    }
    hideTurnMetricsTooltip(false);
  };
  const _onWindowResize = () => {
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt || tt.getAttribute('data-visible') !== '1') return;
    const ownerKey = window.__ag_tt_owner_pane || 'main';
    const ownerPane = getPaneByKey(ownerKey);
    const pill = document.getElementById(ownerKey === 'side' ? 'ag-side-metrics-pill' : 'ag-live-metrics-pill');
    if (pill) {
      positionMetricsTooltip(pill, tt, ownerPane ? ownerPane.inputBox : null, { preserveLeft: false });
    }
  };
  const _onTurnScroll = () => {
    if (activeTurnBadgeEl || window.__ag_turn_tt_show_timer) {
      hideTurnMetricsTooltip(true);
    }
  };

  window.__ag_tt_pinned = false;
  window.__ag_tt_hover_opened_at = 0;
  window.__ag_tt_owner_pane = 'main';
  window.__ag_last_watched_sig = '';

  window.addEventListener('popstate', _onPopState);
  window.addEventListener('resize', _onWindowResize);
  document.addEventListener('visibilitychange', _onVisibility);
  window.addEventListener('online', _onNetworkChange);
  window.addEventListener('offline', _onNetworkChange);
  window.addEventListener('keydown', _onEscapeKey, true);
  document.addEventListener('click', _onDocClick, true);
  document.addEventListener('mouseover', _onTurnMouseOver, true);
  document.addEventListener('mouseout', _onTurnMouseOut, true);
  window.addEventListener('scroll', _onTurnScroll, true);

  if (MODULES.metrics) {
    startMetricsRuntimeLoops();
  } else {
    try {
      stopMetricsRuntimeLoops();
      hideTurnMetricsTooltip(true);
      document.querySelectorAll('.ag-turn-metrics, .ag-live-metrics-pill').forEach((el) => el.remove());
    } catch (e) {}
  }

  window.__ag_cleanup_fns.push(() => {
    window.removeEventListener('popstate', _onPopState);
    window.removeEventListener('resize', _onWindowResize);
    document.removeEventListener('visibilitychange', _onVisibility);
    window.removeEventListener('online', _onNetworkChange);
    window.removeEventListener('offline', _onNetworkChange);
    window.removeEventListener('keydown', _onEscapeKey, true);
    document.removeEventListener('click', _onDocClick, true);
    document.removeEventListener('mouseover', _onTurnMouseOver, true);
    document.removeEventListener('mouseout', _onTurnMouseOut, true);
    window.removeEventListener('scroll', _onTurnScroll, true);
    clearTurnTooltipTimers();
    cancelMetricsDisableRemoveTimer();
    const activeTt = document.getElementById('ag-live-metrics-tooltip');
    if (activeTt) {
      clearLiveOverlayTimers(activeTt);
      clearTooltipScrollCueTimer(activeTt);
      activeTt.__agLiveOverlay = null;
    }
    activeTurnBadgeEl = null;
    window.__ag_tt_pinned = false;
    window.__ag_tt_hover_opened_at = 0;
    for (const k of Object.keys(paneStates)) {
      clearPaneHostMarkers(paneStates[k]);
    }
    stopMetricsRuntimeLoops();
  });
