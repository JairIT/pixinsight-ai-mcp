# PixInsight MCP — Stato del Progetto

> Snapshot al **2026-04-28**, dopo la sessione di fix Windows + features.
> Per la documentazione tecnica completa per IA vedi `CLAUDE.md`.

---

## In una frase

Pipeline automatizzato di elaborazione astrofotografica deep sky che usa **Claude (Opus + Sonnet)** come direttore creativo per guidare PixInsight via IPC su file. Dashboard web italiana per controllo + monitoraggio.

---

## Architettura in 30 secondi

```
┌─────────────────┐                      ┌──────────────────────┐
│ Dashboard Web   │  ── HTTP :3847 ──▶   │ editor/server.mjs    │
│ (index.html)    │                      │ (config / API / log) │
└─────────────────┘                      └──────────┬───────────┘
                                                    │ spawn
                                                    ▼
                                         ┌──────────────────────┐
                                         │  giga-run.mjs        │
                                         │  - Phase 1 prep      │
                                         │  - Phase 2+ agent    │
                                         └──────────┬───────────┘
                                                    │ file IPC
                                                    ▼
                                         ┌──────────────────────┐
                                         │ ~/.pixinsight-mcp/   │
                                         │ bridge/{cmd,res}/    │
                                         └──────────┬───────────┘
                                                    │ polling 1s
                                                    ▼
                                         ┌──────────────────────┐
                                         │ PixInsight (PJSR)    │
                                         │ pixinsight-mcp-watch │
                                         └──────────────────────┘
```

---

## Modalità di esecuzione (selezionabili in Impostazioni)

| Modalità | Modello creativo | Modello finale | Costo run | Note |
|----------|------------------|----------------|-----------|------|
| **Ibrido Opus + Sonnet** ⭐ | Opus | Sonnet | ~$3-4 | **Default consigliato.** Quote separate. |
| Tutto Opus | Opus | Opus | ~$5-6 | Massima qualità. Brucia rapidamente Max sub. |
| Tutto Sonnet | Sonnet | Sonnet | ~$0.50 | Più economico. Giudizio leggermente meno acuto. |
| Opus via API key | Opus + `ANTHROPIC_API_KEY` | – | ~$5 | Bypass del limite Max. Pay-per-token. |

Le impostazioni sono persistite in `~/.pixinsight-mcp/settings.json`. La API key non è mai esposta in chiaro nelle risposte API.

---

## Fasi del pipeline

```
PHASE 1 — DETERMINISTIC PREP (no LLM, cached)
  open masters → align → combine RGB → GC → BXT correct → SPCC →
  background neutralization → BXT sharpen → NXT → SXT → Seti stretch
  Cache key: SHA-256(prep script + input fingerprints)
  → istantaneo se gli input non sono cambiati

PHASE 2-3 — CREATIVE BRANCHES (Opus)
  Branch A — Luminance Detail   (LHE + HDRMT)
  Branch B — IFN/Faint Structure (shadow-lifting curves)
  Branch C — Color Richness     (saturation curves + Ha injection)
  Branch D — Star Policy        (stretch + saturation + reduction)
  Per ogni branch: 4 candidati (weak/target/edge/overdone) + critic
  → save_memory MANDATORY per ogni winner (post-Phase 3)

PHASE 5-7 — COMPOSITION (Sonnet in modalità ibrida)
  4 candidati composition (balanced / bold-IFN / bold-color / edge)
  → composition critic → art director picks "near-edge but credible"

PHASE 7.5-9 — VALIDATION + FINALIZATION
  gradient correction → quality gates (zero-burn, star quality, ringing)
  → final polish → save_memory consolidation → finish tool
  → export XISF + PNG nella cartella dei master
```

---

## Stato persistente per run

`~/.pixinsight-mcp/runs/<runId>/`:

| File | Contenuto |
|------|-----------|
| `brief.json` | Classificazione target + intent + dataDescription |
| `manifest.json` | Metadata del run |
| `state.json` ⭐ | **Branch progress autoritativo** scritto dal sistema dopo ogni `save_variant`. Schema: `{branches: {A: {variants, tags, complete}, ...}, phase, currentBranch, totalVariants}` |
| `trace.jsonl` | Log completo di ogni tool call (tempi, args, errori) |
| `trace-analysis.json` + `trace-summary.md` + `trace-diagram.mmd` | Analisi post-run |
| `giga_orchestrator/variant_NN/` | XISF + preview JPG + metadata di ogni variant salvato |
| `diagnostics/prep/` + `diagnostics/prep_l/` | JPG diagnostici della Phase 1 |
| `final-selection.json` | Risultato del finish tool (su run completato) |

---

## Resume di un run interrotto

Se il pipeline si ferma per **rate-limit Claude** o **stop manuale**:

1. Sistema rileva `is_error:true` + "hit your limit" → log `LIMITE CLAUDE MAX RAGGIUNTO`
2. Salva ultimo variant come `<TargetName>_partial.xisf/png` nella cartella master
3. Scrive `<TargetName>_RESUME.md` con istruzioni
4. Exit code 78 (distinto da 0/1/77)

Per riprendere: click **Riprendi** sulla dashboard (o `--resume @latest` da CLI).

L'agente al resume vede:
- L'ultimo variant aperto come baseline `<targetName>` in PixInsight
- Briefing `state.json`: quali branches sono `✅ COMPLETE`, quali `⏳ partial`
- Trace tail (ultime 25 azioni con tool/args/errori)
- Skip rule: "do NOT regenerate completed branches"

In modalità ibrida, Stage 2 (Sonnet) può **completare un run anche se Stage 1 (Opus) ha esaurito il limite Max**, perché Sonnet ha quota separata.

---

## Dashboard (`http://localhost:3847`)

### Sezioni sidebar
- **Pannello** — config target + canali + intent + monitor live + log
- **Editor Pipeline** — JSON editor di `agents/processing-profiles.json` con backup
- **Memoria IA** — view gerarchica (5 livelli) di `hierarchical.json` + wipe
- **Galleria** — placeholder
- **Impostazioni** — 4 modalità di esecuzione + API key

### Bottoni header (da sinistra)
- **Ferma Watcher** — sentinel file → stop graceful del PJSR watcher
- **Pulisci Bridge** — rimuove file orfani in `bridge/commands/` e `bridge/results/`
- **Reset** — ripristina pipeline-config.json al default
- **Riprendi** 🟠 — rilancia ultimo run interrotto
- **Stop** 🔴 — kill processo Node (visibile solo durante un run)
- **Avvia Elaborazione** — lancia GIGA pipeline

### Monitor live
- Anteprima dell'ultimo variant prodotto (legge da `runs/<id>/giga_orchestrator/variant_NN/preview.jpg`)
- Status corrente con heartbeat: `▶ run_script: ImageWindow.open... (15s)` con flag `⚠️` se >30s
- Log testuale con timestamp e durata di ogni call (esclusi `list_open_images` per non spammare)

---

## Stop del watcher PJSR (3 modi)

1. **Ctrl+F11** in PixInsight (built-in, force abort)
2. **Ctrl+Shift+Q** sulla finestra "MCP Watcher Control" (graceful)
3. **Pulsante "Ferma Watcher"** sulla dashboard (sentinel file → graceful entro 1s)

---

## Bug critici risolti in questa sessione

| Bug | Sintomo | Fix |
|-----|---------|-----|
| **Path Windows corrotti** | `F:/PixinsightM101PixinightAI…` (slash mancanti) | Doppio escape backslash in 48 punti template PJSR |
| **`/tmp/` Unix-only** | "no such file" su SPCC | `path.join(os.tmpdir(), ...)` in 9 punti |
| **`df -k` / `df -g`** | check spazio fallisce | `fs.statfsSync()` cross-platform |
| **BOM UTF-8** post-bulk-replace | `SyntaxError: Invalid token` su shebang | Strip BOM su 7 file |
| **False crash bridge** | `BridgeCrashError` durante NXT/BXT lenti | `checkAlive()` ternario + 3 dead consecutivi prima di crash |
| **`crop_mask` orfani** | Memory leak + view ID collision | `handleOpenImage` chiude finestre ausiliarie |
| **`ENAMETOOLONG`** subprocess Claude | System prompt 35KB > limite Windows argv | Fold prompt in stdin se >28KB |
| **`targetName` con caratteri non-validi** | `View.Set(): invalid view identifier` | Sanitize `[A-Za-z_][A-Za-z0-9_]*` |
| **Anteprima dashboard vuota** | Pipeline GIGA salva in `runs/`, dashboard legge `previews/` | Catalog multi-source: legacy + variant + diagnostics |
| **Limit hit non rilevato** | Pipeline finiva fake-success | Detection `is_error + "hit your limit"` → save partial + RESUME.md |

---

## File chiave

```
agents/llm/
  giga-run.mjs                  # Entry point — orchestratore Phase 1 + Phase 2+
  engine-max.mjs                # Wrapper subprocess `claude` CLI (stdin / API key)
  deterministic-prep.mjs        # Phase 1 con cache SHA-256
  tools.mjs                     # 70 tool MCP + state.json updater in save_variant
  prompts/giga-orchestrator.mjs # System prompt (35KB, Phase 0-9)
agents/ops/
  bridge.mjs                    # IPC con PixInsight + heartbeat + status file
  preview.mjs                   # Generazione preview JPG con auto-stretch
  quality-gates.mjs             # Burn scan, star quality, ringing, ecc.
  stats.mjs                     # Image statistics (median, MAD, uniformity)
agents/memory/
  hierarchical-memory.mjs       # Memory store 5-livelli con auto-promotion
editor/
  server.mjs                    # API server (config, runs, settings, bridge, previews)
  index.html                    # UI italiana glassmorphism
pjsr/
  pixinsight-mcp-watcher.js     # Polling loop in PixInsight (ECMAScript 5)
                                # + dialog "MCP Watcher Control" con Ctrl+Shift+Q
scripts/
  test-bridge-roundtrip.mjs     # Smoke test: apri/chiudi master via bridge
  test-preview-pipeline.mjs     # Smoke test: genera preview + fetcha via HTTP
  test-state-parsing.mjs        # Test regex branch/tag detection
  test-limit-detection.mjs      # Test detection rate-limit
  test-path-escape.mjs          # Test escape backslash Windows
  ping-watcher.mjs              # Verifica connettività bridge ↔ watcher
```

---

## Procedura standard per un run

1. Apri PixInsight → Script → Run Script File → `pjsr/pixinsight-mcp-watcher.js`
2. (se non già attivo) Avvia server: `node editor/server.mjs`
3. Apri `http://localhost:3847`
4. **Pannello**: cartella master → "Cerca Canali" → nome target → preset/intent
5. **Impostazioni**: scegli modalità (Ibrido consigliato)
6. Click **Avvia Elaborazione**
7. Monitor live mostra preview + log + heartbeat
8. A fine run: `<TargetName>_giga.png` + `_giga.xisf` nella cartella master

In caso di interruzione → click **Riprendi** dopo il reset Claude (o subito se modalità API key).
