/* ============================================================================
 * devtools/ui/stage-hud-i18n.js — HUD Panel Multi-Language Localization Workbench
 * Manages `core/locales/hud/{zh-CN,zh-HK,ja,en}.json` across all 4 HUD panels:
 * Composer Pill & L1/L2 Popover, Per-Turn Badge, Plugin Detail Card, and Aux Pane.
 * ============================================================================ */
(function () {
  var PAGE_SIZE = 50;
  var LANG_META = [
    { id: 'zh-CN', short: '简中', label: '简体中文', file: 'core/locales/hud/zh-CN.json' },
    { id: 'zh-HK', short: '繁港', label: '繁體（香港）', file: 'core/locales/hud/zh-HK.json' },
    { id: 'ja', short: '日本語', label: '日本語', file: 'core/locales/hud/ja.json' },
    { id: 'en', short: 'EN', label: 'English', file: 'core/locales/hud/en.json' }
  ];

  var MODULE_JUMP_TAB = {
    '状态机与胶囊': 'composer',
    '两级用量浮窗': 'composer',
    '两级用量浮窗 · 10 维构成': 'composer',
    '模型额度监控': 'composer',
    '单轮回复统计': 'turn',
    '插件详情设置卡': 'plugin-card',
    '右侧辅助边栏': 'aux',
    '通用语言选项': 'plugin-card'
  };

  function normalizeViewMode(raw) {
    if (raw === 'zh-CN' || raw === 'zh-HK' || raw === 'ja' || raw === 'en') return raw;
    return 'compare';
  }

  var state = {
    loaded: false,
    loading: false,
    viewMode: normalizeViewMode(localStorage.getItem('ag-studio-hud-i18n-view') || 'compare'),
    autoSync: localStorage.getItem('ag-studio-autosync') !== '0',
    filterModule: '',
    filterKind: 'all', // all | placeholders | mismatch
    search: '',
    page: 1,
    entries: [],
    modules: [],
    stats: { totalKeys: 0, byLang: {} },
    pluginDirExists: false,
    pluginSynced: false
  };

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function extractPlaceholders(str) {
    var m = String(str || '').match(/\{\d+\}/g);
    if (!m) return [];
    var uniq = [];
    for (var i = 0; i < m.length; i++) {
      if (uniq.indexOf(m[i]) < 0) uniq.push(m[i]);
    }
    return uniq.sort();
  }

  async function fetchList(silent) {
    state.loading = true;
    try {
      var res = await fetch('/api/hud-i18n/list');
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '加载面板词典失败');
      state.entries = data.entries || [];
      state.modules = data.modules || [];
      state.stats = data.stats || { totalKeys: 0, byLang: {} };
      state.pluginDirExists = Boolean(data.pluginDirExists);
      state.pluginSynced = Boolean(data.pluginSynced);
      state.loaded = true;
      var navBadge = document.getElementById('nav-hud-i18n-count');
      if (navBadge) navBadge.textContent = String(state.stats.totalKeys || state.entries.length);
      render();
    } catch (err) {
      if (!silent && window.StudioApp) {
        window.StudioApp.showToast(err.message || '加载面板词典失败', 'err', 3200);
      }
    } finally {
      state.loading = false;
    }
  }

  async function saveEntryLang(key, lang, value) {
    try {
      var res = await fetch('/api/hud-i18n/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ops: [{ key: key, lang: lang, value: value }],
          autoSync: state.autoSync
        })
      });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '保存失败');
      await fetchList(true);
      // Reload preview frames so stage previews immediately pick up the updated HUD string
      if (window.StageComposer) window.StageComposer.reloadFrame();
      if (window.StageTurn) window.StageTurn.reloadFrame();
      if (window.StageAuxPane) window.StageAuxPane.reloadFrame();
      if (window.StagePluginCard) window.StagePluginCard.reloadFrame();
      if (window.StudioApp) {
        var extra = state.autoSync && data.sync && data.sync.ok ? '（已自动同步到插件）' : '';
        window.StudioApp.showToast('已更新 ' + lang + ' 面板词条 ' + key + extra, 'ok', 2200);
      }
      return true;
    } catch (err) {
      if (window.StudioApp) window.StudioApp.showToast(err.message || '保存失败', 'err', 3200);
      return false;
    }
  }

  function hasAnyMismatch(entry) {
    if (!entry || !entry.mismatches) return false;
    return Boolean(
      entry.mismatches['zh-CN'] ||
      entry.mismatches['zh-HK'] ||
      entry.mismatches.ja ||
      entry.mismatches.en
    );
  }

  function getFilteredItems() {
    var q = state.search.trim().toLowerCase();
    var mod = state.filterModule;
    return state.entries.filter(function (e) {
      if (mod && e.module !== mod) return false;
      if (state.filterKind === 'placeholders' && (!e.placeholders || e.placeholders.length === 0)) return false;
      if (state.filterKind === 'mismatch' && !hasAnyMismatch(e)) return false;
      if (!q) return true;
      if (e.key.toLowerCase().indexOf(q) >= 0) return true;
      if (String(e.module || '').toLowerCase().indexOf(q) >= 0) return true;
      if (String(e.context || '').toLowerCase().indexOf(q) >= 0) return true;
      var vals = e.values || {};
      return (
        String(vals['zh-CN'] || '').toLowerCase().indexOf(q) >= 0 ||
        String(vals['zh-HK'] || '').toLowerCase().indexOf(q) >= 0 ||
        String(vals.ja || '').toLowerCase().indexOf(q) >= 0 ||
        String(vals.en || '').toLowerCase().indexOf(q) >= 0
      );
    });
  }

  function ensureShellMounted() {
    var root = document.getElementById('hud-i18n-root');
    if (!root || root.getAttribute('data-mounted') === '1') return;
    root.setAttribute('data-mounted', '1');

    root.innerHTML =
      '<div class="i18n-toolbar">' +
        '<div class="i18n-toolbar-row">' +
          '<div class="seg" id="hud-i18n-view-seg" role="group" aria-label="编辑视图切换">' +
            '<button type="button" class="seg-btn" data-hud-view="compare">四语对照</button>' +
            '<button type="button" class="seg-btn" data-hud-view="zh-CN">简体中文</button>' +
            '<button type="button" class="seg-btn" data-hud-view="zh-HK">繁體（香港）</button>' +
            '<button type="button" class="seg-btn" data-hud-view="ja">日本語</button>' +
            '<button type="button" class="seg-btn" data-hud-view="en">English</button>' +
          '</div>' +
          '<div class="i18n-search-wrap">' +
            '<input type="text" class="i18n-search" id="hud-i18n-search" autocomplete="off" placeholder="搜索键名、所属面板或任意语言文案，按回车执行…" />' +
            '<button type="button" class="i18n-search-clear" id="btn-hud-i18n-clear" title="清空搜索条件" aria-label="清空搜索条件" hidden>×</button>' +
            '<button type="button" class="i18n-search-btn" id="btn-hud-i18n-go" title="执行搜索 (Enter)" aria-label="执行搜索">' +
              '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.6"></circle><path d="M10.5 10.5L14 14"></path></svg>' +
            '</button>' +
          '</div>' +
          '<select class="i18n-select" id="hud-i18n-mod-select"><option value="">全部面板模块</option></select>' +
          '<div class="i18n-toolbar-actions">' +
            '<label class="inline-toggle" title="修改面板词典后自动同步到本机运行中的插件目录">' +
              '<button type="button" class="switch" role="switch" id="sw-hud-i18n-autosync" aria-checked="true"><span class="switch-thumb"></span></button>' +
              '<span>保存自动同步插件</span>' +
            '</label>' +
          '</div>' +
        '</div>' +
        '<div class="i18n-toolbar-row">' +
          '<div class="seg" id="hud-i18n-kind-seg" role="group" aria-label="词条类型筛选"></div>' +
          '<div class="i18n-toolbar-actions">' +
            '<span class="stage-meta" id="hud-i18n-sync-meta">直接读写 core/locales/hud/*.json</span>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="i18n-table-wrap" id="hud-i18n-table-wrap">' +
        '<table class="i18n-table hud-i18n-table" id="hud-i18n-table">' +
          '<thead id="hud-i18n-thead"></thead>' +
          '<tbody id="hud-i18n-tbody"></tbody>' +
        '</table>' +
      '</div>' +

      '<div class="i18n-footer">' +
        '<span id="hud-i18n-footer-info">正在加载面板词典…</span>' +
        '<div class="pager">' +
          '<button type="button" class="btn-ghost" id="btn-hud-i18n-prev">上一页</button>' +
          '<span id="hud-i18n-page-label">1 / 1</span>' +
          '<button type="button" class="btn-ghost" id="btn-hud-i18n-next">下一页</button>' +
        '</div>' +
      '</div>';

    root.querySelectorAll('[data-hud-view]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var v = normalizeViewMode(btn.getAttribute('data-hud-view'));
        state.viewMode = v;
        localStorage.setItem('ag-studio-hud-i18n-view', v);
        if (v !== 'compare' && window.StudioApp && window.StudioApp.setLanguage) {
          window.StudioApp.setLanguage(v);
        }
        render();
      });
    });

    var searchEl = document.getElementById('hud-i18n-search');
    var searchGo = document.getElementById('btn-hud-i18n-go');
    var searchClear = document.getElementById('btn-hud-i18n-clear');

    function syncSearchUi() {
      var raw = searchEl.value;
      if (raw.trim() !== state.search.trim()) searchGo.setAttribute('data-pending', '1');
      else searchGo.removeAttribute('data-pending');
      searchClear.hidden = !raw && !state.search;
    }

    function commitSearch() {
      state.search = searchEl.value;
      state.page = 1;
      syncSearchUi();
      renderTableOnly();
      document.getElementById('hud-i18n-table-wrap').scrollTop = 0;
    }

    searchEl.addEventListener('input', syncSearchUi);
    searchEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        commitSearch();
      }
    });
    searchGo.addEventListener('click', commitSearch);
    searchClear.addEventListener('click', function () {
      searchEl.value = '';
      commitSearch();
      searchEl.focus();
    });

    var modSel = document.getElementById('hud-i18n-mod-select');
    modSel.addEventListener('change', function () {
      state.filterModule = modSel.value;
      state.page = 1;
      renderTableOnly();
      document.getElementById('hud-i18n-table-wrap').scrollTop = 0;
    });

    var swAuto = document.getElementById('sw-hud-i18n-autosync');
    swAuto.setAttribute('aria-checked', state.autoSync ? 'true' : 'false');
    swAuto.addEventListener('click', function () {
      state.autoSync = !state.autoSync;
      localStorage.setItem('ag-studio-autosync', state.autoSync ? '1' : '0');
      swAuto.setAttribute('aria-checked', state.autoSync ? 'true' : 'false');
    });

    document.getElementById('btn-hud-i18n-prev').addEventListener('click', function () {
      if (state.page > 1) {
        state.page--;
        renderTableOnly();
        document.getElementById('hud-i18n-table-wrap').scrollTop = 0;
      }
    });
    document.getElementById('btn-hud-i18n-next').addEventListener('click', function () {
      state.page++;
      renderTableOnly();
      document.getElementById('hud-i18n-table-wrap').scrollTop = 0;
    });
  }

  function render() {
    ensureShellMounted();

    document.querySelectorAll('[data-hud-view]').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-hud-view') === state.viewMode);
    });

    var phCount = state.entries.filter(function (e) { return e.placeholders && e.placeholders.length > 0; }).length;
    var mismatchCount = state.entries.filter(hasAnyMismatch).length;
    var kindSeg = document.getElementById('hud-i18n-kind-seg');
    var kindTabs = [
      { id: 'all', label: '全部词条 (' + state.entries.length + ')' },
      { id: 'placeholders', label: '含动态占位符 (' + phCount + ')' },
      { id: 'mismatch', label: '占位符不一致 (' + mismatchCount + ')' }
    ];
    kindSeg.innerHTML = kindTabs.map(function (t) {
      return '<button type="button" class="seg-btn' + (state.filterKind === t.id ? ' is-active' : '') + '" data-hud-kind="' + t.id + '">' + t.label + '</button>';
    }).join('');
    kindSeg.querySelectorAll('[data-hud-kind]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.filterKind = btn.getAttribute('data-hud-kind');
        state.page = 1;
        render();
      });
    });

    var modCounts = {};
    state.entries.forEach(function (e) {
      modCounts[e.module] = (modCounts[e.module] || 0) + 1;
    });
    var modSel = document.getElementById('hud-i18n-mod-select');
    modSel.innerHTML =
      '<option value="">全部面板模块 (' + state.modules.length + ')</option>' +
      state.modules.map(function (m) {
        return '<option value="' + escHtml(m) + '"' + (state.filterModule === m ? ' selected' : '') + '>' + escHtml(m) + ' (' + (modCounts[m] || 0) + ')</option>';
      }).join('');

    var syncMeta = document.getElementById('hud-i18n-sync-meta');
    if (syncMeta) {
      syncMeta.textContent = state.pluginDirExists
        ? (state.pluginSynced
            ? '四语面板词典与运行插件已同步 · core/locales/hud/*.json'
            : '面板词典有未同步改动 · 可点右上角「同步到插件」')
        : '直接读写 core/locales/hud/{zh-CN,zh-HK,ja,en}.json';
    }

    renderTableOnly();
  }

  function renderTableOnly() {
    var thead = document.getElementById('hud-i18n-thead');
    var tbody = document.getElementById('hud-i18n-tbody');
    if (!thead || !tbody) return;

    var isCompare = state.viewMode === 'compare';
    if (isCompare) {
      thead.innerHTML =
        '<tr>' +
          '<th style="width:24%;">词条键名与所属面板</th>' +
          '<th style="width:76%;">四语对照编辑（失焦或按 Ctrl+Enter 自动保存）</th>' +
        '</tr>';
    } else {
      var activeMeta = LANG_META.find(function (l) { return l.id === state.viewMode; }) || LANG_META[0];
      thead.innerHTML =
        '<tr>' +
          '<th style="width:26%;">词条键名与参考基准</th>' +
          '<th style="width:24%;">所属面板与说明</th>' +
          '<th style="width:50%;">当前语言译文（' + escHtml(activeMeta.label + ' · ' + activeMeta.file) + '）</th>' +
        '</tr>';
    }

    var items = getFilteredItems();
    var total = items.length;
    var totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;
    var start = (state.page - 1) * PAGE_SIZE;
    var slice = items.slice(start, start + PAGE_SIZE);

    document.getElementById('hud-i18n-page-label').textContent = state.page + ' / ' + totalPages;
    document.getElementById('btn-hud-i18n-prev').disabled = state.page <= 1;
    document.getElementById('btn-hud-i18n-next').disabled = state.page >= totalPages;
    document.getElementById('hud-i18n-footer-info').textContent =
      '当前筛选共 ' + total + ' 条（显示第 ' + (total === 0 ? 0 : start + 1) + '–' + (start + slice.length) + ' 条）';

    if (slice.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="' + (isCompare ? 2 : 3) + '" style="padding:36px 18px;text-align:center;color:var(--fg-3);">没有符合当前筛选条件的面板词条。</td></tr>';
      return;
    }

    if (isCompare) {
      tbody.innerHTML = slice.map(function (item, idx) {
        var phTags = (item.placeholders || []).map(function (p) {
          return '<span class="tag" data-tone="accent">占位符 ' + escHtml(p) + '</span>';
        }).join('');
        var jumpTab = MODULE_JUMP_TAB[item.module] || 'composer';
        var cellsHtml = LANG_META.map(function (lm) {
          var val = (item.values && item.values[lm.id]) || '';
          var hasErr = Boolean(item.mismatches && item.mismatches[lm.id]);
          var rows = val.length > 36 ? 2 : 1;
          return (
            '<div class="hud-lang-cell">' +
              '<div class="hud-lang-cell-top">' +
                '<span class="hud-lang-badge">' + escHtml(lm.short) + '</span>' +
                '<span class="hud-lang-hint" data-hud-hint="' + idx + ':' + lm.id + '">' +
                  (hasErr ? '<span style="color:var(--err)">缺少占位符 ' + escHtml((item.placeholders || []).join(' ')) + '</span>' : '') +
                '</span>' +
              '</div>' +
              '<textarea class="zh-editor' + (hasErr ? ' is-ph-warn' : '') + '" rows="' + rows + '" data-hud-idx="' + idx + '" data-hud-lang="' + lm.id + '">' + escHtml(val) + '</textarea>' +
            '</div>'
          );
        }).join('');

        return (
          '<tr>' +
            '<td>' +
              '<div class="orig-text">' + escHtml(item.key) + '</div>' +
              '<div class="ctx-loc" style="margin-top:5px;">' +
                '<span>' + escHtml(item.module) + '</span>' +
                '<button type="button" class="mini-link" data-jump-tab="' + jumpTab + '">预览画框 →</button>' +
              '</div>' +
              '<div class="ctx-desc">' + escHtml(item.context) + '</div>' +
              (phTags ? '<div class="orig-meta-row">' + phTags + '</div>' : '') +
            '</td>' +
            '<td>' +
              '<div class="hud-compare-grid">' + cellsHtml + '</div>' +
            '</td>' +
          '</tr>'
        );
      }).join('');
    } else {
      var targetLang = state.viewMode;
      tbody.innerHTML = slice.map(function (item, idx) {
        var val = (item.values && item.values[targetLang]) || '';
        var refText = targetLang === 'zh-CN'
          ? ((item.values && item.values.en) || '')
          : ((item.values && item.values['zh-CN']) || '');
        var refLabel = targetLang === 'zh-CN' ? '英文基准：' : '简中基准：';
        var hasErr = Boolean(item.mismatches && item.mismatches[targetLang]);
        var rows = val.length > 48 ? 2 : 1;
        var phTags = (item.placeholders || []).map(function (p) {
          return '<span class="tag" data-tone="accent">占位符 ' + escHtml(p) + '</span>';
        }).join('');
        var jumpTab = MODULE_JUMP_TAB[item.module] || 'composer';

        return (
          '<tr>' +
            '<td>' +
              '<div class="orig-text">' + escHtml(item.key) + '</div>' +
              (refText ? '<div class="orig-zh-ref">' + refLabel + escHtml(refText) + '</div>' : '') +
              (phTags ? '<div class="orig-meta-row">' + phTags + '</div>' : '') +
            '</td>' +
            '<td>' +
              '<div class="ctx-loc">' +
                '<span>' + escHtml(item.module) + '</span>' +
                '<button type="button" class="mini-link" data-jump-tab="' + jumpTab + '">预览画框 →</button>' +
              '</div>' +
              '<div class="ctx-desc">' + escHtml(item.context) + '</div>' +
            '</td>' +
            '<td>' +
              '<textarea class="zh-editor' + (hasErr ? ' is-ph-warn' : '') + '" rows="' + rows + '" data-hud-idx="' + idx + '" data-hud-lang="' + targetLang + '">' + escHtml(val) + '</textarea>' +
              '<div class="zh-sub">' +
                '<span data-hud-hint="' + idx + ':' + targetLang + '">' +
                  (hasErr ? '<span style="color:var(--err)">占位符不匹配，需保留 ' + escHtml((item.placeholders || []).join(' ')) + '</span>' : '') +
                '</span>' +
              '</div>' +
            '</td>' +
          '</tr>'
        );
      }).join('');
    }

    tbody.querySelectorAll('[data-jump-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tab = btn.getAttribute('data-jump-tab');
        if (window.StudioApp && window.StudioApp.setTab) {
          if (state.viewMode !== 'compare' && window.StudioApp.setLanguage) {
            window.StudioApp.setLanguage(state.viewMode);
          }
          window.StudioApp.setTab(tab);
        }
      });
    });

    tbody.querySelectorAll('textarea[data-hud-idx][data-hud-lang]').forEach(function (ta) {
      var idx = Number(ta.getAttribute('data-hud-idx'));
      var lang = ta.getAttribute('data-hud-lang');
      var item = slice[idx];
      if (!item || !lang) return;
      var hintEl = tbody.querySelector('[data-hud-hint="' + idx + ':' + lang + '"]');

      function checkPhWarning(valStr) {
        var expected = item.placeholders || [];
        if (!expected.length) {
          ta.classList.remove('is-ph-warn');
          return true;
        }
        var actual = extractPlaceholders(valStr);
        var ok = expected.join(',') === actual.join(',');
        ta.classList.toggle('is-ph-warn', !ok);
        if (hintEl) {
          hintEl.innerHTML = ok
            ? '<span style="color:var(--fg-3)">Ctrl+Enter 保存</span>'
            : '<span style="color:var(--err)">请保留占位符 ' + escHtml(expected.join(' ')) + '</span>';
        }
        return ok;
      }

      var commit = async function () {
        var nextVal = ta.value.trim();
        var prevVal = String((item.values && item.values[lang]) || '').trim();
        if (!nextVal || nextVal === prevVal) {
          if (hintEl && !(item.mismatches && item.mismatches[lang])) hintEl.textContent = '';
          return;
        }
        checkPhWarning(nextVal);
        await saveEntryLang(item.key, lang, nextVal);
      };

      ta.addEventListener('input', function () {
        var changed = ta.value.trim() !== String((item.values && item.values[lang]) || '').trim();
        if (checkPhWarning(ta.value) && hintEl) {
          hintEl.innerHTML = changed ? '<span style="color:var(--accent)">未保存 · 失焦或 Ctrl+Enter 写入</span>' : '';
        }
      });
      ta.addEventListener('blur', commit);
      ta.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      });
    });
  }

  window.StageHudI18n = {
    init: function () {
      ensureShellMounted();
      fetchList(true);
    },
    ensureLoaded: function () {
      if (!state.loaded && !state.loading) fetchList(true);
    },
    refresh: function (silent) {
      fetchList(Boolean(silent));
    },
    markSynced: function () {
      state.pluginSynced = true;
      var syncMeta = document.getElementById('hud-i18n-sync-meta');
      if (syncMeta) syncMeta.textContent = '四语面板词典与运行插件已同步 · core/locales/hud/*.json';
    }
  };
})();
