#!/usr/bin/env node
/**
 * devtools/studio-ctl.mjs
 *
 * Detached lifecycle manager for Antigravity-HUD Dev Studio:
 *   node devtools/studio-ctl.mjs start [--open] [--port=4390]
 *   node devtools/studio-ctl.mjs stop
 *   node devtools/studio-ctl.mjs status
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.join(__dirname, 'studio-server.mjs');
const PID_PATH = path.join(__dirname, '.studio.pid');

const argv = process.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith('-')) || 'status';
const wantOpen = argv.includes('--open');
const portArg = argv.find((a) => a.startsWith('--port='));
const defaultPort = Number(portArg ? portArg.slice(7) : process.env.AGY_STUDIO_PORT || 4390) || 4390;

function readPidMeta() {
  try {
    if (!fs.existsSync(PID_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(PID_PATH, 'utf8'));
    if (parsed && Number.isFinite(Number(parsed.pid)) && Number.isFinite(Number(parsed.port))) {
      return { pid: Number(parsed.pid), port: Number(parsed.port), startedAt: parsed.startedAt || '' };
    }
  } catch {}
  return null;
}

function removePidFile() {
  try {
    if (fs.existsSync(PID_PATH)) fs.unlinkSync(PID_PATH);
  } catch {}
}

async function checkHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

async function findRunningInstance() {
  const meta = readPidMeta();
  if (meta) {
    const h = await checkHealth(meta.port);
    if (h) return { port: meta.port, pid: h.pid || meta.pid, health: h };
  }
  const hDefault = await checkHealth(defaultPort);
  if (hDefault) return { port: defaultPort, pid: hDefault.pid || 0, health: hDefault };
  return null;
}

function openUrlInBrowser(url) {
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runStart() {
  const existing = await findRunningInstance();
  if (existing) {
    const url = `http://127.0.0.1:${existing.port}`;
    if (wantOpen) openUrlInBrowser(url);
    console.log(JSON.stringify({ ok: true, alreadyRunning: true, pid: existing.pid, port: existing.port, url }, null, 2));
    return;
  }

  removePidFile();
  const child = spawn(process.execPath, [SERVER_PATH, `--port=${defaultPort}`], {
    cwd: path.resolve(__dirname, '..'),
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();

  for (let i = 0; i < 30; i++) {
    await sleep(160);
    const meta = readPidMeta();
    const probePort = meta ? meta.port : defaultPort;
    const h = await checkHealth(probePort);
    if (h) {
      const url = `http://127.0.0.1:${probePort}`;
      if (wantOpen) openUrlInBrowser(url);
      console.log(JSON.stringify({ ok: true, started: true, pid: h.pid || child.pid, port: probePort, url }, null, 2));
      return;
    }
  }

  console.error(JSON.stringify({ ok: false, error: 'Dev Studio 启动超时，未能响应 /api/health' }, null, 2));
  process.exit(1);
}

async function runStop() {
  const running = await findRunningInstance();
  const meta = readPidMeta();

  if (running) {
    try {
      await fetch(`http://127.0.0.1:${running.port}/api/shutdown`, {
        method: 'POST',
        signal: AbortSignal.timeout(1500)
      });
    } catch {}
    for (let i = 0; i < 12; i++) {
      await sleep(120);
      const still = await checkHealth(running.port);
      if (!still) {
        removePidFile();
        console.log(JSON.stringify({ ok: true, stopped: true, pid: running.pid, port: running.port }, null, 2));
        return;
      }
    }
  }

  const pidToKill = (running && running.pid) || (meta && meta.pid) || 0;
  if (pidToKill > 0) {
    try {
      process.kill(pidToKill, 'SIGTERM');
    } catch {}
    removePidFile();
    console.log(JSON.stringify({ ok: true, stopped: true, pid: pidToKill, forced: true }, null, 2));
    return;
  }

  removePidFile();
  console.log(JSON.stringify({ ok: true, stopped: false, message: 'Dev Studio 当前未在运行' }, null, 2));
}

async function runStatus() {
  const running = await findRunningInstance();
  if (running) {
    console.log(
      JSON.stringify(
        {
          running: true,
          pid: running.pid,
          port: running.port,
          url: `http://127.0.0.1:${running.port}`,
          sseClients: running.health.sseClients ?? 0
        },
        null,
        2
      )
    );
  } else {
    removePidFile();
    console.log(JSON.stringify({ running: false, url: `http://127.0.0.1:${defaultPort}` }, null, 2));
  }
}

if (cmd === 'start') {
  await runStart();
} else if (cmd === 'stop') {
  await runStop();
} else {
  await runStatus();
}
