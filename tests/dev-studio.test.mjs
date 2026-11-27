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

test('i18n-catalog covers 100% of core/i18n.json entries with Chinese location and context', () => {
  const dict = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), 'utf8'));
  const catalog = buildCatalog({ silent: true });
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

test('60-i18n-engine honors i18nSkip even over contextual disambiguation and dynamic regex rules', () => {
  const part60 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '60-i18n-engine.js'), 'utf8');
  const injected = part60.replace(
    'window.__ag_i18n_has_dict = function () {',
    `window.__test_compute = computeTextTranslation;
     window.__test_attr = resolveAttrTranslation;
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
        Default: '默认'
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
});

test('Dev Studio server serves all live endpoints and round-trips core/i18n.json save/skip/unskip cleanly', async () => {
  const i18nPath = path.join(ROOT_DIR, 'core', 'i18n.json');
  const catPath = path.join(ROOT_DIR, 'devtools', 'i18n-catalog.json');
  const origI18nRaw = fs.readFileSync(i18nPath, 'utf8');
  const origCatRaw = fs.readFileSync(catPath, 'utf8');

  const server = createStudioServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Check all live endpoints
    for (const ep of [
      '/',
      '/studio.css',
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
      '/api/i18n/list'
    ]) {
      const r = await fetch(base + ep);
      assert.equal(r.status, 200, `GET ${ep} expected 200, got ${r.status}`);
      const txt = await r.text();
      assert.ok(txt.length > 50, `GET ${ep} returned unexpectedly short body`);
    }

    // 2. Verify Aux Pane really came from web_ui.rs with safe preload bridge
    const auxHtml = await (await fetch(base + '/live/aux-pane')).text();
    assert.ok(auxHtml.includes('重启并启用'), 'Aux Pane HTML should contain real web_ui.rs content');
    assert.ok(auxHtml.includes('/live/aux-preload.js'), 'Aux Pane should load studio mock preload bridge');

    // 3. Round-trip skip -> unskip on an existing key without auto-syncing deployed plugin
    const testKey = 'New Conversation';
    const skipRes = await fetch(base + '/api/i18n/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ action: 'skip', key: testKey }], autoSync: false })
    });
    assert.equal(skipRes.status, 200);
    const afterSkip = JSON.parse(fs.readFileSync(i18nPath, 'utf8'));
    assert.equal(afterSkip[testKey], null, 'Skipped key must be written as null in core/i18n.json');

    const unskipRes = await fetch(base + '/api/i18n/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ action: 'unskip', key: testKey }], autoSync: false })
    });
    assert.equal(unskipRes.status, 200);
    const afterUnskip = JSON.parse(fs.readFileSync(i18nPath, 'utf8'));
    assert.equal(afterUnskip[testKey], '新建对话', 'Unskip must restore backed-up Chinese translation');
  } finally {
    server.close();
    // Restore exact original files so test leaves working tree clean
    fs.writeFileSync(i18nPath, origI18nRaw, 'utf8');
    fs.writeFileSync(catPath, origCatRaw, 'utf8');
  }
});

test('00-head & 70-hud-settings-ui handle independent reply/UI typography toggles and clean teardown', () => {
  const part00 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '00-head.js'), 'utf8');
  const part70 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '70-hud-settings-ui.js'), 'utf8');

  const attrs = new Map();
  const styleProps = new Map();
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
    appendChild: () => {},
    insertBefore: () => {}
  };
  const fakeDoc = {
    documentElement: fakeDocEl,
    head: fakeHead,
    body: null,
    getElementsByTagName: () => [fakeHead],
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', style: {}, setAttribute: () => {}, remove: () => {} }),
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
    '\nfunction escapeStatusHtml(s){return String(s||"");}\n' +
    part70 +
    '\nwindow.__test_buildCard = buildHudPluginCardInnerHtml;\n})(__BOOT__);';

  const sandbox = {
    window: win,
    document: fakeDoc,
    navigator: { platform: 'Win32' },
    performance: { now: () => 0 },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    __BOOT__: {
      backend: 'rust-sidecar',
      version: '2.0.0-test',
      enabled: true,
      typography: { enabled: false, replyFontSize: 15, uiFontSize: 14 },
      modules: { i18n: true, metrics: true }
    }
  };
  vm.runInNewContext(combined, sandbox);

  // Disabled by default: no custom attribute or vars on <html>
  assert.equal(attrs.get('data-ag-custom-typography'), undefined);
  assert.equal(styleProps.size, 0);

  // Enable master switch & verify independent scales
  win.__ag_update_hud_config({ typography: { enabled: true, replyFontSize: 15, uiFontSize: 14 } });
  assert.equal(attrs.get('data-ag-custom-typography'), '1');
  assert.equal(styleProps.get('--ag-reply-font-size'), '15px');
  assert.equal(styleProps.get('--ag-ui-font-size'), '14px');
  assert.equal(styleProps.get('--ag-ui-font-scale'), '1');
  assert.notEqual(styleProps.get('--ag-reply-font-scale'), '1');
  assert.equal(sentPatches.length, 1);
  assert.deepEqual(sentPatches[0].typography, { enabled: true, replyFontSize: 15, uiFontSize: 14 });

  // Card HTML includes master switch and both sub-controls
  const html = win.__test_buildCard();
  assert.ok(html.includes('自定义字号'));
  assert.ok(html.includes('回答区域字号'));
  assert.ok(html.includes('系统界面字号'));
  assert.ok(html.includes('15px'));
  assert.ok(html.includes('14px'));

  // Teardown cleanly restores host DOM
  win.__ag_teardown_hud();
  assert.equal(attrs.get('data-ag-custom-typography'), undefined);
  assert.equal(styleProps.get('--ag-reply-font-size'), undefined);
  assert.equal(styleProps.get('--ag-ui-font-size'), undefined);
});
