// ============================================================================
// Bridge communication with PixInsight via file-based IPC
// ============================================================================
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';

const home = os.homedir();
const DEFAULT_CMD_DIR = path.join(home, '.pixinsight-mcp/bridge/commands');
const DEFAULT_RES_DIR = path.join(home, '.pixinsight-mcp/bridge/results');
const STATUS_FILE = path.join(home, '.pixinsight-mcp', 'bridge-status.json');

// Tools that fire constantly and would spam the log
const QUIET_TOOLS = new Set(['list_open_images']);

function ts() {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function writeBridgeStatus(state) {
  try {
    const dir = path.dirname(STATUS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STATUS_FILE, JSON.stringify({ ...state, updatedAt: Date.now() }));
  } catch {}
}

/**
 * Error thrown when PixInsight process is not found (crashed).
 * Callers should catch this specifically and handle crash recovery.
 */
export class BridgeCrashError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BridgeCrashError';
    this.isCrash = true;
  }
}

// Lazy-load child_process (ESM compat)
let _execSync = null;
async function getExecSync() {
  if (!_execSync) {
    const cp = await import('child_process');
    _execSync = cp.execSync;
  }
  return _execSync;
}

/**
 * Check if PixInsight process is running.
 * Returns 'alive' | 'dead' | 'unknown'.
 *  - 'alive':   tasklist responded and PixInsight.exe is in the list.
 *  - 'dead':    tasklist responded but PixInsight.exe is NOT in the list (definitive crash).
 *  - 'unknown': tasklist itself failed (timeout, exec error). PI is likely just busy —
 *               do NOT treat this as a crash on its own.
 */
async function checkAlive() {
  try {
    const execSync = await getExecSync();
    // 15s timeout: under heavy NXT/BXT load tasklist can be slow to respond.
    const out = execSync('tasklist /NH /FI "IMAGENAME eq PixInsight.exe"', { timeout: 15000 }).toString().trim();
    return out.includes('PixInsight.exe') ? 'alive' : 'dead';
  } catch {
    return 'unknown';
  }
}

/** Backward-compatible boolean wrapper for ping(). */
async function isAlive() {
  return (await checkAlive()) === 'alive';
}

/**
 * Create a bridge context for communicating with PixInsight.
 * All ops functions take this context as their first argument.
 */
export function createBridgeContext(opts = {}) {
  const cmdDir = opts.cmdDir || DEFAULT_CMD_DIR;
  const resDir = opts.resDir || DEFAULT_RES_DIR;
  const logFn = opts.log || console.log;

  // Clean up stale results from previous crashed sessions (older than 5 min)
  try {
    const cutoff = Date.now() - 5 * 60_000;
    for (const f of fs.readdirSync(resDir)) {
      const fp = path.join(resDir, f);
      const stat = fs.statSync(fp);
      if (stat.mtimeMs < cutoff) { try { fs.unlinkSync(fp); } catch {} }
    }
  } catch {}

  async function send(tool, proc, params, sendOpts) {
    return new Promise(async (resolve, reject) => {
      const id = crypto.randomUUID();
      const shortId = id.slice(0, 8);
      const sentAt = Date.now();
      const quiet = QUIET_TOOLS.has(tool);
      // Build a short label for log lines — for run_script, hint at the first non-empty line
      let label = tool;
      if (tool === 'run_script' && typeof params?.code === 'string') {
        const firstLine = params.code.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('//')) || '';
        const hint = firstLine.replace(/\s+/g, ' ').slice(0, 60);
        if (hint) label = `run_script: ${hint}${firstLine.length > 60 ? '…' : ''}`;
      } else if (proc && proc !== '__internal__' && proc !== '__script__') {
        label = `${tool}(${proc})`;
      }

      if (!quiet) logFn(`[${ts()}] [BRIDGE→] ${label} [${shortId}]`);
      writeBridgeStatus({ status: 'running', tool, label, id: shortId, startedAt: sentAt });

      const cmd = {
        id, timestamp: new Date().toISOString(), tool, process: proc,
        parameters: params,
        executeMethod: sendOpts?.exec || 'executeGlobal',
        targetView: sendOpts?.view || null
      };
      fs.writeFileSync(path.join(cmdDir, id + '.json'), JSON.stringify(cmd, null, 2));
      const rp = path.join(resDir, id + '.json');
      let att = 0;
      let consecutiveDead = 0;
      const MAX_CONSECUTIVE_DEAD = 3; // ~30s of confirmed-dead checks before we give up
      const poll = setInterval(async () => {
        if (fs.existsSync(rp)) {
          try {
            const r = JSON.parse(fs.readFileSync(rp, 'utf-8'));
            if (r.status === 'running') return;
            clearInterval(poll);
            fs.unlinkSync(rp);
            const elapsedMs = Date.now() - sentAt;
            const ok = r.status !== 'error';
            const sym = ok ? '✓' : '✗';
            const errMsg = !ok ? ` ERR: ${r.error?.message || JSON.stringify(r.error || r)}` : '';
            // Always log errors. Otherwise skip quiet tools and tools < 200ms.
            if (!ok || (!quiet && elapsedMs >= 200)) {
              logFn(`[${ts()}] [BRIDGE←] ${sym} ${label} ${elapsedMs}ms${errMsg}`);
            }
            writeBridgeStatus({
              status: ok ? 'idle' : 'error',
              lastTool: tool, lastLabel: label, lastElapsedMs: elapsedMs, lastResult: r.status,
              ...(ok ? {} : { lastError: r.error?.message || String(r.error || r) })
            });
            resolve(r);
            return;
          } catch (e) { /* file is mid-write — retry */ }
        }
        att++;
        // Every 20 polls (~10 seconds), check if PixInsight is still alive.
        if (att % 20 === 0 && att > 0) {
          const elapsedSec = Math.round((Date.now() - sentAt) / 1000);
          // Heartbeat log (visible in dashboard live monitor)
          logFn(`[${ts()}] [BRIDGE⏳] ${label} still running (${elapsedSec}s) [${shortId}]`);
          writeBridgeStatus({
            status: 'running', tool, label, id: shortId, startedAt: sentAt, elapsedSec
          });
          const status = await checkAlive();
          if (status === 'alive') {
            consecutiveDead = 0;
          } else if (status === 'unknown') {
            // tasklist itself failed — PI is likely just busy under load.
            logFn(`[${ts()}] [bridge] tasklist check timed out (PI likely busy) — skipping liveness check`);
          } else {
            // status === 'dead' — tasklist responded but PixInsight.exe is gone.
            if (fs.existsSync(rp)) {
              consecutiveDead = 0;
              return;
            }
            consecutiveDead++;
            if (consecutiveDead >= MAX_CONSECUTIVE_DEAD) {
              clearInterval(poll);
              const msg = `PixInsight process not found after ${consecutiveDead} consecutive checks — it may have crashed.`;
              writeBridgeStatus({ status: 'crash', tool, label, lastError: msg, elapsedSec });
              reject(new BridgeCrashError(`${msg} Restart PixInsight and the watcher, then resume with --resume --run-id <runId>`));
              return;
            }
            logFn(`[${ts()}] [bridge] PixInsight not detected (${consecutiveDead}/${MAX_CONSECUTIVE_DEAD}) — waiting before declaring crash`);
          }
        }
        const maxAtt = sendOpts?.timeoutMs ? Math.ceil(sendOpts.timeoutMs / 500) : 2400;
        if (att > maxAtt) {
          clearInterval(poll);
          const msg = `Timeout: ${tool} after ${Math.round((Date.now() - sentAt) / 1000)}s`;
          writeBridgeStatus({ status: 'timeout', tool, label, lastError: msg });
          reject(new Error(msg));
        }
      }, 500);
    });
  }

  async function pjsr(code) {
    const r = await send('run_script', '__script__', { code });
    r.result = r.outputs?.consoleOutput;
    if (r.status !== 'error') r.status = 'ok';
    return r;
  }

  async function listImages(timeoutMs) {
    const opts = timeoutMs ? { timeoutMs } : undefined;
    const list = await send('list_open_images', '__internal__', {}, opts);
    return list.outputs?.images || [];
  }

  async function detectNewImages(beforeIds) {
    const imgs = await listImages();
    return imgs.filter(i => !beforeIds.includes(i.id));
  }

  /**
   * Quick health check — returns true if PixInsight watcher responds within timeout.
   */
  async function ping(timeoutMs = 10000) {
    try {
      const alive = await isAlive();
      if (!alive) return false;
      const result = await send('list_open_images', '__internal__', {}, { timeoutMs });
      return result.status !== 'error';
    } catch {
      return false;
    }
  }

  const MEM_WARN_MB = opts.memWarnMB || 4000;
  const MEM_ABORT_MB = opts.memAbortMB || 8000;

  async function checkMemory(stepId, liveImages, onAbort) {
    try {
      const execSync = await getExecSync();
      const out = execSync('powershell -NoProfile -Command "[math]::Round((Get-Process PixInsight -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum / 1024)"').toString().trim();
      const memKB = parseInt(out, 10);
      if (!memKB) return memKB;
      const memMB = Math.round(memKB / 1024);
      if (memMB > MEM_ABORT_MB) {
        logFn(`  [MEMORY] CRITICAL: PixInsight using ${memMB}MB`);
        if (onAbort) await onAbort(stepId);
        return memMB;
      } else if (memMB > MEM_WARN_MB) {
        logFn(`  [MEMORY] WARNING: PixInsight using ${memMB}MB — purging undo history`);
        if (liveImages) {
          for (const [branch, viewId] of Object.entries(liveImages)) {
            await pjsr(`var w = ImageWindow.windowById('${viewId}'); if (!w.isNull) w.purge();`);
          }
        }
        await pjsr('gc(); processEvents();');
        const out2 = execSync('powershell -NoProfile -Command "[math]::Round((Get-Process PixInsight -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum / 1024)"').toString().trim();
        const memMB2 = Math.round(parseInt(out2, 10) / 1024);
        logFn(`  [MEMORY] After purge: ${memMB2}MB`);
        return memMB2;
      } else {
        logFn(`  [memory] ${memMB}MB`);
        return memMB;
      }
    } catch { return 0; }
  }

  function log(msg) { logFn(msg); }

  return { send, pjsr, listImages, detectNewImages, checkMemory, ping, log };
}
