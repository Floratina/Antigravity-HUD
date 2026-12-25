import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createStudioServer } from '../devtools/studio-server.mjs';
import { buildCatalog } from '../devtools/generate-i18n-catalog.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('i18n-catalog covers 100% of core/locales/app/zh-CN.json entries with Chinese location and context', () => {
  const catPath = path.join(ROOT_DIR, 'devtools', 'i18n-catalog.json');
  const origCatRaw = fs.existsSync(catPath) ? fs.readFileSync(catPath, 'utf8') : null;
  const dict = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'locales', 'app', 'zh-CN.json'), 'utf8'));
  let catalog;
  try {
    catalog = buildCatalog({ silent: true });
  } finally {
    if (origCatRaw !== null) fs.writeFileSync(catPath, origCatRaw, 'utf8');
  }
  const dictKeys = Object.keys(dict).filter((k) => !k.startsWith('_'));
  assert.ok(dictKeys.length >= 1900, `Expected >= 1900 entries, got ${dictKeys.length}`);

  for (const k of dictKeys) {
    const meta = catalog.entries[k];
    assert.ok(meta, `Missing catalog entry for key: ${k}`);
    assert.ok(meta.location && meta.location.trim().length > 0, `Empty location for key: ${k}`);
    assert.ok(meta.context && meta.context.trim().length > 0, `Empty context for key: ${k}`);
  }
  assert.ok(Array.isArray(catalog.dynamicRules) && catalog.dynamicRules.length >= 20);
});

test('multi-language app & HUD dictionaries maintain key parity, placeholder parity, and HK Traditional lexicon', () => {
  const appZhCn = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'locales', 'app', 'zh-CN.json'), 'utf8'));
  const appZhHk = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'locales', 'app', 'zh-HK.json'), 'utf8'));
  const appJa = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'locales', 'app', 'ja.json'), 'utf8'));

  const zhCnKeys = Object.keys(appZhCn).filter((k) => !k.startsWith('_')).sort();
  const zhHkKeys = Object.keys(appZhHk).filter((k) => !k.startsWith('_')).sort();
  const jaKeys = Object.keys(appJa).filter((k) => !k.startsWith('_')).sort();
  assert.deepEqual(zhHkKeys, zhCnKeys, 'zh-HK app dict must cover 100% of zh-CN keys');
  assert.deepEqual(jaKeys, zhCnKeys, 'ja app dict must cover 100% of zh-CN keys');
  assert.equal(appZhHk['Settings'], '設定');
  assert.equal(appZhHk['Files Changed'], '更改的檔案');
  assert.equal(appZhHk['Default'], '預設');
  assert.equal(appJa['Settings'], '設定');
  assert.equal(appJa['New Conversation'], '新しい会話');
  assert.equal(appJa['Customizations'], 'カスタマイズ');
  assert.ok(appJa['Worktree'] === null || appJa['Worktree'] === 'Worktree');
  assert.equal(appJa['GitHub'], null);

  const hudLangs = ['zh-CN', 'zh-HK', 'ja', 'en'];
  const hudDicts = {};
  for (const l of hudLangs) {
    hudDicts[l] = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'locales', 'hud', `${l}.json`), 'utf8'));
  }
  const baseKeys = Object.keys(hudDicts['zh-CN']).sort();
  assert.ok(baseKeys.length >= 240, `Expected >= 240 HUD keys, got ${baseKeys.length}`);

  const extractPh = (s) => (String(s).match(/\{\d+\}/g) || []).sort().join(',');
  for (const l of hudLangs) {
    assert.deepEqual(Object.keys(hudDicts[l]).sort(), baseKeys, `HUD key mismatch in ${l}`);
    for (const k of baseKeys) {
      assert.ok(typeof hudDicts[l][k] === 'string' && hudDicts[l][k].trim().length > 0, `Empty HUD translation ${l}:${k}`);
      assert.equal(
        extractPh(hudDicts[l][k]),
        extractPh(hudDicts['zh-CN'][k]),
        `Placeholder mismatch for ${k} in ${l}: "${hudDicts[l][k]}"`
      );
    }
  }

  // Every static hudT / tr / _smTranslate / auxT('...') key referenced in runtime & web_ui.rs must exist in hud/zh-CN.json
  const rtDir = path.join(ROOT_DIR, 'core', 'runtime');
  const sourcesToScan = [
    ...fs.readdirSync(rtDir).filter((n) => n.endsWith('.js')).map((n) => path.join(rtDir, n)),
    path.join(ROOT_DIR, 'rust-daemon', 'src', 'web_ui.rs')
  ];
  const keyCallRe = /\b(?:hudT|tr|_smTranslate|auxT)\(\s*['"]([a-z0-9_.]+)['"]/g;
  for (const srcFile of sourcesToScan) {
    const content = fs.readFileSync(srcFile, 'utf8');
    let m;
    while ((m = keyCallRe.exec(content)) !== null) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(hudDicts['zh-CN'], m[1]),
        `Missing HUD dictionary key "${m[1]}" referenced in ${path.basename(srcFile)}`
      );
    }
  }
});

test('60-i18n-engine honors i18nSkip, translates dynamic account/greeting/path variables, and blocks emails/paths in collector', () => {
  const part60 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '60-i18n-engine.js'), 'utf8');
  const injected = part60.replace(
    'window.__ag_i18n_has_dict = function () {',
    `window.__test_compute = computeTextTranslation;
     window.__test_attr = resolveAttrTranslation;
     window.__test_collectible = looksLikeCollectibleUiEnglish;
     window.__test_allow_md = maybeAllowSystemMarkdownRoot;
     window.__ag_i18n_has_dict = function () {`
  );
  const sandbox = {
    window: {},
    document: { body: null },
    PATCH_VERSION: '2.0.0-test',
    DEFAULT_EXCLUDE_I18N: 'code, pre',
    SELECTORS: { excludeI18n: 'code, pre' },
    MODULES: { i18n: false },
    boot: {
      i18nDict: {
        Settings: '系统设置',
        Plan: '计划',
        Default: '默认',
        'Cloud Agents': '云端智能体'
      },
      i18nSkip: ['Plan', 'Worked for 10s', 'Select model, current: Gemini']
    },
    origTextMap: new WeakMap(),
    restoreAllTranslations: () => {}
  };
  sandbox.window.__ag_cleanup_fns = [];
  vm.runInNewContext(injected, sandbox);

  assert.equal(sandbox.window.__test_compute('Settings', null), '系统设置');
  assert.equal(sandbox.window.__test_compute('Plan', null), null, 'Skipped dictionary key must return null');
  assert.equal(sandbox.window.__test_compute('Worked for 10s', null), null, 'Skipped dynamic regex phrase must return null');
  assert.equal(sandbox.window.__test_compute('Worked for 12s', null), '已工作 12s', 'Non-skipped dynamic regex must still translate');
  assert.equal(sandbox.window.__test_attr('Select model, current: Gemini', null), null, 'Skipped aria-label must return null');
  assert.equal(sandbox.window.__test_attr('Select model, current: Claude', null), '模型，当前：Claude');

  // Dynamic account emails, home greetings, and customization paths
  assert.equal(sandbox.window.__test_compute('Signed in as alice@company.io', null), '当前登录身份：alice@company.io');
  assert.equal(sandbox.window.__test_compute('Connected as bob@work.org', null), '已关联帐户：bob@work.org');
  assert.equal(sandbox.window.__test_compute('GitHub: signed in as dev@company.io', null), 'GitHub：已登录为 dev@company.io');
  assert.equal(sandbox.window.__test_compute('Hey Alex, what should we build today?', null), '您好，Alex，今天准备构建什么项目？');
  assert.equal(sandbox.window.__test_compute('Welcome back, Alex. Where should we pick up?', null), '欢迎回来，Alex，准备从何处继续？');
  assert.equal(sandbox.window.__test_compute("Good to see you, Alex. What's next?", null), '您好，Alex，接下来准备处理什么任务？');
  assert.equal(
    sandbox.window.__test_attr('Global: Included by C:\\Users\\Demo\\.gemini\\config\\skills.json', null),
    '全局：由 C:\\Users\\Demo\\.gemini\\config\\skills.json 引入'
  );
  assert.equal(
    sandbox.window.__test_attr('Workspace: Installed in ~/.gemini/GEMINI.md', null),
    '工作区：安装于 ~/.gemini/GEMINI.md'
  );
  assert.equal(
    sandbox.window.__test_attr('Loading older messages…, showing 50 of 120', null),
    '正在加载更早的消息…（当前显示 50 / 120）'
  );

  // Collector privacy guardrails must never capture concrete emails or local machine paths
  assert.equal(sandbox.window.__test_collectible('Read-only mailbox (alice@outlook.com) via MCP'), false);
  assert.equal(sandbox.window.__test_collectible('Global: Included by C:\\Users\\Demo\\skills.json'), false);
  assert.equal(sandbox.window.__test_collectible('Installed in /Users/demo/.gemini/GEMINI.md'), false);
  assert.equal(sandbox.window.__test_collectible('Open Settings Dialog'), true);

  // Toast markdown notifications allow i18n while normal chat markdown roots stay excluded
  const toastMdAttrs = new Map();
  const mockToastMd = {
    nodeType: 1,
    hasAttribute: (k) => toastMdAttrs.has(k),
    setAttribute: (k, v) => toastMdAttrs.set(k, v),
    closest: (sel) => (sel === '[data-testid="toast-notification"]' ? {} : null)
  };
  const mockChatMd = {
    nodeType: 1,
    hasAttribute: () => false,
    setAttribute: () => {},
    closest: () => null
  };
  assert.equal(sandbox.window.__test_allow_md(mockToastMd), true, 'Toast markdown root must allow i18n');
  assert.equal(toastMdAttrs.get('data-ag-i18n-allow'), '1');
  assert.equal(sandbox.window.__test_allow_md(mockChatMd), false, 'Normal chat markdown root must remain excluded');
  assert.equal(
    sandbox.window.__test_compute(' menu).', { closest: (s) => (s === '[data-testid="toast-notification"]' ? {} : null) }),
    ' 菜单）。'
  );
  assert.equal(sandbox.window.__test_compute(' menu).', { closest: () => null }), null);

  // Dynamic credential modal titles, env conflict errors, and cloud workspace port messages
  assert.equal(sandbox.window.__test_compute('Replace secret: Service API Key', null), '替换密钥：Service API Key');
  assert.equal(sandbox.window.__test_compute('Add environment variable: APP_ENV', null), '添加环境变量：APP_ENV');
  assert.equal(sandbox.window.__test_compute('Plugin: github', null), '插件：github');
  assert.equal(
    sandbox.window.__test_compute('Environment variable "PATH" is reserved by the system and cannot be used. Choose a different key.', null),
    '环境变量“PATH”为系统保留项，不可使用，请更换其他键名。'
  );
  assert.equal(
    sandbox.window.__test_compute('No server is listening on port 3000 inside the cloud workspace. Start it, or ask the agent to, then retry.', null),
    '云端工作区内没有服务正在监听端口 3000。请先启动服务（或让智能体代为启动）后再重试。'
  );
  assert.equal(
    sandbox.window.__test_compute(
      "This permanently deletes all of your Cloud Agents conversations, projects, scheduled tasks, connected plugins and settings, and stops any running cloud agents. It can't be undone. Data in the desktop app and your Google account are not affected, and you can keep using Cloud Agents afterwards.",
      null
    ),
    '这将永久删除您的全部云端智能体对话、项目、计划任务、已连接插件及设置，并停止所有正在运行的智能体，操作不可撤销。桌面应用与 Google 帐户中的数据不受影响，之后仍可继续使用云端智能体。'
  );

  // Multi-locale dynamic switching (zh-HK -> ja -> en)
  sandbox.window.__ag_set_i18n_locale('zh-HK', { Settings: '系統設定', Plan: '計劃' }, []);
  assert.equal(sandbox.window.__test_compute('Settings', null), '系統設定');
  assert.equal(sandbox.window.__test_compute('3 files changed', null), '3 個檔案變更');
  assert.equal(sandbox.window.__test_compute('Weekly limit, resets in 2d 4h', null), '每週限額，2 天 4 小時後重設');
  assert.equal(sandbox.window.__test_attr('Select model, current: Claude', null), '模型，目前：Claude');

  sandbox.window.__ag_set_i18n_locale('ja', {}, ['Plan']);
  assert.equal(sandbox.window.__test_compute('Settings', null), null, 'Empty ja static dict must not leak zh-HK');
  assert.equal(sandbox.window.__test_compute('3 files changed', null), '3 件のファイル変更');
  assert.equal(sandbox.window.__test_compute('85% left', null), '残り 85%');
  assert.equal(sandbox.window.__test_compute('Weekly limit, resets in 2d 4h', null), '週次上限、2日 4時間後にリセット');
  assert.equal(sandbox.window.__test_attr('Select model, current: Claude', null), 'モデル（現在：Claude）');

  sandbox.window.__ag_set_i18n_locale('en');
  assert.equal(sandbox.window.__ag_get_i18n_locale(), 'off');
  assert.equal(sandbox.window.__ag_get_i18n_loaded_locale(), '');
  assert.equal(Object.keys(sandbox.window.__ag_i18n_dict).length, 0);
  assert.equal(sandbox.window.__ag_i18n_skip.size, 0);
  assert.equal(sandbox.window.__test_compute('3 files changed', null), null, 'Disabled locale must return null');
  assert.equal(sandbox.window.__test_attr('Select model, current: Claude', null), null, 'Disabled attr must return null');

  sandbox.window.__ag_set_i18n_locale('zh-HK', { Settings: '系統設定' }, ['Plan']);
  assert.equal(sandbox.window.__ag_get_i18n_loaded_locale(), 'zh-HK');
  sandbox.window.__ag_set_i18n_locale('off');
  assert.equal(sandbox.window.__ag_get_i18n_locale(), 'off');
  assert.equal(sandbox.window.__ag_get_i18n_loaded_locale(), '');
  assert.equal(sandbox.window.__test_compute('Settings', null), null, 'Off locale must clear dictionary and return null');
});

test('Dev Studio server serves all live endpoints and round-trips multi-language app & HUD localization cleanly', async () => {
  const i18nPath = path.join(ROOT_DIR, 'core', 'locales', 'app', 'zh-CN.json');
  const hudEnPath = path.join(ROOT_DIR, 'core', 'locales', 'hud', 'en.json');
  const part05Path = path.join(ROOT_DIR, 'core', 'runtime', '05-hud-i18n.js');
  const catPath = path.join(ROOT_DIR, 'devtools', 'i18n-catalog.json');
  const origI18nRaw = fs.readFileSync(i18nPath, 'utf8');
  const origHudEnRaw = fs.readFileSync(hudEnPath, 'utf8');
  const origPart05Raw = fs.readFileSync(part05Path, 'utf8');
  const origCatRaw = fs.readFileSync(catPath, 'utf8');

  const server = createStudioServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Check all live endpoints (including new HUD i18n workbench & per-lang app i18n)
    for (const ep of [
      '/',
      '/studio.css',
      '/stage-hud-i18n.js',
      '/live/fonts.css',
      '/live/hud.css',
      '/live/composer-stage.html',
      '/live/composer-runtime.js',
      '/live/turn-stage.html',
      '/live/turn-runtime.js',
      '/live/plugin-card-stage.html',
      '/live/plugin-card-runtime.js',
      '/live/aux-pane',
      '/live/aux-preload.js',
      '/live/i18n-tester.js',
      '/api/health',
      '/api/i18n/list',
      '/api/i18n/list?lang=zh-HK',
      '/api/i18n/list?lang=ja',
      '/api/hud-i18n/list'
    ]) {
      const r = await fetch(base + ep);
      assert.equal(r.status, 200, `GET ${ep} expected 200, got ${r.status}`);
      const txt = await r.text();
      assert.ok(txt.length > 20, `GET ${ep} returned unexpectedly short body`);
    }

    const indexHtml = await (await fetch(base + '/')).text();
    assert.ok(indexHtml.includes('程序本地化'), 'Index topbar must rename tab to 程序本地化');
    assert.ok(indexHtml.includes('面板本地化'), 'Index topbar must include 面板本地化 tab');

    const hkData = await (await fetch(base + '/api/i18n/list?lang=zh-HK')).json();
    assert.equal(hkData.lang, 'zh-HK');
    assert.ok(hkData.stats.translated >= 2900);

    const jaData = await (await fetch(base + '/api/i18n/list?lang=ja')).json();
    assert.equal(jaData.lang, 'ja');
    assert.ok(jaData.stats.translated >= 2900, 'ja must have all static entries translated');
    assert.equal(
      jaData.entries.filter((e) => e.kind === 'catalog-missing').length,
      0,
      'ja should have 0 missing static catalog entries'
    );
    assert.equal(jaData.stats.untranslated, hkData.stats.untranslated);
    const sampleJaEntry = jaData.entries.find((e) => e.key === 'New Conversation');
    assert.equal(sampleJaEntry.value, '新しい会話');
    assert.equal(sampleJaEntry.zhCnRef, '新建对话');

    const hudListData = await (await fetch(base + '/api/hud-i18n/list')).json();
    assert.ok(hudListData.stats.totalKeys >= 240);
    assert.equal(hudListData.stats.byLang.ja.missing, 0);

    // 1b. Verify Composer & Turn stages include Google Sans Flex font links, top-right titlebar host, and direct capture hooks
    const composerHtml = await (await fetch(base + '/live/composer-stage.html')).text();
    assert.ok(composerHtml.includes('Google+Sans+Flex'), 'Composer stage must load Google Sans Flex font');
    assert.ok(composerHtml.includes('/live/fonts.css'), 'Composer stage must include local fonts fallback stylesheet');
    assert.ok(composerHtml.includes('pane-titlebar-toolbar'), 'Composer stage must include mock top-right titlebar host');
    assert.ok(composerHtml.includes('telemetryPosition'), 'Composer stage must forward telemetryPosition');
    assert.ok(composerHtml.includes('__AG_STUDIO_APPLY_STATE__'), 'Composer stage must expose synchronous state apply hook for capture');
    assert.ok(composerHtml.includes('__AG_STUDIO_READ_LIVE_UI__'), 'Composer stage must expose live popover UI reader');

    const turnHtml = await (await fetch(base + '/live/turn-stage.html')).text();
    assert.ok(turnHtml.includes('Google+Sans+Flex'), 'Turn stage must load Google Sans Flex font');
    assert.ok(turnHtml.includes('/live/fonts.css'), 'Turn stage must include local fonts fallback stylesheet');
    assert.ok(turnHtml.includes('__AG_STUDIO_APPLY_STATE__'), 'Turn stage must expose synchronous state apply hook for capture');

    const pluginCardHtml = await (await fetch(base + '/live/plugin-card-stage.html')).text();
    assert.ok(pluginCardHtml.includes('__AG_STUDIO_APPLY_STATE__'), 'Plugin card stage must expose synchronous state apply hook for capture');

    // 2. Verify Aux Pane really came from web_ui.rs with safe preload bridge and deterministic capture hook
    const auxHtml = await (await fetch(base + '/live/aux-pane')).text();
    assert.ok(auxHtml.includes('重启并启用'), 'Aux Pane HTML should contain real web_ui.rs content');
    assert.ok(auxHtml.includes('/live/aux-preload.js'), 'Aux Pane should load studio mock preload bridge');
    const auxPreloadJs = await (await fetch(base + '/live/aux-preload.js')).text();
    assert.ok(auxPreloadJs.includes('__AG_STUDIO_APPLY_AUX_STATE__'), 'Aux preload must expose deterministic async state apply hook');
    assert.ok(auxPreloadJs.includes('__AG_STUDIO_READ_LIVE_AUX__'), 'Aux preload must expose live aux state reader');

    // 3. Round-trip skip -> unskip on an existing key without auto-syncing deployed plugin
    const testKey = 'New Conversation';
    const skipRes = await fetch(base + '/api/i18n/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'zh-CN', ops: [{ action: 'skip', key: testKey }], autoSync: false })
    });
    assert.equal(skipRes.status, 200);
    const afterSkip = JSON.parse(fs.readFileSync(i18nPath, 'utf8'));
    assert.equal(afterSkip[testKey], null, 'Skipped key must be written as null in core/locales/app/zh-CN.json');

    const unskipRes = await fetch(base + '/api/i18n/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'zh-CN', ops: [{ action: 'unskip', key: testKey }], autoSync: false })
    });
    assert.equal(unskipRes.status, 200);
    const afterUnskip = JSON.parse(fs.readFileSync(i18nPath, 'utf8'));
    assert.equal(afterUnskip[testKey], '新建对话', 'Unskip must restore backed-up Chinese translation');

    // 3b. Clearing a translation without toggling skip must move the key back to untranslated (not skipped, not deleted)
    const clearKey = 'Toggle Developer Tools';
    const clearRes = await fetch(base + '/api/i18n/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'zh-CN', ops: [{ action: 'clear', key: clearKey }], autoSync: false })
    });
    assert.equal(clearRes.status, 200);
    const afterClearDict = JSON.parse(fs.readFileSync(i18nPath, 'utf8'));
    assert.equal(
      Object.prototype.hasOwnProperty.call(afterClearDict, clearKey),
      false,
      'Cleared key must be removed from zh-CN.json rather than written as null'
    );
    const afterClearList = await (await fetch(base + '/api/i18n/list?lang=zh-CN')).json();
    const clearedItem = afterClearList.entries.find((e) => e.key === clearKey);
    assert.ok(clearedItem, 'Cleared key must remain visible in localization list (even if matching a dynamic attr fallback)');
    assert.equal(clearedItem.status, 'untranslated', 'Cleared key must return to untranslated status');
    assert.equal(clearedItem.skipped, false, 'Cleared key must NOT be marked skipped');
    assert.equal(clearedItem.value, '', 'Cleared key must have empty translation value');

    const restoreClearRes = await fetch(base + '/api/i18n/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'zh-CN', ops: [{ action: 'add', key: clearKey, value: '切换开发者工具' }], autoSync: false })
    });
    assert.equal(restoreClearRes.status, 200);
    const afterRestoreList = await (await fetch(base + '/api/i18n/list?lang=zh-CN')).json();
    const restoredItem = afterRestoreList.entries.find((e) => e.key === clearKey);
    assert.equal(restoredItem.status, 'translated');
    assert.equal(restoredItem.value, '切换开发者工具');

    // 4. Round-trip HUD panel localization save
    const hudSaveRes = await fetch(base + '/api/hud-i18n/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ops: [{ key: 'status.ready', lang: 'en', value: 'Status: Ready (Test)' }],
        autoSync: false
      })
    });
    assert.equal(hudSaveRes.status, 200);
    const afterHudEn = JSON.parse(fs.readFileSync(hudEnPath, 'utf8'));
    assert.equal(afterHudEn['status.ready'], 'Status: Ready (Test)');
  } finally {
    server.close();
    // Restore exact original files so test leaves working tree clean
    fs.writeFileSync(i18nPath, origI18nRaw, 'utf8');
    fs.writeFileSync(hudEnPath, origHudEnRaw, 'utf8');
    fs.writeFileSync(part05Path, origPart05Raw, 'utf8');
    fs.writeFileSync(catPath, origCatRaw, 'utf8');
  }
});

test('00-head, 05-hud-i18n & 70-hud-settings-ui handle 4-language switching, independent typography toggles, and clean teardown', () => {
  const part00 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '00-head.js'), 'utf8');
  const part05 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '05-hud-i18n.js'), 'utf8');
  const part70 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '70-hud-settings-ui.js'), 'utf8');

  const attrs = new Map();
  const styleProps = new Map();
  const nodesById = new Map();
  const fakeDocEl = {
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    style: {
      setProperty: (k, v) => styleProps.set(k, String(v)),
      getPropertyValue: (k) => styleProps.get(k) || '',
      removeProperty: (k) => styleProps.delete(k)
    }
  };
  const fakeHead = {
    appendChild: (el) => {
      if (el) {
        el.parentNode = fakeHead;
        if (el.id) nodesById.set(el.id, el);
      }
    },
    insertBefore: (el) => {
      if (el) {
        el.parentNode = fakeHead;
        if (el.id) nodesById.set(el.id, el);
      }
    }
  };
  const fakeDoc = {
    documentElement: fakeDocEl,
    head: fakeHead,
    body: null,
    getElementsByTagName: () => [fakeHead],
    getElementById: (id) => nodesById.get(id) || null,
    createElement: () => {
      const el = {
        id: '',
        textContent: '',
        parentNode: null,
        style: {},
        setAttribute: () => {},
        remove: () => {
          if (el.id && nodesById.get(el.id) === el) nodesById.delete(el.id);
          el.parentNode = null;
        }
      };
      return el;
    },
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  const sentPatches = [];
  const win = {
    location: { protocol: 'https:', hostname: '127.0.0.1', href: 'https://127.0.0.1/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    __agHudUpdateConfig: (raw) => sentPatches.push(JSON.parse(raw))
  };
  win.top = win;
  win.window = win;

  const combined =
    part00 +
    '\n' +
    part05 +
    '\nfunction escapeStatusHtml(s){return String(s||"");}\n' +
    part70 +
    '\nwindow.__test_buildCard = buildHudPluginCardInnerHtml;\n})(__BOOT__);';

  const engineCalls = [];
  let loadedEngineLocale = '';
  win.__ag_set_i18n_locale = (loc, dict, skip) => {
    engineCalls.push({ loc, hasDict: Boolean(dict), hasSkip: Array.isArray(skip) });
    loadedEngineLocale = loc === 'off' ? '' : dict ? loc : loadedEngineLocale === loc ? loc : '';
    return true;
  };
  win.__ag_get_i18n_locale = () => (loadedEngineLocale || 'off');
  win.__ag_get_i18n_loaded_locale = () => loadedEngineLocale;

  const sandbox = {
    window: win,
    document: fakeDoc,
    navigator: { platform: 'Win32', language: 'zh-CN', languages: ['zh-CN'] },
    performance: { now: () => 0 },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    __BOOT__: {
      backend: 'rust-sidecar',
      version: '2.0.0-test',
      enabled: true,
      language: 'zh-CN',
      languagePreference: 'auto',
      appLanguage: 'off',
      typography: { enabled: false, replyFontSize: 15, uiFontSize: 14 },
      modules: { i18n: false, metrics: true }
    }
  };
  vm.runInNewContext(combined, sandbox);

  // Disabled by default: no custom attribute or typography style tag
  assert.equal(attrs.get('data-ag-custom-typography'), undefined);
  assert.equal(nodesById.get('ag-hud-typography-vars'), undefined);

  // Enable master switch & verify dedicated <style id="ag-hud-typography-vars">
  win.__ag_update_hud_config({ typography: { enabled: true, replyFontSize: 15, uiFontSize: 14 } });
  assert.equal(attrs.get('data-ag-custom-typography'), '1');
  const typoStyle = nodesById.get('ag-hud-typography-vars');
  assert.ok(typoStyle, 'Expected dedicated #ag-hud-typography-vars style tag');
  assert.ok(typoStyle.textContent.includes('--ag-reply-font-size: 15px'));
  assert.ok(typoStyle.textContent.includes('--ag-ui-font-size: 14px'));
  assert.ok(typoStyle.textContent.includes('--ag-ui-font-scale: 1;'));
  assert.ok(!typoStyle.textContent.includes('--ag-reply-font-scale: 1;'));
  assert.equal(sentPatches.length, 1);
  assert.deepEqual(sentPatches[0].typography, { enabled: true, replyFontSize: 15, uiFontSize: 14 });

  // Heartbeat self-heals if host strips data-ag-custom-typography or #ag-hud-typography-vars
  attrs.delete('data-ag-custom-typography');
  typoStyle.remove();
  win.__ag_hud_hb(Date.now(), '2.0.0-test');
  assert.equal(attrs.get('data-ag-custom-typography'), '1');
  assert.ok(nodesById.get('ag-hud-typography-vars'));

  // Card HTML includes master switch, position control, and typography sub-controls
  const html = win.__test_buildCard();
  assert.ok(html.includes('仪表盘显示位置'));
  assert.ok(html.includes('对话框底部'));
  assert.ok(html.includes('窗口右上角'));
  assert.ok(html.includes('自定义字号'));
  assert.ok(html.includes('回答区域字号'));
  assert.ok(html.includes('系统界面字号'));
  assert.ok(html.includes('15px'));
  assert.ok(html.includes('14px'));

  // Position patch updates runtime config and triggers rerender callback with positionChanged=true
  let rerenderArg = null;
  win.__ag_rerender_cached_telemetry = (posChanged) => {
    rerenderArg = posChanged;
  };
  assert.equal(win.__ag_hud_runtime_cfg.telemetryPosition, 'bottom');
  win.__ag_update_hud_config({ telemetryPosition: 'top-right' });
  assert.equal(win.__ag_hud_runtime_cfg.telemetryPosition, 'top-right');
  assert.equal(rerenderArg, true);
  const lastPatch = sentPatches[sentPatches.length - 1];
  assert.equal(lastPatch.telemetryPosition, 'top-right');
  assert.ok(lastPatch._seq >= 2, 'Config patches must carry monotonically increasing _seq');

  // Stale appliedSeq from an older in-flight Sidecar echo must NOT roll back newer local state
  rerenderArg = null;
  win.__ag_apply_runtime_config({ telemetryPosition: 'bottom', appliedSeq: lastPatch._seq - 1 });
  assert.equal(win.__ag_hud_runtime_cfg.telemetryPosition, 'top-right');
  assert.equal(rerenderArg, null);

  // Up-to-date live runtime config apply from Sidecar handles position rollback
  rerenderArg = null;
  win.__ag_apply_runtime_config({ telemetryPosition: 'bottom', appliedSeq: lastPatch._seq });
  assert.equal(win.__ag_hud_runtime_cfg.telemetryPosition, 'bottom');
  assert.equal(rerenderArg, true);

  // Settings card renders separate Panel Language (with Auto) and Interface Language (with Off) rows
  assert.ok(html.includes('面板语言'));
  assert.ok(html.includes('data-ag-cfg-key="language" data-ag-cfg-val="auto"'));
  assert.ok(html.includes('自动'));
  assert.ok(html.includes('界面语言'));
  assert.ok(html.includes('data-ag-cfg-key="appLanguage" data-ag-cfg-val="off"'));
  assert.ok(html.includes('关闭'));
  assert.ok(html.includes('模型额度监控'));
  assert.ok(html.includes('周额度每日分配参考线'));
  assert.ok(!html.includes('估算账号在家人群组中的使用额度'));
  assert.ok(!html.includes('data-ag-quota-track-toggle'));

  // Switching Panel Language updates HUD strings & languagePreference WITHOUT enabling host i18n
  engineCalls.length = 0;
  win.__ag_update_hud_config({ language: 'zh-HK' });
  assert.equal(win.__ag_hud_runtime_cfg.language, 'zh-HK');
  assert.equal(win.__ag_hud_runtime_cfg.languagePreference, 'zh-HK');
  assert.equal(win.__ag_hud_runtime_cfg.appLanguage, 'off');
  assert.equal(win.__ag_hud_runtime_cfg.modules.i18n, false);
  assert.equal(engineCalls.length, 0, 'Panel language change must not touch host i18n engine');
  assert.ok(win.__test_buildCard().includes('面板語言'));

  win.__ag_update_hud_config({ language: 'ja' });
  assert.equal(win.__ag_hud_runtime_cfg.language, 'ja');
  assert.equal(win.__ag_hud_runtime_cfg.modules.i18n, false);
  assert.ok(win.__test_buildCard().includes('パネル言語'));

  win.__ag_update_hud_config({ language: 'en' });
  assert.equal(win.__ag_hud_runtime_cfg.language, 'en');
  assert.equal(win.__ag_hud_runtime_cfg.modules.i18n, false);
  assert.ok(win.__test_buildCard().includes('Panel Language'));
  assert.ok(win.__test_buildCard().includes('Interface Language'));

  // Switching Panel Language back to Auto preserves languagePreference = 'auto'
  win.__ag_update_hud_config({ language: 'auto' });
  assert.equal(win.__ag_hud_runtime_cfg.languagePreference, 'auto');
  assert.equal(win.__ag_hud_runtime_cfg.language, 'zh-CN');
  assert.equal(sentPatches[sentPatches.length - 1].language, 'auto');

  // Switching Interface Language (appLanguage) independently enables/disables host i18n without altering Panel Language
  win.__ag_update_hud_config({ language: 'en' });
  win.__ag_update_hud_config({ appLanguage: 'zh-HK' });
  assert.equal(win.__ag_hud_runtime_cfg.language, 'en');
  assert.equal(win.__ag_hud_runtime_cfg.appLanguage, 'zh-HK');
  assert.equal(win.__ag_hud_runtime_cfg.modules.i18n, true);
  assert.equal(engineCalls[engineCalls.length - 1].loc, 'zh-HK');

  // Missing host dictionary on up-to-date runtime apply returns false to request full Sidecar re-injection
  const seqAfterAppEnable = sentPatches[sentPatches.length - 1]._seq;
  assert.equal(
    win.__ag_apply_runtime_config({
      appliedSeq: seqAfterAppEnable,
      language: 'en',
      languagePreference: 'en',
      appLanguage: 'zh-HK',
      modules: { i18n: true, metrics: true }
    }),
    false
  );

  // Receiving the dictionary succeeds and loads the locale
  assert.equal(
    win.__ag_apply_runtime_config({
      appliedSeq: seqAfterAppEnable,
      language: 'en',
      languagePreference: 'en',
      appLanguage: 'zh-HK',
      modules: { i18n: true, metrics: true },
      i18nDict: { Settings: '設定' },
      i18nSkip: []
    }),
    true
  );
  assert.equal(loadedEngineLocale, 'zh-HK');

  // Turning Interface Language back to off restores native UI while keeping Panel Language untouched
  win.__ag_update_hud_config({ appLanguage: 'off' });
  assert.equal(win.__ag_hud_runtime_cfg.language, 'en');
  assert.equal(win.__ag_hud_runtime_cfg.appLanguage, 'off');
  assert.equal(win.__ag_hud_runtime_cfg.modules.i18n, false);
  assert.equal(loadedEngineLocale, '');

  // Teardown cleanly restores host DOM
  win.__ag_teardown_hud();
  assert.equal(attrs.get('data-ag-custom-typography'), undefined);
  assert.equal(nodesById.get('ag-hud-typography-vars'), undefined);
});

test('45-telemetry-renderer renders 2-col quota grid, Pro Argon full row, adaptive windows, daily dividers, and 4 languages', () => {
  const part05 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '05-hud-i18n.js'), 'utf8');
  const part45 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '45-telemetry-renderer.js'), 'utf8');
  const win = {};
  const sandbox = {
    window: win,
    MODULES: { metrics: true, quota: true },
    escapeStatusHtml: (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  };
  vm.runInNewContext(
    part05 +
      '\n' +
      part45 +
      '\nwindow.__test_renderQuota = renderQuotaSectionHtml;\nwindow.__test_renderTooltip = renderMetricsTooltipFromStats;\nwindow.__test_buildPrefs = buildTooltipQuickPrefsHtml;\nwindow.__test_budgetMarks = computeWeeklyBudgetMarkers;',
    sandbox
  );

  // Quick preferences drawer in popover exposes Panel Language (with Auto) and omits host appLanguage & daily budget controls
  const quickPrefsHtml = win.__test_buildPrefs({ language: 'zh-CN', languagePreference: 'auto', modules: { i18n: false } });
  assert.ok(!quickPrefsHtml.includes('周额度每日分配'));
  assert.ok(quickPrefsHtml.includes('面板语言'));
  assert.ok(quickPrefsHtml.includes('data-ag-cfg-key="language" data-ag-cfg-val="auto"'));
  assert.ok(!quickPrefsHtml.includes('data-ag-cfg-key="appLanguage"'));

  const nowMs = Date.parse('2026-11-28T10:00:00Z');
  const wkReset = '2026-12-03T07:00:00Z';
  const h5Reset = '2026-11-28T14:13:00Z';
  const proQuota = {
    available: true,
    isStale: false,
    account: { tierBadge: 'Google AI Pro' },
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini 模型',
        isAvailable: true,
        has5h: true,
        hasLong: true,
        longWindow: {
          windowKind: 'weekly',
          periodDays: 7,
          remainingPct: 74,
          usedPct: 26,
          resetTime: wkReset
        },
        shortWindow: { windowKind: '5h', remainingPct: 95, usedPct: 5, resetTime: h5Reset }
      },
      {
        poolKey: 'Claude & GPT',
        poolLabel: 'Claude 与 GPT 模型',
        isAvailable: true,
        has5h: true,
        hasLong: true,
        longWindow: { windowKind: 'weekly', periodDays: 7, remainingPct: 100, usedPct: 0, resetTime: null },
        shortWindow: { windowKind: '5h', remainingPct: 100, usedPct: 0, resetTime: null }
      },
      {
        poolKey: 'Argon',
        poolLabel: 'Gemini 4 Argon',
        isAvailable: true,
        has5h: false,
        hasLong: true,
        longWindow: { windowKind: 'weekly', periodDays: 7, remainingPct: 66, usedPct: 34, resetTime: wkReset }
      }
    ]
  };

  // Pro tier with custom Monday-Sunday daily budget renders clean single-segment official bars
  const htmlPro = win.__test_renderQuota(
    proQuota,
    {
      modules: { quota: true },
      quota: {
        dailyBudget: { enabled: true, mode: 'custom', weights: [10, 10, 10, 10, 10, 25, 25] }
      }
    },
    nowMs
  );
  assert.ok(htmlPro.includes('Gemini 模型'));
  assert.ok(htmlPro.includes('Claude 与 GPT 模型'));
  assert.ok(htmlPro.includes('ag-tt-quota-fullrow'), 'Pro Argon must occupy a full bottom row');
  assert.ok(htmlPro.includes('Gemini 4 Argon · 每周限额'));
  assert.ok(htmlPro.includes('74% 剩余'));
  assert.ok(htmlPro.includes('95% 剩余'));
  assert.ok(htmlPro.includes('ag-tt-quota-tick'), 'Weekly bars must render daily budget ticks when enabled');
  assert.ok(htmlPro.includes('ag-tt-quota-fill'), 'Official quota renders single-segment fill');
  assert.ok(!htmlPro.includes('ag-tt-quota-fill-other'));
  assert.ok(!htmlPro.includes('ag-tt-quota-acct'));
  assert.ok(!htmlPro.includes('is-dual'));

  // Verify custom weights Monday..Sunday sum ticks accurately (6 internal dividers)
  const marks = win.__test_budgetMarks(
    { enabled: true, mode: 'custom', weights: [10, 10, 10, 10, 10, 25, 25] },
    wkReset,
    0,
    nowMs
  );
  assert.equal(marks.ticks.length, 6);
  assert.ok(marks.todayTargetPct > 0 && marks.todayTargetPct <= 100);

  // Free/monthly tier without 5h bucket: must automatically hide 5h limit & omit weekly ticks on monthly bar
  const freeQuota = {
    available: true,
    isStale: false,
    account: { tierBadge: 'Google AI Free' },
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini 模型',
        isAvailable: true,
        has5h: false,
        hasLong: true,
        shortWindow: null,
        longWindow: { windowKind: 'monthly', periodDays: 30, remainingPct: 82, usedPct: 18, resetTime: '2026-12-20T10:00:00Z' }
      },
      {
        poolKey: 'Claude & GPT',
        poolLabel: 'Claude 与 GPT 模型',
        isAvailable: true,
        has5h: false,
        hasLong: true,
        shortWindow: null,
        longWindow: { windowKind: 'weekly', periodDays: 7, remainingPct: 60, usedPct: 40, resetTime: wkReset }
      }
    ]
  };
  const htmlFree = win.__test_renderQuota(
    freeQuota,
    { modules: { quota: true }, quota: { dailyBudget: { enabled: true, mode: 'even', weights: [14, 14, 14, 14, 14, 15, 15] } } },
    nowMs
  );
  assert.ok(!htmlFree.includes('5 小时限额'), 'Tiers without 5h bucket must not show 5h limit');
  assert.ok(htmlFree.includes('每月限额'));
  assert.ok(!htmlFree.includes('ag-tt-quota-fullrow'), 'No Argon row when pool is absent');

  // Verify full tooltip DOM ordering: context -> L2 (response time / outputs / session totals) -> quota section
  const fullTooltipHtml = win.__test_renderTooltip(
    {
      genIdx: 3,
      ctx: 50000,
      contextLimit: 256000,
      ctxPct: 20,
      stepCacheRate: '80.0%',
      sessionCacheRate: '85.0%',
      totDur: 5.2,
      streamDur: 4.1,
      outTok: 500,
      thinkTok: 200,
      respTok: 300,
      totalIn: 10000,
      totalCache: 40000,
      totalOut: 1200,
      totalThink: 400,
      totalResp: 800,
      userStepsCount: 2,
      validCount: 3
    },
    { modules: { quota: true }, quota: { dailyBudget: { enabled: true, mode: 'even', weights: [14, 14, 14, 14, 14, 15, 15] } } },
    proQuota,
    nowMs
  );
  const idxCtx = fullTooltipHtml.indexOf('当前上下文');
  const idxL2 = fullTooltipHtml.indexOf('ag-tt-l2');
  const idxSessionTotal = fullTooltipHtml.indexOf('累计输出');
  const idxQuota = fullTooltipHtml.indexOf('ag-tt-quota');
  assert.ok(idxCtx > 0 && idxL2 > idxCtx, 'L2 breakdown must follow current context');
  assert.ok(idxSessionTotal > idxL2 && idxQuota > idxSessionTotal, 'Quota section must render below L2 breakdown when expanded');

  // Verify 4-language tooltip rendering (zh-HK, ja, en)
  const sampleStats = { genIdx: 2, ctx: 50000, contextLimit: 256000, ctxPct: 20, stepCacheRate: '80.0%', sessionCacheRate: '85.0%' };
  const ttHk = win.__test_renderTooltip(sampleStats, { language: 'zh-HK', modules: { quota: true } }, proQuota, nowMs);
  assert.ok(ttHk.includes('目前上下文'));
  assert.ok(ttHk.includes('Claude 與 GPT 模型'));

  const ttJa = win.__test_renderTooltip(sampleStats, { language: 'ja', modules: { quota: true } }, proQuota, nowMs);
  assert.ok(ttJa.includes('現在のコンテキスト'));
  assert.ok(ttJa.includes('Claude &amp; GPT モデル') || ttJa.includes('Claude & GPT モデル'));

  const ttEn = win.__test_renderTooltip(sampleStats, { language: 'en', modules: { quota: true } }, proQuota, nowMs);
  assert.ok(ttEn.includes('Current Context'));
  assert.ok(ttEn.includes('Claude &amp; GPT Models') || ttEn.includes('Claude & GPT Models'));

  // Quick preferences drawer includes quota reset time toggle and omits Live Telemetry switch
  assert.ok(ttEn.includes('data-ag-quota-reset-fmt="countdown"'));
  assert.ok(ttEn.includes('data-ag-quota-reset-fmt="timestamp"'));
  assert.ok(!ttEn.includes('data-ag-cfg-mod="metrics"'), 'Live Telemetry switch must not appear in popover quick prefs');

  // Absolute reset timestamp formatting across all 4 locales (zh-HK uses DD/MM day-first order, no title tooltip)
  const localResetDt = new Date(2026, 11, 3, 15, 42, 0); // Dec 3, 15:42 local
  const localNowMs = new Date(2026, 10, 30, 12, 0, 0).getTime();
  const tsQuota = {
    available: true,
    isStale: false,
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini 模型',
        isAvailable: true,
        hasLong: true,
        longWindow: { windowKind: 'weekly', periodDays: 7, remainingPct: 55, usedPct: 45, resetMs: localResetDt.getTime() }
      }
    ]
  };
  const tsCn = win.__test_renderQuota(tsQuota, { language: 'zh-CN', modules: { quota: true }, quota: { resetTimeFormat: 'timestamp' } }, localNowMs);
  assert.ok(tsCn.includes('<div class="ag-tt-quota-sub">于 12月3日 15:42 重置</div>'));

  const tsHk = win.__test_renderQuota(tsQuota, { language: 'zh-HK', modules: { quota: true }, quota: { resetTimeFormat: 'timestamp' } }, localNowMs);
  assert.ok(tsHk.includes('<div class="ag-tt-quota-sub">於 03/12 15:42 重設</div>'));

  const tsJa = win.__test_renderQuota(tsQuota, { language: 'ja', modules: { quota: true }, quota: { resetTimeFormat: 'timestamp' } }, localNowMs);
  assert.ok(tsJa.includes('<div class="ag-tt-quota-sub">12月3日 15:42 にリセット</div>'));

  const tsEn = win.__test_renderQuota(tsQuota, { language: 'en', modules: { quota: true }, quota: { resetTimeFormat: 'timestamp' } }, localNowMs);
  assert.ok(tsEn.includes('<div class="ag-tt-quota-sub">Resets on Dec 3, 15:42</div>'));

  // Neutral multi-model dedicated pool renders localized "Dedicated Quota" + hover model list in all 4 languages
  const dedicatedMultiQuota = {
    available: true,
    isStale: false,
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini 模型',
        isAvailable: true,
        has5h: true,
        windows: [{ windowKind: '5h', remainingPct: 88.4, usedPct: 11.6, resetTime: h5Reset }]
      },
      {
        poolKey: 'Dedicated',
        poolLabel: '专项额度',
        isAvailable: true,
        hasLong: true,
        models: ['Gemini 5 Alpha', 'Gemini 5 Beta'],
        windows: [{ windowKind: 'weekly', periodDays: 7, remainingPct: 45, usedPct: 55, resetTime: wkReset }]
      }
    ]
  };
  const dedCn = win.__test_renderQuota(dedicatedMultiQuota, { language: 'zh-CN', modules: { quota: true } }, nowMs);
  assert.ok(dedCn.includes('专项额度 · 每周限额'));
  assert.ok(dedCn.includes('title="包含模型：Gemini 5 Alpha, Gemini 5 Beta"'));

  const dedHk = win.__test_renderQuota(dedicatedMultiQuota, { language: 'zh-HK', modules: { quota: true } }, nowMs);
  assert.ok(dedHk.includes('專項額度 · 每週限額'));
  assert.ok(dedHk.includes('title="包含模型：Gemini 5 Alpha, Gemini 5 Beta"'));

  const dedJa = win.__test_renderQuota(dedicatedMultiQuota, { language: 'ja', modules: { quota: true } }, nowMs);
  assert.ok(dedJa.includes('特別枠 · 週次上限'));
  assert.ok(dedJa.includes('title="対象モデル：Gemini 5 Alpha, Gemini 5 Beta"'));

  const dedEn = win.__test_renderQuota(dedicatedMultiQuota, { language: 'en', modules: { quota: true } }, nowMs);
  assert.ok(dedEn.includes('Dedicated Quota · Weekly Limit'));
  assert.ok(dedEn.includes('title="Models: Gemini 5 Alpha, Gemini 5 Beta"'));
});

test('50-telemetry-ui locates deeply nested side-question header actions container', () => {
  const part05 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '05-hud-i18n.js'), 'utf8');
  const part50 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '50-telemetry-ui.js'), 'utf8');
  const injected =
    part05 +
    '\n' +
    part50 +
    '\nwindow.__test_findSideTopbarContext = findSideTopbarContext;\n';

  function makeNode(tag, attrs = {}, rect = { left: 992, top: 70, width: 707, height: 40 }) {
    const node = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children: [],
      parentElement: null,
      style: {},
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      getBoundingClientRect() { return rect; },
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      contains(target) {
        let c = target;
        while (c) {
          if (c === this) return true;
          c = c.parentElement;
        }
        return false;
      },
      matches(sel) {
        const parts = sel.split(',').map((s) => s.trim());
        for (const p of parts) {
          const m = p.match(/^\[data-testid="([^"]+)"\]$/);
          if (m && this.attrs['data-testid'] === m[1]) return true;
        }
        return false;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const ch of n.children) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      get lastElementChild() { return this.children[this.children.length - 1] || null; }
    };
    return node;
  }

  // Simulate deep 7-level nesting between sideHdrParent and side-question-tab-content
  const body = makeNode('body', {}, { left: 0, top: 0, width: 1707, height: 1017 });
  const sideRoot = body.appendChild(makeNode('div', {}, { left: 992, top: 70, width: 707, height: 939 }));
  const sideHdr = sideRoot.appendChild(makeNode('div', {}, { left: 992, top: 70, width: 707, height: 40 }));
  const titleWrap = sideHdr.appendChild(makeNode('div', {}, { left: 1004, top: 80, width: 500, height: 20 }));
  titleWrap.appendChild(makeNode('span', { 'data-testid': 'side-question-tab-header-title' }, { left: 1004, top: 80, width: 500, height: 20 }));
  const actionsWrap = sideHdr.appendChild(makeNode('div', {}, { left: 1631, top: 76, width: 60, height: 28 }));
  const innerBtns = actionsWrap.appendChild(makeNode('div', {}, { left: 1631, top: 76, width: 60, height: 28 }));
  const promoteSpan = innerBtns.appendChild(makeNode('span', {}, { left: 1631, top: 76, width: 28, height: 28 }));
  promoteSpan.appendChild(makeNode('button', { 'data-testid': 'side-question-tab-promote' }, { left: 1631, top: 76, width: 28, height: 28 }));
  innerBtns.appendChild(makeNode('button', { 'data-testid': 'side-question-tab-delete' }, { left: 1663, top: 76, width: 28, height: 28 }));

  let deep = sideRoot;
  for (let d = 0; d < 7; d++) {
    deep = deep.appendChild(makeNode('div', {}, { left: 992, top: 110, width: 707, height: 899 }));
  }
  const sideContent = deep.appendChild(makeNode('div', { 'data-testid': 'side-question-tab-content' }, { left: 992, top: 110, width: 707, height: 899 }));

  const win = {
    location: { pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    __ag_cleanup_fns: []
  };
  const sandbox = {
    window: win,
    document: {
      body,
      hidden: false,
      getElementById: () => null,
      querySelector: (sel) => body.querySelector(sel),
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    history: { pushState: () => {}, replaceState: () => {} },
    MODULES: { metrics: false },
    SELECTORS: { inputBoxId: 'antigravity.agentSidePanelInputBox' },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {}
  };
  vm.runInNewContext(injected, sandbox);

  const ctx = win.__test_findSideTopbarContext({ key: 'side', container: sideContent, inputBox: sideContent });
  assert.ok(ctx, 'findSideTopbarContext must locate deeply nested side header');
  assert.equal(ctx.headerRow, sideHdr);
  assert.equal(ctx.targetContainer, actionsWrap);
  assert.equal(ctx.prependToContainer, true);
});

test('40-status-machine & 50-telemetry-ui animate toast expand/collapse and sequential chip/toast fade swap', async () => {
  const part05 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '05-hud-i18n.js'), 'utf8');
  const part40 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '40-status-machine.js'), 'utf8');
  const part50 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '50-telemetry-ui.js'), 'utf8');

  const timers = [];
  const fakeSetTimeout = (fn, ms) => {
    const id = timers.length + 1;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  const flushTimers = () => {
    const pending = timers.splice(0, timers.length);
    for (const t of pending) {
      if (!t.cleared) t.fn();
    }
  };

  function makeEl(className = '') {
    const attrs = {};
    return {
      className,
      textContent: '',
      innerHTML: '',
      isConnected: true,
      children: [],
      get offsetWidth() { return 100; },
      get offsetHeight() { return 40; },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      setAttribute(k, v) { attrs[k] = String(v); },
      removeAttribute(k) { delete attrs[k]; },
      querySelector(sel) {
        return this.children.find((c) => sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) || null;
      }
    };
  }

  const tt = makeEl('');
  tt.setAttribute('data-visible', '1');
  const chipEl = makeEl('ag-tt-live-chip');
  const noteEl = makeEl('ag-tt-wait-note');
  const cardEl = makeEl('ag-tt-wait-note-card');
  noteEl.children.push(cardEl);
  tt.children.push(chipEl, noteEl);

  const win = {
    location: { pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    __ag_cleanup_fns: []
  };
  const sandbox = {
    window: win,
    document: {
      body: { classList: { contains: () => false } },
      hidden: false,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    history: { pushState: () => {}, replaceState: () => {} },
    MODULES: { metrics: false },
    SELECTORS: { inputBoxId: 'antigravity.agentSidePanelInputBox' },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 1,
    clearInterval: () => {}
  };
  vm.runInNewContext(
    part05 +
      '\n' +
      part40 +
      '\n' +
      part50 +
      '\nwindow.__test_computeStatus = computeStatusSnapshot;\nwindow.__test_syncOverlay = syncTooltipLiveOverlay;\n',
    sandbox
  );

  // Verify noteKey stability across seconds tick and uniqueness across toast types (including model-switch variants)
  const sWait1 = win.__test_computeStatus({ st: { pendingKind: 'llm', lastModelLabel: 'Gemini 4 Neon' }, curModel: 'Gemini 4 Neon', waitSec: 70 });
  const sWait2 = win.__test_computeStatus({ st: { pendingKind: 'llm', lastModelLabel: 'Gemini 4 Neon' }, curModel: 'Gemini 4 Neon', waitSec: 71 });
  const sWaitSwitched = win.__test_computeStatus({ st: { pendingKind: 'llm', lastModelLabel: 'Gemini 4 Neon' }, curModel: 'Claude Sonnet', waitSec: 71 });
  const sRetry = win.__test_computeStatus({ st: { pendingKind: 'llm', pendingRetrying: true, retryReason: '429' }, waitSec: 72 });
  const sErr = win.__test_computeStatus({ st: { pendingKind: 'idle', lastErrorMsg: 'Network failure' } });
  const sIdle = win.__test_computeStatus({ st: { pendingKind: 'idle' } });
  assert.equal(sWait1.noteKey, 'slow:wait');
  assert.equal(sWait2.noteKey, 'slow:wait');
  assert.equal(sWaitSwitched.noteKey, 'slow:wait:switched');
  assert.equal(sRetry.noteKey, 'slow:retry');
  assert.equal(sErr.noteKey, 'error:api');
  assert.equal(sIdle.noteKey, '');

  // 1. Initial sync on idle (no animation)
  win.__test_syncOverlay(tt, sIdle);
  assert.equal(noteEl.getAttribute('data-open'), '0');
  assert.equal(chipEl.getAttribute('data-visible'), '0');

  // 2. Appear: idle -> slow:wait expands toast & fades in chip
  win.__test_syncOverlay(tt, sWait1);
  assert.equal(noteEl.getAttribute('data-open'), '1');
  assert.equal(noteEl.getAttribute('data-switching'), null);
  assert.ok(cardEl.innerHTML.includes('1m10s'));
  assert.equal(chipEl.getAttribute('data-visible'), '1');
  assert.equal(chipEl.textContent, '等待响应');

  // 3. Same toast ticking 1m10s -> 1m11s updates in place with no switch fade
  win.__test_syncOverlay(tt, sWait2);
  assert.equal(noteEl.getAttribute('data-switching'), null);
  assert.ok(cardEl.innerHTML.includes('1m11s'));

  // 4. Switch toast slow:wait -> error:api: fast fade-out first, old text preserved until opacity 0
  win.__test_syncOverlay(tt, sErr);
  assert.equal(noteEl.getAttribute('data-open'), '1');
  assert.equal(noteEl.getAttribute('data-switching'), 'out');
  assert.ok(cardEl.innerHTML.includes('1m11s'), 'Old toast stays during fade-out (no crossfade)');
  assert.equal(chipEl.getAttribute('data-switching'), 'out');
  assert.equal(chipEl.textContent, '等待响应', 'Old chip stays during fade-out (no crossfade)');

  // After fade-out timer: content swaps atomically and fades in
  flushTimers();
  assert.equal(noteEl.getAttribute('data-switching'), 'in');
  assert.ok(cardEl.innerHTML.includes('连接异常'));
  assert.ok(noteEl.className.includes('is-error'));
  assert.equal(chipEl.getAttribute('data-switching'), 'in');
  assert.equal(chipEl.textContent, '错误');

  // After fade-in settle timer: switching attribute clears
  flushTimers();
  assert.equal(noteEl.getAttribute('data-switching'), null);
  assert.equal(chipEl.getAttribute('data-switching'), null);

  // 5. Disappear: error -> idle collapses toast & fades out chip while keeping content until done
  win.__test_syncOverlay(tt, sIdle);
  assert.equal(noteEl.getAttribute('data-open'), '0');
  assert.ok(cardEl.innerHTML.includes('连接异常'), 'Toast preserves content while collapsing');
  assert.equal(chipEl.getAttribute('data-visible'), '0');
  assert.equal(chipEl.textContent, '错误', 'Chip preserves text while fading out');

  flushTimers();
  assert.equal(cardEl.innerHTML, '');
  assert.equal(chipEl.textContent, '');
});
