#!/usr/bin/env node
/**
 * scripts/verify-rust-parity.mjs
 *
 * Compares conversation telemetry parsed by the legacy Node.js daemon (`core/daemon.mjs`)
 * against the new Rust Sidecar (`agy-hud-sidecar --dump-metrics <cid>`) across real local
 * SQLite `.db` files in `~/.gemini/antigravity/conversations/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.AG_DAEMON_LIBRARY = '1';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const { parseConversationMetrics } = await import('../core/daemon.mjs');
const { resolveChannelPaths } = await import('../core/daemon/paths.mjs');
const { getLsLogSig } = await import('../core/daemon/ls-log.mjs');

const exeName = process.platform === 'win32' ? 'agy-hud-sidecar.exe' : 'agy-hud-sidecar';
const rustBin = path.join(ROOT_DIR, 'rust-daemon', 'target', 'release', exeName);

if (!fs.existsSync(rustBin)) {
  console.error(`[Parity] Missing Rust binary at ${rustBin}. Run \`cargo build --release --manifest-path rust-daemon/Cargo.toml\` first.`);
  process.exit(1);
}

const ep = resolveChannelPaths('stable', {}, {});
const convDir = ep.conversationsDir;
if (!fs.existsSync(convDir)) {
  console.log(`[Parity] Conversations directory ${convDir} does not exist; skipping live DB check.`);
  process.exit(0);
}

const nowMs = Date.now();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/i;

const candidates = fs
  .readdirSync(convDir)
  .filter((name) => UUID_RE.test(name))
  .map((name) => {
    const cid = name.slice(0, -3);
    const dbPath = path.join(convDir, name);
    const walPath = `${dbPath}-wal`;
    const st = fs.statSync(dbPath);
    const wst = fs.existsSync(walPath) ? fs.statSync(walPath) : null;
    const latestMs = Math.max(st.mtimeMs, wst ? wst.mtimeMs : 0);
    return { cid, size: st.size, latestMs };
  })
  // Pick quiescent conversations (> 8s idle) so WAL doesn't mutate mid-comparison
  .filter((item) => nowMs - item.latestMs > 8000 && item.size > 4096)
  .sort((a, b) => b.latestMs - a.latestMs)
  .slice(0, 8);

if (candidates.length === 0) {
  console.log('[Parity] No quiescent conversation .db files found to compare.');
  process.exit(0);
}

function normalizeForComparison(payload) {
  if (!payload || !payload.hasData) {
    return {
      cid: payload?.cid || '',
      hasData: Boolean(payload?.hasData)
    };
  }
  return {
    cid: payload.cid,
    cascadeId: payload.cascadeId,
    hasData: payload.hasData,
    status: payload.status,
    stats: payload.stats,
    turns: payload.turns
  };
}

let passed = 0;
const lsSig = getLsLogSig(ep.lsLogFile);

for (const { cid, size } of candidates) {
  const nodeOut = parseConversationMetrics(cid, convDir, {
    lsLogFile: ep.lsLogFile,
    lsSig
  });

  const rustRun = spawnSync(
    rustBin,
    ['--root-dir', ROOT_DIR, '--conversations-dir', convDir, '--dump-metrics', cid],
    {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    }
  );

  if (rustRun.status !== 0) {
    console.error(`[Parity] Rust binary exited with code ${rustRun.status} for ${cid}:`, rustRun.stderr);
    process.exit(1);
  }

  const rustOut = JSON.parse(rustRun.stdout.trim());
  const normNode = normalizeForComparison(nodeOut);
  const normRust = normalizeForComparison(rustOut);

  try {
    assert.deepStrictEqual(normRust, normNode);
    passed++;
    const genCnt = normRust.status?.totalGenerations ?? 0;
    const turnsCnt = normRust.turns?.length ?? 0;
    console.log(
      `[PASS] ${cid} (${Math.round(size / 1024)} KB | gens=${genCnt} | turns=${turnsCnt})`
    );
  } catch (err) {
    console.error(`[FAIL] Mismatch on conversation ${cid}:`);
    console.error(err.message);
    process.exit(1);
  }
}

const binBytes = fs.statSync(rustBin).size;
console.log(
  `\n[Parity Verified] ${passed}/${candidates.length} real SQLite conversations matched 100% between Node and Rust! (Binary size: ${(binBytes / 1024).toFixed(1)} KB)`
);
