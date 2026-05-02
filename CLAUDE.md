# PixInsight MCP — Documentazione Progetto per IA (Windows)

> Documento di contesto completo per Claude AI / agenti IA.
> Ultimo aggiornamento: 26 Aprile 2026
> Piattaforma: **Windows 11** | PixInsight installato in `C:\Program Files\PixInsight`

---

## 1. Cos'è Questo Progetto

Pipeline automatizzata di elaborazione astrofotografica deep sky per PixInsight.
Un sistema Node.js guida il motore di scripting PJSR di PixInsight tramite IPC basato su file,
elaborando immagini astronomiche attraverso un pipeline configurabile (LRGB, HaRGB, HaLRGB, SHO, HOO).

### Componenti Principali

| Componente | Descrizione |
|-----------|-------------|
| **Dashboard Web** | Interfaccia italiana su `http://localhost:3847`, glassmorphism UI premium |
| **GIGA Pipeline** | Motore di elaborazione IA: prep deterministico + enhancement creativo |
| **Bridge IPC** | Comunicazione Node.js ↔ PixInsight tramite file JSON |
| **Watcher PJSR** | Script che gira DENTRO PixInsight, polling comandi dal bridge |
| **Workflow Bernhard** | 5 workflow + 6 script/process estratti da Philippe Bernhard |

---

## 2. Ambiente Windows

```
Sistema Operativo:   Windows 11
Node.js:             v24.15.0 (installato via winget)
PixInsight:          C:\Program Files\PixInsight\bin\PixInsight.exe
Progetto:            C:\Users\pc\.gemini\antigravity\scratch\Pixinisght AI\pixinsight-mcp
Bridge IPC:          C:\Users\pc\.pixinsight-mcp\bridge\
Config Pipeline:     C:\Users\pc\.pixinsight-mcp\pipeline-config.json
Porta Server:        3847
```

### Struttura Cartelle Bridge
```
C:\Users\pc\.pixinsight-mcp\
├── pipeline-config.json       ← Configurazione pipeline attiva
├── bridge/
│   ├── commands/              ← Node.js scrive comandi JSON qui
│   ├── results/               ← PixInsight scrive risposte qui
│   ├── responses/             ← (legacy, mantenuto per compatibilità)
│   └── previews/              ← Anteprime immagini durante elaborazione
├── checkpoints/               ← Checkpoint per resume
├── previews/                  ← Anteprime globali
└── runs/                      ← Artefatti di ogni run (log, metriche)
    └── run_YYYY-MM-DD_<id>/
```

---

## 3. Comandi Principali

```powershell
# Aggiornare PATH per Node.js (se necessario in nuova sessione)
$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")

# Avviare il server Dashboard
cd "C:\Users\pc\.gemini\antigravity\scratch\Pixinisght AI\pixinsight-mcp"
node editor/server.mjs
# → http://localhost:3847

# Eseguire pipeline da riga di comando
node scripts/run-pipeline.mjs --config C:\Users\pc\.pixinsight-mcp\pipeline-config.json

# Riprendere da checkpoint
node scripts/run-pipeline.mjs --config <config.json> --restart-from stretch

# Eseguire GIGA pipeline direttamente
node agents/llm/giga-run.mjs
```

---

## 4. Struttura del Progetto

```
pixinsight-mcp/
├── CLAUDE.md                     ← QUESTO FILE
│
├── editor/                       ← Dashboard Web
│   ├── index.html                ← UI italiana, glassmorphism, preset IA
│   ├── server.mjs                ← Backend Express-like (http nativo)
│   └── default-config.json       ← Config pipeline di default
│
├── agents/                       ← Motore IA
│   ├── bernhard-workflows.json   ← ★ 5 workflow + 6 script P. Bernhard + legenda
│   ├── processing-profiles.json  ← Profili di elaborazione per tipo oggetto
│   ├── target-taxonomy.json      ← Classificazione oggetti astronomici
│   ├── classifier.mjs            ← Classificatore automatico target
│   ├── orchestrator.mjs          ← Orchestratore principale
│   ├── state-machine.mjs         ← Macchina a stati del pipeline
│   ├── scoring.mjs               ← Sistema punteggio qualità immagine
│   ├── dossier.mjs               ← Generatore dossier target
│   ├── artifact-store.mjs        ← Salvataggio artefatti run
│   │
│   ├── ops/                      ← Operazioni PixInsight
│   │   ├── bridge.mjs            ← ★ IPC con PixInsight (writeFileSync/polling)
│   │   ├── checkpoint.mjs        ← Sistema checkpoint/resume
│   │   ├── stretch.mjs           ← GHS/HT stretch
│   │   ├── gradient.mjs          ← DBE/ABE
│   │   ├── masks.mjs             ← Maschere (range, star, luminosity)
│   │   ├── stats.mjs             ← Statistiche immagine
│   │   ├── quality-gates.mjs     ← Gate di qualità automatici
│   │   ├── preview.mjs           ← Generazione anteprime
│   │   ├── compound-enhance.mjs  ← Enhancement compositi
│   │   ├── narrowband-enhance.mjs← Enhancement narrowband
│   │   ├── subject-metrics.mjs   ← Metriche soggetto
│   │   └── image-mgmt.mjs        ← Gestione immagini aperte
│   │
│   └── llm/                      ← Motore LLM/IA
│       ├── giga-run.mjs          ← ★ Entry point GIGA pipeline
│       ├── deterministic-prep.mjs← Fase 1: prep deterministico
│       ├── engine.mjs            ← Motore LLM (Claude Sonnet)
│       ├── engine-max.mjs        ← Motore LLM (Claude Max/Opus)
│       ├── orchestrator.mjs      ← Orchestratore LLM decisioni
│       ├── tools.mjs             ← Tool definitions per LLM (~155KB)
│       ├── mcp-agent-tools.mjs   ← Tool MCP agent
│       ├── repair-policies.mjs   ← Politiche auto-riparazione
│       ├── state-machine.mjs     ← SM per fase LLM
│       ├── trace-analyzer.mjs    ← Analizzatore tracce
│       ├── trace-mermaid.mjs     ← Generatore diagrammi Mermaid
│       ├── vision.mjs            ← Analisi visuale immagini
│       └── prompts/              ← Template prompt IA
│
├── pjsr/                         ← Script PixInsight
│   ├── pixinsight-mcp-watcher.js ← ★ Watcher: polling bridge/commands/
│   └── scpp.js                   ← Helper SPCC
│
├── scripts/                      ← Script utility
│   ├── run-pipeline.mjs          ← Pipeline classico (~210KB)
│   ├── pi-tool.mjs               ← Tool interattivo PixInsight
│   ├── process-interactive.mjs   ← Processing interattivo
│   └── ping-watcher.mjs          ← Test connessione watcher
│
├── src/                          ← Sorgenti TypeScript (MCP server)
├── docs/                         ← Documentazione
└── package.json                  ← Dipendenze Node.js
```

---

## 5. Architettura Bridge IPC

```
┌──────────────────┐         JSON files         ┌───────────────────┐
│   Node.js        │  ──── commands/*.json ────▶ │   PixInsight      │
│   (Dashboard/    │                             │   (Watcher PJSR)  │
│    GIGA Pipeline)│  ◀──── results/*.json ───── │                   │
└──────────────────┘                             └───────────────────┘
         │                                                │
         │ bridge.mjs:                                    │ pixinsight-mcp-watcher.js:
         │ - writeFileSync(cmd)                           │ - polls commands/ ogni 500ms
         │ - polls results/ ogni 500ms                    │ - esegue il processo PJSR
         │ - timeout 120s → BridgeCrashError              │ - scrive risultato in results/
         │ - isAlive() via tasklist                        │
```

### Formato Comando Bridge
```json
{
  "id": "uuid-v4",
  "timestamp": "2026-04-26T...",
  "tool": "readProperty",
  "process": "PixInsightProcess",
  "parameters": { ... },
  "executeMethod": "executeGlobal",
  "targetView": "nomevista"
}
```

### Verifica Processo PixInsight (Windows)
```javascript
// bridge.mjs usa tasklist al posto di ps aux (macOS)
const out = execSync('tasklist /NH /FI "IMAGENAME eq PixInsight.exe"', { timeout: 5000 });
return out.includes("PixInsight.exe");
```

---

## 6. Dashboard Web (index.html)

### Caratteristiche
- **Lingua**: Italiano completo
- **Design**: Glassmorphism con palette Cosmic Purple (#7c4dff) + Nebula Blue (#00d2ff)
- **Font**: Outfit (UI) + JetBrains Mono (log)
- **Framework**: Vanilla HTML/CSS/JS — nessun framework esterno

### Sezioni UI
1. **Configurazione Oggetto**: cartella master, auto-discovery canali (L/R/G/B/Ha), nome target
2. **Intento Artistico IA**: textarea + 4 preset:
   - Equilibrio Naturale
   - Spinta Nebulose
   - Scientifico/IFN
   - Philippe Bernhard
3. **Monitor Live**: anteprima immagine in tempo reale + log pipeline
4. **Sidebar**: Pannello, Editor Pipeline, Memoria IA, Galleria, Impostazioni

### API Endpoints (server.mjs)
| Metodo | Path | Descrizione |
|--------|------|-------------|
| GET | `/` | Serve index.html |
| GET | `/api/config` | Legge pipeline-config.json |
| POST | `/api/config` | Salva pipeline-config.json |
| GET | `/api/scan-folder?path=...` | Auto-discovery file FITS/XISF |
| POST | `/api/giga-run` | Avvia GIGA pipeline con `{ intent }` |
| GET | `/api/run` | Status/output del pipeline in corso |
| GET | `/api/previews` | Lista anteprime disponibili |
| GET | `/api/preview/:name` | Serve file anteprima |

---

## 7. GIGA Pipeline — Flusso di Elaborazione

### Fase 1: Preparazione Deterministica (senza LLM)
```
1. Chiudi tutte le immagini aperte
2. Apri master (L, R, G, B, Ha) dalla cartella configurata
3. Verifica dimensioni — allinea con StarAlignment se necessario
4. ChannelCombination RGB
5. Processing lineare:
   a. GradientCorrection (DBE)
   b. BackgroundNeutralization
   c. BXT correct_only (deconvoluzione base)
   d. SPCC (calibrazione colore fotometrica)
   e. BXT full (sharpening)
   f. NXT (denoise lineare leggero)
   g. SXT (separazione stelle)
6. Stretch (GHS o HT)
7. Stesso processo per L separatamente
```

### Fase 2: Enhancement Creativo (con LLM)
```
L'IA decide in base all'intento dell'utente:
- CurvesTransformation (saturazione, luminosità, colore)
- LocalHistogramEqualization
- HDRMultiscaleTransform
- Ha injection (se disponibile)
- SCNR (per SHO/HOO)
- LRGBCombination
- Star screen blend: ~(~starless * ~stars)
```

---

## 8. Workflow Philippe Bernhard (bernhard-workflows.json)

### 5 Workflow Principali
| ID | Nome | Canali | Tipo |
|----|------|--------|------|
| RGB1 | RGB Monocromo Base | R, G, B | Broadband semplice |
| RGB2 | LRGB Monocromo | L, R, G, B | Con luminanza separata |
| RGB4A | LHa-RHaGB Completo | L, Ha, R, G, B | Ha iniettato via LinearFit |
| HOO1 | HOO Base | Ha, OIII | Hubble Palette semplificata |
| SHO3A | (L)SHO Completo | L, SII, Ha, OIII, R, G, B | Il più complesso, stelle RGB naturali |

### 6 Script e Processi
| ID | Nome |
|----|------|
| EXT1 | RC-Astro Xterminator (BXT+NXT+SXT) con parametri esatti |
| PCS_Full | Photometric Continuum Subtraction completa |
| PCS_SHO | PCS per palette SHO |
| PCS_Simplified_SHO | PCS SHO senza broadband |
| PCS_Simplified_HaOIII | PCS per duoband Ha+OIII |
| PCS_Simplified_Ha | PCS solo Ha |

### Legenda Icone (legend)
Mappatura completa di 16 categorie di icone usate nei diagrammi:
B = BlurXTerminator, N = NoiseXTerminator, S = StarXTerminator, SS = Stretch

### Colori Linee Diagrammi
- 🟡 Giallo = Flusso dati principale
- 🔴 Rosso = Ramo narrowband/critico
- 🟣 Rosa/Magenta = Transizione lineare → non-lineare
- 🟢 Verde = Percorso OIII
- 🔵 Ciano = Maschere/riferimenti ausiliari

### Parametri RC-Astro Esatti (da diagramma v1.1E)
```
BXT Pass 1 (correct_only):
  Sharpen Stars: 0, Sharpen NonStellar: 0.40, Correct_Only: true

BXT Pass 2 (full):
  Sharpen Stars: 0.30, Star Halos: -0.10, Sharpen NonStellar: 0.50

NXT Light (lineare, opzionale):
  Tab: Intensity/color separation, Denoise: 0.50, Detail: 1

NXT Full (freq separation):
  HF Intensity: 1.00, HF Color: 0.80, LF Intensity: 0.80, LF Color: 0.80, HRLP: 5px

NXT Final (post-stretch):
  HF/LF: tutti 0.80, HRLP: 5px

SXT:
  Generate Star Image: ✓, Unscreen Stars: ✓, Large Overlap: ✓
```

---

## 9. Porting macOS → Windows — Modifiche Effettuate

### File Modificati
| File | Modifica |
|------|----------|
| `agents/ops/bridge.mjs` | `ps aux` → `tasklist /NH /FI` per isAlive() |
| `scripts/run-pipeline.mjs` | `ps aux | grep` → `tasklist`, `awk` → PowerShell `WorkingSet64` |
| `scripts/process-interactive.mjs` | Stesse modifiche di monitoring processo |
| `pjsr/pixinsight-mcp-watcher.js` | Path `/Applications/PixInsight` → `C:/Program Files/PixInsight` |
| `src/types.ts` | Path hardcoded macOS → Windows |
| `editor/index.html` | Nuova UI italiana completa con glassmorphism |
| `editor/server.mjs` | Supporto GIGA pipeline, endpoint intent |

### Nota: `df -k /` (spazio disco)
Il comando `df` non esiste su Windows. Il pipeline salta il check con un warning.
Per fix futuro: sostituire con `Get-PSDrive` o `wmic logicaldisk`.

---

## 10. Regole Critiche PJSR

> ⚠️ PixInsight PJSR usa ECMAScript 5 — NO let/const/arrow functions/template literals

- PixelMath **NON ha** `pow()` — usare `exp(exponent*ln(base))`
- SXT su lineare: `stars=true` SOLO (NO unscreen). Su non-lineare: `stars=true, unscreen=true`
- File XISF aprono finestre `crop_mask` — chiuderle immediatamente
- NO spazi nei path di output di StarAlignment
- Chiudi immagini aggressivamente per gestire la memoria di PixInsight
- NON usare star erosion/threshold — crea artefatti
- GHS .dylib non installato su questo sistema — usare fallback PixelMath

---

## 11. Stato Attuale e Test Effettuati

### ✅ Funzionante
- Server Dashboard su porta 3847
- Interfaccia italiana completa con preset
- Auto-discovery canali FITS/XISF da cartella
- Bridge IPC: scrittura comandi → PixInsight li esegue
- Pipeline GIGA: apre master, combina RGB, avvia catena di processing
- Monitor Live senza flash (fix placeholder SVG)
- Struttura cartelle bridge creata

### ⚠️ Da Completare / Testare
- [ ] Elaborazione completa end-to-end (il test è stato interrotto manualmente)
- [ ] Integrazione workflow Bernhard come logica nel GIGA orchestrator
- [ ] Fix `df -k` → PowerShell per check spazio disco
- [ ] Sezioni UI: Editor Pipeline, Memoria IA, Galleria, Impostazioni (solo stub)
- [ ] Gestione resume dopo crash reale
- [ ] Anteprima live durante elaborazione (serve watcher → preview export)

### Dati di Test Disponibili
```
Percorso: F:\Pixinsight\M101\PixinightAI
Canali:   L, R, G, B (master XISF già stackati e croppati)
Dimensione: 4455×3376 pixel
Filtri: LRGB mono, esposizioni 120s (RGB) e 180s (L)
```

---

## 12. Come Avviare una Sessione di Elaborazione

### Procedura Completa
1. **Apri PixInsight** — `C:\Program Files\PixInsight\bin\PixInsight.exe`
2. **Carica il Watcher** — `Script → Run Script File (Ctrl+F9)`
   → Naviga a: `C:\Users\pc\.gemini\antigravity\scratch\Pixinisght AI\pixinsight-mcp\pjsr\pixinsight-mcp-watcher.js`
3. **Avvia il Server** — da terminale PowerShell:
   ```powershell
   cd "C:\Users\pc\.gemini\antigravity\scratch\Pixinisght AI\pixinsight-mcp"
   node editor/server.mjs
   ```
4. **Apri Dashboard** — `http://localhost:3847`
5. **Configura**:
   - Inserisci percorso cartella master
   - Clicca "Cerca Canali"
   - Seleziona preset o scrivi intento
   - Inserisci nome oggetto
6. **Avvia** — Clicca "Avvia Elaborazione"
7. **NON chiudere PixInsight** durante l'elaborazione

---

## 13. Architettura per Sviluppatori

### Flow dei Dati: Dashboard → Pipeline → PixInsight
```
Browser (index.html)
    │ POST /api/giga-run { intent: "..." }
    ▼
server.mjs
    │ spawn("node", ["agents/llm/giga-run.mjs"])
    ▼
giga-run.mjs
    │ 1. Classifica target (classifier.mjs)
    │ 2. deterministic-prep.mjs (Fase 1)
    │ 3. orchestrator.mjs + engine.mjs (Fase 2 LLM)
    ▼
bridge.mjs
    │ writeFileSync(commands/<uuid>.json)
    │ poll results/<uuid>.json
    ▼
pixinsight-mcp-watcher.js (dentro PixInsight)
    │ legge comando → esegue processo PJSR
    │ scrive risultato in results/
    ▼
bridge.mjs riceve risposta → continua pipeline
```

---

## 14. Fonte dei Workflow: Philippe Bernhard

- **Sito**: https://www.astro-photographie.fr/traitement_pixinsight.html
- **Autore**: Philippe Bernhard (© Jan 2026)
- **Contenuto estratto**:
  - 5 diagrammi workflow principali (RGB1, RGB2, RGB4A, HOO1, SHO3A)
  - 6 diagrammi Scripts & Process (EXT1, PCS full, PCS SHO, PCS simplified × 3)
  - Legenda completa icone (16 categorie)
  - Colori delle linee nei diagrammi
  - Avvertenza pre-elaborazione (stacking → registrazione → crop)
  - Parametri esatti BXT/NXT/SXT dalle finestre di dialogo nei diagrammi

Tutto codificato in: `agents/bernhard-workflows.json` (27KB)
