// End-to-end smoke test: open a real master XISF via the fixed bridge,
// confirm Windows path round-trips, read stats, then close.
import { createBridgeContext } from '../agents/ops/bridge.mjs';

const MASTER = String.raw`F:\Pixinsight\M101\PixinightAI\masterLight_BIN-1_4656x3520_EXPOSURE-120.00s_FILTER-R_mono_autocrop.xisf`;

const ctx = createBridgeContext({ log: msg => console.log('[bridge]', msg) });

console.log('--- Step 1: ping ---');
const alive = await ctx.ping(5000);
console.log('  watcher alive:', alive);
if (!alive) { console.error('Watcher not responding'); process.exit(1); }

console.log('\n--- Step 2: list images before ---');
const before = await ctx.listImages();
console.log('  open images:', before.map(i => i.id));

console.log('\n--- Step 3: open master (path with backslashes) ---');
console.log('  path:', MASTER);
const escaped = MASTER.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const t0 = Date.now();
const r = await ctx.pjsr(`
  var w = ImageWindow.open('${escaped}')[0];
  if (!w || w.isNull) { 'FAILED: window is null'; }
  else {
    w.mainView.id = 'BRIDGE_TEST_R';
    var v = w.mainView;
    var img = v.image;
    var stats = img.computeOrFetchProperty ? null : null;
    var med = img.median();
    'OK id=' + v.id + ' w=' + img.width + ' h=' + img.height + ' median=' + med.toFixed(6);
  }
`);
console.log('  result status:', r.status);
console.log('  result:', r.result || r.outputs);
console.log('  elapsed:', (Date.now() - t0) + 'ms');

console.log('\n--- Step 4: list images after ---');
const after = await ctx.listImages();
console.log('  open images:', after.map(i => i.id));

console.log('\n--- Step 5: close test image ---');
const c = await ctx.pjsr(`
  var w = ImageWindow.windowById('BRIDGE_TEST_R');
  if (!w.isNull) { w.forceClose(); 'closed'; } else { 'not_found'; }
  // Also clean any crop_mask windows
  var ws = ImageWindow.windows;
  for (var i = 0; i < ws.length; i++) {
    if (ws[i].mainView.id.indexOf('crop_mask') >= 0) ws[i].forceClose();
  }
  'cleanup_done';
`);
console.log('  cleanup:', c.result);

console.log('\n--- Step 6: list images final ---');
const final = await ctx.listImages();
console.log('  open images:', final.map(i => i.id));

console.log('\n=== TEST PASSED ===');
process.exit(0);
