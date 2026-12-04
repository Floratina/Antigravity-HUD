/* ============================================================================
 * devtools/ui/stage-i18n.js — Full Chinese Localization Workbench
 * Reads & writes `core/i18n.json` directly (not user/i18n.override.json),
 * shows Chinese UI location & context notes, supports Skip ("不翻译"),
 * live CDP window scanning, and live single-phrase translation testing.
 * ============================================================================ */
(function () {
  var PAGE_SIZE = 60;

  function normalizeAppLang(raw) {
    if (raw === 'zh-HK' || raw === 'ja') return raw;
    return 'zh-CN';
  }

  var state = {
    lang: normalizeAppLang(localStorage.getItem('ag-studio-app-i18n-lang') || 'zh-CN'),
    fileRel: 'core/locales/app/zh-CN.json',
    loaded: false,
    loading: false,
    scanning: false,
    entries: [],
    dynamicRules: [],
    locations: [],
    stats: { totalStatic: 0, translated: 0, skipped: 0, untranslated: 0, caseChanged: 0, dynamicRules: 0, liveVisible: 0, serverDynamic: 0 },
    baseline: { exists: false, count: 0, updatedAt: '' },
    pluginDirExists: false,
    pluginSynced: false,
    autoSync: localStorage.getItem('ag-studio-autosync') !== '0',
    filterStatus: 'all',       // all | translated | skipped | case-changed | untranslated | server-dynamic | dynamic | visible
    filterLocation: '',
    search: '',
    retainedKeys: new Set(),
    selectedKeys: new Set(),
    anchorKey: '',
    page: 1,
    testerOpen: false,
    testerMode: 'text',
    testerInput: ''
  };

  var currentSlice = [];

  var CHK_SVG_HTML =
    '<svg class="chk-icon-tick" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="2.2 6.2 4.8 8.8 9.8 3.2"></polyline></svg>' +
    '<svg class="chk-icon-dash" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="2.5" y1="6" x2="9.5" y2="6"></line></svg>';

  function clearSelection() {
    state.selectedKeys.clear();
    state.anchorKey = '';
  }

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function syncTesterDictionary() {
    if (!window.__AG_I18N_TESTER__) return;
    var dict = {};
    var skips = [];
    for (var i = 0; i < state.entries.length; i++) {
      var e = state.entries[i];
      if (e.kind !== 'static') continue;
      if (e.skipped) skips.push(e.key);
      else if (e.value) dict[e.key] = e.value;
    }
    if (typeof window.__AG_I18N_TESTER__.setLocale === 'function') {
      window.__AG_I18N_TESTER__.setLocale(state.lang, dict, skips);
    } else {
      window.__AG_I18N_TESTER__.setData(dict, skips);
    }
    updateTesterOutput();
  }

  function updateTesterOutput() {
    var outEl = document.getElementById('i18n-tester-out');
    if (!outEl) return;
    var input = state.testerInput;
    if (!input.trim()) {
      outEl.innerHTML = '<span style="color:var(--fg-3)">输入任意界面英文（例如 <code>Worked for 12s</code>、<code>Plan</code>、<code>Select model, current: Gemini</code>）测试真实引擎输出</span>';
      return;
    }
    if (!window.__AG_I18N_TESTER__) {
      outEl.textContent = '翻译试跑引擎加载中…';
      return;
    }
    var res = window.__AG_I18N_TESTER__.test(input, state.testerMode);
    var tone = res.kind === 'skip' ? 'warn' : res.matched ? 'ok' : 'err';
    outEl.innerHTML =
      '<span class="tag" data-tone="' + tone + '">' + escHtml(res.note) + '</span>' +
      '<span>结果：<strong>' + escHtml(res.output) + '</strong></span>';
  }

  async function fetchList(silent) {
    state.loading = true;
    try {
      var res = await fetch('/api/i18n/list?lang=' + encodeURIComponent(state.lang));
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '加载词典失败');
      state.fileRel = data.fileRel || ('core/locales/app/' + state.lang + '.json');
      state.entries = data.entries || [];
      state.dynamicRules = data.dynamicRules || [];
      state.locations = data.locations || [];
      state.stats = data.stats || state.stats;
      state.baseline = data.baseline || { exists: false, count: 0, updatedAt: '' };
      state.pluginDirExists = Boolean(data.pluginDirExists);
      state.pluginSynced = Boolean(data.pluginSynced);
      state.loaded = true;
      var navBadge = document.getElementById('nav-i18n-count');
      if (navBadge) navBadge.textContent = String(state.stats.totalStatic + state.stats.untranslated + (state.stats.caseChanged || 0));
      syncTesterDictionary();
      render();
      if (!silent && window.StudioApp) {
        // quiet on initial load
      }
    } catch (err) {
      if (window.StudioApp) window.StudioApp.showToast(err.message || '加载失败', 'err', 3200);
    } finally {
      state.loading = false;
    }
  }

  async function saveOps(ops, successMsg) {
    try {
      var res = await fetch('/api/i18n/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang: state.lang, ops: ops, autoSync: state.autoSync })
      });
      var data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '保存失败');
      await fetchList(true);
      if (window.StudioApp && successMsg) {
        var extra = state.autoSync && data.sync && data.sync.ok ? '（已自动同步到插件）' : '';
        window.StudioApp.showToast(successMsg + extra, 'ok', 2200);
      }
      return true;
    } catch (err) {
      if (window.StudioApp) window.StudioApp.showToast(err.message || '保存失败', 'err', 3200);
      return false;
    }
  }

  function getFilteredItems() {
    var q = state.search.trim().toLowerCase();
    var loc = state.filterLocation;

    if (state.filterStatus === 'dynamic') {
      return state.dynamicRules.filter(function (r) {
        if (loc && r.location !== loc) return false;
        if (!q) return true;
        return (
          (r.pattern || '').toLowerCase().indexOf(q) >= 0 ||
          (r.exampleEn || '').toLowerCase().indexOf(q) >= 0 ||
          (r.exampleZh || '').toLowerCase().indexOf(q) >= 0 ||
          (r.location || '').toLowerCase().indexOf(q) >= 0 ||
          (r.context || '').toLowerCase().indexOf(q) >= 0
        );
      });
    }

    return state.entries.filter(function (e) {
      if (state.retainedKeys.has(e.key)) return true;
      if (state.filterStatus === 'translated' && e.status !== 'translated') return false;
      if (state.filterStatus === 'skipped' && e.status !== 'skipped') return false;
      if (state.filterStatus === 'case-changed' && e.status !== 'case-changed') return false;
      if (state.filterStatus === 'untranslated' && e.status !== 'untranslated') return false;
      if (state.filterStatus === 'server-dynamic' && e.source !== 'server-model') return false;
      if (state.filterStatus === 'visible' && !e.liveSeen) return false;
      if (loc && e.location !== loc) return false;
      if (!q) return true;
      return (
        e.key.toLowerCase().indexOf(q) >= 0 ||
        String(e.value || '').toLowerCase().indexOf(q) >= 0 ||
        String(e.zhCnRef || '').toLowerCase().indexOf(q) >= 0 ||
        String(e.caseMatchKey || '').toLowerCase().indexOf(q) >= 0 ||
        String(e.caseMatchVal || '').toLowerCase().indexOf(q) >= 0 ||
        String(e.lastTranslation || '').toLowerCase().indexOf(q) >= 0 ||
        String(e.location || '').toLowerCase().indexOf(q) >= 0 ||
        String(e.context || '').toLowerCase().indexOf(q) >= 0
      );
    });
  }

  function ensureShellMounted() {
    var root = document.getElementById('i18n-root');
    if (!root || root.getAttribute('data-mounted') === '1') return;
    root.setAttribute('data-mounted', '1');
    root.innerHTML =
      '<div class="i18n-toolbar">' +
        '<div class="i18n-toolbar-row">' +
          '<div class="seg" id="i18n-lang-seg" role="group" aria-label="目标程序语言">' +
            '<button type="button" class="seg-btn' + (state.lang === 'zh-CN' ? ' is-active' : '') + '" data-app-lang="zh-CN">简体中文</button>' +
            '<button type="button" class="seg-btn' + (state.lang === 'zh-HK' ? ' is-active' : '') + '" data-app-lang="zh-HK">繁體（香港）</button>' +
            '<button type="button" class="seg-btn' + (state.lang === 'ja' ? ' is-active' : '') + '" data-app-lang="ja">日本語</button>' +
          '</div>' +
          '<div class="i18n-search-wrap">' +
            '<input type="text" class="i18n-search" id="i18n-search" autocomplete="off" placeholder="输入关键词，按回车或点右侧图标搜索…" />' +
            '<button type="button" class="i18n-search-clear" id="btn-i18n-search-clear" title="清空搜索条件" aria-label="清空搜索条件" hidden>×</button>' +
            '<button type="button" class="i18n-search-btn" id="btn-i18n-search-go" title="执行搜索 (Enter)" aria-label="执行搜索">' +
              '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.6"></circle><path d="M10.5 10.5L14 14"></path></svg>' +
            '</button>' +
          '</div>' +
          '<select class="i18n-select" id="i18n-loc-select"><option value="">全部界面位置</option></select>' +
          '<div class="i18n-toolbar-actions">' +
            '<label class="inline-toggle" title="修改词典后自动拷贝到本机运行中的插件目录，约 1 秒后生效">' +
              '<button type="button" class="switch" role="switch" id="sw-i18n-autosync" aria-checked="true"><span class="switch-thumb"></span></button>' +
              '<span>保存自动同步插件</span>' +
            '</label>' +
            '<button type="button" class="btn-subtle" id="btn-i18n-tester">单句翻译试跑</button>' +
            '<button type="button" class="btn-subtle" id="btn-i18n-scan" title="直接读取 60-i18n-engine.js 静默捕获的真实可见未翻译词条，并校验服务端在线模型动态说明">同步窗口漏翻池</button>' +
            '<button type="button" class="btn-subtle" id="btn-i18n-bundle" title="结合汉化引擎与版本基线对比 /main.js，仅嗅探客户端升级后新增的公开界面文案">嗅探新版增量</button>' +
            '<button type="button" class="btn-ghost" id="btn-i18n-baseline" title="将当前客户端源码词集保存为已知基线，后续升级仅提示新增差异词条">更新基线</button>' +
            '<button type="button" class="btn-primary" id="btn-i18n-add">+ 新增词条</button>' +
          '</div>' +
        '</div>' +
        '<div class="i18n-toolbar-row">' +
          '<div class="seg" id="i18n-status-seg" role="group" aria-label="状态筛选"></div>' +
          '<div class="i18n-toolbar-actions">' +
            '<button type="button" class="btn-primary" id="btn-i18n-apply-case" style="display:none;">一键全部沿用原译文</button>' +
            '<span class="stage-meta" id="i18n-sync-meta">直接读写 core/locales/app/zh-CN.json</span>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="i18n-bulk-wrap" id="i18n-bulk-wrap">' +
        '<div class="i18n-bulk-inner">' +
          '<div class="i18n-bulk-bar">' +
            '<div class="i18n-bulk-info">' +
              '<span>本页已选 <strong class="i18n-bulk-count" id="i18n-bulk-count">0</strong> 条</span>' +
              '<span class="i18n-bulk-hint">Ctrl+A 全选本页 · Ctrl 加选 · Shift 连选 · Esc 取消</span>' +
            '</div>' +
            '<div class="i18n-bulk-actions">' +
              '<button type="button" class="btn-subtle" id="btn-bulk-case" style="display:none;">批量沿用原译文</button>' +
              '<button type="button" class="btn-subtle" id="btn-bulk-clear-val" style="display:none;">批量清空译文</button>' +
              '<button type="button" class="btn-subtle" id="btn-bulk-skip">批量设为不翻译</button>' +
              '<button type="button" class="btn-subtle" id="btn-bulk-unskip" style="display:none;">批量取消跳过</button>' +
              '<button type="button" class="btn-subtle" id="btn-bulk-loc">批量改位置…</button>' +
              '<button type="button" class="btn-subtle" id="btn-bulk-copy">复制 JSON</button>' +
              '<button type="button" class="btn-danger-subtle" id="btn-bulk-delete">批量移除…</button>' +
              '<button type="button" class="btn-ghost" id="btn-bulk-clear">取消选择</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="i18n-tester" id="i18n-tester-bar">' +
        '<input type="text" class="ctrl-input" style="max-width:340px;" id="i18n-tester-input" placeholder="输入英文原文测试真实翻译引擎结果…" />' +
        '<div class="seg">' +
          '<button type="button" class="seg-btn is-active" data-tester-mode="text">文本节点</button>' +
          '<button type="button" class="seg-btn" data-tester-mode="attr">属性 (aria-label)</button>' +
        '</div>' +
        '<div class="i18n-tester-out" id="i18n-tester-out"></div>' +
      '</div>' +

      '<div class="i18n-table-wrap" id="i18n-table-wrap">' +
        '<table class="i18n-table" id="i18n-table">' +
          '<thead><tr>' +
            '<th class="col-chk th-chk">' +
              '<button type="button" role="checkbox" class="i18n-chk" id="chk-i18n-all" aria-checked="false" aria-label="全选当前页" title="全选 / 取消全选当前页 (Ctrl+A)">' +
                CHK_SVG_HTML +
              '</button>' +
            '</th>' +
            '<th class="col-orig">英文原文</th>' +
            '<th class="col-ctx">出现位置与上下文（中文描述）</th>' +
            '<th class="col-zh" id="i18n-th-target">当前译文（直接写入 ' + escHtml(state.fileRel) + '）</th>' +
            '<th class="col-act">不翻译 / 操作</th>' +
          '</tr></thead>' +
          '<tbody id="i18n-tbody"></tbody>' +
        '</table>' +
      '</div>' +

      '<div class="i18n-footer">' +
        '<span id="i18n-footer-info">正在加载词典…</span>' +
        '<div class="pager">' +
          '<button type="button" class="btn-ghost" id="btn-i18n-prev">上一页</button>' +
          '<span id="i18n-page-label">1 / 1</span>' +
          '<button type="button" class="btn-ghost" id="btn-i18n-next">下一页</button>' +
        '</div>' +
      '</div>' +

      '<!-- Modal: Add Entry / Edit Context -->' +
      '<div class="modal-backdrop" id="i18n-modal">' +
        '<div class="modal-box">' +
          '<div class="modal-title" id="i18n-modal-title">新增本地化词条</div>' +
          '<div class="field-blk">' +
            '<label class="field-lbl">英文原文（精确匹配）</label>' +
            '<input type="text" class="ctrl-input" id="m-orig" placeholder="例如：Open in Browser" />' +
          '</div>' +
          '<div class="field-blk">' +
            '<label class="field-lbl">出现位置（模块分组）</label>' +
            '<input type="text" class="ctrl-input" id="m-loc" list="m-loc-datalist" placeholder="例如：对话工作区与工具栏" />' +
            '<datalist id="m-loc-datalist"></datalist>' +
          '</div>' +
          '<div class="field-blk">' +
            '<label class="field-lbl">中文上下文说明</label>' +
            '<textarea class="zh-editor" id="m-ctx" rows="2" placeholder="说明这条英文出现在什么位置、是什么控件或语境"></textarea>' +
          '</div>' +
          '<div class="field-blk" id="m-zh-wrap">' +
            '<label class="field-lbl">中文译文（勾选下方“不翻译”时可留空）</label>' +
            '<textarea class="zh-editor" id="m-zh" rows="2" placeholder="填写中文译文"></textarea>' +
          '</div>' +
          '<div class="ctrl-row" id="m-skip-wrap">' +
            '<span class="ctrl-row-label">直接标记为不翻译（跳过）</span>' +
            '<button type="button" class="switch" role="switch" aria-checked="false" id="m-skip"><span class="switch-thumb"></span></button>' +
          '</div>' +
          '<div class="modal-actions">' +
            '<button type="button" class="btn-ghost" id="m-cancel">取消</button>' +
            '<button type="button" class="btn-primary" id="m-submit">保存</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    // Bind target language selector
    document.querySelectorAll('[data-app-lang]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var nextLang = normalizeAppLang(btn.getAttribute('data-app-lang'));
        if (nextLang === state.lang) return;
        state.lang = nextLang;
        state.fileRel = 'core/locales/app/' + nextLang + '.json';
        localStorage.setItem('ag-studio-app-i18n-lang', nextLang);
        document.querySelectorAll('[data-app-lang]').forEach(function (b) {
          b.classList.toggle('is-active', b.getAttribute('data-app-lang') === nextLang);
        });
        state.retainedKeys.clear();
        clearSelection();
        state.page = 1;
        fetchList(true);
      });
    });

    // Bind persistent controls once (search triggers ONLY on Enter or clicking search button)
    var searchEl = document.getElementById('i18n-search');
    var searchGoBtn = document.getElementById('btn-i18n-search-go');
    var searchClearBtn = document.getElementById('btn-i18n-search-clear');

    function syncSearchControlsState() {
      var rawVal = searchEl.value;
      var dirty = rawVal.trim() !== state.search.trim();
      if (dirty) searchGoBtn.setAttribute('data-pending', '1');
      else searchGoBtn.removeAttribute('data-pending');
      searchClearBtn.hidden = !rawVal && !state.search;
    }

    function commitSearch() {
      state.search = searchEl.value;
      state.retainedKeys.clear();
      clearSelection();
      state.page = 1;
      syncSearchControlsState();
      renderTableOnly();
      document.getElementById('i18n-table-wrap').scrollTop = 0;
    }

    searchEl.addEventListener('input', function () {
      syncSearchControlsState();
    });
    searchEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        commitSearch();
      }
    });
    searchGoBtn.addEventListener('click', function () {
      commitSearch();
    });
    searchClearBtn.addEventListener('click', function () {
      searchEl.value = '';
      commitSearch();
      searchEl.focus();
    });

    var locSel = document.getElementById('i18n-loc-select');
    locSel.addEventListener('change', function () {
      state.filterLocation = locSel.value;
      state.retainedKeys.clear();
      clearSelection();
      state.page = 1;
      renderTableOnly();
    });

    var swAuto = document.getElementById('sw-i18n-autosync');
    swAuto.setAttribute('aria-checked', state.autoSync ? 'true' : 'false');
    swAuto.addEventListener('click', function () {
      state.autoSync = !state.autoSync;
      localStorage.setItem('ag-studio-autosync', state.autoSync ? '1' : '0');
      swAuto.setAttribute('aria-checked', state.autoSync ? 'true' : 'false');
    });

    document.getElementById('btn-i18n-tester').addEventListener('click', function () {
      state.testerOpen = !state.testerOpen;
      var bar = document.getElementById('i18n-tester-bar');
      if (bar) bar.classList.toggle('is-open', state.testerOpen);
      updateTesterOutput();
    });

    var testerInput = document.getElementById('i18n-tester-input');
    testerInput.addEventListener('input', function () {
      state.testerInput = testerInput.value;
      updateTesterOutput();
    });
    document.querySelectorAll('[data-tester-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.testerMode = btn.getAttribute('data-tester-mode');
        document.querySelectorAll('[data-tester-mode]').forEach(function (b) {
          b.classList.toggle('is-active', b === btn);
        });
        updateTesterOutput();
      });
    });

    var btnScan = document.getElementById('btn-i18n-scan');
    btnScan.addEventListener('click', async function () {
      if (state.scanning) return;
      state.scanning = true;
      btnScan.disabled = true;
      btnScan.textContent = '同步中…';
      try {
        var res = await fetch('/api/i18n/scan-live', { method: 'POST' });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '同步漏翻池失败');
        await fetchList(true);
        if (window.StudioApp) {
          var dynHint = data.serverDynamicNew > 0 ? '（含服务端动态文案 ' + data.serverDynamicNew + ' 条）' : '';
          window.StudioApp.showToast(
            '已同步汉化引擎漏翻池：可见已收录 ' + data.matchedExisting + ' 条 · 校验在线模型文案 ' + (data.serverModelCheckedCount || 0) + ' 条 · 新发现未翻译 ' + data.newlyDiscovered + ' 条' + dynHint,
            'ok',
            4600
          );
        }
        if (data.newlyDiscovered > 0) {
          state.filterStatus = 'untranslated';
          state.page = 1;
          render();
        }
      } catch (err) {
        if (window.StudioApp) window.StudioApp.showToast(err.message || '同步失败', 'warn', 4200);
      } finally {
        state.scanning = false;
        btnScan.disabled = false;
        btnScan.textContent = '同步窗口漏翻池';
      }
    });

    var btnBundle = document.getElementById('btn-i18n-bundle');
    btnBundle.addEventListener('click', async function () {
      if (state.scanning) return;
      state.scanning = true;
      btnBundle.disabled = true;
      btnBundle.textContent = '增量嗅探中…';
      try {
        var res = await fetch('/api/i18n/scan-bundle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '增量嗅探失败');
        await fetchList(true);
        if (window.StudioApp) {
          var baseNote = data.usedBaseline
            ? ' · 基线已过滤旧词 ' + (data.skippedByBaseline || 0) + ' 条'
            : data.autoCreatedBaseline
            ? ' · 已自动建立首次版本基线'
            : '';
          window.StudioApp.showToast(
            '嗅探完成：公开候选 ' + data.totalExtracted + ' 条（引擎已覆盖 ' + data.matchedExisting + ' 条' + baseNote + ' · 大小写变更 ' + data.caseChangedCount + ' · 新增未翻译 ' + data.brandNewCount + '）',
            'ok',
            5200
          );
        }
        if (data.caseChangedCount > 0) {
          state.filterStatus = 'case-changed';
          state.page = 1;
          render();
        } else if (data.brandNewCount > 0) {
          state.filterStatus = 'untranslated';
          state.page = 1;
          render();
        }
      } catch (err) {
        if (window.StudioApp) window.StudioApp.showToast(err.message || '嗅探失败', 'warn', 4200);
      } finally {
        state.scanning = false;
        btnBundle.disabled = false;
        btnBundle.textContent = '嗅探新版增量';
      }
    });

    var btnBaseline = document.getElementById('btn-i18n-baseline');
    btnBaseline.addEventListener('click', async function () {
      if (state.scanning) return;
      state.scanning = true;
      btnBaseline.disabled = true;
      btnBaseline.textContent = '保存中…';
      try {
        var res = await fetch('/api/i18n/scan-bundle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ saveAsBaselineOnly: true })
        });
        var data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || '更新基线失败');
        await fetchList(true);
        if (window.StudioApp) {
          window.StudioApp.showToast(
            '已将当前客户端 ' + data.baselineCount + ' 条公开词集设为基线，后续升级只会提示新增词条',
            'ok',
            4400
          );
        }
      } catch (err) {
        if (window.StudioApp) window.StudioApp.showToast(err.message || '更新基线失败', 'warn', 4200);
      } finally {
        state.scanning = false;
        btnBaseline.disabled = false;
        btnBaseline.textContent = '更新基线';
      }
    });

    var btnApplyCase = document.getElementById('btn-i18n-apply-case');
    btnApplyCase.addEventListener('click', async function () {
      var list = state.entries.filter(function (e) { return e.status === 'case-changed' && e.caseMatchVal; });
      if (!list.length) return;
      btnApplyCase.disabled = true;
      btnApplyCase.textContent = '正在写入…';
      var ops = list.map(function (e) {
        return { action: 'add', key: e.key, value: e.caseMatchVal, location: e.location, context: e.context };
      });
      await saveOps(ops, '已批量写入 ' + ops.length + ' 条大小写变更词条到 core/i18n.json');
      btnApplyCase.disabled = false;
    });

    document.getElementById('btn-i18n-prev').addEventListener('click', function () {
      if (state.page > 1) {
        clearSelection();
        state.page--;
        renderTableOnly();
        document.getElementById('i18n-table-wrap').scrollTop = 0;
      }
    });
    document.getElementById('btn-i18n-next').addEventListener('click', function () {
      clearSelection();
      state.page++;
      renderTableOnly();
      document.getElementById('i18n-table-wrap').scrollTop = 0;
    });

    // Header "Select All on Current Page" checkbox & Bulk Action Bar wiring
    function getSelectedSliceItems() {
      return currentSlice.filter(function (it) {
        return it && state.selectedKeys.has(it.key);
      });
    }

    document.getElementById('chk-i18n-all').addEventListener('click', function () {
      if (state.filterStatus === 'dynamic' || !currentSlice.length) return;
      var allChecked = currentSlice.every(function (it) { return state.selectedKeys.has(it.key); });
      if (allChecked) {
        clearSelection();
      } else {
        currentSlice.forEach(function (it) { state.selectedKeys.add(it.key); });
        state.anchorKey = currentSlice[0].key;
      }
      syncSelectionDom();
    });

    document.getElementById('btn-bulk-clear').addEventListener('click', function () {
      clearSelection();
      syncSelectionDom();
    });

    document.getElementById('btn-bulk-clear-val').addEventListener('click', async function () {
      var sel = getSelectedSliceItems().filter(function (it) { return !it.skipped && Boolean(String(it.value || '').trim()); });
      if (!sel.length) return;
      sel.forEach(function (it) { state.retainedKeys.add(it.key); });
      var ops = sel.map(function (it) { return { action: 'clear', key: it.key }; });
      clearSelection();
      await saveOps(ops, '已清空 ' + ops.length + ' 条译文并恢复为未翻译状态');
    });

    document.getElementById('btn-bulk-skip').addEventListener('click', async function () {
      var sel = getSelectedSliceItems();
      if (!sel.length) return;
      sel.forEach(function (it) { state.retainedKeys.add(it.key); });
      var ops = sel.map(function (it) { return { action: 'skip', key: it.key }; });
      clearSelection();
      await saveOps(ops, '已将 ' + ops.length + ' 条词条批量标记为不翻译');
    });

    document.getElementById('btn-bulk-unskip').addEventListener('click', async function () {
      var sel = getSelectedSliceItems().filter(function (it) { return it.skipped; });
      if (!sel.length) return;
      sel.forEach(function (it) { state.retainedKeys.add(it.key); });
      var ops = sel.map(function (it) { return { action: 'unskip', key: it.key }; });
      clearSelection();
      await saveOps(ops, '已批量取消 ' + ops.length + ' 条词条的跳过状态');
    });

    document.getElementById('btn-bulk-case').addEventListener('click', async function () {
      var sel = getSelectedSliceItems().filter(function (it) { return it.status === 'case-changed' && it.caseMatchVal; });
      if (!sel.length) return;
      sel.forEach(function (it) { state.retainedKeys.add(it.key); });
      var ops = sel.map(function (it) {
        return { action: 'add', key: it.key, value: it.caseMatchVal, location: it.location, context: it.context };
      });
      clearSelection();
      await saveOps(ops, '已批量沿用 ' + ops.length + ' 条原译文');
    });

    document.getElementById('btn-bulk-loc').addEventListener('click', function () {
      var sel = getSelectedSliceItems();
      if (!sel.length) return;
      openModal('bulk-loc', sel[0]);
    });

    document.getElementById('btn-bulk-copy').addEventListener('click', function () {
      var sel = getSelectedSliceItems();
      if (!sel.length) return;
      var out = {};
      sel.forEach(function (it) {
        out[it.key] = it.skipped ? null : (it.value || '');
      });
      if (navigator.clipboard) {
        navigator.clipboard.writeText(JSON.stringify(out, null, 2));
      }
      if (window.StudioApp) window.StudioApp.showToast('已复制 ' + sel.length + ' 条词条的 JSON', 'ok', 2000);
    });

    document.getElementById('btn-bulk-delete').addEventListener('click', async function () {
      var sel = getSelectedSliceItems();
      if (!sel.length) return;
      var staticCnt = sel.filter(function (it) { return it.kind === 'static'; }).length;
      var msg = staticCnt > 0
        ? '确定要彻底移除选中的 ' + sel.length + ' 条词条吗？（其中 ' + staticCnt + ' 条将从 core/i18n.json 中删除）'
        : '确定要忽略并移除选中的 ' + sel.length + ' 条新采集词条吗？';
      if (!window.confirm(msg)) return;
      var ops = sel.map(function (it) {
        state.retainedKeys.delete(it.key);
        return { action: it.kind === 'discovered' ? 'delete-discovered' : 'delete', key: it.key };
      });
      clearSelection();
      await saveOps(ops, '已批量移除 ' + ops.length + ' 条词条');
    });

    // Global keyboard shortcuts when Localization tab is active: Ctrl/Cmd+A (current page) & Esc (clear selection)
    document.addEventListener('keydown', function (e) {
      var panel = document.getElementById('panel-i18n');
      if (!panel || !panel.classList.contains('is-active')) return;
      if (state.filterStatus === 'dynamic') return;
      var modal = document.getElementById('i18n-modal');
      if (modal && modal.classList.contains('is-open')) return;

      var active = document.activeElement;
      var inField = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'a' || e.key === 'A')) {
        if (inField) return;
        if (!currentSlice.length) return;
        e.preventDefault();
        currentSlice.forEach(function (it) { state.selectedKeys.add(it.key); });
        state.anchorKey = currentSlice[0].key;
        syncSelectionDom();
        if (window.StudioApp) {
          window.StudioApp.showToast('已全选本页 ' + currentSlice.length + ' 条词条', 'info', 1600);
        }
      } else if (e.key === 'Escape' && !inField && state.selectedKeys.size > 0) {
        e.preventDefault();
        clearSelection();
        syncSelectionDom();
      }
    });

    // Modal wiring (reused for Add Entry, Edit Context, and Bulk Location)
    var modalMode = 'add';
    var modalTargetKey = '';
    var modalEl = document.getElementById('i18n-modal');
    var mSkip = document.getElementById('m-skip');

    function openModal(mode, item) {
      modalMode = mode;
      modalTargetKey = item ? item.key : '';
      document.getElementById('i18n-modal-title').textContent =
        mode === 'bulk-loc'
          ? '批量修改所属位置（已选 ' + state.selectedKeys.size + ' 条）'
          : mode === 'meta'
          ? '编辑位置与中文上下文说明'
          : '新增本地化词条';
      var origEl = document.getElementById('m-orig');
      origEl.value = mode === 'bulk-loc' ? '（当前页已勾选的 ' + state.selectedKeys.size + ' 条词条）' : (item ? item.key : '');
      origEl.disabled = mode === 'meta' || mode === 'bulk-loc';
      document.getElementById('m-loc').value = item ? item.location || '' : '';
      document.getElementById('m-ctx').value = mode === 'bulk-loc' ? '' : (item ? item.context || '' : '');
      document.getElementById('m-ctx').placeholder =
        mode === 'bulk-loc' ? '（选填）留空则保持各词条原有上下文说明不变' : '说明这条英文出现在什么位置、是什么控件或语境';
      document.getElementById('m-zh').value = item && item.value ? item.value : '';
      document.getElementById('m-zh-wrap').style.display = mode === 'meta' || mode === 'bulk-loc' ? 'none' : 'flex';
      document.getElementById('m-skip-wrap').style.display = mode === 'meta' || mode === 'bulk-loc' ? 'none' : 'flex';
      mSkip.setAttribute('aria-checked', 'false');
      document.getElementById('m-zh').disabled = false;
      modalEl.classList.add('is-open');
    }

    window.__ag_open_i18n_modal = openModal;

    document.getElementById('btn-i18n-add').addEventListener('click', function () {
      openModal('add', null);
    });
    mSkip.addEventListener('click', function () {
      var next = mSkip.getAttribute('aria-checked') !== 'true';
      mSkip.setAttribute('aria-checked', next ? 'true' : 'false');
      document.getElementById('m-zh').disabled = next;
    });
    document.getElementById('m-cancel').addEventListener('click', function () {
      modalEl.classList.remove('is-open');
    });
    modalEl.addEventListener('click', function (e) {
      if (e.target === modalEl) modalEl.classList.remove('is-open');
    });
    document.getElementById('m-submit').addEventListener('click', async function () {
      var orig = document.getElementById('m-orig').value.trim();
      var loc = document.getElementById('m-loc').value.trim();
      var ctx = document.getElementById('m-ctx').value.trim();
      var zh = document.getElementById('m-zh').value.trim();
      var wantSkip = mSkip.getAttribute('aria-checked') === 'true';

      if (modalMode === 'bulk-loc') {
        if (!loc && !ctx) {
          if (window.StudioApp) window.StudioApp.showToast('请填写要统一修改的位置分组或上下文说明', 'warn', 2400);
          return;
        }
        var selItems = currentSlice.filter(function (it) { return it && state.selectedKeys.has(it.key); });
        if (!selItems.length) {
          modalEl.classList.remove('is-open');
          return;
        }
        var bulkOps = selItems.map(function (it) {
          state.retainedKeys.add(it.key);
          var o = { action: 'meta', key: it.key };
          if (loc) o.location = loc;
          if (ctx) o.context = ctx;
          return o;
        });
        clearSelection();
        var okBulk = await saveOps(bulkOps, '已批量更新 ' + bulkOps.length + ' 条词条的位置分组');
        if (okBulk) modalEl.classList.remove('is-open');
        return;
      }

      if (modalMode === 'meta') {
        state.retainedKeys.add(modalTargetKey);
        var ok1 = await saveOps([{ action: 'meta', key: modalTargetKey, location: loc, context: ctx }], '已更新上下文说明');
        if (ok1) modalEl.classList.remove('is-open');
        return;
      }

      if (!orig) {
        if (window.StudioApp) window.StudioApp.showToast('请先填写英文原文', 'warn', 2400);
        return;
      }
      var op = wantSkip
        ? { action: 'skip', key: orig, location: loc, context: ctx }
        : zh
        ? { action: 'add', key: orig, value: zh, location: loc, context: ctx }
        : { action: 'clear', key: orig, location: loc, context: ctx };
      var msg = wantSkip
        ? '已新增并标记为跳过'
        : zh
        ? '已新增词条并写入 ' + state.fileRel
        : '已新增至未翻译待处理列表';
      var ok2 = await saveOps([op], msg);
      if (ok2) modalEl.classList.remove('is-open');
    });
  }

  function render() {
    ensureShellMounted();
    var st = state.stats;

    // Status filter pills
    var seg = document.getElementById('i18n-status-seg');
    var caseCount = st.caseChanged || 0;
    var serverDynCount = st.serverDynamic || 0;
    var tabs = [
      { id: 'all', label: '全部 (' + (st.totalStatic + st.untranslated + caseCount) + ')' },
      { id: 'untranslated', label: '未翻译 (' + st.untranslated + ')' },
      { id: 'case-changed', label: '大小写变更 (' + caseCount + ')' },
      { id: 'server-dynamic', label: '服务端动态 (' + serverDynCount + ')' },
      { id: 'translated', label: '已翻译 (' + st.translated + ')' },
      { id: 'skipped', label: '已跳过 (' + st.skipped + ')' },
      { id: 'visible', label: '当前窗口可见 (' + st.liveVisible + ')' },
      { id: 'dynamic', label: '动态规则 (' + st.dynamicRules + ')' }
    ];
    seg.innerHTML = tabs.map(function (t) {
      return '<button type="button" class="seg-btn' + (state.filterStatus === t.id ? ' is-active' : '') + '" data-i18n-status="' + t.id + '">' + t.label + '</button>';
    }).join('');
    seg.querySelectorAll('[data-i18n-status]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.filterStatus = btn.getAttribute('data-i18n-status');
        state.retainedKeys.clear();
        clearSelection();
        state.page = 1;
        render();
      });
    });

    var btnApplyCase = document.getElementById('btn-i18n-apply-case');
    if (btnApplyCase) {
      if (state.filterStatus === 'case-changed' && caseCount > 0) {
        btnApplyCase.style.display = 'inline-flex';
        btnApplyCase.textContent = '一键全部沿用原译文 (' + caseCount + ' 条)';
      } else {
        btnApplyCase.style.display = 'none';
      }
    }

    // Locations dropdown & datalist
    var locSel = document.getElementById('i18n-loc-select');
    var locOpts = '<option value="">全部界面位置 (' + state.locations.length + ')</option>' +
      state.locations.map(function (loc) {
        return '<option value="' + escHtml(loc) + '"' + (state.filterLocation === loc ? ' selected' : '') + '>' + escHtml(loc) + '</option>';
      }).join('');
    locSel.innerHTML = locOpts;

    var dl = document.getElementById('m-loc-datalist');
    if (dl) {
      dl.innerHTML = state.locations.map(function (loc) { return '<option value="' + escHtml(loc) + '"></option>'; }).join('');
    }

    var thTarget = document.getElementById('i18n-th-target');
    if (thTarget) {
      thTarget.textContent = '当前译文（直接写入 ' + state.fileRel + '）';
    }

    var syncMeta = document.getElementById('i18n-sync-meta');
    if (syncMeta) {
      var baseTxt = state.baseline && state.baseline.exists ? ' · 已设基线 (' + state.baseline.count + ')' : '';
      syncMeta.textContent = state.pluginDirExists
        ? (state.pluginSynced ? '词典与运行插件已同步 · ' + state.fileRel + baseTxt : '词典有未同步改动 · 可点右上角「同步到插件」' + baseTxt)
        : '直接读写 ' + state.fileRel + baseTxt;
    }

    renderTableOnly();
  }

  function syncSelectionDom() {
    var table = document.getElementById('i18n-table');
    var tbody = document.getElementById('i18n-tbody');
    var hdrChk = document.getElementById('chk-i18n-all');
    var bulkWrap = document.getElementById('i18n-bulk-wrap');
    if (!tbody || !hdrChk || !bulkWrap) return;

    if (state.filterStatus === 'dynamic' || currentSlice.length === 0) {
      hdrChk.setAttribute('aria-checked', 'false');
      hdrChk.disabled = true;
      bulkWrap.classList.remove('is-open');
      return;
    }

    // Prune any selected key not in current page slice so selection strictly stays within current page
    var pageKeySet = new Set(currentSlice.map(function (it) { return it.key; }));
    Array.from(state.selectedKeys).forEach(function (k) {
      if (!pageKeySet.has(k)) state.selectedKeys.delete(k);
    });

    var selCount = 0;
    var hasSkipped = false;
    var hasTranslated = false;
    var hasCaseChanged = false;
    currentSlice.forEach(function (it, idx) {
      var checked = state.selectedKeys.has(it.key);
      if (checked) {
        selCount++;
        if (it.skipped) hasSkipped = true;
        else if (String(it.value || '').trim()) hasTranslated = true;
        if (it.status === 'case-changed' && it.caseMatchVal) hasCaseChanged = true;
      }
      var tr = tbody.querySelector('tr[data-row-idx="' + idx + '"]');
      if (tr) tr.classList.toggle('is-selected', checked);
      var chk = tbody.querySelector('[data-chk-idx="' + idx + '"]');
      if (chk) chk.setAttribute('aria-checked', checked ? 'true' : 'false');
    });

    hdrChk.disabled = false;
    hdrChk.setAttribute(
      'aria-checked',
      selCount === 0 ? 'false' : selCount === currentSlice.length ? 'true' : 'mixed'
    );

    var cntEl = document.getElementById('i18n-bulk-count');
    if (cntEl) cntEl.textContent = String(selCount);
    var btnClearVal = document.getElementById('btn-bulk-clear-val');
    if (btnClearVal) btnClearVal.style.display = hasTranslated ? 'inline-flex' : 'none';
    var btnUnskip = document.getElementById('btn-bulk-unskip');
    if (btnUnskip) btnUnskip.style.display = hasSkipped ? 'inline-flex' : 'none';
    var btnCase = document.getElementById('btn-bulk-case');
    if (btnCase) btnCase.style.display = hasCaseChanged ? 'inline-flex' : 'none';

    bulkWrap.classList.toggle('is-open', selCount > 0);
    if (table) table.classList.remove('is-shift-selecting');
  }

  function handleRowSelectionClick(idx, ev) {
    var item = currentSlice[idx];
    if (!item) return;

    if (ev.shiftKey) {
      var anchorIdx = -1;
      if (state.anchorKey) {
        for (var i = 0; i < currentSlice.length; i++) {
          if (currentSlice[i].key === state.anchorKey) {
            anchorIdx = i;
            break;
          }
        }
      }
      var targetState;
      if (anchorIdx < 0) {
        anchorIdx = 0;
        targetState = true;
        state.anchorKey = currentSlice[0].key;
      } else if (anchorIdx === idx) {
        targetState = !state.selectedKeys.has(item.key);
      } else {
        targetState = state.selectedKeys.has(state.anchorKey);
      }
      var lo = Math.min(anchorIdx, idx);
      var hi = Math.max(anchorIdx, idx);
      for (var j = lo; j <= hi; j++) {
        if (targetState) state.selectedKeys.add(currentSlice[j].key);
        else state.selectedKeys.delete(currentSlice[j].key);
      }
    } else {
      if (state.selectedKeys.has(item.key)) {
        state.selectedKeys.delete(item.key);
      } else {
        state.selectedKeys.add(item.key);
      }
      state.anchorKey = item.key;
    }
    syncSelectionDom();
  }

  function renderTableOnly() {
    var tbody = document.getElementById('i18n-tbody');
    var table = document.getElementById('i18n-table');
    if (!tbody) return;
    if (table) {
      if (state.filterStatus === 'dynamic') table.setAttribute('data-readonly-dynamic', '1');
      else table.removeAttribute('data-readonly-dynamic');
    }

    var items = getFilteredItems();
    var total = items.length;
    var totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;
    var start = (state.page - 1) * PAGE_SIZE;
    var slice = items.slice(start, start + PAGE_SIZE);
    currentSlice = state.filterStatus === 'dynamic' ? [] : slice;

    document.getElementById('i18n-page-label').textContent = state.page + ' / ' + totalPages;
    document.getElementById('btn-i18n-prev').disabled = state.page <= 1;
    document.getElementById('btn-i18n-next').disabled = state.page >= totalPages;
    document.getElementById('i18n-footer-info').textContent =
      '当前筛选共 ' + total + ' 条（显示第 ' + (total === 0 ? 0 : start + 1) + '–' + (start + slice.length) + ' 条）';

    if (slice.length === 0) {
      var colSpan = state.filterStatus === 'dynamic' ? 4 : 5;
      tbody.innerHTML =
        '<tr><td colspan="' + colSpan + '" style="padding:36px 18px;text-align:center;color:var(--fg-3);">' +
          (state.filterStatus === 'untranslated'
            ? '暂无未收录的新英文文案，可点击上方「同步窗口漏翻池」从汉化引擎实时采集。'
            : state.filterStatus === 'server-dynamic'
            ? '暂无单独标记的服务端动态新文案（常规下线日期与分流文案已由动态规则自动覆盖）。'
            : state.filterStatus === 'visible'
            ? '尚未同步可见状态，请点击上方「同步窗口漏翻池」查看当前屏幕中的词条。'
            : '没有符合当前筛选条件的词条。') +
        '</td></tr>';
      syncSelectionDom();
      return;
    }

    // Special read-only view for dynamic regex / contextual disambiguation rules
    if (state.filterStatus === 'dynamic') {
      tbody.innerHTML = slice.map(function (r) {
        var kindTag = r.kind === 'contextual'
          ? '<span class="tag" data-tone="accent">上下文消歧</span>'
          : '<span class="tag" data-tone="warn">动态正则模板</span>';
        return (
          '<tr>' +
            '<td><div class="orig-text">' + escHtml(r.pattern) + '</div>' +
              '<div class="orig-meta-row">' + kindTag + '<span class="tag">示例：' + escHtml(r.exampleEn) + '</span></div></td>' +
            '<td><div class="ctx-loc">' + escHtml(r.location) + '</div><div class="ctx-desc">' + escHtml(r.context) + '</div></td>' +
            '<td><div style="font-size:12.5px;color:var(--fg);">' + escHtml(r.exampleZh) + '</div>' +
              '<div class="zh-sub"><span>定义于 core/runtime/60-i18n-engine.js</span></div></td>' +
            '<td><button type="button" class="btn-subtle" data-try-rule="' + escHtml(r.exampleEn) + '">试跑示例</button></td>' +
          '</tr>'
        );
      }).join('');
      tbody.querySelectorAll('[data-try-rule]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          state.testerOpen = true;
          state.testerInput = btn.getAttribute('data-try-rule') || '';
          document.getElementById('i18n-tester-bar').classList.add('is-open');
          document.getElementById('i18n-tester-input').value = state.testerInput;
          updateTesterOutput();
        });
      });
      syncSelectionDom();
      return;
    }

    // Standard editable static & discovered entries
    tbody.innerHTML = slice.map(function (item, idx) {
      var rows = item.key.length > 52 || String(item.value || '').length > 42 ? 2 : 1;
      var checked = state.selectedKeys.has(item.key);
      var tags = [];
      if (item.status === 'case-changed') tags.push('<span class="tag" data-tone="err">大小写变更</span>');
      if (item.status === 'untranslated') {
        tags.push('<span class="tag" data-tone="warn">' + (item.kind === 'catalog-missing' ? '待翻译' : '未翻译 · 新发现') + '</span>');
      }
      if (item.source === 'server-model') tags.push('<span class="tag" data-tone="accent">服务端动态</span>');
      if (item.status === 'skipped') tags.push('<span class="tag" data-tone="accent">已跳过</span>');
      if (item.liveSeen) tags.push('<span class="tag" data-tone="ok">窗口可见</span>');
      if (item.uiRole && item.status !== 'case-changed') tags.push('<span class="tag">' + escHtml(item.uiRole) + '</span>');

      var placeholderText = item.skipped
        ? (item.lastTranslation ? '已标记跳过（原译文已备份：' + item.lastTranslation + '）' : '已标记为不翻译（保持英文原文）')
        : item.status === 'case-changed' && item.caseMatchVal
        ? '建议沿用原译文：' + item.caseMatchVal
        : '输入译文，失焦或按 Ctrl+Enter 自动写入 ' + state.fileRel;

      var zhRefHtml = state.lang !== 'zh-CN' && item.zhCnRef
        ? '<div class="orig-zh-ref">简中参考：' + escHtml(item.zhCnRef) + '</div>'
        : '';

      var rowCls = (item.skipped ? 'is-skipped' : '') + (checked ? (item.skipped ? ' is-selected' : 'is-selected') : '');
      return (
        '<tr class="' + rowCls + '" data-row-idx="' + idx + '">' +
          '<td class="td-chk" data-td-chk="' + idx + '">' +
            '<button type="button" role="checkbox" class="i18n-chk" data-chk-idx="' + idx + '" aria-checked="' + (checked ? 'true' : 'false') + '" aria-label="选择此词条">' +
              CHK_SVG_HTML +
            '</button>' +
          '</td>' +
          '<td>' +
            '<div class="orig-text">' + escHtml(item.key) + '</div>' +
            zhRefHtml +
            '<div class="orig-meta-row">' +
              tags.join('') +
              '<button type="button" class="mini-link" data-copy-idx="' + idx + '">复制原文</button>' +
            '</div>' +
          '</td>' +
          '<td>' +
            '<div class="ctx-loc"><span>' + escHtml(item.location) + '</span>' +
              '<button type="button" class="mini-link" data-edit-meta="' + idx + '">编辑说明</button>' +
            '</div>' +
            '<div class="ctx-desc">' + escHtml(item.context) + '</div>' +
            (item.liveDomContext ? '<div class="ctx-dom">实测位置：' + escHtml(item.liveDomContext) + '</div>' : '') +
          '</td>' +
          '<td>' +
            '<textarea class="zh-editor" rows="' + rows + '" data-zh-idx="' + idx + '"' +
              (item.skipped ? ' disabled' : '') +
              ' placeholder="' + escHtml(placeholderText) + '">' + escHtml(item.skipped ? '' : (item.value || '')) + '</textarea>' +
            (item.skipped || item.status === 'untranslated' || item.status === 'case-changed'
              ? '<div class="zh-sub"><span data-save-hint="' + idx + '">' +
                  (item.skipped
                    ? (item.lastTranslation ? '原译文已暂存，取消跳过即可恢复' : '保持英文原文显示')
                    : item.status === 'case-changed'
                    ? '原词条「' + escHtml(item.caseMatchKey) + '」已有译文'
                    : '尚未写入 ' + escHtml(state.fileRel)) +
                '</span>' +
                (item.status === 'case-changed' && item.caseMatchVal
                  ? '<button type="button" class="mini-link" data-use-case="' + idx + '" style="color:var(--accent);">沿用「' + escHtml(item.caseMatchVal) + '」</button>'
                  : '') +
                '</div>'
              : '<div class="zh-sub" style="min-height:0;"><button type="button" class="mini-link" data-save-btn="' + idx + '" style="display:none;color:var(--accent);">保存修改 (Ctrl+Enter)</button></div>') +
          '</td>' +
          '<td>' +
            '<div class="act-cell">' +
              '<label class="skip-toggle-row">' +
                '<button type="button" class="switch" role="switch" aria-checked="' + (item.skipped ? 'true' : 'false') + '" data-skip-idx="' + idx + '"><span class="switch-thumb"></span></button>' +
                '<span>不翻译</span>' +
              '</label>' +
              (item.kind === 'discovered'
                ? '<button type="button" class="mini-link" data-drop-idx="' + idx + '">忽略此条</button>'
                : '') +
            '</div>' +
          '</td>' +
        '</tr>'
      );
    }).join('');

    // Wire row checkbox & Ctrl/Shift row-click selection
    tbody.querySelectorAll('tr[data-row-idx]').forEach(function (tr) {
      var idx = Number(tr.getAttribute('data-row-idx'));
      var tdChk = tr.querySelector('[data-td-chk]');
      if (tdChk) {
        tdChk.addEventListener('mousedown', function (e) {
          if (e.shiftKey) e.preventDefault();
        });
        tdChk.addEventListener('click', function (e) {
          e.stopPropagation();
          handleRowSelectionClick(idx, e);
        });
      }
      tr.addEventListener('mousedown', function (e) {
        if (!e.shiftKey) return;
        if (e.target.closest('textarea, input, button, label, select, a')) return;
        if (table) table.classList.add('is-shift-selecting');
        e.preventDefault();
      });
      tr.addEventListener('click', function (e) {
        if (!(e.ctrlKey || e.metaKey || e.shiftKey)) return;
        if (e.target.closest('textarea, input, button, label, select, a, [data-td-chk]')) return;
        handleRowSelectionClick(idx, e);
      });
    });

    syncSelectionDom();

    // Wire row interactions cleanly
    tbody.querySelectorAll('[data-copy-idx]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var it = slice[Number(btn.getAttribute('data-copy-idx'))];
        if (!it) return;
        navigator.clipboard && navigator.clipboard.writeText(it.key);
        if (window.StudioApp) window.StudioApp.showToast('已复制原文', 'info', 1400);
      });
    });

    tbody.querySelectorAll('[data-edit-meta]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var it = slice[Number(btn.getAttribute('data-edit-meta'))];
        if (it && window.__ag_open_i18n_modal) window.__ag_open_i18n_modal('meta', it);
      });
    });

    tbody.querySelectorAll('[data-zh-idx]').forEach(function (ta) {
      var idx = Number(ta.getAttribute('data-zh-idx'));
      var it = slice[idx];
      if (!it) return;
      var saveBtn = tbody.querySelector('[data-save-btn="' + idx + '"]');
      var committing = false;

      var commitEdit = async function () {
        if (committing) return;
        var nextVal = ta.value.trim();
        var prevVal = String(it.value || '').trim();
        if (nextVal === prevVal) {
          if (saveBtn) saveBtn.style.display = 'none';
          return;
        }
        if (!nextVal) {
          if (!prevVal) {
            if (saveBtn) saveBtn.style.display = 'none';
            return;
          }
          committing = true;
          state.retainedKeys.add(it.key);
          var okClear = await saveOps([{ action: 'clear', key: it.key }], '已清空译文，恢复为未翻译状态');
          if (!okClear) committing = false;
          return;
        }
        committing = true;
        state.retainedKeys.add(it.key);
        var okSave = await saveOps([{ action: it.kind === 'static' ? 'update' : 'add', key: it.key, value: nextVal }], '已保存到 ' + state.fileRel);
        if (!okSave) committing = false;
      };

      ta.addEventListener('input', function () {
        var nextTrimmed = ta.value.trim();
        var prevTrimmed = String(it.value || '').trim();
        var changed = nextTrimmed !== prevTrimmed;
        if (saveBtn) {
          saveBtn.textContent = !nextTrimmed && prevTrimmed
            ? '清空并设为未翻译 (Ctrl+Enter)'
            : '保存修改 (Ctrl+Enter)';
          saveBtn.style.display = changed ? 'inline' : 'none';
        }
      });
      ta.addEventListener('blur', function () {
        commitEdit();
      });
      ta.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          commitEdit();
        }
      });
      if (saveBtn) {
        saveBtn.addEventListener('mousedown', function (e) {
          e.preventDefault();
          commitEdit();
        });
      }
    });

    tbody.querySelectorAll('[data-skip-idx]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var it = slice[Number(btn.getAttribute('data-skip-idx'))];
        if (!it) return;
        state.retainedKeys.add(it.key);
        if (it.skipped) {
          await saveOps([{ action: 'unskip', key: it.key }], '已取消跳过并恢复译文');
        } else {
          await saveOps([{ action: 'skip', key: it.key }], '已标记为不翻译（跳过）');
        }
      });
    });

    tbody.querySelectorAll('[data-use-case]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var it = slice[Number(btn.getAttribute('data-use-case'))];
        if (!it || !it.caseMatchVal) return;
        state.retainedKeys.add(it.key);
        await saveOps(
          [{ action: 'add', key: it.key, value: it.caseMatchVal, location: it.location, context: it.context }],
          '已沿用原译文并写入 core/i18n.json'
        );
      });
    });

    tbody.querySelectorAll('[data-drop-idx]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var it = slice[Number(btn.getAttribute('data-drop-idx'))];
        if (!it) return;
        state.retainedKeys.delete(it.key);
        await saveOps([{ action: 'delete-discovered', key: it.key }], '已忽略该采集条目');
      });
    });
  }

  window.StageI18n = {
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
      var syncMeta = document.getElementById('i18n-sync-meta');
      if (syncMeta) syncMeta.textContent = '词典与运行插件已同步 · ' + state.fileRel;
    },
    reloadTester: function () {
      var s = document.createElement('script');
      s.src = '/live/i18n-tester.js?t=' + Date.now();
      s.onload = function () { syncTesterDictionary(); };
      document.body.appendChild(s);
    }
  };
})();
