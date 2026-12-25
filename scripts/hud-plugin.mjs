#!/usr/bin/env node
/**
 * scripts/hud-plugin.mjs — Rust Sidecar Builder, All-in-Plugin Installer, User Sync & Legacy Service Retiree
 *
 * Commands:
 *   node scripts/hud-plugin.mjs build
 *   node scripts/hud-plugin.mjs install [--sync-user] [--sync-config] [--skip-build]
 *   node scripts/hud-plugin.mjs sync [--sync-user]
 *   node scripts/hud-plugin.mjs pack [--skip-build]
 *   node scripts/hud-plugin.mjs retire-legacy
 *   node scripts/hud-plugin.mjs status
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PLUGIN_DIR_NAME = 'agy-hud';
const SIDECAR_NAME = 'daemon';
const EXE_NAME = process.platform === 'win32' ? 'agy-hud-sidecar.exe' : 'agy-hud-sidecar';

const SERVICE_IDS = Object.freeze({
  installDirName: 'agy-hud',
  wrapperFileName: 'antigravity-codex-daemon.mjs',
  macLabel: 'com.antigravity.codex-theme',
  linuxUnit: 'antigravity-codex-theme.service',
  winTaskName: 'AntigravityCodexThemeDaemon',
  winVbsName: 'AntigravityCodexThemeDaemon.vbs'
});

const DEFAULT_ALLOWED_ORIGINS = [
  'http://127.0.0.1',
  'https://127.0.0.1',
  'http://localhost',
  'https://localhost',
  'vscode-file://',
  'plugin://swarm--'
];

const PLUGIN_TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_DIR_NAME);
const LEGACY_TARGET_DIR = path.join(os.homedir(), '.gemini', 'antigravity', SERVICE_IDS.installDirName);
const LEGACY_WRAPPER_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'scripts', SERVICE_IDS.wrapperFileName);

const argv = process.argv.slice(2);
const subcommand = argv.find((a) => !a.startsWith('-')) || 'help';
const hasFlag = (f) => argv.some((a) => a === f || a.startsWith(`${f}=`));

function stripUtf8Bom(raw) {
  if (typeof raw !== 'string') return '';
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function sha256FileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function copyDirClean(srcDir, destDir, filterFn = null) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (filterFn && !filterFn(entry.name, entry)) continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(s, d, filterFn);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function skipJsoncTrivia(raw, startIdx) {
  let k = startIdx;
  const len = raw.length;
  while (k < len) {
    if (/\s/.test(raw[k])) {
      k++;
    } else if (raw[k] === '/' && raw[k + 1] === '/') {
      k += 2;
      while (k < len && raw[k] !== '\n') k++;
    } else if (raw[k] === '/' && raw[k + 1] === '*') {
      k += 2;
      while (k + 1 < len && !(raw[k] === '*' && raw[k + 1] === '/')) k++;
      k += 2;
    } else {
      break;
    }
  }
  return k;
}

function inspectJsoncRootObject(raw, targetProp = 'remote-debugging-port') {
  let i = 0;
  const len = raw.length;
  let depth = 0;
  let openBraceIdx = -1;
  let closeBraceIdx = -1;
  let hasTopProps = false;
  let hasRemoteDebuggingPort = false;

  while (i < len) {
    const ch = raw[i];
    const next = i + 1 < len ? raw[i + 1] : '';
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      let val = '';
      while (i < len) {
        if (raw[i] === '\\') {
          val += raw.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (raw[i] === '"') {
          i++;
          break;
        }
        val += raw[i++];
      }
      if (depth === 1 && openBraceIdx !== -1 && closeBraceIdx === -1) {
        hasTopProps = true;
        if (val === targetProp) {
          const k = skipJsoncTrivia(raw, i);
          if (raw[k] === ':') {
            hasRemoteDebuggingPort = true;
          }
        }
      }
      continue;
    }
    if (ch === '{') {
      if (depth === 0 && openBraceIdx === -1) openBraceIdx = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && openBraceIdx !== -1 && closeBraceIdx === -1) closeBraceIdx = i;
    } else if (depth === 1 && openBraceIdx !== -1 && closeBraceIdx === -1 && !/\s/.test(ch)) {
      hasTopProps = true;
    }
    i++;
  }

  return { openBraceIdx, closeBraceIdx, hasTopProps, hasRemoteDebuggingPort };
}

function ensureArgvRemoteDebugging(channel = 'auto') {
  const home = os.homedir();
  const dirs =
    channel === 'insiders'
      ? ['.antigravity-insiders']
      : channel === 'stable'
      ? ['.antigravity']
      : ['.antigravity', '.antigravity-insiders'];

  const results = [];
  for (const d of dirs) {
    const defaultPort = d === '.antigravity-insiders' ? 9223 : 9222;
    const argvDir = path.join(home, d);
    const argvPath = path.join(argvDir, 'argv.json');
    if (!fs.existsSync(argvDir)) continue;
    try {
      if (!fs.existsSync(argvPath)) {
        fs.writeFileSync(argvPath, JSON.stringify({ 'remote-debugging-port': defaultPort }, null, 2) + '\n', 'utf8');
        results.push({ path: argvPath, port: defaultPort, action: 'created' });
        continue;
      }
      const raw = fs.readFileSync(argvPath, 'utf8');
      const parsedInfo = inspectJsoncRootObject(raw);
      if (parsedInfo.hasRemoteDebuggingPort) {
        results.push({ path: argvPath, action: 'already-present' });
        continue;
      }
      if (parsedInfo.openBraceIdx !== -1 && parsedInfo.closeBraceIdx > parsedInfo.openBraceIdx) {
        const afterOpen = raw.slice(parsedInfo.openBraceIdx + 1);
        const comma = parsedInfo.hasTopProps ? ',' : '';
        const trailingNl = afterOpen.startsWith('\n') || afterOpen.startsWith('\r') ? '' : '\n';
        const patched =
          raw.slice(0, parsedInfo.openBraceIdx + 1) +
          `\n\t"remote-debugging-port": ${defaultPort}${comma}${trailingNl}` +
          afterOpen;
        fs.writeFileSync(argvPath, patched, 'utf8');
        results.push({ path: argvPath, port: defaultPort, action: 'patched' });
      } else {
        results.push({ path: argvPath, action: 'skipped', error: 'root JSON object not found' });
      }
    } catch (e) {
      results.push({ path: argvPath, action: 'skipped', error: e.message });
    }
  }
  return results;
}

function ensureCdpLaunchers(channel = 'auto') {
  const home = os.homedir();
  const allowStable = channel !== 'insiders';
  const allowInsiders = channel !== 'stable';

  if (process.platform === 'win32') {
    const psPatch = [
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$allowStable = $${allowStable ? 'true' : 'false'}`,
      `$allowInsiders = $${allowInsiders ? 'true' : 'false'}`,
      `$wsh = New-Object -ComObject WScript.Shell`,
      `$rawDirs = if ($env:AG_WIN32_LNK_DIRS) { $env:AG_WIN32_LNK_DIRS -split ';' } else { @(`,
      `  [Environment]::GetFolderPath('Desktop'),`,
      `  [Environment]::GetFolderPath('CommonDesktopDirectory'),`,
      `  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),`,
      `  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),`,
      `  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')`,
      `) }`,
      `$dirs = @($rawDirs | Where-Object { $_ -and (Test-Path -LiteralPath $_) })`,
      `$patched = @(); $already = @(); $skipped = @()`,
      `foreach ($d in $dirs) {`,
      `  Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {`,
      `    $lnkPath = $_.FullName`,
      `    try {`,
      `      $sc = $wsh.CreateShortcut($lnkPath)`,
      `      $leaf = [IO.Path]::GetFileName([string]$sc.TargetPath)`,
      `      $isStable = ($leaf -ieq 'Antigravity.exe')`,
      `      $isIns = ($leaf -ieq 'Antigravity - Insiders.exe')`,
      `      if ((-not $isStable -or -not $allowStable) -and (-not $isIns -or -not $allowInsiders)) { return }`,
      `      $argsStr = [string]$sc.Arguments`,
      `      if ($argsStr -match '--remote-debugging-port') { $already += $lnkPath; return }`,
      `      $sc.Arguments = if ($argsStr.Trim()) { "$($argsStr.Trim()) --remote-debugging-port=0" } else { '--remote-debugging-port=0' }`,
      `      $sc.Save()`,
      `      $patched += $lnkPath`,
      `    } catch { $skipped += $lnkPath }`,
      `  }`,
      `}`,
      `@{ patched = $patched; already = $already; skipped = $skipped } | ConvertTo-Json -Compress -Depth 3`
    ].join('\n');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psPatch], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000
    });
    try {
      const parsed = JSON.parse(stripUtf8Bom(String(r.stdout || '').trim()) || '{}');
      const normArr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
      return {
        platform: 'win32',
        mode: 'in-place-lnk',
        patched: normArr(parsed.patched),
        already: normArr(parsed.already),
        skipped: normArr(parsed.skipped)
      };
    } catch {
      return { platform: 'win32', mode: 'in-place-lnk', patched: [], already: [], skipped: [] };
    }
  }

  if (process.platform === 'linux') {
    const updated = [];
    const sysApps = '/usr/share/applications';
    const userApps = path.join(home, '.local', 'share', 'applications');
    const names = [
      allowStable ? 'antigravity.desktop' : null,
      allowInsiders ? 'antigravity-insiders.desktop' : null
    ].filter(Boolean);
    for (const name of names) {
      try {
        const srcPath = fs.existsSync(path.join(userApps, name))
          ? path.join(userApps, name)
          : path.join(sysApps, name);
        if (!fs.existsSync(srcPath)) continue;
        const raw = fs.readFileSync(srcPath, 'utf8');
        const next = raw.replace(/^(Exec=.*)$/gm, (line) =>
          /--remote-debugging-port/.test(line) ? line : `${line} --remote-debugging-port=0`
        );
        fs.mkdirSync(userApps, { recursive: true });
        const destPath = path.join(userApps, name);
        fs.writeFileSync(destPath, next, 'utf8');
        updated.push(destPath);
      } catch {}
    }
    return { platform: 'linux', mode: 'desktop-entry', desktopFiles: updated };
  }

  return { platform: process.platform, mode: 'native-sidecar' };
}

function uninstallLegacySystemService(targetDir) {
  const home = os.homedir();
  const tmpDir = os.tmpdir();
  try {
    for (const f of fs.readdirSync(tmpDir)) {
      if ((f.startsWith('ag-theme-daemon-') || f.startsWith('ag-codex-daemon-')) && f.endsWith('.pid')) {
        const pidPath = path.join(tmpDir, f);
        try {
          const pid = parseInt(fs.readFileSync(pidPath, 'utf8').trim(), 10);
          if (pid > 0 && pid !== process.pid) process.kill(pid, 'SIGTERM');
        } catch {}
        try {
          fs.unlinkSync(pidPath);
        } catch {}
      }
    }
  } catch {}

  if (process.platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const launchAgentsDir = path.join(home, 'Library', 'LaunchAgents');
    for (const label of ['com.antigravity.customfont', 'com.antigravity.theme', SERVICE_IDS.macLabel]) {
      try {
        execSync(`launchctl bootout gui/${uid}/${label} 2>/dev/null || true`);
      } catch {}
      const plistFile = path.join(launchAgentsDir, `${label}.plist`);
      try {
        if (fs.existsSync(plistFile)) fs.unlinkSync(plistFile);
      } catch {}
    }
  } else if (process.platform === 'linux') {
    for (const unit of ['antigravity-theme.service', SERVICE_IDS.linuxUnit]) {
      try {
        execSync(`systemctl --user disable --now ${unit} 2>/dev/null || true`);
        const serviceFile = path.join(home, '.config', 'systemd', 'user', unit);
        if (fs.existsSync(serviceFile)) fs.unlinkSync(serviceFile);
      } catch {}
    }
    try {
      execSync('systemctl --user daemon-reload 2>/dev/null || true');
    } catch {}
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const startupDir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    for (const taskName of ['AntigravityThemeDaemon', SERVICE_IDS.winTaskName]) {
      try {
        spawnSync('schtasks', ['/Delete', '/TN', taskName, '/F'], { stdio: 'ignore', windowsHide: true });
      } catch {}
      try {
        spawnSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', taskName, '/f'], {
          stdio: 'ignore',
          windowsHide: true
        });
      } catch {}
    }
    for (const vbsPath of [
      path.join(startupDir, 'AntigravityThemeDaemon.vbs'),
      path.join(startupDir, SERVICE_IDS.winVbsName),
      path.join(targetDir, SERVICE_IDS.winVbsName)
    ]) {
      try {
        if (fs.existsSync(vbsPath)) fs.unlinkSync(vbsPath);
      } catch {}
    }
  }
}

function fetchTargetsFromPort(port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
  });
}

function getChannelPortFiles() {
  const home = os.homedir();
  const buildInfo = (isInsiders) => {
    const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
    const dotDir = path.join(home, isInsiders ? '.antigravity-insiders' : '.antigravity');
    let portFile;
    if (process.platform === 'darwin') {
      portFile = path.join(home, 'Library/Application Support', appDirName, 'DevToolsActivePort');
    } else if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(home, 'AppData/Roaming');
      portFile = path.join(appData, appDirName, 'DevToolsActivePort');
    } else {
      const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
      portFile = path.join(xdg, appDirName, 'DevToolsActivePort');
    }
    const portFileExists = fs.existsSync(portFile);
    const appExists = portFileExists || fs.existsSync(path.dirname(portFile)) || fs.existsSync(dotDir);
    return { portFile, portFileExists, appExists };
  };
  return {
    stable: buildInfo(false),
    insiders: buildInfo(true)
  };
}

async function inspectLiveWindow() {
  const channels = getChannelPortFiles();
  const candidateFiles = [channels.stable.portFile, channels.insiders.portFile];
  const candidatePorts = [];
  if (channels.stable.appExists) candidatePorts.push(9222);
  if (channels.insiders.appExists) candidatePorts.push(9223);

  let port = null;
  let targets = [];
  const triedPorts = new Set();

  for (const pf of candidateFiles) {
    if (pf && fs.existsSync(pf)) {
      const raw = fs.readFileSync(pf, 'utf8').trim();
      const parsed = parseInt(raw.split(/\r?\n/)[0], 10);
      if (parsed > 0 && !triedPorts.has(parsed)) {
        triedPorts.add(parsed);
        const res = await fetchTargetsFromPort(parsed);
        if (res.length > 0) {
          port = parsed;
          targets = res;
          break;
        }
      }
    }
  }
  if (targets.length === 0) {
    for (const fb of candidatePorts) {
      if (fb > 0 && !triedPorts.has(fb)) {
        triedPorts.add(fb);
        const fbTargets = await fetchTargetsFromPort(fb);
        if (fbTargets.length > 0) {
          port = fb;
          targets = fbTargets;
          break;
        }
      }
    }
  }
  if (!port || targets.length === 0) {
    return {
      reachable: false,
      reason: 'No active CDP port responded (Antigravity 2.33.0+ requires --remote-debugging-port=0 opt-in launch)'
    };
  }

  const pages = targets.filter(
    (t) =>
      t.type === 'page' &&
      t.webSocketDebuggerUrl &&
      !String(t.url || '').startsWith('devtools://') &&
      DEFAULT_ALLOWED_ORIGINS.some((prefix) => String(t.url || '').startsWith(prefix)) &&
      !String(t.title || '').includes('Launchpad')
  );

  if (pages.length === 0) {
    return { reachable: true, port, pages: 0, reason: 'No active workbench page target' };
  }

  const evaluatePageState = (candidate) =>
    new Promise((resolve) => {
      const ws = new WebSocket(candidate.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        resolve(null);
      }, 2000);
      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression: `(() => ({
                __isHost: !!(
                  (window.location && window.location.protocol === 'vscode-file:') ||
                  (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') ||
                  (window.electronNative && (
                    typeof window.electronNative.setTitleBarOverlay === 'function' ||
                    typeof window.electronNative.getZoomLevel === 'function'
                  )) ||
                  (typeof document !== 'undefined' && document.querySelector &&
                    document.querySelector('link[href*="/jetbox.css"], body[data-agy-theme], body[data-newux-theme], [id="antigravity.agentSidePanelInputBox"]'))
                ),
                version: window.__ag_patch_version || null,
                bodyReady: window.__ag_body_ready === true,
                hasStyle: !!document.getElementById('ag-codex-theme'),
                hasUserStyle: !!document.getElementById('ag-user-custom-style'),
                preset: document.documentElement ? document.documentElement.getAttribute('data-ag-preset') : null,
                themeMode: document.documentElement ? document.documentElement.getAttribute('data-ag-theme-mode') : null,
                pageType: document.documentElement ? document.documentElement.getAttribute('data-ag-page-type') : null,
                panelLanguage: window.__ag_hud_runtime_cfg?.language || null,
                appLanguage: window.__ag_hud_runtime_cfg?.appLanguage || 'off',
                appI18nEnabled: window.__AG_CODEX_CTX__?.modules?.i18n === true,
                dictCount: window.__ag_i18n_dict ? Object.keys(window.__ag_i18n_dict).length : 0,
                protoSafe: window.__ag_i18n_dict ? Object.getPrototypeOf(window.__ag_i18n_dict) === null : false,
                modules: window.__AG_CODEX_CTX__ ? window.__AG_CODEX_CTX__.modules : null,
                pillMounted: !!document.getElementById('ag-live-metrics-pill'),
                pillText: document.getElementById('ag-live-metrics-pill')?.textContent || null
              }))()`,
              returnByValue: true
            }
          })
        );
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            clearTimeout(timer);
            ws.close();
            resolve(msg.result?.result?.value || null);
          }
        } catch {}
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
    });

  let selected = null;
  let firstHostCandidate = null;
  let firstNullCandidate = null;

  for (const candidate of pages) {
    const rawState = await evaluatePageState(candidate);
    if (rawState === null) {
      if (!firstNullCandidate) firstNullCandidate = { page: candidate, state: null };
      continue;
    }
    const isHost = rawState.__isHost === true;
    const cleanState = { ...rawState };
    delete cleanState.__isHost;
    if (isHost) {
      if (cleanState.hasStyle === true) {
        selected = { page: candidate, state: cleanState };
        break;
      }
      if (!firstHostCandidate) firstHostCandidate = { page: candidate, state: cleanState };
    }
  }

  if (!selected) selected = firstHostCandidate || firstNullCandidate;
  if (!selected) {
    return { reachable: true, port, pages: 0, reason: 'No active workbench page target' };
  }

  return {
    reachable: true,
    port,
    targetId: selected.page.id,
    title: selected.page.title,
    state: selected.state
  };
}

function buildRustRelease() {
  const manifestPath = path.join(ROOT_DIR, 'rust-daemon', 'Cargo.toml');
  console.log('[HUD Plugin] Building Rust Sidecar (release)...');
  const r = spawnSync('cargo', ['build', '--release', '--manifest-path', manifestPath], {
    cwd: ROOT_DIR,
    stdio: 'inherit'
  });
  if (r.status !== 0) {
    console.error('[HUD Plugin] cargo build --release failed.');
    process.exit(r.status || 1);
  }
  const binPath = path.join(ROOT_DIR, 'rust-daemon', 'target', 'release', EXE_NAME);
  if (!fs.existsSync(binPath)) {
    throw new Error(`Compiled binary not found at ${binPath}`);
  }
  return binPath;
}

function installBinaryWindowsSafe(srcBin, destBin) {
  fs.mkdirSync(path.dirname(destBin), { recursive: true });
  const oldBin = `${destBin}.old`;
  try {
    if (fs.existsSync(oldBin)) fs.unlinkSync(oldBin);
  } catch {}

  const srcHash = sha256FileSafe(srcBin);
  const dstHash = sha256FileSafe(destBin);
  if (srcHash && srcHash === dstHash) {
    return { updated: false, restarted: false };
  }

  let hadRunning = false;
  if (fs.existsSync(destBin)) {
    try {
      fs.copyFileSync(srcBin, destBin);
      return { updated: true, restarted: false };
    } catch {
      // Binary is currently running (held by sidecar_manager). Rename in-place on NTFS, copy new binary, then stop old PID.
      hadRunning = true;
      try {
        fs.renameSync(destBin, oldBin);
      } catch {}
    }
  }

  fs.copyFileSync(srcBin, destBin);
  if (process.platform !== 'win32') {
    fs.chmodSync(destBin, 0o755);
  }

  if (hadRunning && process.platform === 'win32') {
    spawnSync('taskkill', ['/F', '/IM', EXE_NAME], { stdio: 'ignore', windowsHide: true });
    try {
      if (fs.existsSync(oldBin)) fs.unlinkSync(oldBin);
    } catch {}
  }

  return { updated: true, restarted: hadRunning };
}

function stopStrayLegacyNodeDaemons() {
  if (process.platform !== 'win32') return [];
  const psScript = [
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `$killed = @()`,
    `Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | ForEach-Object {`,
    `  $cmd = [string]$_.CommandLine`,
    `  if ($cmd -match 'antigravity-codex-daemon\\.mjs|agy-hud[\\\\/]core[\\\\/]daemon\\.mjs|Antigravity-HUD-dev[\\\\/]core[\\\\/]daemon\\.mjs') {`,
    `    if ($cmd -notmatch '--once') {`,
    `      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue`,
    `      $killed += [int]$_.ProcessId`,
    `    }`,
    `  }`,
    `}`,
    `$killed | ConvertTo-Json -Compress`
  ].join('\n');

  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });
  try {
    const parsed = JSON.parse(stripUtf8Bom(String(r.stdout || '').trim()) || '[]');
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

async function runInstall({ forceSyncUser = false, forceSyncConfig = false, skipBuild = false } = {}) {
  const syncUser = forceSyncUser || hasFlag('--sync-user');
  const syncConfig = forceSyncConfig || hasFlag('--sync-config');
  const srcBin = path.join(ROOT_DIR, 'rust-daemon', 'target', 'release', EXE_NAME);
  if (!skipBuild || !fs.existsSync(srcBin)) {
    buildRustRelease();
  }

  fs.mkdirSync(PLUGIN_TARGET_DIR, { recursive: true });

  // 1. Copy plugin metadata, license & logo
  const pluginSrc = path.join(ROOT_DIR, 'plugin');
  fs.copyFileSync(path.join(pluginSrc, 'plugin.json'), path.join(PLUGIN_TARGET_DIR, 'plugin.json'));
  fs.copyFileSync(path.join(pluginSrc, 'README.md'), path.join(PLUGIN_TARGET_DIR, 'README.md'));
  if (fs.existsSync(path.join(ROOT_DIR, 'LICENSE'))) {
    fs.copyFileSync(path.join(ROOT_DIR, 'LICENSE'), path.join(PLUGIN_TARGET_DIR, 'LICENSE'));
  }
  copyDirClean(path.join(pluginSrc, 'assets'), path.join(PLUGIN_TARGET_DIR, 'assets'));

  // 2. Copy hot-reloadable frontend core assets (`locales/{app,hud}/*.json`, `runtime/*.js`, `styles/*.css`)
  const targetCore = path.join(PLUGIN_TARGET_DIR, 'core');
  fs.mkdirSync(targetCore, { recursive: true });
  try {
    const legacyI18nFile = path.join(targetCore, 'i18n.json');
    if (fs.existsSync(legacyI18nFile)) fs.unlinkSync(legacyI18nFile);
  } catch {}
  copyDirClean(
    path.join(ROOT_DIR, 'core', 'locales'),
    path.join(targetCore, 'locales'),
    (name, entry) => entry.isDirectory() || name.endsWith('.json')
  );
  copyDirClean(
    path.join(ROOT_DIR, 'core', 'runtime'),
    path.join(targetCore, 'runtime'),
    (name) => name.endsWith('.js')
  );
  copyDirClean(
    path.join(ROOT_DIR, 'core', 'styles'),
    path.join(targetCore, 'styles'),
    (name) => name === '30-telemetry.css' || name === '40-hud-settings.css'
  );

  // 3. Migrate or sync `user/` files
  const targetUser = path.join(PLUGIN_TARGET_DIR, 'user');
  const legacyUser = path.join(LEGACY_TARGET_DIR, 'user');
  const devUser = path.join(ROOT_DIR, 'user');
  fs.mkdirSync(targetUser, { recursive: true });

  const userFiles = ['config.json', 'custom.css', 'custom.js', 'i18n.override.json', 'hud-i18n.override.json'];
  const syncedFiles = [];
  for (const fname of userFiles) {
    const dest = path.join(targetUser, fname);
    const devSrc = path.join(devUser, fname);
    const legSrc = path.join(legacyUser, fname);
    // Never overwrite user's live runtime `config.json` unless `--sync-config` is explicitly requested
    const shouldOverwrite = fname === 'config.json' ? syncConfig : syncUser;
    if (shouldOverwrite && fs.existsSync(devSrc)) {
      fs.copyFileSync(devSrc, dest);
      syncedFiles.push(`${fname} (from dev)`);
    } else if (!fs.existsSync(dest)) {
      if (fs.existsSync(legSrc)) {
        fs.copyFileSync(legSrc, dest);
        syncedFiles.push(`${fname} (migrated from legacy)`);
      } else if (fs.existsSync(devSrc)) {
        fs.copyFileSync(devSrc, dest);
        syncedFiles.push(`${fname} (initialized)`);
      }
    }
  }

  // Normalize `user/config.json` (ensure dropped legacy flags are false)
  const cfgPath = path.join(targetUser, 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(stripUtf8Bom(fs.readFileSync(cfgPath, 'utf8')));
      if (typeof cfg.enabled !== 'boolean') cfg.enabled = true;
      delete cfg.telemetryLayout;
      if (!cfg.modules || typeof cfg.modules !== 'object' || Array.isArray(cfg.modules)) cfg.modules = {};
      if (typeof cfg.language !== 'string' || !['auto', 'zh-CN', 'zh-HK', 'ja', 'en'].includes(cfg.language)) {
        cfg.language = 'auto';
      }
      if (typeof cfg.appLanguage !== 'string' || !['off', 'zh-CN', 'zh-HK', 'ja'].includes(cfg.appLanguage)) {
        cfg.appLanguage = 'off';
      }
      delete cfg.modules.i18n;
      cfg.modules.theme = false;
      cfg.modules.cdpAutoRelaunch = false;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    } catch {}
  }

  // 4. Install Sidecar binary & generate `sidecar.json` with portable relative command path
  const sidecarDir = path.join(PLUGIN_TARGET_DIR, 'sidecars', SIDECAR_NAME);
  const destBin = path.join(sidecarDir, EXE_NAME);
  const binResult = installBinaryWindowsSafe(srcBin, destBin);

  const tplRaw = fs.readFileSync(
    path.join(pluginSrc, 'sidecars', SIDECAR_NAME, 'sidecar.template.json'),
    'utf8'
  );
  const tplObj = JSON.parse(tplRaw);
  tplObj.command = `./${EXE_NAME}`;
  fs.writeFileSync(path.join(sidecarDir, 'sidecar.json'), JSON.stringify(tplObj, null, 2) + '\n', 'utf8');

  // 5. Ensure CDP launch flags remain intact on shortcuts & argv.json
  const argvStatus = ensureArgvRemoteDebugging('auto');
  const launcherInfo = ensureCdpLaunchers('auto');

  // Run one immediate `--once` pass so the UI reflects updates right away even if Sidecar hasn't ticked yet
  spawnSync(destBin, ['--root-dir', PLUGIN_TARGET_DIR, '--once'], {
    stdio: 'inherit',
    windowsHide: true
  });

  console.log(
    '\n[HUD Plugin Installed]',
    JSON.stringify(
      {
        ok: true,
        pluginDir: PLUGIN_TARGET_DIR,
        sidecarBin: destBin,
        binarySizeKb: Number((fs.statSync(destBin).size / 1024).toFixed(1)),
        binaryUpdated: binResult.updated,
        sidecarRestarted: binResult.restarted,
        userFilesUpdated: syncedFiles,
        argvStatus,
        launcherMode: launcherInfo.mode
      },
      null,
      2
    )
  );
}

function runRetireLegacy() {
  if (fs.existsSync(path.join(LEGACY_TARGET_DIR, 'user'))) {
    const targetUser = path.join(PLUGIN_TARGET_DIR, 'user');
    fs.mkdirSync(targetUser, { recursive: true });
    for (const fname of ['config.json', 'custom.css', 'custom.js', 'i18n.override.json', 'hud-i18n.override.json']) {
      const s = path.join(LEGACY_TARGET_DIR, 'user', fname);
      const d = path.join(targetUser, fname);
      if (fs.existsSync(s) && !fs.existsSync(d)) {
        fs.copyFileSync(s, d);
      }
    }
  }

  uninstallLegacySystemService(LEGACY_TARGET_DIR);
  const extraStoppedPids = stopStrayLegacyNodeDaemons();

  let removedWrapper = false;
  let removedLegacyDir = false;
  try {
    if (fs.existsSync(LEGACY_WRAPPER_FILE)) {
      fs.unlinkSync(LEGACY_WRAPPER_FILE);
      removedWrapper = true;
    }
  } catch {}
  try {
    if (fs.existsSync(LEGACY_TARGET_DIR)) {
      fs.rmSync(LEGACY_TARGET_DIR, { recursive: true, force: true });
      removedLegacyDir = true;
    }
  } catch {}

  const launcherInfo = ensureCdpLaunchers('auto');

  console.log(
    '[Legacy Node Daemon Retired]',
    JSON.stringify(
      {
        ok: true,
        extraStoppedNodePids: extraStoppedPids,
        removedWrapper,
        removedLegacyDir,
        shortcutsCdpPreserved: launcherInfo.mode
      },
      null,
      2
    )
  );
}

async function runStatus() {
  let sidecarProcs = [];
  let legacyNodeProcs = [];
  let schtaskExists = false;

  if (process.platform === 'win32') {
    const ps = [
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$sc = @(Get-Process -Name 'agy-hud-sidecar' -ErrorAction SilentlyContinue | ForEach-Object { @{ pid = $_.Id; wsMb = [Math]::Round($_.WorkingSet64 / 1MB, 2); privMb = [Math]::Round($_.PrivateMemorySize64 / 1MB, 2) } })`,
      `$nd = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'antigravity-codex-daemon|daemon\\.mjs' } | ForEach-Object { @{ pid = [int]$_.ProcessId; cmd = [string]$_.CommandLine } })`,
      `$task = $null -ne (Get-ScheduledTask -TaskName '${SERVICE_IDS.winTaskName}' -ErrorAction SilentlyContinue)`,
      `@{ sidecars = $sc; nodeDaemons = $nd; scheduledTaskExists = $task } | ConvertTo-Json -Compress -Depth 4`
    ].join('\n');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    try {
      const info = JSON.parse(stripUtf8Bom(String(r.stdout || '').trim()) || '{}');
      sidecarProcs = Array.isArray(info.sidecars) ? info.sidecars : info.sidecars ? [info.sidecars] : [];
      legacyNodeProcs = Array.isArray(info.nodeDaemons) ? info.nodeDaemons : info.nodeDaemons ? [info.nodeDaemons] : [];
      schtaskExists = Boolean(info.scheduledTaskExists);
    } catch {}
  }

  const live = await inspectLiveWindow();

  let runtimeHud = null;
  if (live.reachable && live.port && live.targetId) {
    runtimeHud = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${live.port}/devtools/page/${live.targetId}`);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve(null);
      }, 1500);
      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression: `({
                backend: window.__ag_hud_runtime_cfg?.backend || null,
                hbAgeMs: window.__ag_last_daemon_hb ? Date.now() - window.__ag_last_daemon_hb : null,
                hasUpdateBinding: typeof window.__agHudUpdateConfig === 'function',
                hasTeardownFn: typeof window.__ag_teardown_hud === 'function',
                hasWatchdog: Boolean(window.__ag_hb_watchdog_timer)
              })`,
              returnByValue: true
            }
          })
        );
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            clearTimeout(timer);
            ws.close();
            resolve(msg.result?.result?.value || null);
          }
        } catch {}
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  }

  console.log(
    JSON.stringify(
      {
        pluginInstalled: fs.existsSync(path.join(PLUGIN_TARGET_DIR, 'plugin.json')),
        sidecarJsonExists: fs.existsSync(path.join(PLUGIN_TARGET_DIR, 'sidecars', SIDECAR_NAME, 'sidecar.json')),
        sidecarProcesses: sidecarProcs,
        legacyNodeDaemons: legacyNodeProcs,
        legacyScheduledTaskExists: schtaskExists,
        legacyDirExists: fs.existsSync(LEGACY_TARGET_DIR),
        cdpReachable: live.reachable,
        runtimeHud,
        liveWindow: live
      },
      null,
      2
    )
  );
}

function runPack({ skipBuild = false } = {}) {
  const srcBin = path.join(ROOT_DIR, 'rust-daemon', 'target', 'release', EXE_NAME);
  if (!skipBuild || !fs.existsSync(srcBin)) {
    buildRustRelease();
  }

  const pluginSrc = path.join(ROOT_DIR, 'plugin');
  const pkgMeta = JSON.parse(stripUtf8Bom(fs.readFileSync(path.join(pluginSrc, 'plugin.json'), 'utf8')));
  const ver = String(pkgMeta.version || '2.0.5').trim();
  const distDir = path.join(ROOT_DIR, 'dist');
  const stageRoot = path.join(distDir, PLUGIN_DIR_NAME);
  const zipName = `agy-hud-v${ver}-${process.platform}-${process.arch}.zip`;
  const zipPath = path.join(distDir, zipName);

  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(stageRoot, { recursive: true });

  // 1. Plugin metadata, license & assets
  fs.copyFileSync(path.join(pluginSrc, 'plugin.json'), path.join(stageRoot, 'plugin.json'));
  fs.copyFileSync(path.join(pluginSrc, 'README.md'), path.join(stageRoot, 'README.md'));
  if (fs.existsSync(path.join(ROOT_DIR, 'LICENSE'))) {
    fs.copyFileSync(path.join(ROOT_DIR, 'LICENSE'), path.join(stageRoot, 'LICENSE'));
  }
  copyDirClean(path.join(pluginSrc, 'assets'), path.join(stageRoot, 'assets'));

  // 2. Core locales, runtime & styles
  const stageCore = path.join(stageRoot, 'core');
  fs.mkdirSync(stageCore, { recursive: true });
  copyDirClean(
    path.join(ROOT_DIR, 'core', 'locales'),
    path.join(stageCore, 'locales'),
    (name, entry) => entry.isDirectory() || name.endsWith('.json')
  );
  copyDirClean(
    path.join(ROOT_DIR, 'core', 'runtime'),
    path.join(stageCore, 'runtime'),
    (name) => name.endsWith('.js')
  );
  copyDirClean(
    path.join(ROOT_DIR, 'core', 'styles'),
    path.join(stageCore, 'styles'),
    (name) => name === '30-telemetry.css' || name === '40-hud-settings.css'
  );

  // 3. Default user config layer
  const stageUser = path.join(stageRoot, 'user');
  fs.mkdirSync(stageUser, { recursive: true });
  for (const fname of ['config.json', 'custom.css', 'custom.js', 'i18n.override.json', 'hud-i18n.override.json']) {
    const devSrc = path.join(ROOT_DIR, 'user', fname);
    if (fs.existsSync(devSrc)) {
      fs.copyFileSync(devSrc, path.join(stageUser, fname));
    }
  }

  // 4. Portable Sidecar binary & relative-path sidecar.json
  const stageSidecar = path.join(stageRoot, 'sidecars', SIDECAR_NAME);
  fs.mkdirSync(stageSidecar, { recursive: true });
  const stageBin = path.join(stageSidecar, EXE_NAME);
  fs.copyFileSync(srcBin, stageBin);
  if (process.platform !== 'win32') {
    fs.chmodSync(stageBin, 0o755);
  }
  const tplRaw = fs.readFileSync(
    path.join(pluginSrc, 'sidecars', SIDECAR_NAME, 'sidecar.template.json'),
    'utf8'
  );
  const tplObj = JSON.parse(tplRaw);
  tplObj.command = `./${EXE_NAME}`;
  fs.writeFileSync(path.join(stageSidecar, 'sidecar.json'), JSON.stringify(tplObj, null, 2) + '\n', 'utf8');

  // 5. Create ZIP preserving top-level `agy-hud/` directory
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  if (process.platform === 'win32') {
    const psZip = `Compress-Archive -Path '${stageRoot.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`;
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psZip], {
      stdio: 'inherit',
      windowsHide: true
    });
    if (r.status !== 0) {
      throw new Error('Compress-Archive failed while building plugin ZIP');
    }
  } else {
    const r = spawnSync('zip', ['-rq', zipPath, PLUGIN_DIR_NAME], {
      cwd: distDir,
      stdio: 'inherit'
    });
    if (r.status !== 0) {
      throw new Error('zip command failed while building plugin ZIP');
    }
  }

  fs.rmSync(stageRoot, { recursive: true, force: true });
  console.log(
    '\n[HUD Plugin Packed]',
    JSON.stringify(
      {
        ok: true,
        zipPath,
        zipSizeKb: Number((fs.statSync(zipPath).size / 1024).toFixed(1)),
        command: tplObj.command
      },
      null,
      2
    )
  );
}

switch (subcommand) {
  case 'build':
    buildRustRelease();
    break;
  case 'install':
    await runInstall({ forceSyncUser: false, skipBuild: hasFlag('--skip-build') });
    break;
  case 'sync':
    await runInstall({ forceSyncUser: hasFlag('--sync-user'), skipBuild: true });
    break;
  case 'pack':
    runPack({ skipBuild: hasFlag('--skip-build') });
    break;
  case 'retire-legacy':
    runRetireLegacy();
    break;
  case 'status':
    await runStatus();
    break;
  default:
    console.log(`Antigravity-HUD Rust Sidecar Plugin CLI:
  node scripts/hud-plugin.mjs build                      Compile Rust Sidecar release binary
  node scripts/hud-plugin.mjs install [--sync-user]      Build & deploy All-in-Plugin to ~/.gemini/config/plugins/agy-hud
  node scripts/hud-plugin.mjs sync [--sync-user]         Fast sync core/ changes without rebuilding Rust
  node scripts/hud-plugin.mjs pack [--skip-build]        Build portable pure-ZIP plugin release into dist/
  node scripts/hud-plugin.mjs retire-legacy              Stop & remove legacy Node daemon / Scheduled Task / .vbs
  node scripts/hud-plugin.mjs status                     Inspect running Sidecar, memory footprint & CDP status`);
    break;
}
