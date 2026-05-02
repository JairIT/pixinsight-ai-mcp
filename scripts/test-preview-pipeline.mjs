// End-to-end test of the dashboard preview pipeline:
// 1. Open a real master XISF via the bridge
// 2. Generate a preview JPEG via savePreview()
// 3. Verify the file lands in ~/.pixinsight-mcp/previews/
// 4. Hit GET /api/previews and GET /api/preview/:id on a temp server
import os from 'os';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { spawn } from 'child_process';
import { setTimeout as sleep } from 'timers/promises';
import { createBridgeContext } from '../agents/ops/bridge.mjs';
import { savePreview } from '../agents/ops/preview.mjs';

const MASTER = String.raw`F:\Pixinsight\M101\PixinightAI\masterLight_BIN-1_4656x3520_EXPOSURE-120.00s_FILTER-R_mono_autocrop.xisf`;
const PREVIEW_DIR = path.join(os.homedir(), '.pixinsight-mcp', 'previews');
const STEP_ID = 'test_preview_smoke';
const PORT = 3848; // different from production server (3847) to avoid collision

const ctx = createBridgeContext({ log: msg => console.log('[bridge]', msg) });

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf), headers: res.headers }); }
        catch { resolve({ status: res.statusCode, body: buf, headers: res.headers }); }
      });
    }).on('error', reject);
  });
}

function fetchBinary(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

async function main() {
  // ---------- Step 1: open master ----------
  console.log('--- Opening master XISF ---');
  const escaped = MASTER.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const r = await ctx.pjsr(`
    var w = ImageWindow.open('${escaped}')[0];
    if (!w || w.isNull) { 'FAIL'; }
    else { w.mainView.id = 'PREVIEW_TEST'; 'OK'; }
  `);
  if (!String(r.result).startsWith('OK')) {
    console.error('Open failed:', r);
    process.exit(1);
  }
  console.log('  master opened as PREVIEW_TEST');

  // ---------- Step 2: generate preview JPEG ----------
  console.log('\n--- Generating preview ---');
  const target = path.join(PREVIEW_DIR, STEP_ID + '.jpg');
  if (fs.existsSync(target)) fs.unlinkSync(target);
  await savePreview(ctx, 'PREVIEW_TEST', STEP_ID, { isLinear: true });

  // ---------- Step 3: verify file on disk ----------
  console.log('\n--- Verifying file ---');
  if (!fs.existsSync(target)) {
    console.error('  FAIL: ' + target + ' was not created');
    process.exit(1);
  }
  const stat = fs.statSync(target);
  console.log(`  OK: ${target} (${stat.size} bytes)`);
  if (stat.size < 1000) {
    console.error('  FAIL: file is suspiciously small');
    process.exit(1);
  }
  // Check JPEG magic bytes (FF D8)
  const fd = fs.openSync(target, 'r');
  const head = Buffer.alloc(2);
  fs.readSync(fd, head, 0, 2, 0);
  fs.closeSync(fd);
  if (head[0] !== 0xFF || head[1] !== 0xD8) {
    console.error('  FAIL: file is not a valid JPEG (magic=' + head.toString('hex') + ')');
    process.exit(1);
  }
  console.log('  JPEG magic bytes OK');

  // ---------- Step 4: spawn editor server on alt port ----------
  console.log('\n--- Spawning editor server on port ' + PORT + ' ---');
  // The editor server hardcodes PORT=3847; we patch via env? It doesn't read env.
  // Simplest path: just point at the production server (3847) — instruct user to start it.
  // Actually we can spawn the editor server as a subprocess; it will listen on 3847.
  // But user may already have it running. Try fetching first.
  let serverProc = null;
  let usingExisting = false;
  try {
    const probe = await fetchJson('http://localhost:3847/api/previews');
    if (probe.status === 200) {
      console.log('  using existing server on 3847');
      usingExisting = true;
    }
  } catch { /* not running */ }

  if (!usingExisting) {
    serverProc = spawn(process.execPath, ['editor/server.mjs'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, '')), '..')
    });
    serverProc.stdout.on('data', d => process.stdout.write('[server] ' + d));
    serverProc.stderr.on('data', d => process.stderr.write('[server-err] ' + d));
    // Wait for server to come up
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      try { const probe = await fetchJson('http://localhost:3847/api/previews'); if (probe.status === 200) break; } catch {}
    }
  }

  // ---------- Step 5: hit /api/previews ----------
  console.log('\n--- GET /api/previews ---');
  const list = await fetchJson('http://localhost:3847/api/previews');
  console.log('  status:', list.status);
  console.log('  body:', JSON.stringify(list.body));
  if (!list.body.previews || !list.body.previews[STEP_ID]) {
    console.error('  FAIL: ' + STEP_ID + ' not in returned previews list');
    if (serverProc) serverProc.kill();
    process.exit(1);
  }
  console.log('  OK: ' + STEP_ID + ' is listed');

  // ---------- Step 6: hit /api/preview/:id ----------
  console.log('\n--- GET /api/preview/' + STEP_ID + ' ---');
  const img = await fetchBinary('http://localhost:3847/api/preview/' + STEP_ID);
  console.log('  status:', img.status);
  console.log('  Content-Type:', img.headers['content-type']);
  console.log('  Content-Length:', img.headers['content-length']);
  console.log('  body bytes:', img.body.length);
  if (img.status !== 200) {
    console.error('  FAIL: status not 200');
    if (serverProc) serverProc.kill();
    process.exit(1);
  }
  if (img.headers['content-type'] !== 'image/jpeg') {
    console.error('  FAIL: wrong content-type');
    if (serverProc) serverProc.kill();
    process.exit(1);
  }
  if (img.body[0] !== 0xFF || img.body[1] !== 0xD8) {
    console.error('  FAIL: returned body is not a JPEG');
    if (serverProc) serverProc.kill();
    process.exit(1);
  }
  if (img.body.length !== stat.size) {
    console.error('  FAIL: served bytes (' + img.body.length + ') != file bytes (' + stat.size + ')');
    if (serverProc) serverProc.kill();
    process.exit(1);
  }
  console.log('  OK: served bytes match file, valid JPEG, correct content-type');

  // ---------- Step 7: cleanup ----------
  console.log('\n--- Cleanup ---');
  await ctx.pjsr(`
    var w = ImageWindow.windowById('PREVIEW_TEST');
    if (!w.isNull) w.forceClose();
    var ws = ImageWindow.windows;
    for (var i = 0; i < ws.length; i++) if (ws[i].mainView.id.indexOf('crop_mask') >= 0) ws[i].forceClose();
    'done';
  `);
  fs.unlinkSync(target);
  console.log('  closed test image, removed test JPEG');
  if (serverProc) { serverProc.kill(); console.log('  server killed'); }

  console.log('\n=== TEST PASSED ===');
  process.exit(0);
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
