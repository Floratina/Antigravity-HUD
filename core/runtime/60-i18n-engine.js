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

  function normalizeAppI18nLocale(raw) {
    if (typeof raw === 'string' && raw.trim()) {
      const low = raw.trim().toLowerCase();
      if (low === 'off' || low === 'none' || low === 'native' || low === 'disabled') return 'off';
      if (low === 'zh-cn' || low === 'zh' || low === 'zh-hans' || low === 'zh_cn') return 'zh-CN';
      if (low === 'zh-hk' || low === 'zh-hant' || low === 'zh-tw' || low === 'zh_hk' || low === 'zh_tw') return 'zh-HK';
      if (low === 'ja' || low === 'ja-jp' || low === 'ja_jp' || low === 'jp') return 'ja';
      if (low === 'en' || low === 'en-us' || low === 'en-gb' || low === 'en_us' || low === 'en_gb') return 'off';
    }
    return 'off';
  }

  function isAppI18nLocaleDisabled(loc) {
    return !loc || loc === 'off' || loc === 'en';
  }

  const hasBootDictObj = Boolean(boot.i18nDict && typeof boot.i18nDict === 'object');
  const hasBootDictEntries = hasBootDictObj && Object.keys(boot.i18nDict).length > 0;
  let ACTIVE_LOCALE =
    typeof boot.appLanguage === 'string'
      ? normalizeAppI18nLocale(boot.appLanguage)
      : hasBootDictEntries
      ? normalizeAppI18nLocale(typeof boot.language === 'string' ? boot.language : 'zh-CN')
      : 'off';
  let i18nDictEpoch = 1;
  let DICT = isAppI18nLocaleDisabled(ACTIVE_LOCALE)
    ? Object.create(null)
    : Object.assign(Object.create(null), boot.i18nDict || {});
  let SKIP_EXACT = isAppI18nLocaleDisabled(ACTIVE_LOCALE)
    ? new Set()
    : new Set(Array.isArray(boot.i18nSkip) ? boot.i18nSkip.map((s) => String(s)) : []);
  let LOADED_DICT_LOCALE = !isAppI18nLocaleDisabled(ACTIVE_LOCALE) && hasBootDictObj ? ACTIVE_LOCALE : '';
  window.__ag_i18n_dict = DICT;
  window.__ag_i18n_skip = SKIP_EXACT;
  window.__ag_i18n_locale = ACTIVE_LOCALE;
  let i18nHasDict = !isAppI18nLocaleDisabled(ACTIVE_LOCALE) && (Object.keys(DICT).length > 0 || SKIP_EXACT.size > 0 || Boolean(LOADED_DICT_LOCALE));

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
    const RE_HAS_CJK = /[\u3040-\u30ff\u3400-\u9fff]/;
    const RE_PURE_ALPHA = /^\s*[a-zA-Z]+\s*$/;
    const RE_HAS_ALPHA = /[a-zA-Z]/;
    const RE_REL_TIME = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y|yr|yrs)\s+ago$/i;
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

    const LOCALE_PACKS = {
      'zh-CN': {
        relUnit: { s: '秒', sec: '秒', secs: '秒', m: '分钟', min: '分钟', mins: '分钟', h: '小时', hr: '小时', hrs: '小时', d: '天', w: '周', mo: '个月', y: '年', yr: '年', yrs: '年' },
        unitShort: { s: '秒', m: '分钟', h: '小时', d: '天', w: '周', mo: '个月', y: '年', yr: '年' },
        namedPeriod: { weekly: '每周', daily: '每日', monthly: '每月' },
        lessThan1m: '不到 1 分钟',
        durUnits: { d: ' 天', h: ' 小时', m: ' 分钟', s: ' 秒' },
        agoFmt: (n, u) => n + ' ' + u + '前',
        pctLeft: '$1% 剩余',
        pctUsed: '已用 $1%',
        winLimitComb: (n, u, dur) => n + ' ' + u + '限额，' + dur + '后重置',
        winLimit: (n, u) => n + ' ' + u + '限额',
        namedLimitComb: (p, dur) => p + '限额，' + dur + '后重置',
        modelNamedLimit: (m, p) => m + ' ' + p + '限额',
        resetsIn: (dur) => dur + '后重置',
        updatesCnt: '$1 条进展',
        filesChanged: '$1 个文件更改',
        toolsCnt: '$1 个工具',
        toolsEnabled: '已启用 $1 个工具',
        toolsDisabled: '已停用 $1 个工具',
        tasksRunning: '$1 个任务运行中',
        repliesCnt: '$1 条回复',
        attachedCnt: '$1 个附件',
        commentsCnt: '$1 条评论',
        availableCnt: '$1 次可用',
        tokenRatioPct: (a, b, p) => a + ' / ' + b + ' Token (' + p + ')',
        parenTokensPct: (t, p) => '(' + t + ' Token) ' + p,
        tokensOf: (a, b) => a + ' / ' + b + ' Token',
        labelTokens: (lbl, t) => lbl + '：' + t + ' Token',
        demotedCnt: '$1 项已精简',
        excludedCnt: '$1 项已排除',
        toolsExcluded: '$1 个工具已排除',
        activeConvs: '$1 个活动对话',
        activeAndArchivedConvs: '$1 个活动对话和 $2 个已归档对话',
        projectsCnt: '$1 个项目',
        callsMb: '$1 次通话 · $2',
        seeAll: '查看全部 ($1)',
        showAllN: '显示全部 ($1)',
        showNMore: '展开另外 $1 项',
        seeNMore: (n, noun) => (noun ? '查看另外 ' + n + ' 项' + noun : '查看另外 ' + n + ' 项'),
        seeMoreIn: (cat) => '查看更多「' + cat + '」',
        skillsAndRulesNoun: '技能与规则',
        resetCleared: '恢复已清理项 ($1)',
        hideNonAdminN: '隐藏非管理员项 ($1)',
        importChromeCookiesN: (n) => '从 Chrome 导入 Cookie (' + n + ')',
        stillThinkingSec: '仍在思考（$1 秒）',
        zoomResetFit: (p) => '当前缩放 ' + p + '%，点击适应窗口',
        savedGeminiKeyEnd: (end) => '已保存尾号为 ' + end + ' 的 Gemini API 密钥',
        useBankedResetLeft: (n) => '使用储备重置（剩余 ' + n + ' 次）',
        noSettingsMatch: (q) => '未找到匹配“' + q + '”的设置',
        noMessagesMatching: (q, inLoaded) => '未找到匹配“' + q + '”的消息' + (inLoaded ? '（仅限已加载消息）。' : '。'),
        alwaysNotOfferedApp: (app) => '不为 ' + app + ' 提供“始终允许”选项：该应用可访问消息、文件或网页。',
        youreInControlFinish: (app) => '已交由您接管，智能体已暂停。请在 ' + app + ' 中完成操作，如需继续请发消息告知智能体。',
        sensitiveWaitingOpen: (app) => '有一项敏感操作等待确认，请打开 ' + app + ' 进行批准或自行接管。',
        alreadyTurnedOn: (perm) => '已开启' + (perm === 'Screen Recording' ? '屏幕录制' : ' ' + perm) + '？',
        errArtifactsFrom: (s) => '错误：此处无法查看来自' + (s === 'remote' ? '远程' : s === 'cloud' ? '云端' : ' ' + s + ' ') + '对话的构建产物。',
        permDelAllAgents: (ag) => {
          const mid = RE_HAS_CJK.test(ag) ? ag : ' ' + ag + ' ';
          const tail = RE_HAS_CJK.test(ag) ? ag : ' ' + ag;
          return (
            '这将永久删除您的全部' +
            mid +
            '对话、项目、计划任务、已连接插件及设置，并停止所有正在运行的智能体，操作不可撤销。桌面应用与 Google 帐户中的数据不受影响，之后仍可继续使用' +
            tail +
            '。'
          );
        },
        replaceCredTitle: (isVar, name) => (isVar ? '替换环境变量：' : '替换密钥：') + name,
        addCredTitle: (isVar, name) => (isVar ? '添加环境变量：' : '添加网络密钥：') + name,
        pluginLabel: (id) => '插件：' + id,
        envReservedErr: (k, isKey) => '环境变量“' + k + '”为系统保留项，不可使用，请更换其他' + (isKey ? '键名。' : '名称。'),
        envInUseErr: (k, usedBy, isKey, isDelete) =>
          '环境变量“' +
          k +
          '”已在当前作用范围内被' +
          usedBy +
          '占用，请更换其他' +
          (isKey ? '键名' : '名称') +
          '，或' +
          (isDelete ? '删除' : '替换') +
          '现有凭据。',
        noServerPortSurf: (port, surf) =>
          (surf === 'cloud' ? '云端' : surf === 'remote' ? '远程' : surf + ' ') +
          '工作区内没有服务正在监听端口 ' +
          port +
          '。请先启动服务（或让智能体代为启动）后再重试。',
        resumeWsPort: (port) => '请恢复该对话以重新启动工作区，随后在端口 ' + port + ' 启动服务并重试。',
        previewNoRespPort: (port) => '端口 ' + port + ' 上的预览未响应。',
        nothingOnPort: (port) => '端口 ' + port + ' 上没有正在运行的服务',
        roleSpawnedFrom: (r) => (r === 'Worker' ? '工作节点 · 衍生自' : r + ' · 衍生自'),
        showBreakdowns: '展开明细 ($1 项)',
        showMoreSubagents: '显示另外 $1 个子智能体',
        searchGoogle: (q) => '使用 Google 搜索“' + q + '”',
        permDelete: (t, c) => '永久删除 ' + t + ' 及其包含的 ' + c + ' 个活动对话。',
        workedUpdates: (d, c) => '已工作 ' + d + ' · ' + c + ' 条进展',
        workedFor: '已工作 $1',
        thoughtFor: '已思考 $1',
        thinkingFor: '正在思考 $1',
        runningFor: '已运行 $1',
        runningCmd: (cmd) => '正在运行 ' + cmd,
        deleteRecConfirm: '将从本机删除 $1 条通话录音（$2），删除后无法恢复。',
        deletedRec: '已删除 $1 条录音 ($2)',
        zipping: (f) => '正在打包 ' + f + '…',
        yourPlan: (p) => '当前方案：' + p,
        availCredits: (c) => '可用 AI 点数：' + c,
        usedDegree: { some: '部分', all: '全部', most: '大部分' },
        usedType: { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日' },
        usedLimitFmt: (deg, tp, tm) => '已使用' + deg + tp + '配额，将在 ' + tm + ' 后完全重置。',
        notUsedLimitFmt: (tp) => '尚未使用任何' + tp + '配额。',
        signedInAs: (u) => '当前登录身份：' + u,
        connectedAs: (u) => '已关联帐户：' + u,
        provSignedInAs: (p, u) => p + '：已登录为 ' + u,
        heyThere: '您好，今天准备构建什么项目？',
        heyName: (n) => '您好，' + n + '，今天准备构建什么项目？',
        welcomeBack: (n) => '欢迎回来，' + n + '，准备从何处继续？',
        goodToSee: (n) => '您好，' + n + '，接下来准备处理什么任务？',
        scope: { global: '全局', workspace: '工作区', project: '项目' },
        includedBy: (sc, p) => sc + '：由 ' + p + ' 引入',
        installedIn: (sc, p) => sc + '：安装于 ' + p,
        startedDuring: (q) => '发起于「' + q + '」期间',
        startedFrom: (q) => '发起自「' + q + '」',
        exitedCode: (c, dot) => '退出码 ' + c + (dot ? '。' : ''),
        sumExitedCode: (s, c) => s + ' · 退出码 ' + c,
        dateYmd: (y, m, d) => y + ' 年 ' + m + ' 月 ' + d + ' 日',
        dateMd: (m, d) => m + ' 月 ' + d + ' 日',
        updatedAtTime: (t) => '更新于 ' + t,
        updatedAtMdTime: (m, d, t) => '更新于 ' + m + '月' + d + '日 ' + t,
        updatedAtRaw: (d, t) => '更新于 ' + d + ' ' + t,
        leavingOn: (dt, dot) => '将于 ' + dt + '下线' + (dot ? '。' : ''),
        willBeRemoved: (m, fr, dt, dot) => m + ' 将于 ' + dt + (fr ? '从 ' + fr + ' ' : '') + '下线' + (dot ? '。' : ''),
        offloadDesc: (m1, m2, dot) => '可将常规步骤分流至 ' + m2 + ' 处理的 ' + m1 + ' 模型，在保持同级质量的同时降低 Token 消耗' + (dot ? '。' : ''),
        ephemeralClause: {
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
        },
        ephemeralVerbPast: { explored: '已浏览', edited: '已编辑', ran: '已运行' },
        ephemeralCountNoun: { file: '个文件', files: '个文件', artifact: '个构建产物', artifacts: '个构建产物', command: '条命令', commands: '条命令' },
        ephemeralVerbActive: { Editing: '正在编辑', Reading: '正在读取', Listing: '正在列出', Searching: '正在搜索' },
        ephemeralNoun: {
          file: '文件',
          files: '文件',
          artifact: '构建产物',
          artifacts: '构建产物',
          'file and artifact': '文件与构建产物',
          'files and artifact': '文件与构建产物',
          'file and artifacts': '文件与构建产物',
          'files and artifacts': '文件与构建产物'
        },
        ctx: {
          planBase: '计划', planDialog: '订阅方案',
          defaultGlobal: '全局默认', defaultPerm: '敏感确认',
          viewBase: '视图', viewBtn: '查看',
          typeBase: '类型', typeVerb: '键入',
          actionsBase: '操作', actionsQuick: '快捷指令',
          machineBase: '整机', machineCloud: '运行主机',
          blockedBase: ['已受阻', '已阻塞'], blockedPerm: '已受限',
          whenWorking: '，适用于', noWord: '否',
          inThisProject: '当前项目', inThisWorkspace: '当前工作区',
          voiceLater: '中更改。', toastMenuEnd: '菜单）。', useVoice: (v) => '使用 ' + v
        },
        attr: {
          modelSelect: '模型，当前：选择模型',
          modelCur: (m) => '模型，当前：' + m,
          permCur: (p) => '权限模式，当前：' + p,
          permFixed: (p) => '权限模式：' + p,
          permFixedNote: (p, n) => '权限模式：' + p + '（' + n + '）',
          midConvNote: '对话中途无法更改',
          turnOf: (a, b) => '第 ' + a + ' / ' + b + ' 轮对话',
          turnBy: (n, isUser) => '第 ' + n + ' 轮对话（' + (isUser ? '用户' : '智能体') + '）',
          loadingOlder: (a, b) => '正在加载更早的消息…（当前显示 ' + a + ' / ' + b + '）',
          loadOlderShow: (a, b) => '加载更早的消息（当前显示 ' + a + ' / ' + b + '）',
          loadOlderTurns: (n) => '加载更早的 ' + n + ' 轮对话',
          noMoreOlder: (a, b) => '已无更早消息（当前显示 ' + a + ' / ' + b + '）',
          stepPlan: (a, b) => '计划：已完成 ' + a + ' / ' + b + ' 步',
          voiceDot: (v, a, b) => v + '，第 ' + a + ' / ' + b + ' 个音色',
          branchSel: '选择分支',
          branchCur: (b) => '分支，当前：' + b,
          projNone: '未关联项目',
          projCur: (p) => '选择项目，当前：' + p,
          locLocal: '本机', locRemote: '远程',
          locCur: (l) => '智能体运行位置，当前：' + l,
          version: (v) => '版本 ' + v,
          pluginsIn: (s) => '「' + s + '」中的插件',
          detailsFor: (n) => '查看 ' + n + ' 详情',
          moreActionsFor: (n) => n + ' 的更多操作',
          filterSkillsRules: (f) => '筛选技能与规则：' + f,
          installItem: (n) => '安装 ' + n,
          addItem: (n) => '添加 ' + n,
          toggleItem: (n) => '切换 ' + n,
          configureItem: (n) => '配置 ' + n,
          replaceItem: (n) => '替换 ' + n,
          deleteItem: (n) => '删除 ' + n,
          openItem: (n) => '打开 ' + n,
          removeItem: (n) => '移除 ' + n,
          signInSurf: (n, s) => '登录 ' + n + '（' + s + '）'
        }
      },
      'zh-HK': {
        relUnit: { s: '秒', sec: '秒', secs: '秒', m: '分鐘', min: '分鐘', mins: '分鐘', h: '小時', hr: '小時', hrs: '小時', d: '天', w: '週', mo: '個月', y: '年', yr: '年', yrs: '年' },
        unitShort: { s: '秒', m: '分鐘', h: '小時', d: '天', w: '週', mo: '個月', y: '年', yr: '年' },
        namedPeriod: { weekly: '每週', daily: '每日', monthly: '每月' },
        lessThan1m: '不到 1 分鐘',
        durUnits: { d: ' 天', h: ' 小時', m: ' 分鐘', s: ' 秒' },
        agoFmt: (n, u) => n + ' ' + u + '前',
        pctLeft: '$1% 剩餘',
        pctUsed: '已用 $1%',
        winLimitComb: (n, u, dur) => n + ' ' + u + '限額，' + dur + '後重設',
        winLimit: (n, u) => n + ' ' + u + '限額',
        namedLimitComb: (p, dur) => p + '限額，' + dur + '後重設',
        modelNamedLimit: (m, p) => m + ' ' + p + '限額',
        resetsIn: (dur) => dur + '後重設',
        updatesCnt: '$1 則進展',
        filesChanged: '$1 個檔案變更',
        toolsCnt: '$1 個工具',
        toolsEnabled: '已啟用 $1 個工具',
        toolsDisabled: '已停用 $1 個工具',
        tasksRunning: '$1 個任務執行中',
        repliesCnt: '$1 則回覆',
        attachedCnt: '$1 個附件',
        commentsCnt: '$1 則評論',
        availableCnt: '$1 次可用',
        tokenRatioPct: (a, b, p) => a + ' / ' + b + ' Token (' + p + ')',
        parenTokensPct: (t, p) => '(' + t + ' Token) ' + p,
        tokensOf: (a, b) => a + ' / ' + b + ' Token',
        labelTokens: (lbl, t) => lbl + '：' + t + ' Token',
        demotedCnt: '$1 項已精簡',
        excludedCnt: '$1 項已排除',
        toolsExcluded: '$1 個工具已排除',
        activeConvs: '$1 個活動對話',
        activeAndArchivedConvs: '$1 個活動對話和 $2 個已歸檔對話',
        projectsCnt: '$1 個專案',
        callsMb: '$1 次通話 · $2',
        seeAll: '查看全部 ($1)',
        showAllN: '顯示全部 ($1)',
        showNMore: '展開另外 $1 項',
        seeNMore: (n, noun) => (noun ? '查看另外 ' + n + ' 項' + noun : '查看另外 ' + n + ' 項'),
        seeMoreIn: (cat) => '查看更多「' + cat + '」',
        skillsAndRulesNoun: '技能與規則',
        resetCleared: '恢復已清理項 ($1)',
        hideNonAdminN: '隱藏非管理員項 ($1)',
        importChromeCookiesN: (n) => '從 Chrome 匯入 Cookie (' + n + ')',
        stillThinkingSec: '仍在思考（$1 秒）',
        zoomResetFit: (p) => '目前縮放 ' + p + '%，點擊適應視窗',
        savedGeminiKeyEnd: (end) => '已儲存尾號為 ' + end + ' 的 Gemini API 金鑰',
        useBankedResetLeft: (n) => '使用儲備重設（剩餘 ' + n + ' 次）',
        noSettingsMatch: (q) => '找不到符合「' + q + '」的設定',
        noMessagesMatching: (q, inLoaded) => '找不到符合「' + q + '」的訊息' + (inLoaded ? '（僅限已載入訊息）。' : '。'),
        alwaysNotOfferedApp: (app) => '不為 ' + app + ' 提供「始終允許」選項：該應用程式可存取訊息、檔案或網頁。',
        youreInControlFinish: (app) => '已交由您接管，智能體已暫停。請在 ' + app + ' 中完成操作，如需繼續請傳送訊息告知智能體。',
        sensitiveWaitingOpen: (app) => '有一項敏感操作等待確認，請開啟 ' + app + ' 進行批准或自行接管。',
        alreadyTurnedOn: (perm) => '已開啟' + (perm === 'Screen Recording' ? '螢幕錄製' : ' ' + perm) + '？',
        errArtifactsFrom: (s) => '錯誤：此處無法查看來自' + (s === 'remote' ? '遠端' : s === 'cloud' ? '雲端' : ' ' + s + ' ') + '對話的建置產物。',
        permDelAllAgents: (ag) => {
          const mid = RE_HAS_CJK.test(ag) ? ag : ' ' + ag + ' ';
          const tail = RE_HAS_CJK.test(ag) ? ag : ' ' + ag;
          return (
            '這將永久刪除您的全部' +
            mid +
            '對話、項目、計劃任務、已連結插件及設定，並停止所有正在執行的智能體，操作無法復原。桌面應用程式與 Google 帳戶中的資料不受影響，之後仍可繼續使用' +
            tail +
            '。'
          );
        },
        replaceCredTitle: (isVar, name) => (isVar ? '替換環境變數：' : '替換密鑰：') + name,
        addCredTitle: (isVar, name) => (isVar ? '新增環境變數：' : '新增網絡密鑰：') + name,
        pluginLabel: (id) => '插件：' + id,
        envReservedErr: (k, isKey) => '環境變數「' + k + '」為系統保留項，無法使用，請更換其他' + (isKey ? '鍵名。' : '名稱。'),
        envInUseErr: (k, usedBy, isKey, isDelete) =>
          '環境變數「' +
          k +
          '」已在目前作用範圍內被' +
          usedBy +
          '佔用，請更換其他' +
          (isKey ? '鍵名' : '名稱') +
          '，或' +
          (isDelete ? '刪除' : '替換') +
          '現有憑據。',
        noServerPortSurf: (port, surf) =>
          (surf === 'cloud' ? '雲端' : surf === 'remote' ? '遠端' : surf + ' ') +
          '工作區內沒有服務正在監聽連接埠 ' +
          port +
          '。請先啟動服務（或讓智能體代為啟動）後再重試。',
        resumeWsPort: (port) => '請恢復該對話以重新啟動工作區，隨後在連接埠 ' + port + ' 啟動服務並重試。',
        previewNoRespPort: (port) => '連接埠 ' + port + ' 上的預覽未回應。',
        nothingOnPort: (port) => '連接埠 ' + port + ' 上沒有正在執行的服務',
        roleSpawnedFrom: (r) => (r === 'Worker' ? '工作節點 · 衍生自' : r + ' · 衍生自'),
        showBreakdowns: '展開明細 ($1 項)',
        showMoreSubagents: '顯示另外 $1 個子智能體',
        searchGoogle: (q) => '使用 Google 搜尋「' + q + '」',
        permDelete: (t, c) => '永久刪除 ' + t + ' 及其包含的 ' + c + ' 個活動對話。',
        workedUpdates: (d, c) => '已工作 ' + d + ' · ' + c + ' 則進展',
        workedFor: '已工作 $1',
        thoughtFor: '已思考 $1',
        thinkingFor: '正在思考 $1',
        runningFor: '已執行 $1',
        runningCmd: (cmd) => '正在執行 ' + cmd,
        deleteRecConfirm: '將從本機刪除 $1 條通話錄音（$2），刪除後無法復原。',
        deletedRec: '已刪除 $1 條錄音 ($2)',
        zipping: (f) => '正在封裝 ' + f + '…',
        yourPlan: (p) => '目前方案：' + p,
        availCredits: (c) => '可用 AI 點數：' + c,
        usedDegree: { some: '部分', all: '全部', most: '大部分' },
        usedType: { weekly: '每週', '5-hour': '5 小時', 'five-hour': '5 小時', daily: '每日' },
        usedLimitFmt: (deg, tp, tm) => '已使用' + deg + tp + '配額，將在 ' + tm + ' 後完全重設。',
        notUsedLimitFmt: (tp) => '尚未使用任何' + tp + '配額。',
        signedInAs: (u) => '目前登入身份：' + u,
        connectedAs: (u) => '已連結帳戶：' + u,
        provSignedInAs: (p, u) => p + '：已登入為 ' + u,
        heyThere: '您好，今天準備構建甚麼專案？',
        heyName: (n) => '您好，' + n + '，今天準備構建甚麼專案？',
        welcomeBack: (n) => '歡迎回來，' + n + '，準備從何處繼續？',
        goodToSee: (n) => '您好，' + n + '，接下來準備處理甚麼任務？',
        scope: { global: '全局', workspace: '工作區', project: '專案' },
        includedBy: (sc, p) => sc + '：由 ' + p + ' 引入',
        installedIn: (sc, p) => sc + '：安裝於 ' + p,
        startedDuring: (q) => '發起於「' + q + '」期間',
        startedFrom: (q) => '發起自「' + q + '」',
        exitedCode: (c, dot) => '退出碼 ' + c + (dot ? '。' : ''),
        sumExitedCode: (s, c) => s + ' · 退出碼 ' + c,
        dateYmd: (y, m, d) => y + ' 年 ' + m + ' 月 ' + d + ' 日',
        dateMd: (m, d) => m + ' 月 ' + d + ' 日',
        updatedAtTime: (t) => '更新於 ' + t,
        updatedAtMdTime: (m, d, t) => '更新於 ' + m + '月' + d + '日 ' + t,
        updatedAtRaw: (d, t) => '更新於 ' + d + ' ' + t,
        leavingOn: (dt, dot) => '將於 ' + dt + '下線' + (dot ? '。' : ''),
        willBeRemoved: (m, fr, dt, dot) => m + ' 將於 ' + dt + (fr ? '從 ' + fr + ' ' : '') + '下線' + (dot ? '。' : ''),
        offloadDesc: (m1, m2, dot) => '可將常規步驟分流至 ' + m2 + ' 處理的 ' + m1 + ' 模型，在保持同級質素的同時降低 Token 消耗' + (dot ? '。' : ''),
        ephemeralClause: {
          explored: '已瀏覽',
          'explored file': '已瀏覽檔案',
          'explored files': '已瀏覽檔案',
          'explored artifact': '已瀏覽建置產物',
          'explored artifacts': '已瀏覽建置產物',
          'explored file and artifact': '已瀏覽檔案與建置產物',
          'explored files and artifact': '已瀏覽檔案與建置產物',
          'explored file and artifacts': '已瀏覽檔案與建置產物',
          'explored files and artifacts': '已瀏覽檔案與建置產物',
          'ran command': '已執行指令',
          'ran commands': '已執行指令',
          edited: '已編輯',
          'edited file': '已編輯檔案',
          'edited files': '已編輯檔案',
          'edited artifact': '已編輯建置產物',
          'edited artifacts': '已編輯建置產物',
          'edited file and artifact': '已編輯檔案與建置產物',
          'edited files and artifact': '已編輯檔案與建置產物',
          'edited file and artifacts': '已編輯檔案與建置產物',
          'edited files and artifacts': '已編輯檔案與建置產物'
        },
        ephemeralVerbPast: { explored: '已瀏覽', edited: '已編輯', ran: '已執行' },
        ephemeralCountNoun: { file: '個檔案', files: '個檔案', artifact: '個建置產物', artifacts: '個建置產物', command: '條指令', commands: '條指令' },
        ephemeralVerbActive: { Editing: '正在編輯', Reading: '正在讀取', Listing: '正在列出', Searching: '正在搜尋' },
        ephemeralNoun: {
          file: '檔案',
          files: '檔案',
          artifact: '建置產物',
          artifacts: '建置產物',
          'file and artifact': '檔案與建置產物',
          'files and artifact': '檔案與建置產物',
          'file and artifacts': '檔案與建置產物',
          'files and artifacts': '檔案與建置產物'
        },
        ctx: {
          planBase: '計劃', planDialog: '訂閱方案',
          defaultGlobal: '全局預設', defaultPerm: '敏感確認',
          viewBase: '視圖', viewBtn: '查看',
          typeBase: '類型', typeVerb: '鍵入',
          actionsBase: '操作', actionsQuick: '快捷指令',
          machineBase: '整機', machineCloud: '執行主機',
          blockedBase: ['已受阻', '已阻塞'], blockedPerm: '已受限',
          whenWorking: '，適用於', noWord: '否',
          inThisProject: '目前專案', inThisWorkspace: '目前工作區',
          voiceLater: '中更改。', toastMenuEnd: '選單）。', useVoice: (v) => '使用 ' + v
        },
        attr: {
          modelSelect: '模型，目前：選擇模型',
          modelCur: (m) => '模型，目前：' + m,
          permCur: (p) => '權限模式，目前：' + p,
          permFixed: (p) => '權限模式：' + p,
          permFixedNote: (p, n) => '權限模式：' + p + '（' + n + '）',
          midConvNote: '對話中途無法更改',
          turnOf: (a, b) => '第 ' + a + ' / ' + b + ' 輪對話',
          turnBy: (n, isUser) => '第 ' + n + ' 輪對話（' + (isUser ? '用戶' : '智能體') + '）',
          loadingOlder: (a, b) => '正在載入較早訊息…（目前顯示 ' + a + ' / ' + b + '）',
          loadOlderShow: (a, b) => '載入較早訊息（目前顯示 ' + a + ' / ' + b + '）',
          loadOlderTurns: (n) => '載入較早的 ' + n + ' 輪對話',
          noMoreOlder: (a, b) => '已無較早訊息（目前顯示 ' + a + ' / ' + b + '）',
          stepPlan: (a, b) => '計劃：已完成 ' + a + ' / ' + b + ' 步',
          voiceDot: (v, a, b) => v + '，第 ' + a + ' / ' + b + ' 個音色',
          branchSel: '選擇分支',
          branchCur: (b) => '分支，目前：' + b,
          projNone: '未關聯專案',
          projCur: (p) => '選擇專案，目前：' + p,
          locLocal: '本機', locRemote: '遠端',
          locCur: (l) => '智能體執行位置，目前：' + l,
          version: (v) => '版本 ' + v,
          pluginsIn: (s) => '「' + s + '」中的插件',
          detailsFor: (n) => '查看 ' + n + ' 詳情',
          moreActionsFor: (n) => n + ' 的更多操作',
          filterSkillsRules: (f) => '篩選技能與規則：' + f,
          installItem: (n) => '安裝 ' + n,
          addItem: (n) => '新增 ' + n,
          toggleItem: (n) => '切換 ' + n,
          configureItem: (n) => '配置 ' + n,
          replaceItem: (n) => '替換 ' + n,
          deleteItem: (n) => '刪除 ' + n,
          openItem: (n) => '開啟 ' + n,
          removeItem: (n) => '移除 ' + n,
          signInSurf: (n, s) => '登入 ' + n + '（' + s + '）'
        }
      },
      ja: {
        relUnit: { s: '秒', sec: '秒', secs: '秒', m: '分', min: '分', mins: '分', h: '時間', hr: '時間', hrs: '時間', d: '日', w: '週間', mo: 'か月', y: '年', yr: '年', yrs: '年' },
        unitShort: { s: '秒', m: '分', h: '時間', d: '日', w: '週間', mo: 'か月', y: '年', yr: '年' },
        namedPeriod: { weekly: '週次', daily: '日次', monthly: '月次' },
        lessThan1m: '1 分未満',
        durUnits: { d: '日', h: '時間', m: '分', s: '秒' },
        agoFmt: (n, u) => n + ' ' + u + '前',
        pctLeft: '残り $1%',
        pctUsed: '$1% 使用中',
        winLimitComb: (n, u, dur) => n + u + '上限、' + dur + '後にリセット',
        winLimit: (n, u) => n + u + '上限',
        namedLimitComb: (p, dur) => p + '上限、' + dur + '後にリセット',
        modelNamedLimit: (m, p) => m + ' ' + p + '上限',
        resetsIn: (dur) => dur + '後にリセット',
        updatesCnt: '更新 $1 件',
        filesChanged: '$1 件のファイル変更',
        toolsCnt: '$1 個のツール',
        toolsEnabled: '$1 個のツールが有効',
        toolsDisabled: '$1 個のツールが無効',
        tasksRunning: '$1 件のタスクが実行中',
        repliesCnt: '返信 $1 件',
        attachedCnt: '添付 $1 件',
        commentsCnt: 'コメント $1 件',
        availableCnt: '$1 件利用可能',
        tokenRatioPct: (a, b, p) => a + ' / ' + b + ' トークン (' + p + ')',
        parenTokensPct: (t, p) => '(' + t + ' トークン) ' + p,
        tokensOf: (a, b) => a + ' / ' + b + ' トークン',
        labelTokens: (lbl, t) => lbl + ': ' + t + ' トークン',
        demotedCnt: '$1 件を縮小',
        excludedCnt: '$1 件を除外',
        toolsExcluded: '$1 個のツールを除外',
        activeConvs: 'アクティブな会話 $1 件',
        activeAndArchivedConvs: 'アクティブな会話 $1 件とアーカイブ済みの会話 $2 件',
        projectsCnt: '$1 件のプロジェクト',
        callsMb: '通話 $1 件 · $2',
        seeAll: 'すべて表示 ($1)',
        showAllN: 'すべて表示 ($1)',
        showNMore: 'さらに $1 件を表示',
        seeNMore: (n, noun) => (noun ? '他 ' + n + ' 件の' + noun + 'を表示' : '他 ' + n + ' 件を表示'),
        seeMoreIn: (cat) => '「' + cat + '」をもっと見る',
        skillsAndRulesNoun: 'スキルとルール',
        resetCleared: 'リセット ($1 件クリア済)',
        hideNonAdminN: '非管理者を非表示 ($1)',
        importChromeCookiesN: (n) => 'Chrome から Cookie をインポート (' + n + ')',
        stillThinkingSec: '思考中（$1 秒経過）',
        zoomResetFit: (p) => 'ズーム ' + p + '%、クリックで画面に合わせる',
        savedGeminiKeyEnd: (end) => '末尾 ' + end + ' の Gemini API キーを保存済',
        useBankedResetLeft: (n) => 'ストック済リセットを使用（残り ' + n + ' 回）',
        noSettingsMatch: (q) => '「' + q + '」に一致する設定はありません',
        noMessagesMatching: (q, inLoaded) => '「' + q + '」に一致するメッセージはありません' + (inLoaded ? '（読み込み済メッセージ内）。' : '。'),
        alwaysNotOfferedApp: (app) => app + ' には「常に許可」を設定できません（メッセージ、ファイル、Web にアクセス可能なため）。',
        youreInControlFinish: (app) => '操作を引き継ぎました。エージェントは停止しています。' + app + ' で操作を終えたら、続行する場合はメッセージを送ってください。',
        sensitiveWaitingOpen: (app) => '重要な操作が確認待ちです。' + app + ' を開いて承認するか引き継いでください。',
        alreadyTurnedOn: (perm) => (perm === 'Screen Recording' ? '画面収録' : perm) + 'をすでにオンにしましたか？',
        errArtifactsFrom: (s) => 'エラー: ' + (s === 'remote' ? 'リモート' : s === 'cloud' ? 'クラウド' : s) + 'の会話のアーティファクトはここでは表示できません。',
        permDelAllAgents: (ag) =>
          ag + ' の会話、プロジェクト、スケジュール済タスク、連携プラグイン、設定をすべて完全に削除し、実行中のエージェントを停止します。この操作は元に戻せません。デスクトップアプリと Google アカウントのデータは影響を受けず、引き続き ' + ag + ' を利用できます。',
        replaceCredTitle: (isVar, name) => (isVar ? '環境変数を置き換え: ' : 'シークレットを置き換え: ') + name,
        addCredTitle: (isVar, name) => (isVar ? '環境変数を追加: ' : 'ネットワークシークレットを追加: ') + name,
        pluginLabel: (id) => 'プラグイン: ' + id,
        envReservedErr: (k, isKey) => '環境変数「' + k + '」はシステムで予約されているため使用できません。別の' + (isKey ? 'キー' : '名前') + 'を指定してください。',
        envInUseErr: (k, usedBy, isKey, isDelete) =>
          '環境変数「' +
          k +
          '」はこのスコープで既に' +
          usedBy +
          'に使用されています。別の' +
          (isKey ? 'キー' : '名前') +
          'を指定するか、既存の認証情報を' +
          (isDelete ? '削除' : '置換') +
          'してください。',
        noServerPortSurf: (port, surf) =>
          (surf === 'cloud' ? 'クラウド' : surf === 'remote' ? 'リモート' : surf + ' ') +
          'ワークスペース内のポート ' +
          port +
          ' で待機中のサーバーがありません。サーバーを起動する（またはエージェントに依頼する）かしてから再試行してください。',
        resumeWsPort: (port) => '会話を再開してワークスペースを起動し、ポート ' + port + ' でサーバーを起動してから再試行してください。',
        previewNoRespPort: (port) => 'ポート ' + port + ' のプレビューが応答しませんでした。',
        nothingOnPort: (port) => 'ポート ' + port + ' で実行中のサービスはありません',
        roleSpawnedFrom: (r) => (r === 'Worker' ? 'ワーカー · 派生元:' : r + ' · 派生元:'),
        showBreakdowns: '内訳を表示 ($1 件)',
        showMoreSubagents: '他 $1 個のサブエージェントを表示',
        searchGoogle: (q) => 'Google で「' + q + '」を検索',
        permDelete: (t, c) => t + ' と含まれる ' + c + ' 件のアクティブな会話を完全に削除します。',
        workedUpdates: (d, c) => '稼働 ' + d + ' · 更新 ' + c + ' 件',
        workedFor: '稼働 $1',
        thoughtFor: '思考 $1',
        thinkingFor: '思考中 $1',
        runningFor: '実行 $1',
        runningCmd: (cmd) => '実行中: ' + cmd,
        deleteRecConfirm: 'この端末から通話録音 $1 件（$2）を削除します。元に戻せません。',
        deletedRec: '録音 $1 件を削除しました ($2)',
        zipping: (f) => f + ' を圧縮中…',
        yourPlan: (p) => '現在のプラン: ' + p,
        availCredits: (c) => '利用可能な AI クレジット: ' + c,
        usedDegree: { some: '一部', all: 'すべて', most: '大半' },
        usedType: { weekly: '週次', '5-hour': '5 時間', 'five-hour': '5 時間', daily: '日次' },
        usedLimitFmt: (deg, tp, tm) => tp + '枠の' + deg + 'を使用しました（' + tm + '後にリセット）。',
        notUsedLimitFmt: (tp) => tp + '枠はまだ使用されていません。',
        signedInAs: (u) => 'ログイン中: ' + u,
        connectedAs: (u) => '連携アカウント: ' + u,
        provSignedInAs: (p, u) => p + ': ' + u + ' としてログイン中',
        heyThere: 'こんにちは。今日は何を開発しますか？',
        heyName: (n) => 'こんにちは、' + n + ' さん。今日は何を開発しますか？',
        welcomeBack: (n) => 'おかえりなさい、' + n + ' さん。どこから再開しますか？',
        goodToSee: (n) => 'こんにちは、' + n + ' さん。次は何に取り組みますか？',
        scope: { global: 'グローバル', workspace: 'ワークスペース', project: 'プロジェクト' },
        includedBy: (sc, p) => sc + ': ' + p + ' により読み込み',
        installedIn: (sc, p) => sc + ': ' + p + ' にインストール済',
        startedDuring: (q) => '「' + q + '」の実行中に開始',
        startedFrom: (q) => '「' + q + '」から開始',
        exitedCode: (c, dot) => '終了コード ' + c + (dot ? '。' : ''),
        sumExitedCode: (s, c) => s + ' · 終了コード ' + c,
        dateYmd: (y, m, d) => y + '年' + m + '月' + d + '日',
        dateMd: (m, d) => m + '月' + d + '日',
        updatedAtTime: (t) => t + ' に更新',
        updatedAtMdTime: (m, d, t) => m + '月' + d + '日 ' + t + ' に更新',
        updatedAtRaw: (d, t) => d + ' ' + t + ' に更新',
        leavingOn: (dt, dot) => dt + 'に提供終了' + (dot ? '。' : ''),
        willBeRemoved: (m, fr, dt, dot) => m + ' は ' + dt + 'に' + (fr ? fr + ' から' : '') + '提供終了予定' + (dot ? '。' : ''),
        offloadDesc: (m1, m2, dot) => '定型ステップを ' + m2 + ' にオフロードし、同等の品質でトークン消費を抑える ' + m1 + ' モデル' + (dot ? '。' : ''),
        ephemeralClause: {
          explored: '閲覧済',
          'explored file': 'ファイルを閲覧',
          'explored files': 'ファイルを閲覧',
          'explored artifact': 'アーティファクトを閲覧',
          'explored artifacts': 'アーティファクトを閲覧',
          'explored file and artifact': 'ファイルとアーティファクトを閲覧',
          'explored files and artifact': 'ファイルとアーティファクトを閲覧',
          'explored file and artifacts': 'ファイルとアーティファクトを閲覧',
          'explored files and artifacts': 'ファイルとアーティファクトを閲覧',
          'ran command': 'コマンドを実行',
          'ran commands': 'コマンドを実行',
          edited: '編集済',
          'edited file': 'ファイルを編集',
          'edited files': 'ファイルを編集',
          'edited artifact': 'アーティファクトを編集',
          'edited artifacts': 'アーティファクトを編集',
          'edited file and artifact': 'ファイルとアーティファクトを編集',
          'edited files and artifact': 'ファイルとアーティファクトを編集',
          'edited file and artifacts': 'ファイルとアーティファクトを編集',
          'edited files and artifacts': 'ファイルとアーティファクトを編集'
        },
        ephemeralVerbPast: { explored: '閲覧:', edited: '編集:', ran: '実行:' },
        ephemeralCountNoun: { file: 'ファイル', files: 'ファイル', artifact: 'アーティファクト', artifacts: 'アーティファクト', command: 'コマンド', commands: 'コマンド' },
        ephemeralVerbActive: { Editing: '編集中:', Reading: '読込中:', Listing: '一覧取得中:', Searching: '検索中:' },
        ephemeralNoun: {
          file: 'ファイル',
          files: 'ファイル',
          artifact: 'アーティファクト',
          artifacts: 'アーティファクト',
          'file and artifact': 'ファイルとアーティファクト',
          'files and artifact': 'ファイルとアーティファクト',
          'file and artifacts': 'ファイルとアーティファクト',
          'files and artifacts': 'ファイルとアーティファクト'
        },
        ctx: {
          planBase: '計画', planDialog: '契約プラン',
          defaultGlobal: 'グローバル標準', defaultPerm: '要確認（標準）',
          viewBase: '表示', viewBtn: '開く',
          typeBase: '種類', typeVerb: '入力欄で',
          actionsBase: 'アクション', actionsQuick: 'クイック操作',
          machineBase: 'マシン', machineCloud: '実行ホスト',
          blockedBase: ['ブロック中', 'ブロック済'], blockedPerm: '制限済',
          whenWorking: ' · 対象: ', noWord: 'いいえ',
          inThisProject: 'このプロジェクト', inThisWorkspace: 'このワークスペース',
          voiceLater: 'で変更できます。', toastMenuEnd: 'メニュー）。', useVoice: (v) => v + ' を使用'
        },
        attr: {
          modelSelect: 'モデル（現在：モデルを選択）',
          modelCur: (m) => 'モデル（現在：' + m + '）',
          permCur: (p) => '権限モード（現在：' + p + '）',
          permFixed: (p) => '権限モード：' + p,
          permFixedNote: (p, n) => '権限モード：' + p + '（' + n + '）',
          midConvNote: '会話の途中では変更できません',
          turnOf: (a, b) => 'ターン ' + a + ' / ' + b,
          turnBy: (n, isUser) => 'ターン ' + n + '（' + (isUser ? 'ユーザー' : 'エージェント') + '）',
          loadingOlder: (a, b) => '過去のメッセージを読み込み中…（' + a + ' / ' + b + ' 件表示）',
          loadOlderShow: (a, b) => '過去のメッセージを読み込む（' + a + ' / ' + b + ' 件表示）',
          loadOlderTurns: (n) => '過去の ' + n + ' ターンを読み込む',
          noMoreOlder: (a, b) => 'これ以前のメッセージはありません（' + a + ' / ' + b + ' 件表示）',
          stepPlan: (a, b) => '計画：' + a + ' / ' + b + ' ステップ完了',
          voiceDot: (v, a, b) => v + '（音声 ' + a + ' / ' + b + '）',
          branchSel: 'ブランチを選択',
          branchCur: (b) => 'ブランチ（現在：' + b + '）',
          projNone: 'プロジェクト未選択',
          projCur: (p) => 'プロジェクトを選択（現在：' + p + '）',
          locLocal: 'このコンピュータ', locRemote: 'リモート',
          locCur: (l) => '実行場所（現在：' + l + '）',
          version: (v) => 'バージョン ' + v,
          pluginsIn: (s) => '「' + s + '」のプラグイン',
          detailsFor: (n) => n + ' の詳細',
          moreActionsFor: (n) => n + ' のその他の操作',
          filterSkillsRules: (f) => 'スキルとルールを絞り込み: ' + f,
          installItem: (n) => n + ' をインストール',
          addItem: (n) => n + ' を追加',
          toggleItem: (n) => n + ' を切り替え',
          configureItem: (n) => n + ' を設定',
          replaceItem: (n) => n + ' を置き換え',
          deleteItem: (n) => n + ' を削除',
          openItem: (n) => n + ' を開く',
          removeItem: (n) => n + ' を削除',
          signInSurf: (n, s) => n + '（' + s + '）にサインイン'
        }
      }
    };

    function getPack() {
      return LOCALE_PACKS[ACTIVE_LOCALE] || LOCALE_PACKS['zh-CN'];
    }

    const RE_PCT_LEFT = /^(\d+(?:\.\d+)?)%\s*left$/i;
    const RE_PCT_USED = /^(\d+(?:\.\d+)?)%\s*used$/i;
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
    const RE_TOOLS_STATE = /^(\d+)\s+tools?\s+(enabled|disabled)$/i;
    const RE_TASKS_RUNNING = /^(\d+)\s+tasks?\s+running$/i;
    const RE_REPLIES_CNT = /^(\d+)\s+repl(?:y|ies)$/i;
    const RE_ATTACHED_CNT = /^(\d+)\s+Attached$/i;
    const RE_COMMENTS_CNT = /^(\d+)\s+Comments?$/i;
    const RE_AVAILABLE_CNT = /^(\d+)\s+available$/i;
    const RE_TOKEN_RATIO_PCT = /^([\d,]+)\s*\/\s*([\d,]+)\s+tokens?\s*\(([\d.]+%)\)$/i;
    const RE_PAREN_TOKENS_PCT = /^\(([\d,]+)\s+tokens?\)\s*([\d.]+%)$/i;
    const RE_TOKENS_OF = /^([\d.,]+[kKmM]?)\s+of\s+([\d.,]+[kKmM]?)\s+tokens?$/i;
    const RE_LABEL_TOKENS = /^([A-Za-z][A-Za-z0-9 _-]{1,40}):\s*([\d,]+)\s+tokens?$/i;
    const RE_DEMOTED = /^(\d+)\s+demoted$/i;
    const RE_EXCLUDED = /^(\d+)\s+excluded$/i;
    const RE_TOOLS_EXCLUDED = /^(\d+)\s+tools?\s+excluded$/i;
    const RE_ACTIVE_CONVS = /^(\d+)\s+active\s+conversations?$/i;
    const RE_ACTIVE_AND_ARCHIVED_CONVS = /^(\d+)\s+active\s+conversations?\s+and\s+(\d+)\s+archived\s+conversations?$/i;
    const RE_UPDATES_COUNT = /^(\d+)\s+updates?$/i;
    const RE_PROJECTS_COUNT = /^(\d+)\s+projects?$/i;
    const RE_CALLS_MB = /^(\d+)\s+calls?\s*·\s*([\d.]+\s*MB)$/i;
    const RE_SEE_ALL = /^See all\s*\((\d+)\)$/i;
    const RE_SHOW_ALL_N = /^Show\s+all\s*\((\d+)\)$/i;
    const RE_SHOW_N_MORE = /^Show\s+(\d+)\s+more$/i;
    const RE_SEE_N_MORE = /^See\s+(\d+)\s+more(?:\s+(.+))?$/i;
    const RE_SEE_MORE_IN = /^See\s+more\s+in\s+(.+)$/i;
    const RE_RESET_CLEARED = /^Reset\s*\((\d+)\s+cleared\)$/i;
    const RE_HIDE_NON_ADMIN_N = /^Hide\s+non-admin\s*\((\d+)\)$/i;
    const RE_IMPORT_CHROME_COOKIES_N = /^Import\s+cookies\s+from\s+Chrome\s*\((.+)\)$/i;
    const RE_STILL_THINKING_SEC = /^Still\s+thinking,\s*(\d+)\s*seconds?$/i;
    const RE_ZOOM_RESET_FIT = /^Zoom\s+(\d+(?:\.\d+)?)%,\s*reset\s+to\s+fit$/i;
    const RE_SAVED_GEMINI_KEY_END = /^Saved\s+Gemini\s+API\s+key\s+ending\s+in\s+(\S+)$/i;
    const RE_USE_BANKED_RESET_LEFT = /^Use\s+banked\s+reset\s*\((\d+)\s+left\)$/i;
    const RE_USE_KNOWN_VOICE = /^Use\s+(Fola|Arlo|Cleo|Finn|Gero|Lora|Neno|Olin|Tari)$/;
    const RE_SEND_ACTION_HOTKEY =
      /^(Send Message|Queue Message|Send Immediately)\s+(\(?)(Enter|Ctrl\+Enter|Alt\+Enter|Cmd\+Enter|⌘⏎|⌥⏎|⏎)(\)?)$/;
    const RE_NO_SETTINGS_MATCH = /^No\s+settings\s+match\s+[“"](.+)[”"]$/i;
    const RE_NO_MESSAGES_MATCHING = /^No\s+messages\s+matching\s+[“"](.+)[”"](?:\s+(in\s+loaded\s+messages))?\.?$/i;
    const RE_ALWAYS_NOT_OFFERED_APP =
      /^Always\s+isn['’]t\s+offered\s+for\s+(.+?):\s*it\s+can\s+reach\s+your\s+messages,\s*files\s+or\s+the\s+web\.?$/i;
    const RE_YOURE_IN_CONTROL_FINISH =
      /^You['’]re\s+in\s+control\s*[—-]\s*the\s+agent\s+has\s+stopped\.\s*Finish\s+in\s+(.+?),\s*then\s+message\s+the\s+agent\s+if\s+you\s+want\s+it\s+to\s+continue\.?$/i;
    const RE_SENSITIVE_WAITING_OPEN =
      /^A\s+sensitive\s+action\s+is\s+waiting\.\s*Open\s+(.+?)\s+to\s+approve\s+or\s+take\s+over\.?$/i;
    const RE_ALREADY_TURNED_ON = /^Already\s+turned\s+on\s+(.+?)\?$/i;
    const RE_ERR_ARTIFACTS_FROM = /^Error:\s*Artifacts\s+from\s+(.+?)\s+conversations\s+are\s+not\s+available\s+here\.?$/i;
    const RE_PERM_DEL_ALL_AGENTS =
      /^This\s+permanently\s+deletes\s+all\s+of\s+your\s+(.+?)\s+conversations,\s*projects,\s*scheduled\s+tasks,\s*connected\s+plugins\s+and\s+settings,\s*and\s+stops\s+any\s+running\s+(.+?)\.\s*It\s+can['’]t\s+be\s+undone\.\s*Data\s+in\s+the\s+desktop\s+app\s+and\s+your\s+Google\s+account\s+are\s+not\s+affected.*$/i;
    const RE_REPLACE_CRED_TITLE = /^Replace\s+(secret|environment\s+variable):\s*(.+)$/i;
    const RE_ADD_CRED_TITLE = /^Add\s+(network\s+secret|environment\s+variable):\s*(.+)$/i;
    const RE_PLUGIN_PILL = /^Plugin:\s*(.+)$/;
    const RE_ENV_RESERVED_ERR =
      /^Environment\s+variable\s+"([^"]+)"\s+is\s+reserved\s+by\s+the\s+system\s+and\s+cannot\s+be\s+used\.\s*Choose\s+a\s+different\s+(key|name)\.?$/i;
    const RE_ENV_IN_USE_ERR =
      /^Environment\s+variable\s+"([^"]+)"\s+is\s+already\s+used\s+by\s+(.+?)\s+in\s+this\s+scope\.\s*Choose\s+a\s+different\s+(key|name)\s+or\s+(delete|replace)\s+the\s+existing\s+credential\.?$/i;
    const RE_NO_SERVER_PORT_SURF =
      /^No\s+server\s+is\s+listening\s+on\s+port\s+(\d+)\s+inside\s+the\s+(.+?)\s+workspace\.\s*Start\s+it,\s*or\s+ask\s+the\s+agent\s+to,\s*then\s+retry\.?$/i;
    const RE_RESUME_WS_PORT =
      /^Resume\s+the\s+conversation\s+to\s+start\s+its\s+workspace\s+again,\s*then\s+start\s+the\s+server\s+on\s+port\s+(\d+)\s+and\s+retry\.?$/i;
    const RE_PREVIEW_NO_RESP_PORT = /^The\s+preview\s+did\s+not\s+respond\s+on\s+port\s+(\d+)\.?$/i;
    const RE_NOTHING_ON_PORT = /^Nothing\s+is\s+running\s+on\s+port\s+(\d+)\.?$/i;
    const RE_ROLE_SPAWNED_FROM = /^([A-Za-z0-9 _.-]{1,64}?)\s+spawned\s+from$/;
    const RE_ATTR_PLUGINS_IN = /^Plugins\s+in\s+(.+)$/i;
    const RE_ATTR_DETAILS_FOR = /^Details\s+for\s+(.+)$/i;
    const RE_ATTR_MORE_ACTIONS_FOR = /^More\s+actions\s+for\s+(.+)$/i;
    const RE_ATTR_FILTER_SKILLS_RULES = /^Filter\s+skills\s+and\s+rules:\s*(.+)$/i;
    const RE_ATTR_INSTALL_ITEM = /^Install\s+([A-Za-z0-9][^\r\n]{0,60})$/;
    const RE_ATTR_ADD_ITEM = /^Add\s+([A-Za-z0-9][^\r\n]{0,60})$/;
    const RE_ATTR_TOGGLE_ITEM = /^Toggle\s+([A-Za-z0-9][^\r\n]{0,60})$/;
    const RE_ATTR_CONFIGURE_ITEM = /^Configure\s+([A-Za-z0-9][^\r\n]{0,80})$/;
    const RE_ATTR_REPLACE_ITEM = /^Replace\s+([A-Za-z0-9][^\r\n]{0,80})$/;
    const RE_ATTR_DELETE_ITEM = /^Delete\s+([A-Za-z0-9][^\r\n]{0,80})$/;
    const RE_ATTR_OPEN_ITEM = /^Open\s+([^\r\n]{1,120})$/;
    const RE_ATTR_REMOVE_ITEM = /^Remove\s+([^\r\n]{1,120})$/;
    const RE_ATTR_SIGN_IN_SURF = /^Sign\s+in\s+to\s+(.+?)\s*\(([^)]+)\)$/i;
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
    const RE_EPHEMERAL_COUNT_CLAUSE = /^(explored|edited|ran)\s+(\d+)\s+(files?|artifacts?|commands?)$/i;
    function translateEphemeralClause(clause) {
      const pk = getPack();
      const low = clause.trim().toLowerCase();
      if (pk.ephemeralClause[low]) return pk.ephemeralClause[low];
      const mCount = low.match(RE_EPHEMERAL_COUNT_CLAUSE);
      if (mCount) {
        return pk.ephemeralVerbPast[mCount[1]] + ' ' + mCount[2] + ' ' + pk.ephemeralCountNoun[mCount[3]];
      }
      return clause.trim();
    }
    const RE_EPHEMERAL_ACTIVE = /^(Editing|Reading|Listing|Searching)\s+(.+)$/;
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
    const RE_YOUR_PLAN = /^Your Plan:\s*([^\r\n]{1,80})$/i;
    const RE_AVAILABLE_AI_CREDITS = /^Available AI Credits:\s*([^\r\n]{1,40})$/i;
    const RE_SIGNED_IN_AS = /^(?:Signed|Logged)\s+in\s+as\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_CONNECTED_AS = /^Connected\s+as\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_PROVIDER_SIGNED_IN_AS = /^([A-Za-z0-9 ._-]{2,40}):\s*signed\s+in\s+as\s+([^\r\n]{1,120}?)\.?$/i;
    const RE_HOME_HEY_BUILD = /^Hey\s+([^\r\n,]{1,60}),\s*what\s+should\s+we\s+build\s+today\?$/i;
    const RE_HOME_WELCOME_BACK = /^Welcome\s+back,\s*([^\r\n.!]{1,60})[.!]\s*Where\s+should\s+we\s+pick\s+up\?$/i;
    const RE_HOME_GOOD_TO_SEE = /^Good\s+to\s+see\s+you,\s*([^\r\n.!]{1,60})[.!]\s*What's\s+next\?$/i;
    const RE_CUSTOMIZATION_SOURCE_PATH = /^(Global|Workspace|Project):\s*(Included\s+by|Installed\s+in)\s+([^\r\n]{1,240})$/i;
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
      const pk = getPack();
      const s = String(rawDate || '').trim().replace(/\.$/, '');
      const m = s.match(/^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,\s*(\d{4}))?$/);
      if (!m || !RE_EN_MONTH_NAME.test(m[1])) return null;
      const monthNum = MONTH_SHORT_MAP[m[1].slice(0, 3).toLowerCase()];
      if (!monthNum) return null;
      const dayNum = Number(m[2]);
      if (!dayNum || dayNum > 31) return null;
      return m[3] ? pk.dateYmd(m[3], monthNum, dayNum) : pk.dateMd(monthNum, dayNum);
    }

    function formatCompactDurationZh(str) {
      const pk = getPack();
      const s = String(str || '').trim();
      if (s === '<1m' || s === '< 1m') return pk.lessThan1m;
      return s
        .replace(/(\d+)\s*d\b/gi, '$1' + pk.durUnits.d)
        .replace(/(\d+)\s*h\b/gi, '$1' + pk.durUnits.h)
        .replace(/(\d+)\s*m\b/gi, '$1' + pk.durUnits.m)
        .replace(/(\d+)\s*s\b/gi, '$1' + pk.durUnits.s)
        .replace(/\s+/g, ' ')
        .trim();
    }

    function formatUpdatedAtZh(datePart, timePart) {
      const pk = getPack();
      if (!datePart) return pk.updatedAtTime(timePart.trim());
      const mEnDate = datePart.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})$/);
      if (mEnDate) {
        const mNum = MONTH_SHORT_MAP[mEnDate[1].toLowerCase()];
        if (mNum) {
          return pk.updatedAtMdTime(mNum, mEnDate[2], timePart.trim());
        }
      }
      return pk.updatedAtRaw(datePart.trim(), timePart.trim());
    }

    function maybeAllowSystemMarkdownRoot(mdEl) {
      if (!mdEl || mdEl.nodeType !== 1) return false;
      if (mdEl.hasAttribute('data-ag-i18n-allow')) return true;
      if (mdEl.closest('[data-testid="toast-notification"]')) {
        mdEl.setAttribute('data-ag-i18n-allow', '1');
        immutableTextExclCache.delete(mdEl);
        immutableContainerExclCache.delete(mdEl);
        return true;
      }
      const sysRow = mdEl.closest('[data-testid="system-message-row"]');
      if (!sysRow) return false;
      const firstP = mdEl.querySelector('p');
      if (!firstP) return false;
      const pTxt = (firstP.textContent || '').trimStart();
      if (
        pTxt.startsWith('Branched from conversation ') ||
        pTxt.startsWith('分叉自对话 ') ||
        pTxt.startsWith('分叉自對話 ') ||
        pTxt.startsWith('分岐元の会話 ')
      ) {
        const btn = sysRow.querySelector('button');
        const bTxt = btn ? (btn.textContent || '').trim() : '';
        if (!btn || bTxt === 'Conversation Forked' || bTxt === '对话已分叉' || bTxt === '對話已分叉' || bTxt === '会話を分岐済') {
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
      if (!contextEl || !contextEl.closest || isAppI18nLocaleDisabled(ACTIVE_LOCALE)) return baseVal;
      const ctx = getPack().ctx;
      if (trimmed === 'Plan' && baseVal === ctx.planBase && contextEl.closest('[role="dialog"]')) {
        return ctx.planDialog;
      }
      if (trimmed === 'Default') {
        if (contextEl.closest('[data-testid="permissions-default-tag"]')) {
          return ctx.defaultGlobal;
        }
        if (contextEl.closest('[data-testid="permissions-preset-option-default"], [data-testid="permissions-selector-trigger"]')) {
          return ctx.defaultPerm;
        }
        const permOpt = contextEl.closest('[role="option"], [role="menuitem"]');
        const optTxt = permOpt ? permOpt.textContent || '' : '';
        if (
          optTxt.includes('Ask before sensitive operations') ||
          optTxt.includes('敏感操作执行前需人工确认') ||
          optTxt.includes('敏感操作執行前需人工確認') ||
          optTxt.includes('機密操作の前に確認')
        ) {
          return ctx.defaultPerm;
        }
      }
      if (
        trimmed === 'View' &&
        baseVal === ctx.viewBase &&
        contextEl.closest('button') &&
        !contextEl.closest('[aria-haspopup], [role="menuitem"], [role="menu"], header')
      ) {
        return ctx.viewBtn;
      }
      if (trimmed === 'Type' && baseVal === ctx.typeBase) {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (/\band select\b|\/plan\b/i.test(pTxt)) return ctx.typeVerb;
      }
      if (trimmed === 'Actions' && baseVal === ctx.actionsBase) {
        const menuContainer = contextEl.closest('[role="menu"], [data-radix-popper-content-wrapper]');
        if (menuContainer && !contextEl.closest('[role="dialog"], [cmdk-list]')) {
          const mTxt = menuContainer.textContent || '';
          if (
            mTxt.includes('Mentions') ||
            mTxt.includes('引用') ||
            mTxt.includes('メンション') ||
            mTxt.includes('Add Context') ||
            mTxt.includes('添加上下文') ||
            mTxt.includes('新增上下文') ||
            mTxt.includes('コンテキストを追加')
          ) {
            return ctx.actionsQuick;
          }
        }
      }
      if (trimmed === 'Machine' && baseVal === ctx.machineBase) {
        const rowContainer = contextEl.closest('div') && contextEl.closest('div').parentElement;
        if (rowContainer && rowContainer.querySelector('[data-testid="new-sidecar-cloud-environment"]')) {
          return ctx.machineCloud;
        }
      }
      if (
        trimmed === 'Blocked' &&
        ctx.blockedBase.includes(baseVal) &&
        !contextEl.closest('[data-testid="conversation-row-sidebar"]')
      ) {
        const aria = contextEl.getAttribute ? contextEl.getAttribute('aria-label') || '' : '';
        if (aria.startsWith('Blocked') || contextEl.closest('[class*="destructive"]')) {
          return ctx.blockedPerm;
        }
      }
      if (trimmed === 'when working') {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (
          pTxt.includes('Global Permissions') ||
          pTxt.includes('全局权限') ||
          pTxt.includes('全局權限') ||
          pTxt.includes('グローバル権限')
        ) {
          return ctx.whenWorking;
        }
      }
      if (trimmed === 'No' && baseVal === ctx.noWord) {
        const pTxt = contextEl.textContent ? contextEl.textContent.trim() : '';
        if (pTxt && pTxt !== 'No' && pTxt !== ctx.noWord) {
          return undefined;
        }
      }
      if ((trimmed === 'in this project' || trimmed === 'in this workspace') && baseVal === undefined) {
        const pTxt = contextEl.parentElement ? contextEl.parentElement.textContent || '' : '';
        if (
          pTxt.includes('Global Permissions') ||
          pTxt.includes('全局权限') ||
          pTxt.includes('全局權限') ||
          pTxt.includes('グローバル権限') ||
          pTxt.includes('when working') ||
          pTxt.includes('适用于') ||
          pTxt.includes('適用於') ||
          pTxt.includes('対象:')
        ) {
          return trimmed === 'in this project' ? ctx.inThisProject : ctx.inThisWorkspace;
        }
      }
      if (trimmed === 'later.' && baseVal === undefined) {
        if (contextEl.closest('[data-testid="voice-picker"]') || contextEl.querySelector('[data-testid="voice-picker-settings-link"]')) {
          return ctx.voiceLater;
        }
      }
      if (trimmed === 'menu).' && baseVal === undefined) {
        if (contextEl.closest('[data-testid="toast-notification"]')) {
          return ctx.toastMenuEnd;
        }
      }
      if (baseVal === undefined && contextEl.closest('[data-testid="voice-picker-use"]')) {
        const mUseVoice = trimmed.match(RE_VOICE_PICKER_USE);
        if (mUseVoice) {
          return ctx.useVoice(mUseVoice[1]);
        }
      }
      return baseVal;
    }

    function computeTextTranslation(raw, contextEl) {
      if (!raw || isAppI18nLocaleDisabled(ACTIVE_LOCALE)) return null;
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

      const pk = getPack();

      // 3. 首字符 O(1) 分流动态正则匹配
      const c0 = trimmed.charCodeAt(0);
      if (c0 >= 48 && c0 <= 57) {
        // 以数字 '0'-'9' 开头
        if (RE_PCT_LEFT.test(trimmed)) return raw.replace(RE_PCT_LEFT, pk.pctLeft);
        if (RE_PCT_USED.test(trimmed)) return raw.replace(RE_PCT_USED, pk.pctUsed);
        const mWinComb = trimmed.match(RE_WINDOW_LIMIT_COMBINED);
        if (mWinComb) {
          const u = pk.unitShort[mWinComb[2].toLowerCase()] || mWinComb[2];
          return raw.replace(trimmed, () => pk.winLimitComb(mWinComb[1], u, formatCompactDurationZh(mWinComb[3])));
        }
        const mWin = trimmed.match(RE_WINDOW_LIMIT);
        if (mWin) {
          const u = pk.unitShort[mWin[2].toLowerCase()] || mWin[2];
          return raw.replace(trimmed, () => pk.winLimit(mWin[1], u));
        }
        const mRel = trimmed.match(RE_REL_TIME);
        if (mRel) {
          const unit = pk.relUnit[mRel[2].toLowerCase()] || mRel[2];
          return raw.replace(trimmed, () => pk.agoFmt(mRel[1], unit));
        }
        const mTokRatio = trimmed.match(RE_TOKEN_RATIO_PCT);
        if (mTokRatio) {
          return raw.replace(trimmed, () => pk.tokenRatioPct(mTokRatio[1], mTokRatio[2], mTokRatio[3]));
        }
        const mTokOf = trimmed.match(RE_TOKENS_OF);
        if (mTokOf) {
          return raw.replace(trimmed, () => pk.tokensOf(mTokOf[1], mTokOf[2]));
        }
        const mToolsState = trimmed.match(RE_TOOLS_STATE);
        if (mToolsState) {
          const tpl = mToolsState[2].toLowerCase() === 'enabled' ? pk.toolsEnabled : pk.toolsDisabled;
          return raw.replace(RE_TOOLS_STATE, tpl);
        }
        if (RE_TASKS_RUNNING.test(trimmed)) return raw.replace(RE_TASKS_RUNNING, pk.tasksRunning);
        if (RE_REPLIES_CNT.test(trimmed)) return raw.replace(RE_REPLIES_CNT, pk.repliesCnt);
        if (RE_ATTACHED_CNT.test(trimmed)) return raw.replace(RE_ATTACHED_CNT, pk.attachedCnt);
        if (RE_COMMENTS_CNT.test(trimmed)) return raw.replace(RE_COMMENTS_CNT, pk.commentsCnt);
        if (RE_AVAILABLE_CNT.test(trimmed)) return raw.replace(RE_AVAILABLE_CNT, pk.availableCnt);
        if (RE_UPDATES_COUNT.test(trimmed)) return raw.replace(RE_UPDATES_COUNT, pk.updatesCnt);
        if (RE_FILES_CHANGED.test(trimmed)) return raw.replace(RE_FILES_CHANGED, pk.filesChanged);
        if (RE_TOOLS.test(trimmed)) return raw.replace(RE_TOOLS, pk.toolsCnt);
        if (RE_DEMOTED.test(trimmed)) return raw.replace(RE_DEMOTED, pk.demotedCnt);
        if (RE_EXCLUDED.test(trimmed)) return raw.replace(RE_EXCLUDED, pk.excludedCnt);
        if (RE_TOOLS_EXCLUDED.test(trimmed)) return raw.replace(RE_TOOLS_EXCLUDED, pk.toolsExcluded);
        if (RE_ACTIVE_AND_ARCHIVED_CONVS.test(trimmed)) return raw.replace(RE_ACTIVE_AND_ARCHIVED_CONVS, pk.activeAndArchivedConvs);
        if (RE_ACTIVE_CONVS.test(trimmed)) return raw.replace(RE_ACTIVE_CONVS, pk.activeConvs);
        if (RE_PROJECTS_COUNT.test(trimmed)) return raw.replace(RE_PROJECTS_COUNT, pk.projectsCnt);
        if (RE_CALLS_MB.test(trimmed)) return raw.replace(RE_CALLS_MB, pk.callsMb);
        return null;
      }
      if (c0 === 40) {
        const mParenTok = trimmed.match(RE_PAREN_TOKENS_PCT);
        if (mParenTok) {
          return raw.replace(trimmed, () => pk.parenTokensPct(mParenTok[1], mParenTok[2]));
        }
        return null;
      }

      const firstUpper = trimmed[0].toUpperCase();
      if (firstUpper === 'S') {
        if (RE_SEE_ALL.test(trimmed)) return raw.replace(RE_SEE_ALL, pk.seeAll);
        if (RE_SHOW_ALL_N.test(trimmed)) return raw.replace(RE_SHOW_ALL_N, pk.showAllN);
        if (RE_SHOW_N_MORE.test(trimmed)) return raw.replace(RE_SHOW_N_MORE, pk.showNMore);
        if (RE_STILL_THINKING_SEC.test(trimmed)) return raw.replace(RE_STILL_THINKING_SEC, pk.stillThinkingSec);
        const mSeeN = trimmed.match(RE_SEE_N_MORE);
        if (mSeeN) {
          const rawNoun = mSeeN[2] ? mSeeN[2].trim() : '';
          const nounLoc = !rawNoun
            ? ''
            : rawNoun.toLowerCase() === 'skills and rules'
            ? pk.skillsAndRulesNoun
            : DICT[rawNoun] || rawNoun;
          return raw.replace(trimmed, () => pk.seeNMore(mSeeN[1], nounLoc));
        }
        const mSeeIn = trimmed.match(RE_SEE_MORE_IN);
        if (mSeeIn) {
          const catRaw = mSeeIn[1].trim();
          return raw.replace(trimmed, () => pk.seeMoreIn(DICT[catRaw] || catRaw));
        }
        const mSavedKey = trimmed.match(RE_SAVED_GEMINI_KEY_END);
        if (mSavedKey) {
          return raw.replace(trimmed, () => pk.savedGeminiKeyEnd(mSavedKey[1]));
        }
        const mSendHk = trimmed.match(RE_SEND_ACTION_HOTKEY);
        if (mSendHk) {
          const actLoc = DICT[mSendHk[1]] || mSendHk[1];
          return raw.replace(trimmed, () => actLoc + ' ' + mSendHk[2] + mSendHk[3] + mSendHk[4]);
        }
        if (RE_SHOW_BREAKDOWNS.test(trimmed)) return raw.replace(RE_SHOW_BREAKDOWNS, pk.showBreakdowns);
        if (RE_SHOW_MORE_SUBAGENTS.test(trimmed)) return raw.replace(RE_SHOW_MORE_SUBAGENTS, pk.showMoreSubagents);
        if (RE_SEARCH_GOOGLE.test(trimmed)) return raw.replace(RE_SEARCH_GOOGLE, (_, q) => pk.searchGoogle(q));
        if (!isInHeaderOrBreadcrumb(contextEl)) {
          const mSearch = trimmed.match(RE_EPHEMERAL_ACTIVE);
          if (mSearch) {
            const verb = pk.ephemeralVerbActive[mSearch[1]];
            const noun = pk.ephemeralNoun[mSearch[2].toLowerCase()];
            const sep = ACTIVE_LOCALE === 'ja' || !noun ? ' ' : '';
            const out = verb + sep + (noun || mSearch[2]);
            return raw.replace(trimmed, () => out);
          }
        }
      } else if (firstUpper === 'Q') {
        const mQueueHk = trimmed.match(RE_SEND_ACTION_HOTKEY);
        if (mQueueHk) {
          const actLoc = DICT[mQueueHk[1]] || mQueueHk[1];
          return raw.replace(trimmed, () => actLoc + ' ' + mQueueHk[2] + mQueueHk[3] + mQueueHk[4]);
        }
      } else if (firstUpper === 'P') {
        if (RE_PERM_DELETE.test(trimmed)) {
          return raw.replace(RE_PERM_DELETE, (_, target, cnt) => pk.permDelete(target, cnt));
        }
        const mPlugPill = trimmed.match(RE_PLUGIN_PILL);
        if (mPlugPill) {
          return raw.replace(trimmed, () => pk.pluginLabel(mPlugPill[1].trim()));
        }
      } else if (firstUpper === 'W' || firstUpper === 'M') {
        const mNamed = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamed) {
          const pLoc = pk.namedPeriod[mNamed[1].toLowerCase()] || mNamed[1];
          return raw.replace(trimmed, () => pk.namedLimitComb(pLoc, formatCompactDurationZh(mNamed[2])));
        }
        if (firstUpper === 'W') {
          if (RE_WORKED_FOR_UPDATES.test(trimmed)) {
            return raw.replace(RE_WORKED_FOR_UPDATES, (_, dur, cnt) => pk.workedUpdates(dur.trim(), cnt));
          }
          if (RE_WORKED_FOR.test(trimmed)) return raw.replace(RE_WORKED_FOR, pk.workedFor);
        }
      } else if (firstUpper === 'T') {
        if (RE_THOUGHT_FOR.test(trimmed)) return raw.replace(RE_THOUGHT_FOR, pk.thoughtFor);
        if (RE_THINKING_FOR.test(trimmed)) return raw.replace(RE_THINKING_FOR, pk.thinkingFor);
        if (RE_DELETE_RECORDINGS_CONFIRM.test(trimmed)) {
          return raw.replace(RE_DELETE_RECORDINGS_CONFIRM, pk.deleteRecConfirm);
        }
        const mPermAll = trimmed.match(RE_PERM_DEL_ALL_AGENTS);
        if (mPermAll) {
          const agRaw = mPermAll[1].trim();
          return raw.replace(trimmed, () => pk.permDelAllAgents(DICT[agRaw] || agRaw));
        }
        const mPrevNoResp = trimmed.match(RE_PREVIEW_NO_RESP_PORT);
        if (mPrevNoResp) {
          return raw.replace(trimmed, () => pk.previewNoRespPort(mPrevNoResp[1]));
        }
      } else if (firstUpper === 'E' || firstUpper === 'R' || firstUpper === 'L') {
        if (firstUpper === 'E') {
          const mErrArt = trimmed.match(RE_ERR_ARTIFACTS_FROM);
          if (mErrArt) {
            return raw.replace(trimmed, () => pk.errArtifactsFrom(mErrArt[1].trim().toLowerCase()));
          }
          const mEnvRes = trimmed.match(RE_ENV_RESERVED_ERR);
          if (mEnvRes) {
            return raw.replace(trimmed, () => pk.envReservedErr(mEnvRes[1], mEnvRes[2].toLowerCase() === 'key'));
          }
          const mEnvUse = trimmed.match(RE_ENV_IN_USE_ERR);
          if (mEnvUse) {
            const rawUsedBy = mEnvUse[2].trim();
            const mappedUsedBy = rawUsedBy
              .replace(/^an Environment Variable\b/i, DICT['Environment Variable'] || 'Environment Variable')
              .replace(/^a Network Secret\b/i, DICT['Network Secret'] || 'Network Secret')
              .replace(/^another credential$/i, DICT['another credential'] || 'another credential');
            return raw.replace(trimmed, () =>
              pk.envInUseErr(
                mEnvUse[1],
                mappedUsedBy,
                mEnvUse[3].toLowerCase() === 'key',
                mEnvUse[4].toLowerCase() === 'delete'
              )
            );
          }
        }
        if (firstUpper === 'R') {
          const mResets = trimmed.match(RE_RESETS_IN);
          if (mResets) {
            return raw.replace(trimmed, () => pk.resetsIn(formatCompactDurationZh(mResets[1])));
          }
          if (RE_RESET_CLEARED.test(trimmed)) {
            return raw.replace(RE_RESET_CLEARED, pk.resetCleared);
          }
          const mRepCred = trimmed.match(RE_REPLACE_CRED_TITLE);
          if (mRepCred) {
            return raw.replace(trimmed, () =>
              pk.replaceCredTitle(mRepCred[1].toLowerCase().includes('variable'), mRepCred[2].trim())
            );
          }
          const mResWs = trimmed.match(RE_RESUME_WS_PORT);
          if (mResWs) {
            return raw.replace(trimmed, () => pk.resumeWsPort(mResWs[1]));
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
            const verb = pk.ephemeralVerbActive[mActive[1]];
            const noun = pk.ephemeralNoun[mActive[2].toLowerCase()];
            const sep = ACTIVE_LOCALE === 'ja' || !noun ? ' ' : '';
            const out = verb + sep + (noun || mActive[2]);
            return raw.replace(trimmed, () => out);
          }
        }
        if (firstUpper === 'R') {
          if (RE_RUNNING_FOR.test(trimmed)) {
            return raw.replace(RE_RUNNING_FOR, pk.runningFor);
          }
          if (!inHdr && RE_RUNNING_CMD.test(trimmed)) {
            return raw.replace(RE_RUNNING_CMD, (_, cmd) => pk.runningCmd(cmd));
          }
        }
      } else if (firstUpper === 'D') {
        const mNamedD = trimmed.match(RE_NAMED_LIMIT_RESETS);
        if (mNamedD) {
          const pLoc = pk.namedPeriod[mNamedD[1].toLowerCase()] || mNamedD[1];
          return raw.replace(trimmed, () => pk.namedLimitComb(pLoc, formatCompactDurationZh(mNamedD[2])));
        }
        if (RE_DELETED_RECORDINGS.test(trimmed)) {
          return raw.replace(RE_DELETED_RECORDINGS, pk.deletedRec);
        }
      } else if (firstUpper === 'U') {
        const mUpd = trimmed.match(RE_UPDATED_AT);
        if (mUpd) {
          return raw.replace(trimmed, () => formatUpdatedAtZh(mUpd[1], mUpd[2]));
        }
        const mVoiceKnown = trimmed.match(RE_USE_KNOWN_VOICE);
        if (mVoiceKnown) {
          return raw.replace(trimmed, () => pk.ctx.useVoice(mVoiceKnown[1]));
        }
        const mBankedLeft = trimmed.match(RE_USE_BANKED_RESET_LEFT);
        if (mBankedLeft) {
          return raw.replace(trimmed, () => pk.useBankedResetLeft(mBankedLeft[1]));
        }
      } else if (firstUpper === 'Z') {
        if (RE_ZIPPING_FOLDER.test(trimmed)) {
          return raw.replace(RE_ZIPPING_FOLDER, (_, folder) => pk.zipping(folder));
        }
        const mZoomFit = trimmed.match(RE_ZOOM_RESET_FIT);
        if (mZoomFit) {
          return raw.replace(trimmed, () => pk.zoomResetFit(mZoomFit[1]));
        }
      } else if (firstUpper === 'H') {
        if (RE_HIDE_NON_ADMIN_N.test(trimmed)) {
          return raw.replace(RE_HIDE_NON_ADMIN_N, pk.hideNonAdminN);
        }
      } else if (firstUpper === 'I') {
        const mImpCookies = trimmed.match(RE_IMPORT_CHROME_COOKIES_N);
        if (mImpCookies) {
          return raw.replace(trimmed, () => pk.importChromeCookiesN(mImpCookies[1].trim()));
        }
      } else if (firstUpper === 'N') {
        const mNoSet = trimmed.match(RE_NO_SETTINGS_MATCH);
        if (mNoSet) {
          return raw.replace(trimmed, () => pk.noSettingsMatch(mNoSet[1]));
        }
        const mNoMsg = trimmed.match(RE_NO_MESSAGES_MATCHING);
        if (mNoMsg) {
          return raw.replace(trimmed, () => pk.noMessagesMatching(mNoMsg[1], Boolean(mNoMsg[2])));
        }
        const mNoSrv = trimmed.match(RE_NO_SERVER_PORT_SURF);
        if (mNoSrv) {
          return raw.replace(trimmed, () => pk.noServerPortSurf(mNoSrv[1], mNoSrv[2].trim().toLowerCase()));
        }
        const mNoPort = trimmed.match(RE_NOTHING_ON_PORT);
        if (mNoPort) {
          return raw.replace(trimmed, () => pk.nothingOnPort(mNoPort[1]));
        }
      } else if (firstUpper === 'Y') {
        const mPlan = trimmed.match(RE_YOUR_PLAN);
        if (mPlan) {
          return raw.replace(trimmed, () => pk.yourPlan(mPlan[1].trim()));
        }
        const mInCtrl = trimmed.match(RE_YOURE_IN_CONTROL_FINISH);
        if (mInCtrl) {
          const appRaw = mInCtrl[1].trim();
          const appLoc = appRaw === 'the app' ? DICT['the app'] || appRaw : appRaw;
          return raw.replace(trimmed, () => pk.youreInControlFinish(appLoc));
        }
        const mUsed = trimmed.match(RE_USED_LIMIT);
        if (mUsed) {
          const degree = pk.usedDegree[mUsed[1].toLowerCase()] || mUsed[1];
          const type = pk.usedType[mUsed[2].toLowerCase()] || mUsed[2];
          const timeStr = mUsed[3]
            .replace(/\.$/, '')
            .replace(/(\d+)\s*days?/gi, '$1' + pk.durUnits.d)
            .replace(/(\d+)\s*hours?/gi, '$1' + pk.durUnits.h)
            .replace(/(\d+)\s*minutes?/gi, '$1' + pk.durUnits.m)
            .replace(/(\d+)\s*seconds?/gi, '$1' + pk.durUnits.s)
            .replace(/,\s*/g, ' ')
            .trim();
          return pk.usedLimitFmt(degree, type, timeStr);
        }
        const mNotUsed = trimmed.match(RE_NOT_USED_LIMIT);
        if (mNotUsed) {
          const type = pk.usedType[mNotUsed[1].toLowerCase()] || mNotUsed[1];
          return pk.notUsedLimitFmt(type);
        }
      } else if (firstUpper === 'A') {
        const mCred = trimmed.match(RE_AVAILABLE_AI_CREDITS);
        if (mCred) {
          return raw.replace(trimmed, () => pk.availCredits(mCred[1].trim()));
        }
        const mAlwaysNo = trimmed.match(RE_ALWAYS_NOT_OFFERED_APP);
        if (mAlwaysNo) {
          return raw.replace(trimmed, () => pk.alwaysNotOfferedApp(mAlwaysNo[1].trim()));
        }
        const mSensOpen = trimmed.match(RE_SENSITIVE_WAITING_OPEN);
        if (mSensOpen) {
          const appRaw = mSensOpen[1].trim();
          const appLoc = appRaw === 'the app' ? DICT['the app'] || appRaw : appRaw;
          return raw.replace(trimmed, () => pk.sensitiveWaitingOpen(appLoc));
        }
        const mAlrOn = trimmed.match(RE_ALREADY_TURNED_ON);
        if (mAlrOn) {
          return raw.replace(trimmed, () => pk.alreadyTurnedOn(mAlrOn[1].trim()));
        }
        const mAddCred = trimmed.match(RE_ADD_CRED_TITLE);
        if (mAddCred) {
          return raw.replace(trimmed, () =>
            pk.addCredTitle(mAddCred[1].toLowerCase().includes('variable'), mAddCred[2].trim())
          );
        }
      }

      if ((firstUpper === 'S' || firstUpper === 'L') && trimmed.length < 160) {
        const mSignedIn = trimmed.match(RE_SIGNED_IN_AS);
        if (mSignedIn) {
          return raw.replace(trimmed, () => pk.signedInAs(mSignedIn[1].trim()));
        }
      }
      if (firstUpper === 'C' && trimmed.length < 160) {
        const mConnAs = trimmed.match(RE_CONNECTED_AS);
        if (mConnAs) {
          return raw.replace(trimmed, () => pk.connectedAs(mConnAs[1].trim()));
        }
      }
      if (trimmed.length < 180 && /:\s*signed\s+in\s+as\s+/i.test(trimmed)) {
        const mProvSigned = trimmed.match(RE_PROVIDER_SIGNED_IN_AS);
        if (mProvSigned) {
          return raw.replace(trimmed, () => pk.provSignedInAs(mProvSigned[1].trim(), mProvSigned[2].trim()));
        }
      }
      if ((firstUpper === 'H' || firstUpper === 'W' || firstUpper === 'G') && trimmed.endsWith('?') && trimmed.length < 120) {
        const mHey = firstUpper === 'H' ? trimmed.match(RE_HOME_HEY_BUILD) : null;
        if (mHey) {
          const name = mHey[1].trim();
          const out = name.toLowerCase() === 'there' ? pk.heyThere : pk.heyName(name);
          return raw.replace(trimmed, () => out);
        }
        const mWel = firstUpper === 'W' ? trimmed.match(RE_HOME_WELCOME_BACK) : null;
        if (mWel) {
          return raw.replace(trimmed, () => pk.welcomeBack(mWel[1].trim()));
        }
        const mGood = firstUpper === 'G' ? trimmed.match(RE_HOME_GOOD_TO_SEE) : null;
        if (mGood) {
          return raw.replace(trimmed, () => pk.goodToSee(mGood[1].trim()));
        }
      }
      if (
        (firstUpper === 'G' || firstUpper === 'W' || firstUpper === 'P') &&
        trimmed.length < 260 &&
        /:\s*(?:Included\s+by|Installed\s+in)\s+/i.test(trimmed)
      ) {
        const mSrcPath = trimmed.match(RE_CUSTOMIZATION_SOURCE_PATH);
        if (mSrcPath) {
          const scopeLoc = pk.scope[mSrcPath[1].toLowerCase()] || mSrcPath[1];
          const pathStr = mSrcPath[3].trim();
          const out = /^included/i.test(mSrcPath[2])
            ? pk.includedBy(scopeLoc, pathStr)
            : pk.installedIn(scopeLoc, pathStr);
          return raw.replace(trimmed, () => out);
        }
      }

      if (firstUpper === 'S' && trimmed.length < 240) {
        const mSideStart = trimmed.match(RE_STARTED_SIDE_QUOTE);
        if (mSideStart) {
          const quote = mSideStart[2].trim();
          const out = mSideStart[1] === 'during' ? pk.startedDuring(quote) : pk.startedFrom(quote);
          return raw.replace(trimmed, () => out);
        }
      }

      if (trimmed.length < 40 && firstUpper === 'E') {
        const mExit = trimmed.match(RE_EXITED_CODE_ONLY);
        if (mExit) {
          return raw.replace(trimmed, () => pk.exitedCode(mExit[1], Boolean(mExit[2])));
        }
      }
      if (trimmed.length < 240 && trimmed.includes('Exited with code')) {
        const mSumExit = trimmed.match(RE_SUMMARY_EXITED_CODE);
        if (mSumExit) {
          return raw.replace(trimmed, () => pk.sumExitedCode(mSumExit[1].trim(), mSumExit[2]));
        }
      }

      // 4. 服务端动态下发的时效性文案（模型排期下线、分流说明与复合日期尾句拼装）
      if ((firstUpper === 'L' || firstUpper === 'R' || firstUpper === 'D') && trimmed.length < 64) {
        const mLeave = trimmed.match(RE_LEAVING_ON_DATE);
        if (mLeave) {
          const dateLoc = formatEnDateZh(mLeave[1]);
          if (dateLoc) {
            return raw.replace(trimmed, () => pk.leavingOn(dateLoc, Boolean(mLeave[2])));
          }
        }
      }
      if (trimmed.length < 180 && /will\s+be\s+(?:removed|retired|deprecated)\b/i.test(trimmed)) {
        const mRem = trimmed.match(RE_WILL_BE_REMOVED_ON);
        if (mRem) {
          const dateLoc = formatEnDateZh(mRem[3]);
          if (dateLoc) {
            const out = pk.willBeRemoved(mRem[1].trim(), mRem[2] || '', dateLoc, Boolean(mRem[4]));
            return raw.replace(trimmed, () => out);
          }
        }
      }
      if (trimmed.length < 220 && trimmed.includes('offload routine steps to')) {
        const mOff = trimmed.match(RE_MODEL_OFFLOAD_DESC);
        if (mOff && mOff[1].trim().toLowerCase() === mOff[3].trim().toLowerCase()) {
          const out = pk.offloadDesc(mOff[1].trim(), mOff[2].trim(), Boolean(mOff[4]));
          return raw.replace(trimmed, () => out);
        }
      }
      if (trimmed.length < 280 && /\.\s+(?:Leaving|Retiring|Deprecated|Removing)\s+on\s+/i.test(trimmed)) {
        const mComp = trimmed.match(RE_COMPOUND_LEAVING_TAIL);
        if (mComp) {
          const tailLoc = computeTextTranslation(mComp[2], contextEl);
          if (tailLoc) {
            const headLoc = computeTextTranslation(mComp[1], contextEl);
            if (headLoc) {
              const cleanHead = headLoc.trim().replace(/[。.]+$/, '');
              const joiner = ACTIVE_LOCALE === 'ja' ? '。' : '，';
              return raw.replace(trimmed, () => cleanHead + joiner + tailLoc.trim());
            }
          }
        }
      }

      const lastCh = trimmed.charCodeAt(trimmed.length - 1);
      if (lastCh === 116 || lastCh === 84) {
        const mModLim = trimmed.match(RE_MODEL_NAMED_LIMIT);
        if (mModLim) {
          const pLoc = pk.namedPeriod[mModLim[2].toLowerCase()] || mModLim[2];
          return raw.replace(trimmed, () => pk.modelNamedLimit(mModLim[1].trim(), pLoc));
        }
      }
      if ((lastCh === 115 || lastCh === 83 || lastCh === 110 || lastCh === 78) && trimmed.length < 72) {
        const mLblTok = trimmed.match(RE_LABEL_TOKENS);
        if (mLblTok) {
          const lblRaw = mLblTok[1].trim();
          return raw.replace(trimmed, () => pk.labelTokens(DICT[lblRaw] || lblRaw, mLblTok[2]));
        }
      }
      if ((lastCh === 109 || lastCh === 77) && trimmed.length < 80) {
        const mSpawned = trimmed.match(RE_ROLE_SPAWNED_FROM);
        if (mSpawned) {
          return raw.replace(trimmed, () => pk.roleSpawnedFrom(mSpawned[1].trim()));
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
      '[data-testid="conversation-row-sidebar"], [data-testid="conversation-row-history"], [data-testid="project-row"], [data-testid="project-header"], [data-testid="project-selector-item"], [data-testid="branch-repo-label"], [data-testid="breadcrumb-segment"], [data-testid="branch-pill-trigger"], [data-testid="project-branch-picker"], [data-testid="project-selector-trigger"], [data-testid="model-selector-trigger"], [data-testid^="settings-nav-item-"], [data-testid="agent-response"], [data-testid="agent-loading"], [data-testid="artifact-card-header"], [data-testid="menu-option-label"], [data-testid="side-question-tab-header-name"], [data-testid="side-question-tab-header-title"], [data-testid="customization-card"], [aria-label^="Conversation turn "], [aria-label^="Turn "], [data-ag-orig-aria-label^="Conversation turn "], [data-ag-orig-aria-label^="Turn "], kbd, samp, code, pre, .sr-only, .monaco-editor, .xterm, [data-markdown-root]';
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
      /^(?:(?:(?:Ctrl|Cmd|Command|Shift|Alt|Option|Meta|Win|Super|⌘|⌃|⌥|⇧)\s*(?:\+|\s)\s*)+(?:[A-Za-z0-9F]+|[,.;/\\[\]`'\-=])|[⌘⌃⌥⇧]+(?:[A-Za-z0-9]+|[,.;/\\[\]`'\-=]))$/i;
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

    function getActiveI18nVer() {
      return (window.__ag_patch_version || PATCH_VERSION) + ':' + ACTIVE_LOCALE + ':' + i18nDictEpoch;
    }

    function translateAdjacentTextRun(node) {
      const run = collectAdjacentTextRun(node);
      if (run.length <= 1) return false;

      const activeVer = getActiveI18nVer();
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

      const activeVer = getActiveI18nVer();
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
      const activeVer = getActiveI18nVer();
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
      if (isAppI18nLocaleDisabled(ACTIVE_LOCALE) || SKIP_EXACT.has(atrim)) return null;
      if (typeof DICT[atrim] === 'string') return resolveContextualDictTranslation(atrim, el, DICT[atrim]);
      const pk = getPack();
      const at = pk.attr;
      const mModel = atrim.match(RE_ARIA_MODEL);
      if (mModel) {
        const mName = mModel[1].trim();
        if (mName === 'Select model') return at.modelSelect;
        return at.modelCur(mName);
      }
      const lookupPerm = (s) => {
        if (s && s.toLowerCase() === 'default') return pk.ctx.defaultPerm;
        return DICT[s] || DICT[s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()] || s;
      };
      const mPermSel = atrim.match(RE_ARIA_PERM_SEL);
      if (mPermSel) {
        const pMode = mPermSel[1].trim();
        return at.permCur(lookupPerm(pMode));
      }
      const mPermFixed = atrim.match(RE_ARIA_PERM_FIXED);
      if (mPermFixed) {
        const pMode = mPermFixed[1].trim();
        const rawNote = (mPermFixed[2] || mPermFixed[3] || '').trim();
        if (!rawNote) {
          return at.permFixed(lookupPerm(pMode));
        }
        const mappedNote =
          rawNote.toLowerCase() === 'cannot be changed mid-conversation'
            ? at.midConvNote
            : DICT[rawNote] || computeTextTranslation(rawNote, el) || rawNote;
        return at.permFixedNote(lookupPerm(pMode), mappedNote);
      }
      const mTurn = atrim.match(RE_ARIA_TURN);
      if (mTurn) {
        if (mTurn[3] && mTurn[4]) {
          return at.turnOf(mTurn[3], mTurn[4]);
        }
        return at.turnBy(mTurn[1], mTurn[2].toLowerCase() === 'user');
      }
      const mOlder = atrim.match(RE_ARIA_LOAD_OLDER);
      if (mOlder) {
        if (mOlder[4] && mOlder[5]) {
          return at.loadingOlder(mOlder[4], mOlder[5]);
        }
        if (mOlder[2] && mOlder[3]) {
          return at.loadOlderShow(mOlder[2], mOlder[3]);
        }
        return at.loadOlderTurns(mOlder[1]);
      }
      const mNoOlder = atrim.match(RE_ARIA_NO_MORE_OLDER);
      if (mNoOlder) {
        return at.noMoreOlder(mNoOlder[1], mNoOlder[2]);
      }
      const mStepPlan = atrim.match(RE_ARIA_STEP_PLAN);
      if (mStepPlan) {
        return at.stepPlan(mStepPlan[1], mStepPlan[2]);
      }
      const mVoiceDot = atrim.match(RE_ARIA_VOICE_DOT);
      if (mVoiceDot) {
        return at.voiceDot(mVoiceDot[1], mVoiceDot[2], mVoiceDot[3]);
      }
      const mBranch = atrim.match(RE_ARIA_BRANCH);
      if (mBranch) {
        const bName = mBranch[1].trim();
        return at.branchCur(bName === 'Select branch' ? at.branchSel : bName);
      }
      const mProj = atrim.match(RE_ARIA_PROJECT);
      if (mProj) {
        const pName = mProj[1].trim();
        return at.projCur(pName === 'No project' || pName === 'No Project' ? at.projNone : pName);
      }
      const mLoc = atrim.match(RE_ARIA_LOCATION);
      if (mLoc) {
        const locName = mLoc[1].trim();
        const mappedLoc =
          locName === 'This Computer' ? at.locLocal : locName === 'Remote' ? at.locRemote : DICT[locName] || locName;
        return at.locCur(mappedLoc);
      }
      const mVer = atrim.match(RE_ARIA_VERSION);
      if (mVer) {
        return at.version(mVer[1].trim());
      }
      const mPlugIn = atrim.match(RE_ATTR_PLUGINS_IN);
      if (mPlugIn) {
        const sRaw = mPlugIn[1].trim();
        return at.pluginsIn(DICT[sRaw] || sRaw);
      }
      const mDetFor = atrim.match(RE_ATTR_DETAILS_FOR);
      if (mDetFor) {
        return at.detailsFor(mDetFor[1].trim());
      }
      const mMoreFor = atrim.match(RE_ATTR_MORE_ACTIONS_FOR);
      if (mMoreFor) {
        const nRaw = mMoreFor[1].trim();
        return at.moreActionsFor(DICT[nRaw] || nRaw);
      }
      const mFiltSr = atrim.match(RE_ATTR_FILTER_SKILLS_RULES);
      if (mFiltSr) {
        const fRaw = mFiltSr[1].trim();
        return at.filterSkillsRules(DICT[fRaw] || fRaw);
      }
      const mInst = atrim.match(RE_ATTR_INSTALL_ITEM);
      if (mInst) {
        const iRaw = mInst[1].trim();
        return at.installItem(DICT[iRaw] || iRaw);
      }
      const mTog = atrim.match(RE_ATTR_TOGGLE_ITEM);
      if (mTog) {
        const tRaw = mTog[1].trim();
        return at.toggleItem(DICT[tRaw] || tRaw);
      }
      const mAdd = atrim.match(RE_ATTR_ADD_ITEM);
      if (mAdd) {
        const aRaw = mAdd[1].trim();
        if (SKIP_EXACT.has(aRaw) || (el && el.closest && el.closest('[data-testid="featured-carousel-primary-action"]'))) {
          return at.addItem(aRaw);
        }
      }
      const mSignSurf = atrim.match(RE_ATTR_SIGN_IN_SURF);
      if (mSignSurf) {
        const sRaw = mSignSurf[2].trim();
        return at.signInSurf(mSignSurf[1].trim(), DICT[sRaw] || sRaw);
      }
      if (el && el.closest) {
        if (el.closest('[data-testid^="credential-"], [data-testid="mcp-config-modal"]')) {
          const mCfg = atrim.match(RE_ATTR_CONFIGURE_ITEM);
          if (mCfg) return at.configureItem(mCfg[1].trim());
          const mRep = atrim.match(RE_ATTR_REPLACE_ITEM);
          if (mRep) return at.replaceItem(mRep[1].trim());
          const mDel = atrim.match(RE_ATTR_DELETE_ITEM);
          if (mDel) return at.deleteItem(mDel[1].trim());
        }
        if (el.closest('[data-testid^="input-attachment-"]')) {
          const mOpn = atrim.match(RE_ATTR_OPEN_ITEM);
          if (mOpn) return at.openItem(mOpn[1].trim());
          const mRem = atrim.match(RE_ATTR_REMOVE_ITEM);
          if (mRem) return at.removeItem(mRem[1].trim());
        }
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

    let DICT_LOCALE = !isAppI18nLocaleDisabled(ACTIVE_LOCALE) ? ACTIVE_LOCALE : '';

    function clearI18nDictionaryState() {
      DICT = Object.create(null);
      SKIP_EXACT = new Set();
      window.__ag_i18n_dict = DICT;
      window.__ag_i18n_skip = SKIP_EXACT;
      DICT_LOCALE = '';
      LOADED_DICT_LOCALE = '';
      i18nHasDict = false;
    }

    function startI18nEngine(optionalDict, optionalSkip) {
      if (isAppI18nLocaleDisabled(ACTIVE_LOCALE)) {
        clearI18nDictionaryState();
        stopI18nEngine(true);
        return true;
      }
      if (optionalDict && typeof optionalDict === 'object') {
        DICT = Object.assign(Object.create(null), optionalDict);
        window.__ag_i18n_dict = DICT;
        DICT_LOCALE = ACTIVE_LOCALE;
        LOADED_DICT_LOCALE = ACTIVE_LOCALE;
        i18nDictEpoch += 1;
      }
      if (Array.isArray(optionalSkip)) {
        SKIP_EXACT = new Set(optionalSkip.map((s) => String(s)));
        window.__ag_i18n_skip = SKIP_EXACT;
        i18nDictEpoch += 1;
      }
      i18nHasDict = Boolean(LOADED_DICT_LOCALE === ACTIVE_LOCALE || Object.keys(DICT).length > 0 || SKIP_EXACT.size > 0);
      pruneResolvedCollectorItems();
      stopI18nEngine(false);
      if (typeof MutationObserver !== 'undefined') {
        window.__ag_i18n_observer = new MutationObserver((mutations) => {
          if (!MODULES.i18n || isAppI18nLocaleDisabled(ACTIVE_LOCALE)) return;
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
      }

      if (document.body) {
        document.querySelectorAll('[data-testid="menu-option-label"]').forEach((el) => restoreAllTranslations(el));
        scanAndTranslate(document.body);
        if (window.__ag_i18n_observer) {
          try {
            window.__ag_i18n_observer.observe(document.body, I18N_OBS_OPTS);
          } catch (e) {}
        }
      }
      return true;
    }

    window.__ag_i18n_has_dict = function () {
      return i18nHasDict;
    };

    window.__ag_get_i18n_locale = function () {
      return ACTIVE_LOCALE;
    };

    window.__ag_get_i18n_loaded_locale = function () {
      return LOADED_DICT_LOCALE;
    };

    window.__ag_set_i18n_locale = function (nextLocale, optionalDict, optionalSkip) {
      const normalized = normalizeAppI18nLocale(nextLocale);
      const prevLocale = ACTIVE_LOCALE;
      if (isAppI18nLocaleDisabled(normalized)) {
        ACTIVE_LOCALE = 'off';
        window.__ag_i18n_locale = 'off';
        MODULES.i18n = false;
        clearI18nDictionaryState();
        i18nDictEpoch += 1;
        stopI18nEngine(true);
        return true;
      }
      if (normalized !== prevLocale && document.body) {
        restoreAllTranslations(document.body);
      }
      ACTIVE_LOCALE = normalized;
      window.__ag_i18n_locale = normalized;
      MODULES.i18n = true;
      if ((!optionalDict || typeof optionalDict !== 'object') && DICT_LOCALE !== normalized) {
        DICT = Object.create(null);
        SKIP_EXACT = new Set();
        window.__ag_i18n_dict = DICT;
        window.__ag_i18n_skip = SKIP_EXACT;
        DICT_LOCALE = normalized;
        LOADED_DICT_LOCALE = '';
      }
      i18nDictEpoch += 1;
      return startI18nEngine(optionalDict, optionalSkip);
    };

    window.__ag_set_i18n_enabled = function (enabled, optionalDict, optionalSkip) {
      if (enabled) {
        const cfgAppLang = window.__ag_hud_runtime_cfg && window.__ag_hud_runtime_cfg.appLanguage;
        const targetLoc = !isAppI18nLocaleDisabled(cfgAppLang)
          ? normalizeAppI18nLocale(cfgAppLang)
          : !isAppI18nLocaleDisabled(ACTIVE_LOCALE)
          ? ACTIVE_LOCALE
          : 'off';
        if (isAppI18nLocaleDisabled(targetLoc)) return false;
        return window.__ag_set_i18n_locale(targetLoc, optionalDict, optionalSkip);
      }
      return window.__ag_set_i18n_locale('off');
    };

    window.__ag_cleanup_fns.push(() => {
      stopI18nEngine(false);
    });

    if (MODULES.i18n && !isAppI18nLocaleDisabled(ACTIVE_LOCALE)) {
      startI18nEngine();
    } else if (document.body) {
      // 若宿主本地化处于关闭状态，实时将已翻译的文本与属性还原为宿主原生文案
      restoreAllTranslations(document.body);
    }
  }
