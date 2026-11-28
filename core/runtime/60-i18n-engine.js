/**
 * Part 60: DOM Localization Engine (WeakMap-backed safe text & attribute translator)
 */
  // ============================================================================
  // 4. 高性能界面汉化引擎（无原型词典 + WeakMap O(1) 隔离缓存 + 单遍扫描 + 首字符分流）
  // ============================================================================
  if (window.__ag_i18n_observer) {
    try {
      window.__ag_i18n_observer.disconnect();
    } catch (e) {}
    window.__ag_i18n_observer = null;
  }

  let DICT = Object.assign(Object.create(null), boot.i18nDict || {});
  let SKIP_EXACT = new Set(Array.isArray(boot.i18nSkip) ? boot.i18nSkip.map((s) => String(s)) : []);
  window.__ag_i18n_dict = DICT;
  window.__ag_i18n_skip = SKIP_EXACT;
  let i18nHasDict = Object.keys(DICT).length > 0 || SKIP_EXACT.size > 0;

  let scanBodyFn = null;
  const I18N_OBS_OPTS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['title', 'aria-label', 'placeholder']
  };

  {
    function splitTopLevelSelectors(selStr) {
      const parts = [];
      let cur = '';
      let bracketDepth = 0;
      let parenDepth = 0;
      let quote = '';
      const s = String(selStr || '');
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
          cur += ch;
          if (ch === quote && s[i - 1] !== '\\') quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          cur += ch;
        } else if (ch === '[') {
          bracketDepth++;
          cur += ch;
        } else if (ch === ']') {
          if (bracketDepth > 0) bracketDepth--;
          cur += ch;
        } else if (ch === '(') {
          parenDepth++;
          cur += ch;
        } else if (ch === ')') {
          if (parenDepth > 0) parenDepth--;
          cur += ch;
        } else if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    }

    const CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR =
      'code, pre, kbd, samp, style, script, noscript, [data-ag-i18n-ignore], #ag-hud-plugin-card, [data-markdown-root]:not([data-ag-i18n-allow]), [data-testid="menu-option-label"], [data-testid="user-message-content"], .agy-user-bubble, .monaco-editor, .monaco-diff-editor, .xterm, #ag-live-metrics-pill, .ag-live-metrics-pill, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .ag-turn-metrics';
    const TEXT_IMMUTABLE_EXCLUDE_SELECTOR = 'textarea, input, ' + CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR;

    const normalizeExcludeToken = (tok) =>
      tok === '[data-markdown-root]' ? '[data-markdown-root]:not([data-ag-i18n-allow])' : tok;
    const mergedExcludeParts = splitTopLevelSelectors(DEFAULT_EXCLUDE_I18N).map(normalizeExcludeToken);
    const userExcludeParts = splitTopLevelSelectors(SELECTORS.excludeI18n).map(normalizeExcludeToken);
    for (let i = 0; i < userExcludeParts.length; i++) {
      if (!mergedExcludeParts.includes(userExcludeParts[i])) {
        mergedExcludeParts.push(userExcludeParts[i]);
      }
    }
    const EXCLUDE_SELECTOR = mergedExcludeParts.join(', ');
    const FORM_ATTR_EXCLUDE_SELECTOR = mergedExcludeParts
      .filter((tok) => {
        const low = tok.toLowerCase();
        return low !== 'input' && low !== 'textarea';
      })
      .join(', ');

    const immutableTextExclCache = new WeakMap();
    const immutableContainerExclCache = new WeakMap();

    // 预编译模块级正则常量，消除热路径重复编译与二次匹配
    const RE_HAS_CJK = /[\u4e00-\u9fa5]/;
    const RE_PURE_ALPHA = /^\s*[a-zA-Z]+\s*$/;
    const RE_HAS_ALPHA = /[a-zA-Z]/;
    const RE_REL_TIME = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y|yr|yrs)\s+ago$/i;
    const REL_UNIT_MAP = {
      s: '秒',
      sec: '秒',
      secs: '秒',
      m: '分钟',
      min: '分钟',
      mins: '分钟',
      h: '小时',
      hr: '小时',
      hrs: '小时',
      d: '天',
      w: '周',
      mo: '个月',
      y: '年',
      yr: '年',
      yrs: '年'
    };
    const UNIT_MAP_SHORT = { s: '秒', m: '分钟', h: '小时', d: '天', w: '周', mo: '个月', y: '年', yr: '年' };
    const NAMED_PERIOD_MAP = { weekly: '每周', daily: '每日', monthly: '每月' };
    const MONTH_SHORT_MAP = {
      jan: 1,
      feb: 2,
      mar: 3,
      apr: 4,
      may: 5,
      jun: 6,
      jul: 7,
      aug: 8,
      sep: 9,
      oct: 10,
      nov: 11,
      dec: 12
    };
    const RE_EN_MONTH_NAME =
      /^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i;
    // 客户端 main.js ($Q 权限编辑器) 在 onBlur 中硬编码判断 relatedTarget.getAttribute("aria-label") === "Cancel"
    const SKIP_ARIA_LABEL_VALUES = new Set(['Cancel']);

    const RE_PCT_LEFT = /^(\d+(?:\.\d+)?)%\s*left$/i;
    const RE_WINDOW_LIMIT_COMBINED = /^(\d+)\s*([smhd])\s+limit,\s*resets in\s+(.+)$/i;
    const RE_WINDOW_LIMIT = /^(\d+)\s*([smhd])\s+limit$/i;
    const RE_NAMED_LIMIT_RESETS = /^(Weekly|Daily|Monthly)\s+limit,\s*resets in\s+(.+)$/i;
    const RE_MODEL_NAMED_LIMIT = /^(.+?)\s+(Weekly|Daily|Monthly)\s+limit$/i;
    const RE_RESETS_IN = /^Resets in\s+(.+)$/i;
    const RE_SEARCH_GOOGLE = /^Search Google for "(.+)"$/;
    const RE_UPDATED_AT =
      /^Updated\s+(?:((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}月\d{1,2}日),\s*)?((?:上午|下午)?\s*\d{1,2}:\d{2}(?:\s*[AP]M)?)$/;

    const RE_FILES_CHANGED = /^(\d+)\s+files?\s+changed$/i;
    const RE_TOOLS = /^(\d+)\s+tools?$/i;
    const RE_DEMOTED = /^(\d+)\s+demoted$/i;
    const RE_EXCLUDED = /^(\d+)\s+excluded$/i;
    const RE_TOOLS_EXCLUDED = /^(\d+)\s+tools?\s+excluded$/i;
    const RE_ACTIVE_CONVS = /^(\d+)\s+active\s+conversations$/i;
    const RE_UPDATES_COUNT = /^(\d+)\s+updates?$/i;
    const RE_PROJECTS_COUNT = /^(\d+)\s+projects?$/i;
    const RE_CALLS_MB = /^(\d+)\s+calls?\s*·\s*([\d.]+\s*MB)$/i;
    const RE_SEE_ALL = /^See all\s*\((\d+)\)$/i;
    const RE_SHOW_BREAKDOWNS = /^Show\s+(\d+)\s+breakdowns?$/i;
    const RE_SHOW_MORE_SUBAGENTS = /^Show\s+(\d+)\s+more\s+subagents?$/i;
    const RE_ZIPPING_FOLDER = /^Zipping\s+(.+?)(?:…|\.\.\.)$/i;
    const RE_PERM_DELETE = /^Permanently delete\s+(.*)\s+including\s+(\d+)\s+active\s+conversations\.?$/i;
    const RE_WORKED_FOR_UPDATES = /^Worked for\s+([<0-9smhd\s]+?)\s*·\s*(\d+)\s+updates?$/i;
    const RE_WORKED_FOR = /^Worked for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_THOUGHT_FOR = /^Thought for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_THINKING_FOR = /^Thinking\s+for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_RUNNING_FOR = /^Running\s+for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
    const RE_EPHEMERAL_SUMMARY =
      /^(Explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|Ran\s+(?:\d+\s+)?commands?|Edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?)(?:,\s*(explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|ran\s+(?:\d+\s+)?commands?|edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?))*$/i;
    const EPHEMERAL_CLAUSE_MAP = {
      explored: '已浏览',
      'explored file': '已浏览文件',
      'explored files': '已浏览文件',
      'explored artifact': '已浏览构建产物',
      'explored artifacts': '已浏览构建产物',
      'explored file and artifact': '已浏览文件与构建产物',
      'explored files and artifact': '已浏览文件与构建产物',
      'explored file and artifacts': '已浏览文件与构建产物',
      'explored files and artifacts': '已浏览文件与构建产物',
      'ran command': '已运行命令',
      'ran commands': '已运行命令',
      edited: '已编辑',
      'edited file': '已编辑文件',
      'edited files': '已编辑文件',
      'edited artifact': '已编辑构建产物',
      'edited artifacts': '已编辑构建产物',
      'edited file and artifact': '已编辑文件与构建产物',
      'edited files and artifact': '已编辑文件与构建产物',
      'edited file and artifacts': '已编辑文件与构建产物',
      'edited files and artifacts': '已编辑文件与构建产物'
    };
    const RE_EPHEMERAL_COUNT_CLAUSE = /^(explored|edited|ran)\s+(\d+)\s+(files?|artifacts?|commands?)$/i;
    function translateEphemeralClause(clause) {
      const low = clause.trim().toLowerCase();
      if (EPHEMERAL_CLAUSE_MAP[low]) return EPHEMERAL_CLAUSE_MAP[low];
      const mCount = low.match(RE_EPHEMERAL_COUNT_CLAUSE);
      if (mCount) {
        const vMap = { explored: '已浏览', edited: '已编辑', ran: '已运行' };
        const nMap = {
          file: '个文件',
          files: '个文件',
          artifact: '个构建产物',
          artifacts: '个构建产物',
          command: '条命令',
          commands: '条命令'
        };
        return vMap[mCount[1]] + ' ' + mCount[2] + ' ' + nMap[mCount[3]];
      }
      return clause.trim();
    }
    const RE_EPHEMERAL_ACTIVE = /^(Editing|Reading|Listing|Searching)\s+(.+)$/;
    const EPHEMERAL_VERB_MAP = {
      Editing: '正在编辑',
      Reading: '正在读取',
      Listing: '正在列出',
      Searching: '正在搜索'
    };
    const EPHEMERAL_NOUN_MAP = {
      file: '文件',
      files: '文件',
      artifact: '构建产物',
      artifacts: '构建产物',
      'file and artifact': '文件与构建产物',
      'files and artifact': '文件与构建产物',
      'file and artifacts': '文件与构建产物',
      'files and artifacts': '文件与构建产物'
    };
    const RE_RUNNING_CMD = /^Running\s+(?!commands?\b|processes\b|for\b|\(Dev\b)(.+)$/;
    const RE_DELETED_RECORDINGS = /^Deleted\s+(\d+)\s+recordings?\s*\(([\d.]+\s*MB)\)$/i;
    const RE_DELETE_RECORDINGS_CONFIRM =
      /^This deletes\s+(\d+)\s+call recordings?\s*\(([\d.]+\s*MB)\)\s+from your machine\.\s*You can't undo this\.$/i;
    const RE_USED_LIMIT = /^You have used (some|all|most) of your (weekly|5-hour|five-hour|daily) limit,?\s*it will fully refresh in (.*)\.?$/i;
    const RE_NOT_USED_LIMIT = /^You have not used any of your (weekly|5-hour|five-hour|daily) limit\.?$/i;
    const RE_ARIA_BRANCH = /^Branch, current:\s*(.*)$/i;
    const RE_ARIA_PROJECT = /^Select project(?:, current)?:\s*(.*)$/i;
    const RE_ARIA_LOCATION = /^(?:Where the agent runs, current|Select location(?:, current)?):\s*(.*)$/i;
    const RE_ARIA_VERSION = /^Version\s+([\d.]+(?:\s*·\s*\S+)?)$/i;
    const RE_ARIA_MODEL = /^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:\s*(.*)$/i;
    const RE_ARIA_PERM_SEL =
      /^(?:(?:Permission mode|Agent permissions preset)\s+selector(?:,\s*current)?|(?:Permission mode|Agent permissions preset),\s*current):\s*(.*)$/i;
    const RE_ARIA_PERM_FIXED = /^(?:Permission mode|Agent permissions preset):\s*([^,(]+?)(?:\s*(?:,\s*(.+?)|\(([^)]+)\)))?$/i;
    const RE_ARIA_TURN = /^(?:Conversation turn\s+(\d+)\s+by\s+(User|Agent|Assistant)|Turn\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_ARIA_LOAD_OLDER =
      /^(?:Load\s+(\d+)\s+older\s+turns?.*|Load\s+older\s+messages,\s*showing\s+(\d+)\s+of\s+(\d+)|Loading\s+older\s+messages(?:…|\.\.\.)?,\s*showing\s+(\d+)\s+of\s+(\d+))$/i;
    const RE_ARIA_NO_MORE_OLDER = /^No\s+more\s+older\s+messages,\s*showing\s+(\d+)\s+of\s+(\d+)$/i;
    const RE_ARIA_STEP_PLAN = /^Plan,\s*(\d+)\s+of\s+(\d+)\s+steps?\s+done$/i;
    const RE_ARIA_VOICE_DOT = /^([A-Za-z0-9_-]+),\s*voice\s+(\d+)\s+of\s+(\d+)$/i;
    const RE_VOICE_PICKER_USE = /^Use\s+([A-Za-z0-9_-]+)$/;
    const RE_YOUR_PLAN = /^Your Plan:\s*([^\r\n]{1,80})$/;
    const RE_AVAILABLE_AI_CREDITS = /^Available AI Credits:\s*([^\r\n]{1,40})$/i;
    const RE_SIGNED_IN_AS = /^(?:Signed|Logged)\s+in\s+as\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_CONNECTED_AS = /^Connected\s+as\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_PROVIDER_SIGNED_IN_AS = /^([A-Za-z0-9 ._-]{2,40}):\s*signed\s+in\s+as\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_HOME_HEY_BUILD = /^Hey\s+([^\r\n,]{1,60}),\s*what\s+should\s+we\s+build\s+today\?$/i;
    const RE_HOME_WELCOME_BACK = /^Welcome\s+back,\s*([^\r\n.!]{1,60})[.!]\s*Where\s+should\s+we\s+pick\s+up\?$/i;
    const RE_HOME_GOOD_TO_SEE = /^Good\s+to\s+see\s+you,\s*([^\r\n.!]{1,60})[.!]\s*What's\s+next\?$/i;
    const RE_CUSTOMIZATION_SOURCE_PATH = /^(Global|Workspace|Project):\s*(Included\s+by|Installed\s+in)\s+([^\r\n]{1,240})$/i;
    const CUSTOMIZATION_SCOPE_MAP = { global: '全局', workspace: '工作区', project: '项目' };
    const RE_EXITED_CODE_ONLY = /^Exited with code\s+(-?\d+)(\.)?$/i;
    const RE_SUMMARY_EXITED_CODE = /^([^\r\n]{1,220}?)\s*·\s*Exited with code\s+(-?\d+)$/;
    const RE_STARTED_SIDE_QUOTE = /^Started\s+(from|during)\s+[“"](.+)[”"]$/;
    const RE_LEAVING_ON_DATE =
      /^(?:Leaving|Retiring|Deprecated|Removing)\s+on\s+([A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?)(\.)?$/i;
    const RE_WILL_BE_REMOVED_ON =
      /^([^\r\n]{1,90}?)\s+will\s+be\s+(?:removed|retired|deprecated)(?:\s+from\s+(Antigravity))?\s+on\s+([A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?)(\.)?$/i;
    const RE_MODEL_OFFLOAD_DESC =
      /^([A-Za-z0-9 .+-]{1,48}?)\s+that\s+may\s+offload\s+routine\s+steps\s+to\s+([A-Za-z0-9 .+-]{1,48}?)\.\s*Same\s+([A-Za-z0-9 .+-]{1,48}?)-level\s+quality,\s*fewer\s+tokens\s+used(\.)?$/i;
    const RE_COMPOUND_LEAVING_TAIL =
      /^([^\r\n]{4,220}?\.)\s+((?:Leaving|Retiring|Deprecated|Removing)\s+on\s+[A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?\.?)$/i;

    function formatEnDateZh(rawDate) {
      const s = String(rawDate || '').trim().replace(/\.$/, '');
      const m = s.match(/^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,\s*(\d{4}))?$/);
      if (!m || !RE_EN_MONTH_NAME.test(m[1])) return null;
      const monthNum = MONTH_SHORT_MAP[m[1].slice(0, 3).toLowerCase()];
      if (!monthNum) return null;
      const dayNum = Number(m[2]);
      if (!dayNum || dayNum > 31) return null;
      return m[3] ? m[3] + ' 年 ' + monthNum + ' 月 ' + dayNum + ' 日' : monthNum + ' 月 ' + dayNum + ' 日';
    }

    function formatCompactDurationZh(str) {
      const s = String(str || '').trim();
      if (s === '<1m' || s === '< 1m') return '不到 1 分钟';
      return s
        .replace(/(\d+)\s*d\b/gi, '$1 天')
        .replace(/(\d+)\s*h\b/gi, '$1 小时')
        .replace(/(\d+)\s*m\b/gi, '$1 分钟')
        .replace(/(\d+)\s*s\b/gi, '$1 秒')
        .replace(/\s+/g, ' ')
        .trim();
    }

    function formatUpdatedAtZh(datePart, timePart) {
      if (!datePart) return '更新于 ' + timePart.trim();
      const mEnDate = datePart.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})$/);
      if (mEnDate) {
        const mNum = MONTH_SHORT_MAP[mEnDate[1].toLowerCase()];
        if (mNum) {
          return '更新于 ' + mNum + '月' + mEnDate[2] + '日 ' + timePart.trim();
        }
      }
      return '更新于 ' + datePart.trim() + ' ' + timePart.trim();
    }

    function maybeAllowSystemMarkdownRoot(mdEl) {
      if (!mdEl || mdEl.nodeType !== 1) return false;
      if (mdEl.hasAttribute('data-ag-i18n-allow')) return true;
      const sysRow = mdEl.closest('[data-testid="system-message-row"]');
      if (!sysRow) return false;
      const firstP = mdEl.querySelector('p');
      if (!firstP) return false;
      const pTxt = (firstP.textContent || '').trimStart();
      if (pTxt.startsWith('Branched from conversation ') || pTxt.startsWith('分叉自对话 ')) {
        const btn = sysRow.querySelector('button');
        const bTxt = btn ? (btn.textContent || '').trim() : '';
        if (!btn || bTxt === 'Conversation Forked' || bTxt === '对话已分叉') {
          mdEl.setAttribute('data-ag-i18n-allow', '1');
          immutableTextExclCache.delete(mdEl);
          immutableContainerExclCache.delete(mdEl);
          return true;
        }
      }
      return false;
    }

    function isExcludedElement(el, batchSafeSet) {
      if (!el || el.nodeType !== 1) return true;
      if (immutableTextExclCache.get(el) === true) return true;
      if (batchSafeSet && batchSafeSet.has(el)) return false;
      const mdRoot = el.hasAttribute('data-markdown-root') ? el : el.closest('[data-markdown-root]');
      if (mdRoot && !mdRoot.hasAttribute('data-ag-i18n-allow')) {
        if (!maybeAllowSystemMarkdownRoot(mdRoot)) {
          const canCache = !mdRoot.closest('[data-testid="system-message-row"]') || !!mdRoot.querySelector('p');
          if (canCache && el.isConnected) {
            immutableTextExclCache.set(el, true);
          }
          return true;
        }
      }
      if (el.closest(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
        if (el.isConnected) immutableTextExclCache.set(el, true);
        return true;
      }
      if (el.closest(EXCLUDE_SELECTOR)) {
        return true;
      }
      if (batchSafeSet) batchSafeSet.add(el);
      return false;
    }

    function canTranslateElementAttrs(el, batchSafeSet) {
      if (!el || el.nodeType !== 1) return false;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (immutableContainerExclCache.get(el) === true) return false;
        if (el.closest(CONTAINER_IMMUTABLE_EXCLUDE_SELECTOR)) {
          if (el.isConnected) immutableContainerExclCache.set(el, true);
          return false;
        }
        return FORM_ATTR_EXCLUDE_SELECTOR ? !el.closest(FORM_ATTR_EXCLUDE_SELECTOR) : true;
      }
      return !isExcludedElement(el, batchSafeSet);
    }

    function isInHeaderOrBreadcrumb(el) {
      return !!(el && el.closest && el.closest('header, [data-testid="breadcrumb-segment"]'));
    }

    function resolveContextualDictTranslation(trimmed, contextEl, baseVal) {
      if (!contextEl || !contextEl.closest) return baseVal;
      if (trimmed === 'Plan' && baseVal === '计划' && contextEl.closest('[role="dialog"]')) {
        return '订阅方案';
      }
      if (trimmed === 'Default') {
        if (contextEl.closest('[data-testid="permissions-default-tag"]')) {
          return '全局默认';
        }
        if (contextEl.closest('[data-testid="permissions-preset-option-default"], [data-testid="permissions-selector-trigger"]')) {
          return '敏感确认';
        }
        const permOpt = contextEl.closest('[role="option"], [role="menuitem"]');
        const optTxt = permOpt ? permOpt.textContent || '' : '';
        if (optTxt.includes('Ask before sensitive operations') || optTxt.includes('敏感操作执行前需人工确认')) {
          return '敏感确认';
        }
      }
      if (
        trimmed === 'View' &&
        baseVal === '视图' &&
        contextEl.closest('button') &&
        !contextEl.closest('[aria-haspopup], [role="menuitem"], [role="menu"], header')
      ) {
        return '查看';
      }
      if (trimmed === 'Type' && baseVal === '类型') {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (/\band select\b|\/plan\b/i.test(pTxt)) return '键入';
      }
      if (trimmed === 'Actions' && baseVal === '操作') {
        const menuContainer = contextEl.closest('[role="menu"], [data-radix-popper-content-wrapper]');
        if (menuContainer && !contextEl.closest('[role="dialog"], [cmdk-list]')) {
          const mTxt = menuContainer.textContent || '';
          if (mTxt.includes('Mentions') || mTxt.includes('引用') || mTxt.includes('Add Context') || mTxt.includes('添加上下文')) {
            return '快捷指令';
          }
        }
      }
      if (trimmed === 'Machine' && baseVal === '整机') {
        const rowContainer = contextEl.closest('div') && contextEl.closest('div').parentElement;
        if (rowContainer && rowContainer.querySelector('[data-testid="new-sidecar-cloud-environment"]')) {
          return '运行主机';
        }
      }
      if (
        trimmed === 'Blocked' &&
        (baseVal === '已受阻' || baseVal === '已阻塞') &&
        !contextEl.closest('[data-testid="conversation-row-sidebar"]')
      ) {
        const aria = contextEl.getAttribute ? contextEl.getAttribute('aria-label') || '' : '';
        if (aria.startsWith('Blocked') || contextEl.closest('[class*="destructive"]')) {
          return '已受限';
        }
      }
      if (trimmed === 'when working') {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Global Permissions') || pTxt.includes('全局权限')) return '，适用于';
      }
      if (trimmed === 'No' && baseVal === '否') {
        const pTxt = contextEl.textContent ? contextEl.textContent.trim() : '';
        if (pTxt && pTxt !== 'No' && pTxt !== '否') {
          return undefined;
        }
      }
      if ((trimmed === 'in this project' || trimmed === 'in this workspace') && baseVal === undefined) {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (pTxt.includes('Global Permissions') || pTxt.includes('全局权限') || pTxt.includes('when working') || pTxt.includes('适用于')) {
          return trimmed === 'in this project' ? '当前项目' : '当前工作区';
        }
      }
      if (trimmed === 'later.' && baseVal === undefined) {
        if (contextEl.closest('[data-testid="voice-picker"]') || contextEl.querySelector('[data-testid="voice-picker-settings-link"]')) {
          return '中更改。';
        }
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="voice-picker-use"]')) {
        const mUseVoice = trimmed.match(RE_VOICE_PICKER_USE);
        if (mUseVoice) {
          return '使用 ' + mUseVoice[1];
        }
      }
      return baseVal;
    }

    function computeTextTranslation(raw, contextEl) {
      if (!raw) return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (SKIP_EXACT.has(trimmed)) return null;

      // 1. 无原型静态词典 O(1) 精确匹配 + 上下文消歧（附句尾句号自动回退；函数式 replace 防止 $&/$1 二次展开）
      let replacement = resolveContextualDictTranslation(trimmed, contextEl, DICT[trimmed]);
      if (typeof replacement !== 'string' && trimmed.endsWith('.')) {
        const withoutDot = DICT[trimmed.slice(0, -1)];
        if (typeof withoutDot === 'string') {
          replacement = withoutDot.endsWith('。') ? withoutDot : withoutDot + '。';
        }
      }
      if (typeof replacement === 'string') {
        if (RE_HAS_CJK.test(replacement) && RE_PURE_ALPHA.test(raw)) {
          return replacement;
        }
        return raw.replace(trimmed, () => replacement);
      }

      // 2. 快速短路：不含任何英文字母直接跳过动态正则
      if (!RE_HAS_ALPHA.test(trimmed)) return null;

      // 3. 首字符 O(1) 分流动态正则匹配
      const c0 = trimmed.charCodeAt(0);
      if (c0 >= 48 && c0 <= 57) {
        // 以数字 '0'-'9' 开头
        if (RE_PCT_LEFT.test(trimmed)) return raw.replace(RE_PCT_LEFT, '$1% 剩余');
        const mWinComb = trimmed.match(RE_WINDOW_LIMIT_COMBINED);
        if (mWinComb) {
          const u = UNIT_MAP_SHORT[mWinComb[2].toLowerCase()] || mWinComb[2];
          return raw.replace(trimmed, () => mWinComb[1] + ' ' + u + '限额，' + formatCompactDurationZh(mWinComb[3]) + '后重置');
        }
        const mWin = trimmed.match(RE_WINDOW_LIMIT);
        if (mWin) {
          const u = UNIT_MAP_SHORT[mWin[2].toLowerCase()] || mWin[2];
          return raw.replace(trimmed, () => mWin[1] + ' ' + u + '限额');
        }
        const mRel = trimmed.match(RE_REL_TIME);
        if (mRel) {
          const unit = REL_UNIT_MAP[mRel[2].toLowerCase()] || mRel[2];
          return raw.replace(trimmed, () => mRel[1] + ' ' + unit + '前');
        }
        if (RE_UPDATES_COUNT.test(trimmed)) return raw.replace(RE_UPDATES_COUNT, '$1 条进展');
        if (RE_FILES_CHANGED.test(trimmed)) return raw.replace(RE_FILES_CHANGED, '$1 个文件更改');
        if (RE_TOOLS.test(trimmed)) return raw.replace(RE_TOOLS, '$1 个工具');
        if (RE_DEMOTED.test(trimmed)) return raw.replace(RE_DEMOTED, '$1 项已精简');
        if (RE_EXCLUDED.test(trimmed)) return raw.replace(RE_EXCLUDED, '$1 项已排除');
        if (RE_TOOLS_EXCLUDED.test(trimmed)) return raw.replace(RE_TOOLS_EXCLUDED, '$1 个工具已排除');
        if (RE_ACTIVE_CONVS.test(trimmed)) return raw.replace(RE_ACTIVE_CONVS, '$1 个活动对话');
        if (RE_PROJECTS_COUNT.test(trimmed)) return raw.replace(RE_PROJECTS_COUNT, '$1 个项目');
        if (RE_CALLS_MB.test(trimmed)) return raw.replace(RE_CALLS_MB, '$1 次通话 · $2');
        return null;
      }

      const firstUpper = trimmed[0].toUpperCase();
      if (firstUpper === 'S') {
        if (RE_SEE_ALL.test(trimmed)) return raw.replace(RE_SEE_ALL, '查看全部 ($1)');
        if (RE_SHOW_BREAKDOWNS.test(trimmed)) return raw.replace(RE_SHOW_BREAKDOWNS, '展开明细 ($1 项)');
        if (RE_SHOW_MORE_SUBAGENTS.test(trimmed)) return raw.replace(RE_SHOW_MORE_SUBAGENTS, '显示另外 $1 个子智能体');
        if (RE_SEARCH_GOOGLE.test(trimmed)) return raw.replace(RE_SEARCH_GOOGLE, (_, q) => '使用 Google 搜索“' + q + '”');
        if (!isInHeaderOrBreadcrumb(contextEl)) {
          const mSearch = trimmed.match(RE_EPHEMERAL_ACTIVE);
          if (mSearch) {
            const noun = EPHEMERAL_NOUN_MAP[mSearch[2].toLowerCase()];
            const out = noun ? EPHEMERAL_VERB_MAP[mSearch[1]] + noun : EPHEMERAL_VERB_MAP[mSearch[1]] + ' ' + mSearch[2];
            return raw.replace(trimmed, () => out);
          }
        }
      } else if (firstUpper === 'P') {
        if (RE_PERM_DELETE.test(trimmed)) {
          return raw.replace(RE_PERM_DELETE, (_, target, cnt) => '永久删除 ' + target + ' 及其包含的 ' + cnt + ' 个活动对话。');
        }
      } else if (firstUpper === 'W' || firstUpper === 'M') {
        const mNamed = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamed) {
          const pZh = NAMED_PERIOD_MAP[mNamed[1].toLowerCase()] || mNamed[1];
          return raw.replace(trimmed, () => pZh + '限额，' + formatCompactDurationZh(mNamed[2]) + '后重置');
        }
        if (firstUpper === 'W') {
          if (RE_WORKED_FOR_UPDATES.test(trimmed)) {
            return raw.replace(RE_WORKED_FOR_UPDATES, (_, dur, cnt) => '已工作 ' + dur.trim() + ' · ' + cnt + ' 条进展');
          }
          if (RE_WORKED_FOR.test(trimmed)) return raw.replace(RE_WORKED_FOR, '已工作 $1');
        }
      } else if (firstUpper === 'T') {
        if (RE_THOUGHT_FOR.test(trimmed)) return raw.replace(RE_THOUGHT_FOR, '已思考 $1');
        if (RE_THINKING_FOR.test(trimmed)) return raw.replace(RE_THINKING_FOR, '正在思考 $1');
        if (RE_DELETE_RECORDINGS_CONFIRM.test(trimmed)) {
          return raw.replace(
            RE_DELETE_RECORDINGS_CONFIRM,
            '将从本机删除 $1 条通话录音（$2），删除后无法恢复。'
          );
        }
      } else if (firstUpper === 'E' || firstUpper === 'R' || firstUpper === 'L') {
        if (firstUpper === 'R') {
          const mResets = trimmed.match(RE_RESETS_IN);
          if (mResets) {
            return raw.replace(trimmed, () => formatCompactDurationZh(mResets[1]) + '后重置');
          }
        }
        if (RE_EPHEMERAL_SUMMARY.test(trimmed)) {
          const translatedSummary = trimmed
            .split(/,\s*/)
            .map((part) => translateEphemeralClause(part))
            .join('、');
          return raw.replace(trimmed, () => translatedSummary);
        }
        const inHdr = isInHeaderOrBreadcrumb(contextEl);
        if (!inHdr) {
          const mActive = trimmed.match(RE_EPHEMERAL_ACTIVE);
          if (mActive) {
            const noun = EPHEMERAL_NOUN_MAP[mActive[2].toLowerCase()];
            const out = noun ? EPHEMERAL_VERB_MAP[mActive[1]] + noun : EPHEMERAL_VERB_MAP[mActive[1]] + ' ' + mActive[2];
            return raw.replace(trimmed, () => out);
          }
        }
        if (firstUpper === 'R') {
          if (RE_RUNNING_FOR.test(trimmed)) {
            return raw.replace(RE_RUNNING_FOR, '已运行 $1');
          }
          if (!inHdr && RE_RUNNING_CMD.test(trimmed)) {
            return raw.replace(RE_RUNNING_CMD, (_, cmd) => '正在运行 ' + cmd);
          }
        }
      } else if (firstUpper === 'D') {
        const mNamedD = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamedD) {
          const pZh = NAMED_PERIOD_MAP[mNamedD[1].toLowerCase()] || mNamedD[1];
          return raw.replace(trimmed, () => pZh + '限额，' + formatCompactDurationZh(mNamedD[2]) + '后重置');
        }
        if (RE_DELETED_RECORDINGS.test(trimmed)) {
          return raw.replace(RE_DELETED_RECORDINGS, '已删除 $1 条录音 ($2)');
        }
      } else if (firstUpper === 'U') {
        const mUpd = trimmed.match(RE_UPDATED_AT);
        if (mUpd) {
          return raw.replace(trimmed, () => formatUpdatedAtZh(mUpd[1], mUpd[2]));
        }
      } else if (firstUpper === 'Z') {
        if (RE_ZIPPING_FOLDER.test(trimmed)) {
          return raw.replace(RE_ZIPPING_FOLDER, (_, folder) => '正在打包 ' + folder + '…');
        }
      } else if (firstUpper === 'Y') {
        const mPlan = trimmed.match(RE_YOUR_PLAN);
        if (mPlan) {
          return raw.replace(trimmed, () => '当前方案：' + mPlan[1].trim());
        }
        const mUsed = trimmed.match(RE_USED_LIMIT);
        if (mUsed) {
          const degreeMap = { some: '部分', all: '全部', most: '大部分' };
          const typeMap = { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日' };
          const degree = degreeMap[mUsed[1].toLowerCase()] || mUsed[1];
          const type = typeMap[mUsed[2].toLowerCase()] || mUsed[2];
          const timeStr = mUsed[3]
            .replace(/\.$/, '')
            .replace(/(\d+)\s*days?/gi, '$1 天')
            .replace(/(\d+)\s*hours?/gi, '$1 小时')
            .replace(/(\d+)\s*minutes?/gi, '$1 分钟')
            .replace(/(\d+)\s*seconds?/gi, '$1 秒')
            .replace(/,\s*/g, ' ')
            .trim();
          return '已使用' + degree + type + '配额，将在 ' + timeStr + ' 后完全重置。';
        }
        const mNotUsed = trimmed.match(RE_NOT_USED_LIMIT);
        if (mNotUsed) {
          const typeMap = { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日' };
          const type = typeMap[mNotUsed[1].toLowerCase()] || mNotUsed[1];
          return '尚未使用任何' + type + '配额。';
        }
      } else if (firstUpper === 'A') {
        const mCred = trimmed.match(RE_AVAILABLE_AI_CREDITS);
        if (mCred) {
          return raw.replace(trimmed, () => '可用 AI 点数：' + mCred[1].trim());
        }
      }

      if ((firstUpper === 'S' || firstUpper === 'L') && trimmed.length < 160) {
        const mSignedIn = trimmed.match(RE_SIGNED_IN_AS);
        if (mSignedIn) {
          return raw.replace(trimmed, () => '当前登录身份：' + mSignedIn[1].trim());
        }
      }
      if (firstUpper === 'C' && trimmed.length < 160) {
        const mConnAs = trimmed.match(RE_CONNECTED_AS);
        if (mConnAs) {
          return raw.replace(trimmed, () => '已关联帐户：' + mConnAs[1].trim());
        }
      }
      if (trimmed.length < 180 && /:\s*signed\s+in\s+as\s+/i.test(trimmed)) {
        const mProvSigned = trimmed.match(RE_PROVIDER_SIGNED_IN_AS);
        if (mProvSigned) {
          return raw.replace(trimmed, () => mProvSigned[1].trim() + '：已登录为 ' + mProvSigned[2].trim());
        }
      }
      if ((firstUpper === 'H' || firstUpper === 'W' || firstUpper === 'G') && trimmed.endsWith('?') && trimmed.length < 120) {
        const mHey = firstUpper === 'H' ? trimmed.match(RE_HOME_HEY_BUILD) : null;
        if (mHey) {
          const name = mHey[1].trim();
          const zh = name.toLowerCase() === 'there' ? '您好，今天准备构建什么项目？' : '您好，' + name + '，今天准备构建什么项目？';
          return raw.replace(trimmed, () => zh);
        }
        const mWel = firstUpper === 'W' ? trimmed.match(RE_HOME_WELCOME_BACK) : null;
        if (mWel) {
          return raw.replace(trimmed, () => '欢迎回来，' + mWel[1].trim() + '，准备从何处继续？');
        }
        const mGood = firstUpper === 'G' ? trimmed.match(RE_HOME_GOOD_TO_SEE) : null;
        if (mGood) {
          return raw.replace(trimmed, () => '您好，' + mGood[1].trim() + '，接下来准备处理什么任务？');
        }
      }
      if (
        (firstUpper === 'G' || firstUpper === 'W' || firstUpper === 'P') &&
        trimmed.length < 260 &&
        /:\s*(?:Included\s+by|Installed\s+in)\s+/i.test(trimmed)
      ) {
        const mSrcPath = trimmed.match(RE_CUSTOMIZATION_SOURCE_PATH);
        if (mSrcPath) {
          const scopeZh = CUSTOMIZATION_SCOPE_MAP[mSrcPath[1].toLowerCase()] || mSrcPath[1];
          const pathStr = mSrcPath[3].trim();
          const out = /^included/i.test(mSrcPath[2]) ? scopeZh + '：由 ' + pathStr + ' 引入' : scopeZh + '：安装于 ' + pathStr;
          return raw.replace(trimmed, () => out);
        }
      }

      if (firstUpper === 'S' && trimmed.length < 240) {
        const mSideStart = trimmed.match(RE_STARTED_SIDE_QUOTE);
        if (mSideStart) {
          const quote = mSideStart[2].trim();
          const zh = mSideStart[1] === 'during' ? '发起于「' + quote + '」期间' : '发起自「' + quote + '」';
          return raw.replace(trimmed, () => zh);
        }
      }

      if (trimmed.length < 40 && firstUpper === 'E') {
        const mExit = trimmed.match(RE_EXITED_CODE_ONLY);
        if (mExit) {
          return raw.replace(trimmed, () => '退出码 ' + mExit[1] + (mExit[2] ? '。' : ''));
        }
      }
      if (trimmed.length < 240 && trimmed.includes('Exited with code')) {
        const mSumExit = trimmed.match(RE_SUMMARY_EXITED_CODE);
        if (mSumExit) {
          return raw.replace(trimmed, () => mSumExit[1].trim() + ' · 退出码 ' + mSumExit[2]);
        }
      }

      // 4. 服务端动态下发的时效性文案（模型排期下线、分流说明与复合日期尾句拼装）
      if ((firstUpper === 'L' || firstUpper === 'R' || firstUpper === 'D') && trimmed.length < 64) {
        const mLeave = trimmed.match(RE_LEAVING_ON_DATE);
        if (mLeave) {
          const dateZh = formatEnDateZh(mLeave[1]);
          if (dateZh) {
            return raw.replace(trimmed, () => '将于 ' + dateZh + '下线' + (mLeave[2] ? '。' : ''));
          }
        }
      }
      if (trimmed.length < 180 && /will\s+be\s+(?:removed|retired|deprecated)\b/i.test(trimmed)) {
        const mRem = trimmed.match(RE_WILL_BE_REMOVED_ON);
        if (mRem) {
          const dateZh = formatEnDateZh(mRem[3]);
          if (dateZh) {
            const fromPart = mRem[2] ? '从 ' + mRem[2] + ' ' : '';
            const out = mRem[1].trim() + ' 将于 ' + dateZh + fromPart + '下线' + (mRem[4] ? '。' : '');
            return raw.replace(trimmed, () => out);
          }
        }
      }
      if (trimmed.length < 220 && trimmed.includes('offload routine steps to')) {
        const mOff = trimmed.match(RE_MODEL_OFFLOAD_DESC);
        if (mOff && mOff[1].trim().toLowerCase() === mOff[3].trim().toLowerCase()) {
          const out =
            '可将常规步骤分流至 ' +
            mOff[2].trim() +
            ' 处理的 ' +
            mOff[1].trim() +
            ' 模型，在保持同级质量的同时降低 Token 消耗' +
            (mOff[4] ? '。' : '');
          return raw.replace(trimmed, () => out);
        }
      }
      if (trimmed.length < 280 && /\.\s+(?:Leaving|Retiring|Deprecated|Removing)\s+on\s+/i.test(trimmed)) {
        const mComp = trimmed.match(RE_COMPOUND_LEAVING_TAIL);
        if (mComp) {
          const tailZh = computeTextTranslation(mComp[2], contextEl);
          if (tailZh) {
            const headZh = computeTextTranslation(mComp[1], contextEl);
            if (headZh) {
              const cleanHead = headZh.trim().replace(/[。.]+$/, '');
              return raw.replace(trimmed, () => cleanHead + '，' + tailZh.trim());
            }
          }
        }
      }

      const lastCh = trimmed.charCodeAt(trimmed.length - 1);
      if (lastCh === 116 || lastCh === 84) {
        const mModLim = trimmed.match(RE_MODEL_NAMED_LIMIT);
        if (mModLim) {
          const pZh = NAMED_PERIOD_MAP[mModLim[2].toLowerCase()] || mModLim[2];
          return raw.replace(trimmed, () => mModLim[1].trim() + ' ' + pZh + '限额');
        }
      }

      return null;
    }

    // ============================================================================
    // 原生未命中静默收集器（直接复用汉化引擎判定出口，过滤隐藏节点与动态用户数据）
    // ============================================================================
    const COLLECTOR_MAX_SEEN = 2500;
    const COLLECTOR_MAX_ITEMS = 600;
    const COLLECTOR_DYNAMIC_DATA_SELECTOR =
      '[data-testid="conversation-row-sidebar"], [data-testid="conversation-row-history"], [data-testid="project-row"], [data-testid="project-header"], [data-testid="project-selector-item"], [data-testid="branch-repo-label"], [data-testid="breadcrumb-segment"], [data-testid="branch-pill-trigger"], [data-testid="project-branch-picker"], [data-testid="project-selector-trigger"], [data-testid="model-selector-trigger"], [data-testid^="settings-nav-item-"], [data-testid="agent-response"], [data-testid="agent-loading"], [data-testid="artifact-card-header"], [data-testid="menu-option-label"], [data-testid="side-question-tab-header-name"], [data-testid="side-question-tab-header-title"], [aria-label^="Conversation turn "], [aria-label^="Turn "], [data-ag-orig-aria-label^="Conversation turn "], [data-ag-orig-aria-label^="Turn "], kbd, samp, code, pre, .monaco-editor, .xterm, [data-markdown-root]';
    const RE_COLLECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;
    const RE_COLLECT_URL_OR_PATH =
      /^(https?:\/\/|mailto:|file:\/\/|vscode-|plugin:|data:|[A-Za-z]:\\|\/[\w.@~-]+\/|~\/|\.\.?\/)/i;
    const RE_COLLECT_EMAIL_IN_TEXT = /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
    const RE_COLLECT_EMBEDDED_PATH =
      /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|private|mnt|opt)\/[\w.@~-]+|~\/[\w.@~-])/;
    const RE_COLLECT_FILENAME =
      /^[\w.-]+\.(js|mjs|cjs|ts|tsx|jsx|json|md|rs|py|go|css|html|toml|yaml|yml|sh|ps1|cmd|exe|dll|db|sqlite|png|svg|jpg|webp|pdf|lock)$/i;
    const RE_COLLECT_NON_WORD = /^[\d.,:%+\-–—/*=()<>[\]|·•\s]+$/;
    const RE_COLLECT_VER_OR_UNIT =
      /^(?:v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?|\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB|ms|s|sec|m|min|h|hr|d|w|mo|y|px|%|tok\/s|t\/s))$/i;
    const RE_COLLECT_SHORTCUT =
      /^(?:(?:(?:Ctrl|Cmd|Command|Shift|Alt|Option|Meta|Win|Super|⌘|⌃|⌥|⇧)\s*(?:\+|\s)\s*)+[A-Za-z0-9F]+|[⌘⌃⌥⇧]+[A-Za-z0-9]+)$/i;
    const RE_COLLECT_MODEL_PROPER_NAME =
      /^(?:Gemini|Claude|GPT|Llama|Mistral|DeepSeek|Qwen|Gemma|o[134])\s+[A-Za-z0-9 .+-]+(?:\s*\((?:High|Medium|Low|Extra|Thinking|Fast|Preview|Experimental|Alpha|Beta)\))?$/i;
    const RE_COLLECT_TAILWIND_LIST =
      /^(?:!?[a-z0-9-]+(?:\/[a-z0-9-]+)?(?::[a-z0-9-/[\].%!]+)*\s+)+!?[a-z0-9-]+(?:\/[a-z0-9-]+)?(?::[a-z0-9-/[\].%!]+)*$/;
    const RE_COLLECT_INTERNAL_NOISE =
      /\b(google3|buganizer|critique|adex|elmo\s+composite|jetski|cider|citc|gcert|watchword|push_def|pushdef|git-on-borg|cog\s+workspace|cog\s+repository|fig\s+workspace|fig\s+share|abfs\s+workspace|corp\s+password|go\/[a-z0-9-]+)\b/i;

    const collectorSeen = new Set();
    const collectorItems = new Map();
    const knownServerModelLabels = new Set();

    function looksLikeCollectibleUiEnglish(trimmed) {
      if (!trimmed || trimmed.length < 2 || trimmed.length > 260) return false;
      if (/[\r\n\t]/.test(trimmed)) return false;
      if (!RE_HAS_ALPHA.test(trimmed)) return false;
      if (RE_HAS_CJK.test(trimmed)) return false;
      if (SKIP_EXACT.has(trimmed)) return false;
      if (knownServerModelLabels.has(trimmed)) return false;
      if (RE_COLLECT_UUID.test(trimmed)) return false;
      if (RE_COLLECT_URL_OR_PATH.test(trimmed)) return false;
      if (RE_COLLECT_EMAIL_IN_TEXT.test(trimmed)) return false;
      if (RE_COLLECT_EMBEDDED_PATH.test(trimmed)) return false;
      if (RE_COLLECT_FILENAME.test(trimmed)) return false;
      if (RE_COLLECT_NON_WORD.test(trimmed)) return false;
      if (RE_COLLECT_VER_OR_UNIT.test(trimmed)) return false;
      if (RE_COLLECT_SHORTCUT.test(trimmed)) return false;
      if (RE_COLLECT_INTERNAL_NOISE.test(trimmed)) return false;
      if (RE_COLLECT_MODEL_PROPER_NAME.test(trimmed) && !/\b(limit|will\s+be|leaving|offload|quota|credits?)\b/i.test(trimmed)) {
        return false;
      }
      if (!/\s/.test(trimmed)) {
        // 单一词元：排除全小写标识符、camelCase、snake_case、路径与特殊符号词元
        if (/^[a-z]/.test(trimmed) || /[a-z][A-Z]/.test(trimmed) || /[_/:\\@#=$]/.test(trimmed)) {
          return false;
        }
      } else if (
        RE_COLLECT_TAILWIND_LIST.test(trimmed) &&
        /(?:^|\s)(?:!?h-|!?w-|min-h-|max-h-|p-|px-|py-|pt-|pb-|pl-|pr-|m-|mx-|my-|gap-|bg-|text-|border-|rounded|flex|grid|items-|justify-|sticky|overflow-|group-hover\/|focus-visible:)/.test(
          trimmed
        )
      ) {
        return false;
      }
      return true;
    }

    function isElementVisibleForCollector(el) {
      if (!el || el.nodeType !== 1 || !el.isConnected) return false;
      if (el.closest('[hidden], [aria-hidden="true"], [data-ag-i18n-ignore]')) return false;
      if (el.closest(COLLECTOR_DYNAMIC_DATA_SELECTOR)) return false;
      if (typeof el.checkVisibility === 'function') {
        try {
          if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
        } catch (e) {}
      }
      return true;
    }

    function describeCollectorLandmark(el, attrName) {
      if (!el || !el.closest) {
        return { location: '对话工作区与工具栏', uiRole: '界面文案', domContext: '主窗口界面元素' };
      }
      const suffix = attrName ? '（属性 ' + attrName + '）' : '';
      const tag = el.tagName ? el.tagName.toLowerCase() : 'span';
      const testIdEl = el.closest('[data-testid]');
      const testIdHint = testIdEl ? ' · #' + testIdEl.getAttribute('data-testid') : '';
      const uiRole =
        attrName === 'placeholder'
          ? '输入框占位符'
          : attrName === 'title' || attrName === 'aria-label'
          ? '悬浮/无障碍提示'
          : el.closest('button, [role="button"], [role="menuitem"], [role="option"]')
          ? '按钮 / 菜单项'
          : el.closest('h1, h2, h3, h4, [role="heading"], [role="tab"]')
          ? '标题 / 标签'
          : '界面文案';

      const dialog = el.closest('[role="dialog"]');
      if (dialog) {
        const h = dialog.querySelector('h1, h2, h3, [role="heading"]');
        const hNode = h && h.firstChild;
        const rawTitle = h
          ? String((hNode && origTextMap.get(hNode)?.origRaw) || h.textContent || '')
              .trim()
              .slice(0, 40)
          : '';
        const loc = /permission|sandbox|allowlist/i.test(rawTitle)
          ? '系统设置 · 权限与安全'
          : /model|quota|usage/i.test(rawTitle)
          ? '系统设置 · 模型与配额'
          : /voice|dictation|audio/i.test(rawTitle)
          ? '系统设置 · 语音与听写'
          : /shortcut|keybinding/i.test(rawTitle)
          ? '系统设置 · 快捷键'
          : /browser/i.test(rawTitle)
          ? '系统设置 · 内置浏览器与数据'
          : /setting|general|appearance|account/i.test(rawTitle)
          ? '系统设置 · 常规与外观'
          : '通用按钮、状态与弹窗';
        return {
          location: loc,
          uiRole,
          domContext: '弹出对话框' + (rawTitle ? '「' + rawTitle + '」' : '') + '内的 <' + tag + '>' + testIdHint + suffix
        };
      }
      if (el.closest('[data-testid="side-question-tab-content"]')) {
        return { location: '支线提问（旁路）', uiRole, domContext: '右侧支线提问面板 <' + tag + '>' + testIdHint + suffix };
      }
      if (el.closest('[id="antigravity.agentSidePanelInputBox"]')) {
        return { location: '对话工作区与工具栏', uiRole, domContext: '输入框与底部工具栏 <' + tag + '>' + testIdHint + suffix };
      }
      if (el.closest('aside, nav, [data-testid*="sidebar"]')) {
        return { location: '侧边栏与对话列表', uiRole, domContext: '左侧边栏导航区域 <' + tag + '>' + testIdHint + suffix };
      }
      if (el.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')) {
        return { location: '通用按钮、状态与弹窗', uiRole, domContext: '展开菜单或悬浮气泡 <' + tag + '>' + testIdHint + suffix };
      }
      if (el.closest('header')) {
        return { location: '对话工作区与工具栏', uiRole, domContext: '顶部标题栏 <' + tag + '>' + testIdHint + suffix };
      }
      return { location: '对话工作区与工具栏', uiRole, domContext: '主界面 <' + tag + '>' + testIdHint + suffix };
    }

    function normalizeMissedKeyAndNote(trimmed) {
      if (trimmed.length < 280 && /\.\s+(?:Leaving|Retiring|Deprecated|Removing)\s+on\s+/i.test(trimmed)) {
        const mComp = trimmed.match(RE_COMPOUND_LEAVING_TAIL);
        if (mComp && computeTextTranslation(mComp[2], null)) {
          return {
            key: mComp[1].trim(),
            extraNote: '（原句含动态时效尾句「' + mComp[2].trim() + '」，仅需收录前半句基础说明即可自动拼装）'
          };
        }
      }
      return { key: trimmed, extraNote: '' };
    }

    function recordMissedDomCandidate(rawStr, el, attrName) {
      if (!rawStr || !el) return;
      const trimmed = String(rawStr).trim();
      if (!trimmed) return;
      const seenKey = (attrName ? attrName + ':' : 'T:') + trimmed;
      if (collectorSeen.has(seenKey)) return;
      if (collectorSeen.size >= COLLECTOR_MAX_SEEN) return;
      collectorSeen.add(seenKey);

      if (!isElementVisibleForCollector(el)) return;
      const norm = normalizeMissedKeyAndNote(trimmed);
      const targetKey = norm.key;
      if (collectorItems.has(targetKey)) return;
      if (typeof DICT[targetKey] === 'string' || SKIP_EXACT.has(targetKey)) return;
      if (!looksLikeCollectibleUiEnglish(targetKey)) return;
      if (collectorItems.size >= COLLECTOR_MAX_ITEMS) return;

      const lm = describeCollectorLandmark(el, attrName);
      collectorItems.set(targetKey, {
        key: targetKey,
        location: lm.location,
        uiRole: lm.uiRole,
        domContext: lm.domContext + norm.extraNote,
        source: 'dom-engine',
        firstSeenAt: new Date().toISOString()
      });
    }

    function probeServerModelsIntoCollector() {
      let checkedCount = 0;
      try {
        const rootEl = document.getElementById('root') || (document.body && document.body.firstElementChild);
        const fk =
          rootEl &&
          Object.keys(rootEl).find((k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
        const rootFiber = fk ? rootEl[fk] : null;
        if (!rootFiber) return 0;

        const seenModelStr = new Set();
        const candidates = [];
        const collectConfigs = (arr) => {
          if (!Array.isArray(arr) || arr.length === 0 || arr.length > 80) return;
          if (!arr[0] || typeof arr[0] !== 'object' || !('tagTitle' in arr[0] || 'tagDescription' in arr[0])) return;
          for (let i = 0; i < arr.length; i++) {
            const item = arr[i];
            if (!item || typeof item !== 'object') continue;
            const lbl = String(item.label || item.displayName || '').trim();
            if (lbl) {
              knownServerModelLabels.add(lbl);
              if (collectorItems.has(lbl)) collectorItems.delete(lbl);
            }
            const tt = String(item.tagTitle || '').trim();
            const td = String(item.tagDescription || '').trim();
            if (tt && !seenModelStr.has('T:' + tt)) {
              seenModelStr.add('T:' + tt);
              candidates.push({ raw: tt, role: '服务端模型徽章', model: lbl });
            }
            if (td && !seenModelStr.has('D:' + td)) {
              seenModelStr.add('D:' + td);
              candidates.push({ raw: td, role: '服务端模型说明', model: lbl });
            }
            if (Array.isArray(item.contextWindowOptions)) {
              for (let j = 0; j < item.contextWindowOptions.length; j++) {
                const opt = item.contextWindowOptions[j];
                const od = String((opt && opt.description) || '').trim();
                if (od && !seenModelStr.has('C:' + od)) {
                  seenModelStr.add('C:' + od);
                  candidates.push({ raw: od, role: '服务端上下文说明', model: lbl });
                }
              }
            }
          }
        };

        const q = [rootFiber];
        let steps = 0;
        while (q.length > 0 && steps < 4000) {
          steps++;
          const f = q.shift();
          if (!f) continue;
          if (f.memoizedProps && typeof f.memoizedProps === 'object') {
            const pKeys = Object.keys(f.memoizedProps);
            for (let i = 0; i < pKeys.length; i++) {
              const v = f.memoizedProps[pKeys[i]];
              if (!v || typeof v !== 'object') continue;
              if (Array.isArray(v)) collectConfigs(v);
              else {
                if (v.models) collectConfigs(v.models);
                if (v.clientModelConfigs) collectConfigs(v.clientModelConfigs);
                if (v.modelConfigs) collectConfigs(v.modelConfigs);
                if (v.userStatus && v.userStatus.cascadeModelConfigData) {
                  collectConfigs(v.userStatus.cascadeModelConfigData.clientModelConfigs);
                }
              }
            }
          }
          if (f.memoizedState) {
            let s = f.memoizedState;
            let sc = 0;
            while (s && sc < 15) {
              sc++;
              const v = s.memoizedState;
              if (v && typeof v === 'object') {
                if (Array.isArray(v)) collectConfigs(v);
                else {
                  if (v.clientModelConfigs) collectConfigs(v.clientModelConfigs);
                  if (v.cascadeModelConfigData) collectConfigs(v.cascadeModelConfigData.clientModelConfigs);
                  if (v.userStatus && v.userStatus.cascadeModelConfigData) {
                    collectConfigs(v.userStatus.cascadeModelConfigData.clientModelConfigs);
                  }
                }
              }
              s = s.next;
            }
          }
          if (f.child) q.push(f.child);
          if (f.sibling) q.push(f.sibling);
        }

        for (let i = 0; i < candidates.length; i++) {
          const c = candidates[i];
          checkedCount++;
          if (SKIP_EXACT.has(c.raw)) continue;
          if (computeTextTranslation(c.raw, null) !== null) continue;
          const norm = normalizeMissedKeyAndNote(c.raw);
          const targetKey = norm.key;
          if (SKIP_EXACT.has(targetKey) || typeof DICT[targetKey] === 'string') continue;
          if (!looksLikeCollectibleUiEnglish(targetKey)) continue;
          collectorItems.set(targetKey, {
            key: targetKey,
            location: '系统设置 · 模型与配额',
            uiRole: c.role,
            domContext:
              '服务端动态下发配置' + (c.model ? '（关联模型：' + c.model + '）' : '') + norm.extraNote,
            source: 'server-model',
            firstSeenAt: (collectorItems.get(targetKey) && collectorItems.get(targetKey).firstSeenAt) || new Date().toISOString()
          });
        }
      } catch (e) {}
      return checkedCount;
    }

    function scanVisibleAndMissedNow() {
      const visibleDictKeys = new Set();
      if (document.body) {
        const walker = document.createTreeWalker(
          document.body,
          NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
          {
            acceptNode(node) {
              if (node.nodeType === 1) {
                if (node.matches && node.matches(EXCLUDE_SELECTOR)) {
                  if (
                    (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') &&
                    canTranslateElementAttrs(node) &&
                    isElementVisibleForCollector(node)
                  ) {
                    for (const attr of ['title', 'placeholder', 'aria-label']) {
                      const orig = node.getAttribute('data-ag-orig-' + attr) || node.getAttribute(attr);
                      if (!orig) continue;
                      const t = orig.trim();
                      if (!t) continue;
                      if (Object.prototype.hasOwnProperty.call(DICT, t) || SKIP_EXACT.has(t)) {
                        visibleDictKeys.add(t);
                      } else if (
                        !(attr === 'aria-label' && SKIP_ARIA_LABEL_VALUES.has(t)) &&
                        resolveAttrTranslation(t, node) === null
                      ) {
                        recordMissedDomCandidate(t, node, attr);
                      }
                    }
                  }
                  return NodeFilter.FILTER_REJECT;
                }
                if (isElementVisibleForCollector(node)) {
                  for (const attr of ['title', 'placeholder', 'aria-label']) {
                    const orig = node.getAttribute('data-ag-orig-' + attr) || node.getAttribute(attr);
                    if (!orig) continue;
                    const t = orig.trim();
                    if (!t) continue;
                    if (Object.prototype.hasOwnProperty.call(DICT, t) || SKIP_EXACT.has(t)) {
                      visibleDictKeys.add(t);
                    } else if (
                      !(attr === 'aria-label' && SKIP_ARIA_LABEL_VALUES.has(t)) &&
                      resolveAttrTranslation(t, node) === null
                    ) {
                      recordMissedDomCandidate(t, node, attr);
                    }
                  }
                }
                return NodeFilter.FILTER_SKIP;
              }
              return NodeFilter.FILTER_ACCEPT;
            }
          }
        );
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const el = node.parentElement;
          if (!el) continue;
          const rec = origTextMap.get(node);
          if (rec && rec.mergedRun) {
            if (node.previousSibling && node.previousSibling.nodeType === 3) continue;
            const run = collectAdjacentTextRun(node);
            let combinedOrig = '';
            for (let i = 0; i < run.length; i++) {
              combinedOrig += getTextNodeOrigRaw(run[i]) || '';
            }
            const ct = combinedOrig.trim();
            if (ct && (Object.prototype.hasOwnProperty.call(DICT, ct) || SKIP_EXACT.has(ct))) {
              if (isElementVisibleForCollector(el)) visibleDictKeys.add(ct);
            }
            continue;
          }
          if (!rec && ((node.previousSibling && node.previousSibling.nodeType === 3) || (node.nextSibling && node.nextSibling.nodeType === 3))) {
            if (node.previousSibling && node.previousSibling.nodeType === 3) continue;
            const run = collectAdjacentTextRun(node);
            let combinedOrig = '';
            for (let i = 0; i < run.length; i++) {
              combinedOrig += getTextNodeOrigRaw(run[i]) || '';
            }
            const ct = combinedOrig.trim();
            if (!ct) continue;
            if (Object.prototype.hasOwnProperty.call(DICT, ct) || SKIP_EXACT.has(ct)) {
              if (isElementVisibleForCollector(el)) visibleDictKeys.add(ct);
            } else if (computeTextTranslation(combinedOrig, el) === null) {
              recordMissedDomCandidate(combinedOrig, el, '');
            }
            continue;
          }
          const origRaw = rec ? rec.origRaw : node.nodeValue;
          if (!origRaw) continue;
          const t = origRaw.trim();
          if (!t) continue;
          if (Object.prototype.hasOwnProperty.call(DICT, t) || SKIP_EXACT.has(t)) {
            if (isElementVisibleForCollector(el)) visibleDictKeys.add(t);
          } else if (!rec && computeTextTranslation(origRaw, el) === null) {
            recordMissedDomCandidate(origRaw, el, '');
          }
        }
      }
      const serverModelCheckedCount = probeServerModelsIntoCollector();
      return {
        patchVersion: window.__ag_patch_version || PATCH_VERSION,
        missed: Array.from(collectorItems.values()),
        visibleKeys: Array.from(visibleDictKeys),
        serverModelCheckedCount
      };
    }

    function pruneResolvedCollectorItems() {
      collectorSeen.clear();
      for (const k of Array.from(collectorItems.keys())) {
        if (
          Object.prototype.hasOwnProperty.call(DICT, k) ||
          SKIP_EXACT.has(k) ||
          computeTextTranslation(k, null) !== null
        ) {
          collectorItems.delete(k);
        }
      }
    }

    window.__ag_i18n_collector = {
      getMissed: function () {
        return Array.from(collectorItems.values());
      },
      scanNow: scanVisibleAndMissedNow,
      clear: function (keys) {
        if (!Array.isArray(keys)) {
          collectorItems.clear();
          collectorSeen.clear();
          return;
        }
        for (let i = 0; i < keys.length; i++) {
          const k = String(keys[i] || '').trim();
          if (k) collectorItems.delete(k);
        }
      }
    };

    function getTextNodeOrigRaw(node) {
      const currentVal = node.nodeValue;
      const rec = origTextMap.get(node);
      return rec && rec.lastVal === currentVal ? rec.origRaw : currentVal;
    }

    function collectAdjacentTextRun(node) {
      let start = node;
      while (start.previousSibling && start.previousSibling.nodeType === 3) {
        start = start.previousSibling;
      }
      const run = [];
      for (let cur = start; cur && cur.nodeType === 3; cur = cur.nextSibling) {
        run.push(cur);
      }
      return run;
    }

    function translateAdjacentTextRun(node) {
      const run = collectAdjacentTextRun(node);
      if (run.length <= 1) return false;

      const activeVer = window.__ag_patch_version || PATCH_VERSION;
      let allFresh = true;
      for (let i = 0; i < run.length; i++) {
        const r = origTextMap.get(run[i]);
        if (!r || !r.mergedRun || r.lastVal !== run[i].nodeValue || r.ver !== activeVer) {
          allFresh = false;
          break;
        }
      }
      if (allFresh) return true;

      const origParts = new Array(run.length);
      let combinedOrig = '';
      for (let i = 0; i < run.length; i++) {
        const part = getTextNodeOrigRaw(run[i]) || '';
        origParts[i] = part;
        combinedOrig += part;
      }

      const parentEl = node.parentElement;
      const combinedNext = combinedOrig ? computeTextTranslation(combinedOrig, parentEl) : null;
      if (combinedNext !== null) {
        origTextMap.set(run[0], { origRaw: origParts[0], lastVal: combinedNext, ver: activeVer, mergedRun: true });
        if (run[0].nodeValue !== combinedNext) {
          run[0].nodeValue = combinedNext;
        }
        for (let i = 1; i < run.length; i++) {
          origTextMap.set(run[i], { origRaw: origParts[i], lastVal: '', ver: activeVer, mergedRun: true });
          if (run[i].nodeValue !== '') {
            run[i].nodeValue = '';
          }
        }
        return true;
      }

      // 整句未命中时：还原旧的合并/单节点翻译，避免把 React 拆分的短词片段（如 "No "）误翻成半中半英
      for (let i = 0; i < run.length; i++) {
        const r = origTextMap.get(run[i]);
        if (r && r.lastVal === run[i].nodeValue) {
          run[i].nodeValue = r.origRaw;
          origTextMap.delete(run[i]);
        }
      }
      if (combinedOrig) {
        recordMissedDomCandidate(combinedOrig, parentEl, '');
      }
      return true;
    }

    function translateTextNode(node) {
      const hasAdjText =
        (node.previousSibling && node.previousSibling.nodeType === 3) ||
        (node.nextSibling && node.nextSibling.nodeType === 3);
      if (hasAdjText && translateAdjacentTextRun(node)) {
        return;
      }

      const currentVal = node.nodeValue;
      if (!currentVal) return;

      const activeVer = window.__ag_patch_version || PATCH_VERSION;
      const rec = origTextMap.get(node);
      if (rec && rec.lastVal === currentVal && rec.ver === activeVer) {
        return;
      }
      const origRaw = rec && rec.lastVal === currentVal ? rec.origRaw : currentVal;

      const nextVal = computeTextTranslation(origRaw, node.parentElement);
      if (nextVal !== null) {
        origTextMap.set(node, { origRaw, lastVal: nextVal, ver: activeVer });
        if (node.nodeValue !== nextVal) {
          node.nodeValue = nextVal;
        }
      } else {
        if (rec && rec.lastVal === currentVal) {
          node.nodeValue = origRaw;
          origTextMap.delete(node);
        }
        recordMissedDomCandidate(origRaw, node.parentElement, '');
      }
    }

    function translateSingleAttr(el, attrName, origDataAttr, customResolver) {
      const verProp = '__ag_attr_ver_' + attrName;
      const lastDataAttr = origDataAttr + '-last';
      const cur = el.getAttribute(attrName);
      if (!cur) {
        if (el.hasAttribute(origDataAttr)) el.removeAttribute(origDataAttr);
        if (el.hasAttribute(lastDataAttr)) el.removeAttribute(lastDataAttr);
        delete el[verProp];
        return;
      }
      const activeVer = window.__ag_patch_version || PATCH_VERSION;
      const savedOrig = el.getAttribute(origDataAttr);
      const savedLast = el.getAttribute(lastDataAttr);
      if (savedOrig !== null && savedLast === cur && el[verProp] === activeVer) {
        return;
      }
      const origVal = savedOrig !== null && savedLast === cur ? savedOrig : cur;
      const trimmed = origVal.trim();
      const shouldSkipAttr = attrName === 'aria-label' && SKIP_ARIA_LABEL_VALUES.has(trimmed);
      const nextVal = shouldSkipAttr
        ? null
        : customResolver
        ? customResolver(trimmed, el)
        : typeof DICT[trimmed] === 'string'
        ? DICT[trimmed]
        : null;
      if (typeof nextVal === 'string') {
        if (savedOrig !== origVal) el.setAttribute(origDataAttr, origVal);
        if (savedLast !== nextVal) el.setAttribute(lastDataAttr, nextVal);
        el[verProp] = activeVer;
        if (cur !== nextVal) {
          el.setAttribute(attrName, nextVal);
        }
      } else {
        if (savedOrig !== null && savedLast === cur) {
          el.setAttribute(attrName, savedOrig);
        }
        if (savedOrig !== null) el.removeAttribute(origDataAttr);
        if (savedLast !== null) el.removeAttribute(lastDataAttr);
        el[verProp] = activeVer;
        if (!shouldSkipAttr) {
          recordMissedDomCandidate(trimmed, el, attrName);
        }
      }
    }

    function resolveAttrTranslation(atrim, el) {
      if (SKIP_EXACT.has(atrim)) return null;
      if (typeof DICT[atrim] === 'string') return resolveContextualDictTranslation(atrim, el, DICT[atrim]);
      const mModel = atrim.match(RE_ARIA_MODEL);
      if (mModel) {
        const mName = mModel[1].trim();
        if (mName === 'Select model') return '模型，当前：选择模型';
        return '模型，当前：' + mName;
      }
      const lookupPerm = (s) => {
        if (s && s.toLowerCase() === 'default') return '敏感确认';
        return DICT[s] || DICT[s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()] || s;
      };
      const mPermSel = atrim.match(RE_ARIA_PERM_SEL);
      if (mPermSel) {
        const pMode = mPermSel[1].trim();
        return '权限模式，当前：' + lookupPerm(pMode);
      }
      const mPermFixed = atrim.match(RE_ARIA_PERM_FIXED);
      if (mPermFixed) {
        const pMode = mPermFixed[1].trim();
        const rawNote = (mPermFixed[2] || mPermFixed[3] || '').trim();
        if (!rawNote) {
          return '权限模式：' + lookupPerm(pMode);
        }
        const mappedNote =
          rawNote.toLowerCase() === 'cannot be changed mid-conversation'
            ? '对话中途无法更改'
            : DICT[rawNote] || computeTextTranslation(rawNote, el) || rawNote;
        return '权限模式：' + lookupPerm(pMode) + '（' + mappedNote + '）';
      }
      const mTurn = atrim.match(RE_ARIA_TURN);
      if (mTurn) {
        if (mTurn[3] && mTurn[4]) {
          return '第 ' + mTurn[3] + ' / ' + mTurn[4] + ' 轮对话';
        }
        const roleZh = mTurn[2].toLowerCase() === 'user' ? '用户' : '智能体';
        return '第 ' + mTurn[1] + ' 轮对话（' + roleZh + '）';
      }
      const mOlder = atrim.match(RE_ARIA_LOAD_OLDER);
      if (mOlder) {
        if (mOlder[4] && mOlder[5]) {
          return '正在加载更早的消息…（当前显示 ' + mOlder[4] + ' / ' + mOlder[5] + '）';
        }
        if (mOlder[2] && mOlder[3]) {
          return '加载更早的消息（当前显示 ' + mOlder[2] + ' / ' + mOlder[3] + '）';
        }
        return '加载更早的 ' + mOlder[1] + ' 轮对话';
      }
      const mNoOlder = atrim.match(RE_ARIA_NO_MORE_OLDER);
      if (mNoOlder) {
        return '已无更早消息（当前显示 ' + mNoOlder[1] + ' / ' + mNoOlder[2] + '）';
      }
      const mStepPlan = atrim.match(RE_ARIA_STEP_PLAN);
      if (mStepPlan) {
        return '计划：已完成 ' + mStepPlan[1] + ' / ' + mStepPlan[2] + ' 步';
      }
      const mVoiceDot = atrim.match(RE_ARIA_VOICE_DOT);
      if (mVoiceDot) {
        return mVoiceDot[1] + '，第 ' + mVoiceDot[2] + ' / ' + mVoiceDot[3] + ' 个音色';
      }
      const mBranch = atrim.match(RE_ARIA_BRANCH);
      if (mBranch) {
        const bName = mBranch[1].trim();
        return '分支，当前：' + (bName === 'Select branch' ? '选择分支' : bName);
      }
      const mProj = atrim.match(RE_ARIA_PROJECT);
      if (mProj) {
        const pName = mProj[1].trim();
        return '选择项目，当前：' + (pName === 'No project' || pName === 'No Project' ? '未关联项目' : pName);
      }
      const mLoc = atrim.match(RE_ARIA_LOCATION);
      if (mLoc) {
        const locName = mLoc[1].trim();
        const mappedLoc =
          locName === 'This Computer' ? '本机' : locName === 'Remote' ? '远程' : DICT[locName] || locName;
        return '智能体运行位置，当前：' + mappedLoc;
      }
      const mVer = atrim.match(RE_ARIA_VERSION);
      if (mVer) {
        return '版本 ' + mVer[1].trim();
      }
      return computeTextTranslation(atrim, el);
    }

    function translateElementAttrs(el) {
      if (!el || el.nodeType !== 1) return;
      translateSingleAttr(el, 'title', 'data-ag-orig-title', resolveAttrTranslation);
      translateSingleAttr(el, 'placeholder', 'data-ag-orig-placeholder', resolveAttrTranslation);
      translateSingleAttr(el, 'aria-label', 'data-ag-orig-aria-label', resolveAttrTranslation);
    }

    const walkerFilter = {
      acceptNode(node) {
        if (node.nodeType === 1) {
          if (node.hasAttribute && node.hasAttribute('data-markdown-root') && !node.hasAttribute('data-ag-i18n-allow')) {
            if (!maybeAllowSystemMarkdownRoot(node)) {
              const canCache = !node.closest('[data-testid="system-message-row"]') || !!node.querySelector('p');
              if (canCache && node.isConnected) {
                immutableTextExclCache.set(node, true);
              }
              return NodeFilter.FILTER_REJECT;
            }
          }
          if (node.matches && node.matches(EXCLUDE_SELECTOR)) {
            if (node.isConnected && node.matches(TEXT_IMMUTABLE_EXCLUDE_SELECTOR)) {
              immutableTextExclCache.set(node, true);
            }
            if (
              (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') &&
              canTranslateElementAttrs(node) &&
              (node.hasAttribute('title') || node.hasAttribute('aria-label') || node.hasAttribute('placeholder'))
            ) {
              translateElementAttrs(node);
            }
            return NodeFilter.FILTER_REJECT;
          }
          if (
            node.hasAttribute &&
            (node.hasAttribute('title') || node.hasAttribute('aria-label') || node.hasAttribute('placeholder'))
          ) {
            translateElementAttrs(node);
          }
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    };

    function scanAndTranslate(root = document.body) {
      if (!root) return;
      if (root.nodeType === 3) {
        if (root.parentElement && !isExcludedElement(root.parentElement)) {
          translateTextNode(root);
        }
        return;
      }
      if (root.nodeType !== 1) return;
      if (isExcludedElement(root)) {
        if (
          (root.tagName === 'INPUT' || root.tagName === 'TEXTAREA') &&
          canTranslateElementAttrs(root) &&
          (root.hasAttribute('title') || root.hasAttribute('aria-label') || root.hasAttribute('placeholder'))
        ) {
          translateElementAttrs(root);
        }
        return;
      }

      if (
        root.hasAttribute &&
        (root.hasAttribute('title') || root.hasAttribute('aria-label') || root.hasAttribute('placeholder'))
      ) {
        translateElementAttrs(root);
      }

      const walker = document.createTreeWalker(
        root,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        walkerFilter
      );
      while (walker.nextNode()) {
        translateTextNode(walker.currentNode);
      }
    }

    scanBodyFn = scanAndTranslate;

    const dirtyRoots = new Set();
    let pending = false;
    let fallbackTimer = null;
    let flushRafId = 0;

    function flushTranslations() {
      pending = false;
      flushRafId = 0;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (!MODULES.i18n || !i18nHasDict || dirtyRoots.size === 0) {
        dirtyRoots.clear();
        return;
      }

      if (dirtyRoots.size > 200) {
        dirtyRoots.clear();
        try {
          scanAndTranslate(document.body);
        } catch (e) {}
        return;
      }

      const roots = Array.from(dirtyRoots);
      const rootSet = new Set(roots);
      dirtyRoots.clear();

      for (let i = 0; i < roots.length; i++) {
        const r = roots[i];
        if (!r || !r.isConnected) continue;
        let covered = false;
        for (let p = r.parentNode; p; p = p.parentNode) {
          if (rootSet.has(p)) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          try {
            scanAndTranslate(r);
          } catch (e) {}
        }
      }
    }

    function scheduleFlush() {
      if (pending) return;
      pending = true;
      flushRafId = requestAnimationFrame(flushTranslations);
      fallbackTimer = setTimeout(flushTranslations, 80);
    }

    function stopI18nEngine(shouldRestore) {
      pending = false;
      dirtyRoots.clear();
      if (flushRafId) {
        try { cancelAnimationFrame(flushRafId); } catch (e) {}
        flushRafId = 0;
      }
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (window.__ag_i18n_observer) {
        try { window.__ag_i18n_observer.disconnect(); } catch (e) {}
        window.__ag_i18n_observer = null;
      }
      if (shouldRestore && document.body) {
        restoreAllTranslations(document.body);
      }
    }

    function startI18nEngine(optionalDict, optionalSkip) {
      if (optionalDict && typeof optionalDict === 'object') {
        const keys = Object.keys(optionalDict);
        if (keys.length > 0) {
          DICT = Object.assign(Object.create(null), optionalDict);
          window.__ag_i18n_dict = DICT;
          i18nHasDict = true;
        }
      }
      if (Array.isArray(optionalSkip)) {
        SKIP_EXACT = new Set(optionalSkip.map((s) => String(s)));
        window.__ag_i18n_skip = SKIP_EXACT;
        if (SKIP_EXACT.size > 0) i18nHasDict = true;
      }
      pruneResolvedCollectorItems();
      stopI18nEngine(false);
      if (!i18nHasDict) return false;
      window.__ag_i18n_observer = new MutationObserver((mutations) => {
        if (!MODULES.i18n) return;
        const batchSafeSet = new Set();
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (m.type === 'characterData') {
            const t = m.target;
            if (t && t.parentElement && !isExcludedElement(t.parentElement, batchSafeSet)) {
              dirtyRoots.add(t);
            }
          } else if (m.type === 'attributes') {
            const el = m.target;
            if (el && el.nodeType === 1 && canTranslateElementAttrs(el, batchSafeSet)) {
              try {
                translateElementAttrs(el);
              } catch (e) {}
            }
          } else if (m.type === 'childList' && m.addedNodes.length > 0) {
            if (m.target && m.target.nodeType === 1 && isExcludedElement(m.target, batchSafeSet)) {
              continue;
            }
            for (let j = 0; j < m.addedNodes.length; j++) {
              const n = m.addedNodes[j];
              if (n.nodeType === 1 || n.nodeType === 3) {
                dirtyRoots.add(n);
              }
            }
          }
        }
        if (dirtyRoots.size > 0) {
          scheduleFlush();
        }
      });

      if (document.body) {
        document.querySelectorAll('[data-testid="menu-option-label"]').forEach((el) => restoreAllTranslations(el));
        scanAndTranslate(document.body);
        try {
          window.__ag_i18n_observer.observe(document.body, I18N_OBS_OPTS);
        } catch (e) {}
      }
      return true;
    }

    window.__ag_i18n_has_dict = function () {
      return i18nHasDict;
    };

    window.__ag_set_i18n_enabled = function (enabled, optionalDict, optionalSkip) {
      if (enabled) {
        return startI18nEngine(optionalDict, optionalSkip);
      }
      stopI18nEngine(true);
      return true;
    };

    window.__ag_cleanup_fns.push(() => {
      stopI18nEngine(false);
    });

    if (MODULES.i18n) {
      startI18nEngine();
    } else if (document.body) {
      // 若用户在配置中关闭了 i18n 模块，实时将已翻译的文本与属性还原为原始英文
      restoreAllTranslations(document.body);
    }
  }
