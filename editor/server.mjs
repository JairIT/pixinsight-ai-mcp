import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(os.homedir(), '.pixinsight-mcp', 'pipeline-config.json');
const DEFAULT_CONFIG = path.join(__dirname, 'default-config.json');
const PREVIEW_DIR = path.join(os.homedir(), '.pixinsight-mcp', 'previews');
const CHECKPOINT_DIR = path.join(os.homedir(), '.pixinsight-mcp', 'checkpoints');
const BRIDGE_STATUS_FILE = path.join(os.homedir(), '.pixinsight-mcp', 'bridge-status.json');
const PROFILES_FILE = path.join(__dirname, '..', 'agents', 'processing-profiles.json');
const MEMORY_FILE = path.join(os.homedir(), '.pixinsight-mcp', 'agent-memory', 'hierarchical.json');
const SETTINGS_FILE = path.join(os.homedir(), '.pixinsight-mcp', 'settings.json');
const DEFAULT_SETTINGS = {
  executionMode: 'hybrid', // 'hybrid' | 'all-opus' | 'all-sonnet' | 'opus-api'
  apiKey: '',
  creativeModel: 'opus',
  finalModel: 'sonnet',
};
const PORT = 3847;

function loadSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8')) }; }
  catch { return { ...DEFAULT_SETTINGS }; }
}
function saveSettings(s) {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
}
function maskApiKey(k) {
  if (!k) return '';
  if (k.length < 12) return '***';
  return k.slice(0, 7) + '…' + k.slice(-4);
}

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function loadConfig() {
  if (fs.existsSync(CONFIG_PATH)) return fs.readFileSync(CONFIG_PATH, 'utf-8');
  return fs.readFileSync(DEFAULT_CONFIG, 'utf-8');
}

function saveConfig(json) {
  ensureDir(CONFIG_PATH);
  fs.writeFileSync(CONFIG_PATH, json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

let runningProcess = null;
let runOutput = '';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Serve index.html
  if (req.method === 'GET' && url.pathname === '/') {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  // Load config
  if (req.method === 'GET' && url.pathname === '/api/config') {
    try {
      const json = loadConfig();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(json);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Save config
  if (req.method === 'POST' && url.pathname === '/api/config') {
    try {
      const body = await readBody(req);
      JSON.parse(body); // validate JSON
      saveConfig(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: CONFIG_PATH }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Run pipeline (Deterministic or GIGA AI)
  if (req.method === 'POST' && (url.pathname === '/api/run' || url.pathname === '/api/giga-run')) {
    if (runningProcess) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Pipeline already running' }));
      return;
    }
    
    const isGiga = url.pathname === '/api/giga-run';
    const script = isGiga 
      ? path.join(__dirname, '..', 'agents', 'llm', 'giga-run.mjs')
      : path.join(__dirname, '..', 'scripts', 'run-pipeline.mjs');
      
    runOutput = '';
    const args = [script, '--config', CONFIG_PATH];

    // Parse request body for extra args
    try {
      const body = await readBody(req);
      if (body) {
        const parsed = JSON.parse(body);
        if (parsed.restartFrom) {
          args.push('--restart-from', parsed.restartFrom);
        }
        if (parsed.intent) {
          args.push('--intent', parsed.intent);
        }
      }
    } catch (e) { /* no body or invalid JSON — run normally */ }

    runningProcess = spawn('node', args, {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    runningProcess.stdout.on('data', d => { 
      const s = d.toString();
      runOutput += s;
      console.log(s.trim()); 
    });
    runningProcess.stderr.on('data', d => { 
      const s = d.toString();
      runOutput += s;
      console.error(s.trim());
    });
    runningProcess.on('close', code => {
      runOutput += `\n--- Pipeline exited with code ${code} ---\n`;
      runningProcess = null;
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: isGiga ? 'GIGA AI Pipeline started' : 'Deterministic Pipeline started' }));
    return;
  }

  // Pipeline status / output
  if (req.method === 'GET' && url.pathname === '/api/run') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      running: runningProcess !== null,
      output: runOutput
    }));
    return;
  }

  // Stop pipeline
  if (req.method === 'DELETE' && url.pathname === '/api/run') {
    if (runningProcess) {
      runningProcess.kill('SIGTERM');
      runOutput += '\n--- Pipeline stopped by user ---\n';
      runningProcess = null;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Build the catalog of all known previews from multiple sources.
  // Returns a dict {id: {mtime, source, file}} where:
  //   - source = 'legacy'  -> ~/.pixinsight-mcp/previews/<id>.jpg
  //   - source = 'variant' -> runs/<runId>/giga_orchestrator/<variantId>/preview.jpg
  //   - source = 'diag'    -> runs/<runId>/diagnostics/<sub>/<name>.jpg
  function buildPreviewCatalog() {
    const previews = {};
    const home = os.homedir();
    // 1. Legacy single-step previews (deterministic-prep / pipeline legacy)
    if (fs.existsSync(PREVIEW_DIR)) {
      for (const f of fs.readdirSync(PREVIEW_DIR)) {
        if (!f.endsWith('.jpg')) continue;
        const id = f.replace(/\.jpg$/i, '');
        const full = path.join(PREVIEW_DIR, f);
        try {
          const stat = fs.statSync(full);
          previews[`legacy:${id}`] = { mtime: stat.mtimeMs, size: stat.size, source: 'legacy', file: full };
        } catch {}
      }
    }
    // 2. GIGA pipeline variant + diagnostic previews — only the latest run
    const runsBase = path.join(home, '.pixinsight-mcp', 'runs');
    if (fs.existsSync(runsBase)) {
      const allRuns = fs.readdirSync(runsBase, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => ({ name: e.name, mtime: fs.statSync(path.join(runsBase, e.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      const latestRun = allRuns[0];
      if (latestRun) {
        const runDir = path.join(runsBase, latestRun.name);
        // 2a. Variant previews
        const orchDir = path.join(runDir, 'giga_orchestrator');
        if (fs.existsSync(orchDir)) {
          for (const v of fs.readdirSync(orchDir, { withFileTypes: true })) {
            if (!v.isDirectory() || !v.name.startsWith('variant_')) continue;
            const previewFile = path.join(orchDir, v.name, 'preview.jpg');
            if (fs.existsSync(previewFile)) {
              try {
                const stat = fs.statSync(previewFile);
                previews[`variant:${v.name}`] = { mtime: stat.mtimeMs, size: stat.size, source: 'variant', runId: latestRun.name, variantId: v.name, file: previewFile };
              } catch {}
            }
          }
        }
        // 2b. Diagnostic JPGs (prep, prep_l, etc.)
        const diagBase = path.join(runDir, 'diagnostics');
        if (fs.existsSync(diagBase)) {
          for (const sub of fs.readdirSync(diagBase, { withFileTypes: true })) {
            if (!sub.isDirectory()) continue;
            const subDir = path.join(diagBase, sub.name);
            for (const f of fs.readdirSync(subDir)) {
              if (!f.endsWith('.jpg')) continue;
              const full = path.join(subDir, f);
              try {
                const stat = fs.statSync(full);
                const id = `${sub.name}_${f.replace(/\.jpg$/i, '')}`;
                previews[`diag:${id}`] = { mtime: stat.mtimeMs, size: stat.size, source: 'diag', runId: latestRun.name, diagDir: sub.name, file: full };
              } catch {}
            }
          }
        }
      }
    }
    return previews;
  }

  // Serve preview image — supports both legacy ids and the new prefixed catalog ids.
  // /api/preview/<id>            -> legacy lookup in PREVIEW_DIR (back-compat)
  // /api/preview/<source>:<rest> -> resolves through the catalog (variant, diag, legacy)
  if (req.method === 'GET' && url.pathname.startsWith('/api/preview/')) {
    const raw = decodeURIComponent(url.pathname.slice('/api/preview/'.length));
    let resolvedFile = null;
    if (raw.includes(':')) {
      const cat = buildPreviewCatalog();
      const entry = cat[raw];
      if (entry && entry.file && fs.existsSync(entry.file)) resolvedFile = entry.file;
    } else {
      // Legacy alphanumeric id -> look up in PREVIEW_DIR
      const stepId = raw.replace(/[^a-zA-Z0-9_-]/g, '');
      const candidate = path.join(PREVIEW_DIR, stepId + '.jpg');
      if (fs.existsSync(candidate)) resolvedFile = candidate;
    }
    if (resolvedFile) {
      const stat = fs.statSync(resolvedFile);
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache'
      });
      fs.createReadStream(resolvedFile).pipe(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No preview for ' + raw }));
    }
    return;
  }

  // List ALL available previews (legacy + variant + diagnostics from latest run)
  if (req.method === 'GET' && url.pathname === '/api/previews') {
    try {
      const cat = buildPreviewCatalog();
      // Strip absolute paths from the response — clients only need {mtime, source, ...}
      const sanitized = {};
      for (const [k, v] of Object.entries(cat)) {
        const { file, ...rest } = v;
        sanitized[k] = rest;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ previews: sanitized }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Clean bridge — remove orphan command/result JSON files
  if (req.method === 'POST' && url.pathname === '/api/bridge/clean') {
    try {
      const cmdDir = path.join(os.homedir(), '.pixinsight-mcp', 'bridge', 'commands');
      const resDir = path.join(os.homedir(), '.pixinsight-mcp', 'bridge', 'results');
      let cmdCount = 0, resCount = 0;
      if (fs.existsSync(cmdDir)) {
        for (const f of fs.readdirSync(cmdDir)) {
          if (f.endsWith('.json')) { fs.unlinkSync(path.join(cmdDir, f)); cmdCount++; }
        }
      }
      if (fs.existsSync(resDir)) {
        for (const f of fs.readdirSync(resDir)) {
          if (f.endsWith('.json')) { fs.unlinkSync(path.join(resDir, f)); resCount++; }
        }
      }
      // Reset bridge status file too
      try {
        fs.writeFileSync(BRIDGE_STATUS_FILE, JSON.stringify({ status: 'idle', updatedAt: Date.now() }));
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cleanedCommands: cmdCount, cleanedResults: resCount }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Global Clean — Deep wipe of runs, previews, and checkpoints
  if (req.method === 'POST' && url.pathname === '/api/clean-all') {
    try {
      const home = os.homedir();
      const base = path.join(home, '.pixinsight-mcp');
      const dirs = ['runs', 'previews', 'checkpoints', 'bridge/commands', 'bridge/results'];
      let deletedCount = 0;
      
      for (const d of dirs) {
        const full = path.join(base, d);
        if (fs.existsSync(full)) {
          const files = fs.readdirSync(full);
          for (const f of files) {
            const p = path.join(full, f);
            try {
              if (fs.statSync(p).isDirectory()) {
                fs.rmSync(p, { recursive: true, force: true });
              } else {
                fs.unlinkSync(p);
              }
              deletedCount++;
            } catch (err) {
              console.warn(`Could not delete ${p}: ${err.message}`);
            }
          }
        }
      }
      
      // Reset status
      try { fs.writeFileSync(BRIDGE_STATUS_FILE, JSON.stringify({ status: 'idle', updatedAt: Date.now() })); } catch {}
      
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, deletedCount, message: 'Deep clean complete' }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Processing profiles — read/write the per-target-type profile JSON
  if (req.method === 'GET' && url.pathname === '/api/processing-profiles') {
    try {
      const txt = fs.readFileSync(PROFILES_FILE, 'utf-8');
      JSON.parse(txt); // validate
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(txt);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message, path: PROFILES_FILE }));
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/processing-profiles') {
    try {
      const body = await readBody(req);
      JSON.parse(body); // must be valid JSON before writing
      // Backup the previous file before overwriting
      if (fs.existsSync(PROFILES_FILE)) {
        const backup = PROFILES_FILE + '.bak';
        fs.copyFileSync(PROFILES_FILE, backup);
      }
      fs.writeFileSync(PROFILES_FILE, body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: PROFILES_FILE, bytes: body.length }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Hierarchical memory — read-only view of the agent memory store
  if (req.method === 'GET' && url.pathname === '/api/memory') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (fs.existsSync(MEMORY_FILE)) {
      try {
        const txt = fs.readFileSync(MEMORY_FILE, 'utf-8');
        const obj = JSON.parse(txt);
        const counts = {};
        for (const lvl of ['universal', 'trait', 'type', 'data_class', 'target']) {
          const v = obj[lvl];
          counts[lvl] = !v ? 0 : Array.isArray(v) ? v.length : Object.keys(v).length;
        }
        res.end(JSON.stringify({ exists: true, path: MEMORY_FILE, counts, content: obj }));
      } catch (e) {
        res.end(JSON.stringify({ exists: true, path: MEMORY_FILE, error: e.message }));
      }
    } else {
      res.end(JSON.stringify({ exists: false, path: MEMORY_FILE, message: 'Memory file does not exist yet — it will be created on the first GIGA pipeline run.' }));
    }
    return;
  }
  // Memory wipe (entire file) — destructive
  if (req.method === 'DELETE' && url.pathname === '/api/memory') {
    try {
      if (fs.existsSync(MEMORY_FILE)) {
        const backup = MEMORY_FILE + '.bak.' + Date.now();
        fs.copyFileSync(MEMORY_FILE, backup);
        fs.unlinkSync(MEMORY_FILE);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, backup }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: 'Memory file did not exist' }));
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Settings — execution mode (Opus/Sonnet/hybrid/API) + API key
  if (req.method === 'GET' && url.pathname === '/api/settings') {
    const s = loadSettings();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // Never expose the raw API key
    res.end(JSON.stringify({
      executionMode: s.executionMode,
      apiKeyMasked: maskApiKey(s.apiKey),
      hasApiKey: !!s.apiKey,
      creativeModel: s.creativeModel,
      finalModel: s.finalModel,
    }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/settings') {
    try {
      const body = await readBody(req);
      const incoming = JSON.parse(body);
      const current = loadSettings();
      // Merge — only update apiKey if a non-empty value was sent (UI sends '' to keep existing)
      const next = {
        executionMode: incoming.executionMode || current.executionMode,
        apiKey: incoming.apiKey ? incoming.apiKey : current.apiKey,
        creativeModel: incoming.creativeModel || current.creativeModel,
        finalModel: incoming.finalModel || current.finalModel,
      };
      // Validate executionMode
      if (!['hybrid', 'all-opus', 'all-sonnet', 'opus-api'].includes(next.executionMode)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid executionMode' }));
        return;
      }
      saveSettings(next);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, executionMode: next.executionMode, apiKeyMasked: maskApiKey(next.apiKey) }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/settings/api-key') {
    try {
      const s = loadSettings();
      s.apiKey = '';
      saveSettings(s);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/settings/open') {
    try {
      const { exec } = await import('child_process');
      exec(`start "" "${SETTINGS_FILE}"`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Stop the PJSR watcher (writes a sentinel file the watcher polls for)
  if (req.method === 'POST' && url.pathname === '/api/watcher/stop') {
    try {
      const sentinelDir = path.join(os.homedir(), '.pixinsight-mcp', 'bridge');
      fs.mkdirSync(sentinelDir, { recursive: true });
      const sentinelFile = path.join(sentinelDir, 'shutdown');
      fs.writeFileSync(sentinelFile, String(Date.now()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sentinel: sentinelFile, message: 'Watcher will stop within 1 second' }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // List previous runs (for resume picker)
  if (req.method === 'GET' && url.pathname === '/api/runs') {
    try {
      const runsBase = path.join(os.homedir(), '.pixinsight-mcp', 'runs');
      let entries = [];
      if (fs.existsSync(runsBase)) {
        entries = fs.readdirSync(runsBase, { withFileTypes: true })
          .filter(e => e.isDirectory())
          .map(e => {
            const full = path.join(runsBase, e.name);
            const stat = fs.statSync(full);
            const orchDir = path.join(full, 'giga_orchestrator');
            let variantCount = 0;
            let lastVariantId = null;
            let lastNotes = '';
            if (fs.existsSync(orchDir)) {
              const vs = fs.readdirSync(orchDir, { withFileTypes: true })
                .filter(d => d.isDirectory() && d.name.startsWith('variant_')).map(d => d.name).sort();
              variantCount = vs.length;
              if (vs.length) {
                lastVariantId = vs[vs.length - 1];
                try {
                  const meta = JSON.parse(fs.readFileSync(path.join(orchDir, lastVariantId, 'metadata.json'), 'utf-8'));
                  lastNotes = meta.params?.notes || meta.notes || '';
                } catch {}
              }
            }
            // Try to get target name from brief.json
            let targetName = null;
            try {
              const brief = JSON.parse(fs.readFileSync(path.join(full, 'brief.json'), 'utf-8'));
              targetName = brief.target?.name || null;
            } catch {}
            return { runId: e.name, mtime: stat.mtimeMs, variantCount, lastVariantId, lastNotes, targetName };
          })
          .sort((a, b) => b.mtime - a.mtime);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ runs: entries }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Resume a run (relaunch giga-run.mjs with --resume <runId|@latest>)
  if (req.method === 'POST' && url.pathname === '/api/resume') {
    if (runningProcess) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Pipeline already running' }));
      return;
    }
    try {
      const body = await readBody(req);
      let runId = '@latest';
      if (body) {
        try { const j = JSON.parse(body); if (j.runId) runId = j.runId; } catch {}
      }
      const script = path.join(__dirname, '..', 'agents', 'llm', 'giga-run.mjs');
      const args = [script, '--config', CONFIG_PATH, '--resume', runId];
      runOutput = '';
      runningProcess = spawn('node', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      runningProcess.stdout.on('data', d => { const s = d.toString(); runOutput += s; console.log(s.trim()); });
      runningProcess.stderr.on('data', d => { const s = d.toString(); runOutput += s; console.error(s.trim()); });
      runningProcess.on('close', code => { runOutput += `\n--- Pipeline exited with code ${code} ---\n`; runningProcess = null; });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, runId, message: 'Resume started' }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Bridge status — current PJSR call, heartbeat, last error
  if (req.method === 'GET' && url.pathname === '/api/bridge-status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    if (fs.existsSync(BRIDGE_STATUS_FILE)) {
      try {
        res.end(fs.readFileSync(BRIDGE_STATUS_FILE, 'utf-8'));
      } catch {
        res.end(JSON.stringify({ status: 'unknown' }));
      }
    } else {
      res.end(JSON.stringify({ status: 'idle' }));
    }
    return;
  }

  // Reset config to defaults
  if (req.method === 'POST' && url.pathname === '/api/reset') {
    try {
      const json = fs.readFileSync(DEFAULT_CONFIG, 'utf-8');
      saveConfig(json);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(json);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // List checkpoints
  if (req.method === 'GET' && url.pathname === '/api/checkpoints') {
    try {
      const checkpoints = {};
      if (fs.existsSync(CHECKPOINT_DIR)) {
        const files = fs.readdirSync(CHECKPOINT_DIR).filter(f => f.endsWith('.json'));
        for (const f of files) {
          try {
            const manifest = JSON.parse(fs.readFileSync(path.join(CHECKPOINT_DIR, f), 'utf-8'));
            checkpoints[manifest.stepId] = {
              timestamp: manifest.timestamp,
              branches: Object.keys(manifest.images)
            };
          } catch (e) { /* skip malformed */ }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ checkpoints }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Clear checkpoints
  if (req.method === 'DELETE' && url.pathname === '/api/checkpoints') {
    try {
      if (fs.existsSync(CHECKPOINT_DIR)) {
        const files = fs.readdirSync(CHECKPOINT_DIR);
        for (const f of files) {
          fs.unlinkSync(path.join(CHECKPOINT_DIR, f));
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Scan folder for XISF/FITS files and auto-detect channels
  if (req.method === 'GET' && url.pathname === '/api/scan-folder') {
    const folderPath = url.searchParams.get('path');
    if (!folderPath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing path parameter' }));
      return;
    }
    try {
      if (!fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not a valid directory: ' + folderPath }));
        return;
      }
      const allFiles = fs.readdirSync(folderPath)
        .filter(f => /\.(xisf|fits|fit)$/i.test(f))
        .sort();
      const assignments = { L: '', R: '', G: '', B: '', Ha: '' };
      const patterns = {
        Ha: /(?:FILTER[-_]?Ha|[-_]Ha[-_.]|^Ha[-_.])/i,
        L:  /(?:FILTER[-_]?L\b|[-_]L[-_.]|^L[-_.])/i,
        R:  /(?:FILTER[-_]?R\b|[-_]R[-_.]|^R[-_.])/i,
        G:  /(?:FILTER[-_]?G\b|[-_]G[-_.]|^G[-_.])/i,
        B:  /(?:FILTER[-_]?B\b|[-_]B[-_.]|^B[-_.])/i,
      };
      // Ha first to avoid matching H in other patterns
      for (const channel of ['Ha', 'L', 'R', 'G', 'B']) {
        for (const f of allFiles) {
          if (patterns[channel].test(f)) {
            assignments[channel] = path.join(folderPath, f);
            break;
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ totalFiles: allFiles.length, files: allFiles, assignments }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`Pipeline Editor running at http://localhost:${PORT}`);
  console.log(`Config: ${CONFIG_PATH}`);
});
