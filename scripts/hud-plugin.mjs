#!/usr/bin/env node
/**
 * scripts/hud-plugin.mjs — Rust Sidecar Builder, All-in-Plugin Installer, User Sync & Legacy Service Retiree
 *
 * Commands:
 *   node scripts/hud-plugin.mjs build
 *   node scripts/hud-plugin.mjs install [--sync-user] [--skip-build]
 *   node scripts/hud-plugin.mjs sync
 *   node scripts/hud-plugin.mjs retire-legacy
 *   node scripts/hud-plugin.mjs status
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripUtf8Bom } from '../core/shared.mjs';
import { detectEnvironment, ensureArgvRemoteDebugging, inspectLiveWindow } from '../core/installer/env.mjs';
import { ensureCdpLaunchers } from '../core/installer/cdp-launch.mjs';
import { SERVICE_IDS, uninstallSystemService } from '../core/installer/service.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PLUGIN_DIR_NAME = 'agy-hud';
const SIDECAR_NAME = 'daemon';
const EXE_NAME = process.platform === 'win32' ? 'agy-hud-sidecar.exe' : 'agy-hud-sidecar';

const PLUGIN_TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_DIR_NAME);
const LEGACY_TARGET_DIR = path.join(os.homedir(), '.gemini', 'antigravity', SERVICE_IDS.installDirName);
const LEGACY_WRAPPER_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'scripts', SERVICE_IDS.wrapperFileName);

const argv = process.argv.slice(2);
const subcommand = argv.find((a) => !a.startsWith('-')) || 'help';
const hasFlag = (f) => argv.some((a) => a === f || a.startsWith(`${f}=`));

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

  // 2. Copy hot-reloadable frontend core assets (`i18n.json`, `runtime/*.js`, non-Codex `styles/*.css`)
  const targetCore = path.join(PLUGIN_TARGET_DIR, 'core');
  fs.mkdirSync(targetCore, { recursive: true });
  fs.copyFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), path.join(targetCore, 'i18n.json'));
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

  const userFiles = ['config.json', 'custom.css', 'custom.js', 'i18n.override.json'];
  const syncedFiles = [];
  for (const fname of userFiles) {
    const dest = path.join(targetUser, fname);
    const devSrc = path.join(devUser, fname);
    const legSrc = path.join(legacyUser, fname);
    // Never overwrite user's live runtime `config.json` on normal `sync` / `--sync-user`
    // so UI-toggled switches (typography, telemetryPosition, modules, etc.) survive syncs.
    // Only overwrite `config.json` when `--sync-config` is explicitly requested.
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
      if (!cfg.modules || typeof cfg.modules !== 'object') cfg.modules = {};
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
  const launcherInfo = ensureCdpLaunchers('auto', { withLauncher: false });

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
  // Preserve `user/` into plugin directory first if legacy dir exists and plugin `user/` is not initialized
  if (fs.existsSync(path.join(LEGACY_TARGET_DIR, 'user'))) {
    const targetUser = path.join(PLUGIN_TARGET_DIR, 'user');
    fs.mkdirSync(targetUser, { recursive: true });
    for (const fname of ['config.json', 'custom.css', 'custom.js', 'i18n.override.json']) {
      const s = path.join(LEGACY_TARGET_DIR, 'user', fname);
      const d = path.join(targetUser, fname);
      if (fs.existsSync(s) && !fs.existsSync(d)) {
        fs.copyFileSync(s, d);
      }
    }
  }

  // 1. Uninstall OS autostart (Scheduled Task / Registry Run / Startup .vbs / LaunchAgent / systemd)
  uninstallSystemService(LEGACY_TARGET_DIR);

  // 2. Stop any remaining stray Node daemon processes
  const extraStoppedPids = stopStrayLegacyNodeDaemons();

  // 3. Remove legacy wrapper script and legacy runtime dir (`~/.gemini/antigravity/agy-hud`)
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

  // 4. Explicitly keep `--remote-debugging-port=0` on Antigravity shortcuts!
  const launcherInfo = ensureCdpLaunchers('auto', { withLauncher: false });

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

  const env = await detectEnvironment('auto');
  const live = await inspectLiveWindow(env);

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
  const ver = String(pkgMeta.version || '2.0.0').trim();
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

  // 2. Core runtime & styles
  const stageCore = path.join(stageRoot, 'core');
  fs.mkdirSync(stageCore, { recursive: true });
  fs.copyFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), path.join(stageCore, 'i18n.json'));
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
  for (const fname of ['config.json', 'custom.css', 'custom.js', 'i18n.override.json']) {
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
  node scripts/hud-plugin.mjs sync                       Fast sync core/ & user/ changes without rebuilding Rust
  node scripts/hud-plugin.mjs pack [--skip-build]        Build portable pure-ZIP plugin release into dist/
  node scripts/hud-plugin.mjs retire-legacy              Stop & remove legacy Node daemon / Scheduled Task / .vbs
  node scripts/hud-plugin.mjs status                     Inspect running Sidecar, memory footprint & CDP status`);
    break;
}
