#!/usr/bin/env node
// ============================================================================
// GIGA Pipeline Runner â€” Single mega-agent via Claude Max (claude -p subprocess)
// Uses the giga-orchestrator prompt with ALL tools available.
// ============================================================================
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env
const envPath = path.resolve(__dirname, '../../.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  }
}

import { execSync } from 'child_process';

import { createBridgeContext } from '../ops/bridge.mjs';
import { getStats, measureUniformity } from '../ops/stats.mjs';
import { ArtifactStore } from '../artifact-store.mjs';
import { generateBrief } from '../classifier.mjs';
import { MaxAgent } from './engine-max.mjs';
import { buildToolSet } from './tools.mjs';
import { generateDiagnosticViews, buildImageMessage } from './vision.mjs';
import { buildGigaOrchestratorPrompt } from './prompts/giga-orchestrator.mjs';
import { runDeterministicPrep } from './deterministic-prep.mjs';
import { generateProcessingLog } from '../processing-log.mjs';

const home = os.homedir();

// ============================================================================
// P2a: PixInsight swap file management
// ============================================================================
function cleanPISwapFiles(staleMinutes = 5) {
  // Smart cleanup: only delete swap files not modified in the last N minutes.
  // Active files are continuously written by PI â€” safe to keep.
  const SWAP_DIR = '/var/folders/zs/l60syh197h32ptdrp2yfvzs00000gn/C';
  const now = Date.now();
  const threshold = now - staleMinutes * 60 * 1000;
  let totalBytes = 0, deletedBytes = 0, deletedCount = 0, keptCount = 0;

  try {
    const files = fs.readdirSync(SWAP_DIR).filter(f => f.startsWith('~PI~') && f.endsWith('.swp'));
    for (const file of files) {
      const fullPath = path.join(SWAP_DIR, file);
      try {
        const stat = fs.statSync(fullPath);
        totalBytes += stat.size;
        if (stat.mtimeMs < threshold) {
          fs.unlinkSync(fullPath);
          deletedBytes += stat.size;
          deletedCount++;
        } else {
          keptCount++;
        }
      } catch {}
    }
    const freedGB = (deletedBytes / (1024 ** 3)).toFixed(2);
    const keptGB = ((totalBytes - deletedBytes) / (1024 ** 3)).toFixed(2);
    if (deletedCount > 0) {
      console.log(`  PI swap: cleaned ${deletedCount} stale files (${freedGB} GB freed), kept ${keptCount} active (${keptGB} GB)`);
    } else if (keptCount > 0) {
      console.log(`  PI swap: ${keptCount} active files (${keptGB} GB), 0 stale`);
    } else {
      console.log('  PI swap: no swap files found');
    }
    return { cleaned: deletedCount > 0, deletedBytes, totalBytes, fileCount: files.length };
  } catch (err) {
    return { cleaned: false, deletedBytes: 0, totalBytes: 0, fileCount: 0 };
  }
}

// ============================================================================
// P2b: Automatic disk space monitoring
// ============================================================================
function checkDiskSpace() {
  console.log('\n--- Pre-flight: Disk Space Check ---');

  // Cross-platform: fs.statfsSync works on Windows, macOS, Linux (Node 18.15+).
  function getFreeGB(probePath) {
    try {
      const stat = fs.statfsSync(probePath);
      const bytes = Number(stat.bavail) * Number(stat.bsize);
      return Math.round(bytes / (1024 ** 3));
    } catch {
      return null;
    }
  }

  // On Windows probe the user's home drive (where the bridge dir lives).
  // On Unix probe '/' for data and '/var' for PI swap.
  const isWin = process.platform === 'win32';
  const dataProbe = isWin ? (os.homedir().slice(0, 3) || 'C:\\') : '/';
  const swapProbe = isWin ? (process.env.TEMP?.slice(0, 3) || dataProbe) : '/var';
  const dataFreeGB = getFreeGB(dataProbe);
  const swapFreeGB = getFreeGB(swapProbe);

  if (dataFreeGB !== null) console.log(`  ${dataProbe} (data): ${dataFreeGB} GB free`);
  if (swapFreeGB !== null && swapProbe !== dataProbe) console.log(`  ${swapProbe} (swap): ${swapFreeGB} GB free`);

  const minFree = Math.min(dataFreeGB ?? Infinity, swapFreeGB ?? Infinity);

  if (minFree < 8) {
    console.log('  WARNING: Low disk space (<8 GB). Clean PI swap files MANUALLY before running.');
    if (minFree < 5) {
      console.error('  FATAL: Less than 5 GB free — aborting to prevent data loss');
      process.exit(1);
    }
  }

  return { dataFreeGB, swapFreeGB };
}

// ============================================================================
// Parse args
// ============================================================================
const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--config' && args[i + 1]) opts.configPath = args[++i];
  else if (args[i] === '--intent') opts.intent = args[++i];
  else if (args[i] === '--dry-run') opts.dryRun = true;
  else if (args[i] === '--resume') {
    // Optional value: --resume <runId>. If next arg starts with '--' or is missing, take the latest.
    const next = args[i + 1];
    if (next && !next.startsWith('--')) { opts.resumeRunId = next; i++; }
    else { opts.resumeRunId = '@latest'; }
  }
  else if (args[i] === '--two-stage') opts.twoStage = true;
  else if (args[i] === '--creative-model' && args[i + 1]) opts.creativeModel = args[++i];
  else if (args[i] === '--final-model' && args[i + 1]) opts.finalModel = args[++i];
}

if (!opts.configPath) {
  console.error('Usage: node agents/llm/giga-run.mjs --config /path/to/config.json [--intent "..."] [--resume [<runId>]]');
  process.exit(1);
}

// ============================================================================
// Load global settings (~/.pixinsight-mcp/settings.json) — execution mode &
// optional API key. Translates the mode picked in the dashboard into concrete
// per-stage models + whether to keep ANTHROPIC_API_KEY in the subprocess env.
// CLI flags still win over settings file.
// ============================================================================
function loadGlobalSettings() {
  const settingsFile = path.join(home, '.pixinsight-mcp', 'settings.json');
  const defaults = { executionMode: 'hybrid', apiKey: '', creativeModel: 'opus', finalModel: 'sonnet' };
  try { return { ...defaults, ...JSON.parse(fs.readFileSync(settingsFile, 'utf-8')) }; }
  catch { return defaults; }
}
const globalSettings = loadGlobalSettings();
// CLI > settings file
if (!opts.twoStage) opts.twoStage = (globalSettings.executionMode === 'hybrid');
if (!opts.creativeModel) opts.creativeModel = globalSettings.creativeModel;
if (!opts.finalModel) opts.finalModel = globalSettings.finalModel;
// Resolve a single-stage model from the mode (used when twoStage is false)
let resolvedSingleModel = null;
if (globalSettings.executionMode === 'all-opus' || globalSettings.executionMode === 'opus-api') resolvedSingleModel = 'opus';
else if (globalSettings.executionMode === 'all-sonnet') resolvedSingleModel = 'sonnet';
// API key passthrough: if mode is opus-api AND a key is present, inject it into the env
// before MaxAgent reads process.env. Engine-max checks USE_API_KEY to decide whether
// to keep ANTHROPIC_API_KEY in the spawned subprocess.
if (globalSettings.executionMode === 'opus-api' && globalSettings.apiKey) {
  process.env.ANTHROPIC_API_KEY = globalSettings.apiKey;
  process.env.PIX_USE_API_KEY = '1';
}
console.log(`[settings] mode=${globalSettings.executionMode}` +
  (globalSettings.executionMode === 'opus-api' ? (globalSettings.apiKey ? ' [API key set]' : ' [WARN: no API key]') : '') +
  ` | twoStage=${opts.twoStage} | creative=${opts.creativeModel} | final=${opts.finalModel}` +
  (resolvedSingleModel ? ` | single=${resolvedSingleModel}` : ''));

// ============================================================================
// Resume helpers
// ============================================================================
function findResumeContext(resumeRunId) {
  const runsBase = path.join(home, '.pixinsight-mcp', 'runs');
  if (!fs.existsSync(runsBase)) return { error: 'No runs/ directory exists yet — nothing to resume.' };
  let runDir;
  if (resumeRunId === '@latest') {
    const dirs = fs.readdirSync(runsBase, { withFileTypes: true })
      .filter(e => {
        if (!e.isDirectory()) return false;
        const orchDir = path.join(runsBase, e.name, 'giga_orchestrator');
        if (!fs.existsSync(orchDir)) return false;
        const variants = fs.readdirSync(orchDir, { withFileTypes: true }).filter(v => v.isDirectory() && v.name.startsWith('variant_'));
        return variants.length > 0;
      })
      .map(e => ({ name: e.name, mtime: fs.statSync(path.join(runsBase, e.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (dirs.length === 0) return { error: 'No previous runs found in ' + runsBase };
    runDir = path.join(runsBase, dirs[0].name);
  } else {
    runDir = path.join(runsBase, resumeRunId);
    if (!fs.existsSync(runDir)) return { error: 'Run not found: ' + runDir };
  }
  // Find latest variant under giga_orchestrator/
  const orchDir = path.join(runDir, 'giga_orchestrator');
  if (!fs.existsSync(orchDir)) return { error: 'No giga_orchestrator/ in ' + runDir };
  const variants = fs.readdirSync(orchDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith('variant_'))
    .map(e => e.name)
    .sort(); // variant_01, variant_02, ... lexicographic == chronological
  if (variants.length === 0) return { error: 'No variants saved in ' + orchDir };
  const lastVariant = variants[variants.length - 1];
  const xisfPath = path.join(orchDir, lastVariant, 'image.xisf');
  const metaPath = path.join(orchDir, lastVariant, 'metadata.json');
  if (!fs.existsSync(xisfPath)) return { error: 'Variant XISF missing: ' + xisfPath };
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')); } catch {}
  // Read trace.jsonl tail (last 25 entries) to give the agent context of what was tried
  const tracePath = path.join(runDir, 'trace.jsonl');
  let traceTail = [];
  let totalCalls = 0;
  try {
    const lines = fs.readFileSync(tracePath, 'utf-8').trim().split('\n');
    totalCalls = lines.length;
    traceTail = lines.slice(-25).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {}
  // Read state.json (system-tracked branch progress) — written by save_variant handler
  let runState = null;
  try {
    const statePath = path.join(runDir, 'state.json');
    if (fs.existsSync(statePath)) runState = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
  } catch {}
  return {
    runDir, runId: path.basename(runDir),
    lastVariantId: lastVariant, xisfPath,
    notes: meta.params?.notes || meta.notes || '',
    totalToolCalls: totalCalls,
    variantCount: variants.length,
    traceTail,
    runState,
  };
}

function buildResumeBriefing(rc) {
  const lines = [];
  lines.push(`## RESUMING from previous run`);
  lines.push(``);
  lines.push(`You are continuing an interrupted GIGA run that ran out of Claude Max budget.`);
  lines.push(`The image you see loaded as the main view is the LAST VARIANT saved by the previous attempt.`);
  lines.push(`Use it as your working baseline.`);
  lines.push(``);
  lines.push(`**Previous run**: ${rc.runId}`);
  lines.push(`**Last variant**: ${rc.lastVariantId} (out of ${rc.variantCount})`);
  lines.push(`**Tool calls already done**: ${rc.totalToolCalls}`);
  if (rc.notes) lines.push(`**Last variant notes**: ${rc.notes}`);
  lines.push(``);
  // System-tracked branch state (from state.json — written by save_variant handler)
  if (rc.runState) {
    const s = rc.runState;
    lines.push(`### Branch state (system-tracked, authoritative)`);
    lines.push(`Phase reached: **${s.phase || 'unknown'}**${s.currentBranch ? ` (current branch: ${s.currentBranch})` : ''}`);
    lines.push(`Total saved variants: ${s.totalVariants || 0}`);
    if (s.branches) {
      for (const [b, info] of Object.entries(s.branches)) {
        const tags = Object.keys(info.tags || {}).sort().join(', ') || 'none';
        const status = info.complete ? '✅ COMPLETE' : '⏳ partial';
        lines.push(`- **Branch ${b}**: ${status} — ${info.variants.length} variants, tags=[${tags}]`);
      }
    }
    if (s.composition && s.composition.variants && s.composition.variants.length > 0) {
      lines.push(`- **Composition**: ${s.composition.variants.length} candidate(s) saved`);
    }
    lines.push(``);
    lines.push(`**Skip rule**: do NOT regenerate variants for branches marked COMPLETE above. ` +
               `Pick up at the first incomplete branch (or composition if all 4 are done).`);
    lines.push(``);
  }
  if (rc.traceTail.length > 0) {
    lines.push(`### Recent actions (last ${rc.traceTail.length} of trace)`);
    for (const e of rc.traceTail) {
      const args = e.args ? JSON.stringify(e.args).slice(0, 100) : '';
      lines.push(`- seq=${e.seq} ${e.tool} ${args}${e.error ? ' [ERROR]' : ''}`);
    }
    lines.push(``);
  }
  lines.push(`### How to proceed`);
  lines.push(`- Inspect the current view briefly with get_image_stats.`);
  lines.push(`- Decide which Branch was incomplete from the trace above:`);
  lines.push(`  Branch A (Luminance Detail), B (IFN/faint), C (Color/Ha), D (Stars), or Composition.`);
  lines.push(`- Resume from there. Do NOT redo branches that already produced acceptable variants.`);
  lines.push(`- If unsure of state, treat the current image as a balanced baseline and run only the Composition + finish flow with light refinements.`);
  lines.push(`- Always end with the finish tool to gate-check and select a final variant.`);
  return lines.join('\n');
}

// ============================================================================
// Main
// ============================================================================
async function main() {
  const configPath = path.resolve(opts.configPath);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

  console.log('='.repeat(60));
  console.log('  GIGA Pipeline â€” Single Mega-Agent via Claude Max');
  console.log('  Target:', config.files?.targetName || config.name);
  console.log('  Config:', configPath);
  console.log('='.repeat(60));

  // Pre-flight: disk space check only â€” swap cleanup DISABLED (crashes PI)
  checkDiskSpace();
  // cleanPISwapFiles(); // DISABLED â€” too risky while PI is running

  // Bridge
  const ctx = createBridgeContext({ log: console.log });
  try {
    const imgs = await ctx.listImages(15000); // 15s timeout on startup/resume ping
    console.log(`\nPixInsight connected (${imgs.length} images open)`);
  } catch (err) {
    console.error(`Cannot reach PixInsight: ${err.message}`);
    process.exit(1);
  }

  // Classification
  console.log('\n--- Classification ---');
  const brief = generateBrief(config, { intent: opts.intent });
  console.log(`  Target: ${brief.target.name} (${brief.target.classification})`);
  console.log(`  Workflow: ${brief.dataDescription.workflow}`);
  console.log(`  Style: ${brief.aestheticIntent.style}`);

  if (opts.dryRun) {
    console.log('\n--- DRY RUN ---');
    console.log(JSON.stringify(brief, null, 2));
    return;
  }

  // Artifact store
  const store = new ArtifactStore();

  // Add run label for internal version naming (last 8 chars of run ID)
  brief.runLabel = store.runId.split('_').pop().slice(0, 8);

  store.saveBrief(brief);
  console.log(`  Run ID: ${store.runId}`);
  console.log(`  Run label: ${brief.runLabel}`);
  console.log(`  Artifacts: ${store.baseDir}`);

  // ================================================================
  // RESUME — load last variant from a previous run as the baseline,
  // skip Phase 1, and tell the agent it is continuing.
  // ================================================================
  let prepResult;
  let resumeBriefing = null;
  if (opts.resumeRunId) {
    console.log(`\n--- RESUME mode (runId=${opts.resumeRunId}) ---`);
    const rc = findResumeContext(opts.resumeRunId);
    if (rc.error) {
      console.error(`  Cannot resume: ${rc.error}`);
      process.exit(2);
    }
    console.log(`  Resuming from: ${rc.runId}`);
    console.log(`  Last variant: ${rc.lastVariantId} (${rc.variantCount} total)`);
    console.log(`  Trace tool calls: ${rc.totalToolCalls}`);
    if (rc.notes) console.log(`  Notes: ${rc.notes}`);
    // Sanitize targetName the same way deterministic-prep does (must match for the agent)
    const F = config.files;
    const rawTargetName = F.targetName || 'Target';
    const targetName = rawTargetName.trim().replace(/[^A-Za-z0-9_]/g, '_').replace(/^[0-9]/, m => '_' + m) || 'Target';
    // Open the variant in PI, force-close any pre-existing window with the target id
    console.log(`  Opening ${rc.xisfPath} as ${targetName}...`);
    const openR = await ctx.pjsr(`
      var ex = ImageWindow.windowById('${targetName}');
      if (!ex.isNull) ex.forceClose();
      var ws = ImageWindow.open('${rc.xisfPath.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}');
      if (ws.length === 0) { 'OPEN_FAILED'; }
      else {
        var w = ws[0];
        for (var i = 1; i < ws.length; i++) { try { ws[i].forceClose(); } catch(e) {} }
        w.mainView.id = '${targetName}';
        w.show();
        var img = w.mainView.image;
        'OK ' + w.mainView.id + ' ' + img.width + 'x' + img.height + ' median=' + img.median().toFixed(4);
      }
    `);
    if (openR.status === 'error' || String(openR.result).startsWith('OPEN_FAILED')) {
      console.error(`  Failed to load resume variant: ${JSON.stringify(openR)}`);
      process.exit(2);
    }
    console.log(`  ${openR.result}`);
    // Build a minimal prepResult shape so the rest of the flow keeps working
    const previewSrc = path.join(rc.runDir, 'giga_orchestrator', rc.lastVariantId, 'preview.jpg');
    prepResult = {
      views: { rgb: targetName },
      stats: { rgb: { median: 0, max: 1 } },
      previewPaths: { rgb: fs.existsSync(previewSrc) ? previewSrc : null },
    };
    resumeBriefing = buildResumeBriefing(rc);
  } else {
    // ================================================================
    // PHASE 1: DETERMINISTIC PREP (no LLM, pure code)
    // ================================================================
    console.log('\n--- Phase 1: Deterministic Prep (no LLM) ---');
    prepResult = await runDeterministicPrep(ctx, config, {
      outputDir: path.join(store.baseDir, 'prep'),
      runDir: store.baseDir,
      log: console.log,
      brief: brief,
    });
  }

  // Generate diagnostic views for the agent to start with
  const diagDir = path.join(store.baseDir, 'diagnostics', 'prep');
  const diagPaths = await generateDiagnosticViews(ctx, prepResult.views.rgb, diagDir);
  let lDiagPaths = [];
  if (prepResult.views.l) {
    const lDiagDir = path.join(store.baseDir, 'diagnostics', 'prep_l');
    lDiagPaths = await generateDiagnosticViews(ctx, prepResult.views.l, lDiagDir);
  }

  // ================================================================
  // PHASE 2+: Creative agent (LLM via Claude Max)
  // ================================================================
  console.log('\n--- Phase 2+: Creative Agent via Claude Max ---');

  // Build system prompt
  const systemPrompt = buildGigaOrchestratorPrompt(brief, config);

  // Creative agent gets all tools EXCEPT readiness (prep already done)
  const creativeCategories = [
    'measurement', 'preview', 'image_mgmt', 'gradient',
    'denoise', 'sharpen', 'stretch',
    'masks', 'detail', 'curves', 'lrgb', 'ha_injection', 'stars',
    'artifacts', 'memory', 'control', 'scoring', 'quality_gate'
  ];
  const { definitions, handlers } = buildToolSet('giga_orchestrator', creativeCategories);
  console.log(`  Tools available: ${definitions.length}`);

  // Build initial message with prep results + diagnostic views
  const viewsList = Object.entries(prepResult.views)
    .map(([k, v]) => `- **${k}**: \`${v}\` (median=${prepResult.stats[k]?.median?.toFixed(4) || 'N/A'})`)
    .join('\n');

  const initialText = (resumeBriefing ? resumeBriefing + '\n\n---\n\n' : '') +
`## PHASE 1 COMPLETE â€” Deterministic prep has been done for you.

### Working assets ready in PixInsight:
${viewsList}

### Current RGB stats:
- Median: ${prepResult.stats.rgb?.median?.toFixed(6) || 'N/A'}
- Max: ${(prepResult.stats.rgb?.max || 0).toFixed(4)}
- Background uniformity: ${(await measureUniformity(ctx, prepResult.views.rgb)).score.toFixed(6)}

${prepResult.views.l ? `### Current L stats:
- Median: ${prepResult.stats.l?.median?.toFixed(6) || 'N/A'}
- Max: ${(prepResult.stats.l?.max || 0).toFixed(4)}
- L is STARLESS, stretched from processing profile targets
` : ''}

${prepResult.views.ha ? `### Ha available: \`${prepResult.views.ha}\` (stretched, starless)` : ''}
${prepResult.views.stars ? `### Stars available: \`${prepResult.views.stars}\` (stretched)` : ''}

### Diagnostic views attached (RGB overview, center crop, corner crop, background-stretched)

### Winning Parameters from Previous Runs
${extractWinningParams(brief.target.classification)}

${brief.target.classification.includes('emission') ? `
### TARGET-CLASS TOOL POLICY â€” READ THIS FIRST
**This is an emission nebula. The Branch A detail tool is \`shell_detail_enhance\`.**
\`multi_scale_enhance\` is BLOCKED for this target class â€” it will refuse with an error.
Reason: LHE amplifies brightness in bright shells, forcing clamping that destroys texture.
\`shell_detail_enhance\` enhances texture without increasing peak brightness.
Use \`create_adaptive_zone_masks\` for zone-based processing.
Use \`check_highlight_texture\` with reference checkpoints to verify texture preservation.
` : ''}
## SKIP Phase 0 and Phase 1 â€” they are done.
## Begin at Phase 2: Branch Generation.
## Call recall_memory first, then start generating bracketed candidate sets.`;

  // Wrapper: spawn one MaxAgent stage with optional model + extra prompt instructions
  async function runAgentStage(stageLabel, prompt, modelOverride, maxTurns) {
    console.log(`\n--- Launching ${stageLabel} (${modelOverride || 'default'}) ---`);
    const agent = new MaxAgent('giga_orchestrator', {
      systemPrompt,
      agentName: 'giga_orchestrator',
      tools: { definitions, handlers },
      budget: { maxTurns: maxTurns || 250 },
      store, brief, ctx,
      model: modelOverride,
    });
    const t0 = Date.now();
    const r = await agent.run(prompt);
    console.log(`--- ${stageLabel} completed in ${Math.round((Date.now() - t0) / 1000)}s, ${r.turnCount} turns ---`);
    return r;
  }

  // Determine effective two-stage settings
  const twoStage = !!(opts.twoStage || config.twoStage);
  const creativeModel = opts.creativeModel || config.creativeModel || 'opus';
  const finalModel = opts.finalModel || config.finalModel || 'sonnet';

  let result;
  const startTime = Date.now();

  if (twoStage && !opts.resumeRunId) {
    console.log(`\n=== TWO-STAGE HYBRID MODE ===`);
    console.log(`  Creative pass: ${creativeModel} (Phase 0-3: branches + critic + save_memory)`);
    console.log(`  Final pass:    ${finalModel} (Phase 5-9: composition + tech + finalize)`);

    // Stage 1: creative — heavy lift, decide winners
    const stage1Prompt = `# STAGE 1 OF 2 — CREATIVE PASS\n\n` +
      `You are running the CREATIVE half of a two-stage pipeline. Your scope is restricted:\n` +
      `- Execute Phase 0 (recall_memory) → Phase 2 (Branch Generation, all 4 branches × 4 candidates)\n` +
      `  → Phase 3 (Branch Critic Pass with mandatory save_memory for each winner)\n` +
      `- Optionally Phase 4 if absolutely needed (one narrow refinement)\n` +
      `- DO NOT do Phase 5 (Composition), Phase 7 (Art Director), Phase 8/9 (validation/finalization)\n` +
      `- DO NOT call the finish tool — a downstream Sonnet pass will pick up from here using your saved variants and state\n` +
      `\n` +
      `When you have completed all 4 branches AND saved at least one save_memory per branch winner, ` +
      `simply output a final summary line like "STAGE_1_DONE: branches A/B/C/D complete, see state.json" and stop.\n\n---\n\n` +
      initialText;
    const r1 = await runAgentStage('STAGE 1 (Creative)', stage1Prompt, creativeModel, 150);

    if (r1.crashError) { result = r1; }
    else {
      // Read state.json to see how far Stage 1 got
      const statePath = path.join(store.baseDir, 'state.json');
      let s1State = null;
      try { if (fs.existsSync(statePath)) s1State = JSON.parse(fs.readFileSync(statePath, 'utf-8')); } catch {}
      const branchesDone = s1State ? Object.values(s1State.branches || {}).filter(b => b.complete).length : 0;
      console.log(`\n=== STAGE 1 RESULT ===`);
      console.log(`  Branches complete: ${branchesDone}/4`);
      console.log(`  Total variants: ${s1State?.totalVariants || 0}`);
      if (r1.limitHit) console.log(`  Stage 1 hit rate-limit (${r1.limitHit.message}) — Stage 2 may still run on a different quota.`);

      if (branchesDone === 0 && r1.limitHit) {
        // Stage 1 too aborted to be useful — bubble up limit hit
        result = r1;
      } else {
        // Stage 2: final — load latest variant and continue from composition
        console.log(`\n=== STAGE 2: FINAL PASS (${finalModel}) ===`);
        // Reuse the existing resume machinery: open the latest variant, build a resume briefing
        const rc = findResumeContext('@latest');
        if (rc.error) {
          console.error(`  Cannot run Stage 2: ${rc.error}`);
          result = r1;
        } else {
          const F2 = config.files;
          const sanTarget = (F2.targetName || 'Target').trim().replace(/[^A-Za-z0-9_]/g, '_').replace(/^[0-9]/, m => '_' + m) || 'Target';
          // Load last variant as baseline (if not already there)
          await ctx.pjsr(`
            var ex = ImageWindow.windowById('${sanTarget}');
            if (ex.isNull) {
              var ws = ImageWindow.open('${rc.xisfPath.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}');
              if (ws.length > 0) {
                ws[0].mainView.id = '${sanTarget}';
                for (var i = 1; i < ws.length; i++) try { ws[i].forceClose(); } catch(e) {}
                ws[0].show();
              }
            }
            'baseline_ready';
          `).catch(() => {});
          const stage2Prompt =
            buildResumeBriefing(rc) + '\n\n---\n\n' +
            `# STAGE 2 OF 2 — FINAL PASS (${finalModel})\n\n` +
            `Stage 1 already produced the creative branches and selected winners (see save_memory entries and state.json).\n` +
            `Your job:\n` +
            `1. Inspect state.json branches and recall_memory the winners\n` +
            `2. Phase 5 (Composition Candidates: balanced, bold-IFN, bold-color, edge)\n` +
            `3. Phase 6 (Composition Critic) → Phase 7 (Art Director final pick)\n` +
            `4. Phase 7.5 (gradient correction if needed) → Phase 8 (quality gates)\n` +
            `5. Phase 8.5 (final polish) → Phase 9 (final save_memory + finish tool)\n` +
            `\n` +
            `**Do NOT regenerate branch variants.** Use the existing ones (variant_NN) as composition inputs. ` +
            `Skip directly to composition — Stage 1 already explored the bracket space.\n\n---\n\n` +
            initialText;
          result = await runAgentStage('STAGE 2 (Final)', stage2Prompt, finalModel, 100);
        }
      }
    }
  } else {
    // Single-stage path (default behavior, also for explicit --resume).
    // Pick the model in priority: --creative-model CLI > settings-derived single model > null (default)
    const singleStageModel = opts.creativeModel || resolvedSingleModel || null;
    result = await runAgentStage('GIGA Agent', initialText, singleStageModel, 250);
  }

  const elapsed = Date.now() - startTime;
  console.log(`\n--- GIGA Agent completed in ${Math.round(elapsed / 1000)}s ---`);

  // Do NOT clean swap files here â€” PI still has images open and needs its swap files.
  // Cleaning while PI is running causes crashes. Only clean on startup (before PI connects).

  if (result.crashError) {
    console.error(`CRASH: ${result.crashError.message}`);
    process.exit(77);
  }

  // ================================================================
  // OUTPUT DIRECTORY
  // Default to the directory of the first master file (R, then L, then any
  // non-empty channel) so artifacts live next to the raw data the user gave us.
  // Fall back to Desktop only if no master path is resolvable.
  // ================================================================
  const targetName = config.files?.targetName || 'Target';
  function resolveOutputDir(F) {
    if (F?.outputDir && String(F.outputDir).trim()) return F.outputDir;
    for (const k of ['R', 'L', 'G', 'B', 'Ha']) {
      const p = F?.[k];
      if (p && String(p).trim()) return path.dirname(p);
    }
    return path.join(home, 'Desktop');
  }
  const outputDir = resolveOutputDir(config.files);
  fs.mkdirSync(outputDir, { recursive: true });
  console.log(`  Output dir: ${outputDir}`);

  // ================================================================
  // RATE-LIMIT INTERCEPT — surface a clear message and save the last variant
  // as a partial result so the user doesn't lose the work that was done.
  // ================================================================
  if (result.limitHit) {
    const partialXisf = path.join(outputDir, `${targetName}_partial.xisf`);
    const partialPng = path.join(outputDir, `${targetName}_partial.png`);
    const resumeMd = path.join(outputDir, `${targetName}_RESUME.md`);

    console.error(`\n${'='.repeat(60)}`);
    console.error(`  ⚠️  LIMITE CLAUDE MAX RAGGIUNTO`);
    console.error(`${'='.repeat(60)}`);
    console.error(`  Messaggio: ${result.limitHit.message}`);
    if (result.limitHit.resetTime) {
      console.error(`  Reset previsto: ${result.limitHit.resetTime}`);
    }
    console.error(`  Turn completati: ${result.turnCount}`);
    console.error(`  Elapsed: ${Math.round(result.elapsedMs / 1000)}s`);
    console.error(`${'='.repeat(60)}\n`);

    // Try to find the last save_variant to use as partial result
    let lastVariant = null;
    try {
      const variants = store.listVariants('giga_orchestrator') || [];
      if (variants.length > 0) lastVariant = variants[variants.length - 1];
    } catch {}

    if (lastVariant && fs.existsSync(lastVariant.xisfPath)) {
      console.log(`  Salvo l'ultimo variant (${lastVariant.variantId}) come risultato parziale...`);
      try {
        const r = await ctx.pjsr(`
          var w = ImageWindow.open('${lastVariant.xisfPath.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}');
          if (w.length === 0) throw new Error('Failed to open variant XISF');
          var win = w[0]; win.show();
          var xp = '${partialXisf.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}';
          if (File.exists(xp)) File.remove(xp);
          win.saveAs(xp, false, false, false, false);
          var pp = '${partialPng.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}';
          if (File.exists(pp)) File.remove(pp);
          win.saveAs(pp, false, false, false, false);
          'Saved partial';
        `);
        console.log(`  ✓ ${partialXisf}`);
        console.log(`  ✓ ${partialPng}`);
      } catch (e) {
        console.error(`  Errore salvataggio parziale: ${e.message}`);
      }
    } else {
      console.log(`  Nessun variant salvato — niente da preservare come parziale.`);
    }

    // Write RESUME.md with instructions
    const resumeBody =
      `# ${targetName} — Run interrotto da limite Claude Max\n\n` +
      `**Data**: ${new Date().toISOString()}\n` +
      `**Run ID**: ${store.runId}\n` +
      `**Turn completati**: ${result.turnCount}\n` +
      `**Reset Claude previsto**: ${result.limitHit.resetTime || 'sconosciuto — controlla "claude" CLI'}\n` +
      `**Messaggio originale**: ${result.limitHit.message}\n\n` +
      `## Cosa è stato salvato\n\n` +
      (lastVariant
        ? `- ✅ \`${path.basename(partialXisf)}\` — ultimo variant valido (\`${lastVariant.variantId}\`)\n` +
          `- ✅ \`${path.basename(partialPng)}\` — preview PNG dell'ultimo variant\n` +
          (lastVariant.params?.notes ? `- 📝 Note: ${lastVariant.params.notes}\n` : '')
        : `- ❌ Nessun variant salvato — il pipeline si è fermato troppo presto.\n`) +
      `\n## Artefatti completi del run\n\n` +
      `Tutti i variant intermedi + trace + diagnostics sono in:\n\`${store.baseDir}\`\n\n` +
      `## Come riprendere\n\n` +
      `1. Aspetta che il limite Claude Max si resetti (${result.limitHit.resetTime || 'controlla \`claude\`'})\n` +
      `2. Apri http://localhost:3847\n` +
      `3. Clicca **Pulisci Bridge**\n` +
      `4. In PixInsight: \`Window > Close All\`\n` +
      `5. Clicca **Avvia Elaborazione**\n\n` +
      `Phase 1 (deterministic prep) sarà istantanea grazie alla cache. ` +
      `Phase 2 ripartirà da zero — il sistema NON ha resume incrementale dei branch.\n`;
    try {
      fs.writeFileSync(resumeMd, resumeBody);
      console.log(`  ✓ ${resumeMd}`);

      // Also generate the processing log so far
      const tracePath = path.join(store.baseDir, 'trace.jsonl');
      const logBody = generateProcessingLog(tracePath, targetName);
      fs.writeFileSync(path.join(outputDir, `${targetName}_log_partial.md`), logBody);
      console.log(`  ✓ ${targetName}_log_partial.md`);
    } catch (e) {
      console.error(`  Errore scrittura file di riepilogo: ${e.message}`);
    }

    process.exit(78); // distinct exit code: 78 = rate-limit
  }

  // ================================================================
  // EXPORT: Artifact-based (not view-name-based)
  // Source of truth: final-selection.json written by the finish tool
  // ================================================================
  const xisfPath = path.join(outputDir, `${targetName}_giga.xisf`);
  const pngPath = path.join(outputDir, `${targetName}_giga.png`);

  // PRIMARY PATH: read final-selection.json (written by finish tool)
  let finalSelection = store.readFinalSelection();
  let exportSource = finalSelection ? 'final-selection.json' : null;

  // RECOVERY: if no final-selection.json, reconstruct from trace
  if (!finalSelection) {
    console.log('  No final-selection.json â€” attempting trace recovery...');
    try {
      const tracePath = path.join(store.baseDir, 'trace.jsonl');
      if (fs.existsSync(tracePath)) {
        const traceLines = fs.readFileSync(tracePath, 'utf-8').trim().split('\n');
        // Find last successful finish call
        for (let i = traceLines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(traceLines[i]);
            if (entry.tool === 'finish' && !entry.error && entry.resultSummary?.includes('PASSED')) {
              // New contract: finish has variant_id
              if (entry.args?.variant_id) {
                const variantMeta = store.getVariantById('giga_orchestrator', entry.args.variant_id);
                if (variantMeta) {
                  finalSelection = store.writeFinalSelection({
                    variant_id: entry.args.variant_id,
                    variant_path: variantMeta.xisfPath,
                    agent: 'giga_orchestrator',
                    notes: variantMeta.params?.notes || '',
                    finish_seq: entry.seq,
                    recovered: true,
                  });
                  exportSource = 'trace-recovery (variant_id)';
                  break;
                }
              }
              // LEGACY: old finish only had view_id â€” use last save_variant before this finish
              if (entry.args?.view_id) {
                const variants = store.listVariants('giga_orchestrator');
                if (variants.length > 0) {
                  const lastVariant = variants[variants.length - 1];
                  finalSelection = store.writeFinalSelection({
                    variant_id: lastVariant.variantId,
                    variant_path: lastVariant.xisfPath,
                    agent: 'giga_orchestrator',
                    notes: lastVariant.params?.notes || '',
                    finish_seq: entry.seq,
                    recovered: true,
                    legacy_view_id: entry.args.view_id,
                  });
                  exportSource = 'trace-recovery (legacy view_id â†’ last variant)';
                  break;
                }
              }
            }
          } catch {} // skip malformed lines
        }
      }
    } catch (e) {
      console.log(`  Trace recovery error: ${e.message}`);
    }
  }

  // Export from the artifact
  try {
    if (finalSelection && fs.existsSync(finalSelection.variant_path)) {
      console.log(`  Export source: ${exportSource}`);
      console.log(`  Final artifact: ${finalSelection.variant_id} â†’ ${finalSelection.variant_path}`);

      // Open the saved XISF in PI, export as XISF + PNG
      const r = await ctx.pjsr(`
        var w = ImageWindow.open('${finalSelection.variant_path.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}');
        if (w.length === 0) throw new Error('Failed to open variant XISF');
        var win = w[0];
        win.show();

        var xp = '${xisfPath.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}';
        if (File.exists(xp)) File.remove(xp);
        win.saveAs(xp, false, false, false, false);

        var pp = '${pngPath.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}';
        if (File.exists(pp)) File.remove(pp);
        win.saveAs(pp, false, false, false, false);

        'Exported ' + win.mainView.id + ' median=' + win.mainView.image.median().toFixed(4) + ' max=' + win.mainView.image.maximum().toFixed(4);
      `);
      console.log(`  ${r.outputs?.consoleOutput || 'done'}`);
      console.log(`  Saved: ${xisfPath}`);
      console.log(`  Saved: ${pngPath}`);
    } else if (finalSelection) {
      console.error(`  Export error: variant XISF not found at ${finalSelection.variant_path}`);
    } else {
      console.error(`  Export error: no final selection found (no final-selection.json, trace recovery failed)`);
      console.error(`  Manual recovery: inspect variants in ${store.agentDir('giga_orchestrator')}`);
    }
  } catch (e) {
    console.error(`  Save error: ${e.message}`);
  }

  // ================================================================
  // GENERATE PROCESSING LOG (Detailed audit trail)
  // ================================================================
  try {
    console.log('\n--- Generating Processing Log ---');
    const tracePath = path.join(store.baseDir, 'trace.jsonl');
    const logBody = generateProcessingLog(tracePath, targetName);
    const logFilePath = path.join(outputDir, `${targetName}_processing_log.md`);
    fs.writeFileSync(logFilePath, logBody);
    console.log(`  ✓ ${logFilePath}`);
  } catch (e) {
    console.error(`  Log generation error: ${e.message}`);
  }

  // Run memory optimizer after each run
  try {
    const { optimizeMemory } = await import('../memory/hierarchical-memory.mjs');
    const optResult = optimizeMemory();
    if (optResult.promotions.length > 0) {
      console.log(`\n--- Memory Optimizer: ${optResult.promotions.length} promotion(s) ---`);
      optResult.promotions.forEach(p => console.log(`  ${p}`));
    }
    console.log(`  Memory: ${optResult.totalEntries} entries`);
  } catch (e) {
    console.log(`  Memory optimizer skipped: ${e.message}`);
  }

  // P3b: Update processing profile with learned parameters from this run
  try {
    updateProcessingProfile(brief.target.classification, store);
  } catch (e) {
    console.log(`  Profile learning skipped: ${e.message}`);
  }

  // Token usage summary
  // claude CLI reports: input_tokens (non-cached) + cache_read + cache_creation + output_tokens
  // Real input cost = input_tokens + cache_read + cache_creation
  const usage = result.usage || {};
  const inputTokens = usage.input_tokens || 0;
  const outputTokens = usage.output_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheCreation = usage.cache_creation_input_tokens || 0;
  const totalInput = inputTokens + cacheRead + cacheCreation;
  const totalTokens = totalInput + outputTokens;

  // Generate execution trace diagram
  let traceStats = '';
  try {
    const tracePath = path.join(store.baseDir, 'trace.jsonl');
    if (fs.existsSync(tracePath)) {
      const { analyzeTrace } = await import('./trace-analyzer.mjs');
      const { generateMermaidDiagram, generateTraceSummary } = await import('./trace-mermaid.mjs');

      const analysis = analyzeTrace(tracePath);
      const mermaid = generateMermaidDiagram(analysis);
      const summary = generateTraceSummary(analysis);

      fs.writeFileSync(path.join(store.baseDir, 'trace-analysis.json'), JSON.stringify(analysis, null, 2));
      fs.writeFileSync(path.join(store.baseDir, 'trace-diagram.mmd'), mermaid);
      fs.writeFileSync(path.join(store.baseDir, 'trace-summary.md'), summary);

      const deadEnds = Object.values(analysis.branches).filter(b => b.outcome === 'dead-end').length;
      const gateFails = analysis.qualityGates.filter(g => !g.pass).length;
      traceStats = `  Trace: ${analysis.totalCalls} tool calls, ${Object.keys(analysis.branches).length} branches (${deadEnds} dead-ends), ${analysis.qualityGates.length} quality checks (${gateFails} failures)`;
      console.log(`\n--- Execution Trace ---`);
      console.log(traceStats);
      console.log(`  Diagram: ${path.join(store.baseDir, 'trace-diagram.mmd')}`);
      console.log(`  Summary: ${path.join(store.baseDir, 'trace-summary.md')}`);
    }
  } catch (e) {
    console.log(`  Trace generation skipped: ${e.message}`);
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`  GIGA Processing complete!`);
  console.log(`  Final: ${pngPath}`);
  console.log(`  Run: ${store.baseDir}`);
  console.log(`  Duration: ${Math.round(elapsed / 1000)}s (${result.turnCount || 0} turns)`);
  console.log(`  Tokens: ${totalTokens.toLocaleString()} total`);
  console.log(`    Input: ${totalInput.toLocaleString()} (${inputTokens.toLocaleString()} fresh + ${cacheRead.toLocaleString()} cache-read + ${cacheCreation.toLocaleString()} cache-write)`);
  console.log(`    Output: ${outputTokens.toLocaleString()}`);
  if (traceStats) console.log(traceStats);
  console.log(`${'='.repeat(60)}`);
}

// ============================================================================
// P3b: Processing profile learning â€” update learned_overrides from winning params
// ============================================================================
function updateProcessingProfile(classification, store) {
  const profilePath = path.join(__dirname, '../../agents/processing-profiles.json');
  if (!fs.existsSync(profilePath)) {
    console.log('  Profile learning: no processing-profiles.json found');
    return;
  }

  const profiles = JSON.parse(fs.readFileSync(profilePath, 'utf-8'));
  const profile = profiles[classification];
  if (!profile) {
    console.log(`  Profile learning: no profile for "${classification}"`);
    return;
  }

  // Strategy 1: Extract from artifact store winner variant metadata
  const learned = {};
  const manifest = store.manifest;
  const winnerAgents = Object.keys(manifest.agents || {});

  for (const agentName of winnerAgents) {
    try {
      const winner = store.getWinner(agentName);
      if (!winner?.params) continue;
      const p = winner.params;

      if (p.ha_strength !== undefined) learned.ha_strength = p.ha_strength;
      if (p.oiii_strength !== undefined) learned.oiii_strength = p.oiii_strength;
      if (p.lhe_amounts) learned.lhe_amounts = p.lhe_amounts;
      if (p.star_power !== undefined) learned.star_power = p.star_power;
      if (p.composition_method) learned.composition_method = p.composition_method;
      if (p.screen_blend_strength !== undefined) learned.screen_blend_strength = p.screen_blend_strength;
      if (p.lrgb_lightness !== undefined) learned.lrgb_lightness = p.lrgb_lightness;
      if (p.lrgb_saturation !== undefined) learned.lrgb_saturation = p.lrgb_saturation;
      if (p.saturation_midpoint !== undefined) learned.saturation_midpoint = p.saturation_midpoint;
      if (p.hdrmt_layers !== undefined) learned.hdrmt_layers = p.hdrmt_layers;
      if (p.hdrmt_iterations !== undefined) learned.hdrmt_iterations = p.hdrmt_iterations;
    } catch { /* skip unreadable winner */ }
  }

  // Strategy 2: Parse agent memory for winning_param entries from this run
  if (Object.keys(learned).length === 0) {
    const memDir = path.join(home, '.pixinsight-mcp', 'agent-memory');
    const gigaMemFile = path.join(memDir, 'giga_orchestrator.json');
    if (fs.existsSync(gigaMemFile)) {
      const entries = JSON.parse(fs.readFileSync(gigaMemFile, 'utf-8'));
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const recentWinners = entries.filter(e =>
        e.tags?.includes('winning_param') &&
        (e.timestamp || e.date || '') >= oneHourAgo
      );

      for (const entry of recentWinners) {
        const content = entry.content || '';
        const title = (entry.title || '').toLowerCase();

        const haMatch = content.match(/ha[_ ]?(?:inject(?:ion)?|strength)[=: ]*(\d+\.?\d*)/i);
        if (haMatch) learned.ha_strength = parseFloat(haMatch[1]);

        const oiiiMatch = content.match(/oiii[_ ]?strength[=: ]*(\d+\.?\d*)/i);
        if (oiiiMatch) learned.oiii_strength = parseFloat(oiiiMatch[1]);

        const lheMatches = content.match(/(?:lhe|amount)[=: ]*(\d+\.?\d*)/gi);
        if (lheMatches) {
          learned.lhe_amounts = lheMatches.map(m => parseFloat(m.match(/(\d+\.?\d*)/)[1]));
        }

        const starMatch = content.match(/star[_ ]?(?:power|reduction|factor)[=: ]*(\d+\.?\d*)/i);
        if (starMatch) learned.star_power = parseFloat(starMatch[1]);

        if (title.includes('composition') || title.includes('comp')) {
          const methodMatch = content.match(/(rgb[_ ]?only|lrgb|pixelmath[_ ]?l|synth(?:etic)?[_ ]?l)/i);
          if (methodMatch) learned.composition_method = methodMatch[1].toLowerCase().replace(/\s+/g, '_');
        }

        const blendMatch = content.match(/(?:screen[_ ]?)?blend[_ ]?strength[=: ]*(\d+\.?\d*)/i);
        if (blendMatch) learned.screen_blend_strength = parseFloat(blendMatch[1]);

        const lightnessMatch = content.match(/lightness[=: ]*(\d+\.?\d*)/i);
        if (lightnessMatch) learned.lrgb_lightness = parseFloat(lightnessMatch[1]);

        const satMatch = content.match(/(?:lrgb[_ ])?saturation[=: ]*(\d+\.?\d*)/i);
        if (satMatch) learned.lrgb_saturation = parseFloat(satMatch[1]);
      }
    }
  }

  if (Object.keys(learned).length > 0) {
    profile.learned_overrides = { ...profile.learned_overrides, ...learned };
    profile.learned_overrides._lastUpdated = new Date().toISOString();
    profile.learned_overrides._runId = store.runId;
    fs.writeFileSync(profilePath, JSON.stringify(profiles, null, 2) + '\n');
    console.log(`  Profile learning: updated "${classification}" with ${Object.keys(learned).length} param(s): ${Object.keys(learned).join(', ')}`);
  } else {
    console.log('  Profile learning: no extractable params from this run');
  }
}

// ============================================================================
// Winning parameter extraction (same as orchestrator.mjs)
// ============================================================================
function extractWinningParams(classification) {
  const memDir = path.join(home, '.pixinsight-mcp', 'agent-memory');
  const results = [];

  // Check all agent memory files
  for (const agentFile of ['luminance_detail', 'composition', 'rgb_cleanliness', 'star_policy', 'ha_integration']) {
    const memFile = path.join(memDir, `${agentFile}.json`);
    if (!fs.existsSync(memFile)) continue;

    const entries = JSON.parse(fs.readFileSync(memFile, 'utf-8'));
    const winners = entries
      .filter(e => e.tags?.includes('winning_param') &&
                   (e.tags?.includes(classification) || e.title?.toLowerCase().includes(classification.replace('_', ' '))))
      .reverse();

    const seen = new Set();
    for (const w of winners) {
      const key = w.tags?.find(t => t !== classification && t !== 'winning_param') || w.title;
      if (!seen.has(key)) {
        seen.add(key);
        results.push(`- [${agentFile}] **${w.title}**: ${w.content.split('\n')[0]}`);
      }
    }
  }

  return results.length > 0
    ? results.join('\n')
    : 'No winning parameters found for this classification. This is the first run.';
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
