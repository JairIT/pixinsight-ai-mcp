// ============================================================================
// Claude Max Engine: uses `claude -p` subprocess instead of API
// Zero cost — runs on Max subscription via Claude Code
//
// Each agent = one `claude -p` subprocess that:
// 1. Gets the system prompt via --append-system-prompt
// 2. Gets the task prompt (with stats, image file paths) as the main prompt
// 3. Has access to custom MCP tools (PixInsight operations)
// 4. Claude Code handles the tool loop automatically
// 5. Returns JSON result
// ============================================================================
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { buildToolSet } from './tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.join(__dirname, 'mcp-agent-tools.mjs');

/**
 * MaxAgent — runs a Claude Code subprocess for each agent.
 * Uses the user's Max subscription. No API key needed.
 *
 * The tool loop is handled automatically by Claude Code.
 * Custom tools are provided via MCP server configuration.
 */
export class MaxAgent {
  /**
   * @param {string} name - Display name for logging
   * @param {object} opts
   * @param {string} opts.systemPrompt - Full system prompt (appended via --append-system-prompt)
   * @param {string} opts.agentName - Agent name for tool set selection (e.g. 'rgb_cleanliness')
   * @param {number} opts.maxTurns - Max agentic turns (mapped to --max-budget-usd as proxy)
   * @param {ArtifactStore} opts.store - Artifact store (for save_variant, etc.)
   * @param {object} opts.brief - Processing brief
   * @param {string} opts.model - Model name (optional, e.g. 'sonnet', 'opus')
   */
  constructor(name, opts) {
    this.name = name;
    this.systemPrompt = opts.systemPrompt;
    this.agentName = opts.agentName || name;
    this.maxTurns = opts.maxTurns ?? opts.budget?.maxTurns ?? 30;
    this.store = opts.store;
    this.brief = opts.brief;
    this.model = opts.model;
    this.startTime = null;
    this.finishResult = null;

    // Build the allowed tools list from the agent's tool set
    const toolSet = buildToolSet(this.agentName);
    this._toolNames = toolSet.definitions.map(d => d.name);
  }

  /**
   * Run the agent via claude CLI subprocess.
   * @param {string|Array} prompt - The task prompt (text string, or content array — images should be file paths in text)
   * @param {string[]} imagePaths - Optional image file paths to include in prompt text
   * @returns {{ finishResult: object|null, transcript: Array, turnCount: number, elapsedMs: number, crashError?: object }}
   */
  async run(prompt, imagePaths = []) {
    this.startTime = Date.now();
    this._log(`Starting (maxTurns=${this.maxTurns})`);

    // Flatten prompt to text
    let promptText;
    if (typeof prompt === 'string') {
      promptText = prompt;
    } else if (Array.isArray(prompt)) {
      // Content array format — extract text blocks, skip image blocks
      promptText = prompt
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('\n');
    } else {
      promptText = String(prompt);
    }

    // Append image file paths if provided
    if (imagePaths.length > 0) {
      promptText += '\n\n### Preview images saved to disk\n';
      promptText += 'Use the Read tool to view any of these images:\n';
      imagePaths.forEach((p, i) => {
        promptText += `${i + 1}. ${p}\n`;
      });
    }

    // Generate MCP config JSON file dynamically
    const mcpConfigPath = this._writeMcpConfig();

    // Build the allowed tools list for --allowedTools
    // Include all MCP tools (prefixed with mcp__pixinsight__) + Read (for viewing images)
    const allowedTools = [
      ...this._toolNames.map(t => `mcp__pixinsight__${t}`),
      'Read',  // For viewing preview images
    ];

    // Build claude CLI args.
    // --strict-mcp-config: only use our MCP server
    // --bypassPermissions: auto-approve all tool calls
    // No --bare: allows OAuth/Max subscription auth (--bare requires API key which has no credits)
    // Strip ANTHROPIC_API_KEY: forces OAuth flow instead of API billing
    //
    // WINDOWS GOTCHA: CreateProcessW caps the combined command-line at ~32767 chars.
    // The system prompt alone is often 30-40 KB, so passing it via --append-system-prompt
    // (and the user prompt via -p) blows up with `spawn ENAMETOOLONG` (errno -4064).
    // Fix: when the args would exceed the safe budget, fold both prompts into stdin
    // (Claude CLI reads the user prompt from stdin when -p is omitted) and prepend the
    // system prompt as a "SYSTEM" preamble inside the same input. The model still treats
    // it as instructions because we phrase it accordingly.
    const SAFE_ARG_BUDGET = 28000; // leave headroom for env block + Windows overhead
    const fixedArgs = [
      '--output-format', 'json',
      '--mcp-config', mcpConfigPath,
      '--strict-mcp-config',
      '--allowedTools', allowedTools.join(','),
      '--permission-mode', 'bypassPermissions',
    ];
    if (this.model) fixedArgs.push('--model', this.model);

    const sysLen = this.systemPrompt?.length || 0;
    const userLen = promptText.length;
    const wouldExceed = (sysLen + userLen + fixedArgs.join(' ').length) > SAFE_ARG_BUDGET;

    let args;
    let stdinPayload = null;
    if (wouldExceed) {
      // Combined input via stdin
      stdinPayload =
        `# SYSTEM INSTRUCTIONS\n` +
        `The text below is your system-level operating prompt. Follow it strictly throughout this session ` +
        `before considering any user request that follows.\n\n` +
        `${this.systemPrompt || ''}\n\n` +
        `# USER REQUEST\n\n${promptText}\n`;
      args = [...fixedArgs];
      this._log(`[engine-max] System prompt is ${sysLen} chars + user ${userLen} chars — exceeds ` +
                `safe argv budget (${SAFE_ARG_BUDGET}). Sending combined prompt via stdin.`);
    } else {
      args = ['-p', promptText, '--append-system-prompt', this.systemPrompt, ...fixedArgs];
    }

    this._log(`Spawning claude subprocess (${this._toolNames.length} MCP tools)${stdinPayload ? ', stdin mode' : ''}...`);

    return new Promise((resolve, reject) => {
      const spawnEnv = { ...process.env };
      // Auth selector: by default we strip ANTHROPIC_API_KEY to force OAuth/Max
      // subscription auth (cheaper / no token billing). When the user picks
      // "Opus via API key" mode in the dashboard, giga-run.mjs sets
      // PIX_USE_API_KEY=1 + ANTHROPIC_API_KEY — keep them both in this case.
      if (process.env.PIX_USE_API_KEY === '1' && process.env.ANTHROPIC_API_KEY) {
        // Keep the key — don't delete it
        this._log(`[auth] Using ANTHROPIC_API_KEY (pay-per-token mode)`);
      } else {
        delete spawnEnv.ANTHROPIC_API_KEY;
      }
      this._log(`[DEBUG] Args count: ${args.length}, system prompt length: ${sysLen}, stdin: ${stdinPayload ? stdinPayload.length + ' chars' : 'no'}`);
      const claude = spawn('claude', args, {
        cwd: process.cwd(),
        env: spawnEnv,
        timeout: 120 * 60 * 1000, // 2 hour max for giga pipeline
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (stdinPayload) {
        claude.stdin.on('error', (e) => this._log(`[stdin] write error: ${e.message}`));
        claude.stdin.write(stdinPayload);
        claude.stdin.end();
      } else {
        claude.stdin.end();
      }

      let stdout = '';
      let stderr = '';

      claude.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      claude.stderr.on('data', (data) => {
        const line = data.toString().trim();
        if (line) this._log(`[stderr] ${line.slice(0, 300)}`);
        stderr += data.toString();
      });

      claude.on('close', (code) => {
        const elapsed = Date.now() - this.startTime;
        this._log(`Completed in ${Math.round(elapsed / 1000)}s (exit ${code})`);

        // Debug: log raw output on failure
        if (code !== 0) {
          this._log(`[DEBUG] stdout (first 500): ${stdout.slice(0, 500)}`);
          this._log(`[DEBUG] stderr (first 500): ${stderr.slice(0, 500)}`);
        }

        // Keep MCP config for debugging
        this._log(`[DEBUG] MCP config: ${mcpConfigPath}`);
        // try { fs.unlinkSync(mcpConfigPath); } catch {}

        // Detect PixInsight crash from stderr
        let crashError = null;
        if (stderr.includes('BRIDGE_CRASH') || stderr.includes('PixInsight crashed') ||
            stderr.includes('bridge timeout') || code === 77) {
          crashError = { isCrash: true, message: `PixInsight bridge crash detected during ${this.name}` };
        }

        // Parse JSON output
        let result;
        try {
          result = JSON.parse(stdout);
        } catch {
          result = { result: stdout, parseError: true };
        }

        // Extract the result text
        const resultText = result?.result || stdout;

        // Detect Claude Max rate-limit / quota exhaustion. Claude CLI returns
        // is_error:true with a result text like "You've hit your limit · resets 4:10pm (Europe/Rome)"
        // when the user has run out of monthly quota. We must NOT treat this as
        // a successful finish — caller will show a clear message and save the
        // last variant as a partial result.
        let limitHit = null;
        const limitText = String(resultText || '');
        if (
          result?.is_error === true &&
          /hit your limit|rate.?limit|quota|too many requests|usage limit/i.test(limitText)
        ) {
          // Try to extract reset time, e.g. "resets 4:10pm (Europe/Rome)"
          const resetMatch = limitText.match(/resets?\s+([0-9:apmAPM\s]+(?:\([^)]+\))?)/i);
          limitHit = {
            type: 'rate-limit',
            message: limitText.trim(),
            resetTime: resetMatch ? resetMatch[1].trim() : null,
          };
          this._log(`[engine-max] DETECTED Claude rate-limit hit: ${limitText.trim()}`);
        }

        // Extract finish info from the result (skip when limit hit — text is the limit message, not finish data)
        this.finishResult = limitHit ? null : this._parseFinishResult(resultText);

        resolve({
          finishResult: this.finishResult,
          crashError,
          limitHit,
          transcript: [{ role: 'assistant', type: 'text', content: resultText }],
          turnCount: result?.num_turns || 0,
          elapsedMs: elapsed,
          sessionId: result?.session_id,
          usage: result?.usage,
        });
      });

      claude.on('error', (err) => {
        // Clean up temp MCP config on error
        try { fs.unlinkSync(mcpConfigPath); } catch {}
        reject(err);
      });
    });
  }

  /**
   * Write a temporary MCP config JSON file for this agent.
   * Points to mcp-agent-tools.mjs with the correct agent name, store path, and brief path.
   * @returns {string} Path to the generated config file
   */
  _writeMcpConfig() {
    const tmpDir = path.join(os.homedir(), '.pixinsight-mcp', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });

    const configPath = path.join(tmpDir, `mcp-config-${this.name}-${Date.now()}.json`);

    // Build args for the MCP server process
    const serverArgs = [MCP_SERVER_PATH, this.agentName];

    // Add store base dir if available
    if (this.store?.baseDir) {
      serverArgs.push(this.store.baseDir);
    } else {
      serverArgs.push('');
    }

    // Write brief to a temp file and pass path
    if (this.brief) {
      const briefPath = path.join(tmpDir, `brief-${this.name}-${Date.now()}.json`);
      fs.writeFileSync(briefPath, JSON.stringify(this.brief, null, 2));
      serverArgs.push(briefPath);
      // Schedule cleanup (brief file is small, cleanup is best-effort)
      this._briefPath = briefPath;
    } else {
      serverArgs.push('');
    }

    const config = {
      mcpServers: {
        pixinsight: {
          command: 'node',
          args: serverArgs,
        }
      }
    };

    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    return configPath;
  }

  /**
   * Parse the result text to extract finish/scoring information.
   * Claude Code agents call the `finish` or `submit_scores` MCP tools,
   * and the result text will contain the tool output.
   *
   * NOTE: With --output-format json, the `result` field is the assistant's
   * conversational summary, NOT raw tool outputs. The assistant may paraphrase
   * the finish tool's output, so we need multiple regex strategies.
   */
  _parseFinishResult(text) {
    if (!text) {
      this._log('[_parseFinishResult] text is null/undefined — returning null');
      return null;
    }

    // Debug: log first 800 chars of text being parsed so we can see the format
    this._log(`[_parseFinishResult] Parsing text (${text.length} chars). First 800: ${text.slice(0, 800).replace(/\n/g, '\\n')}`);

    // Strategy 0: Structured marker — <<FINISH_VIEW_ID=xxx>> injected by finish tool handler.
    // This is the most reliable method: even if the LLM paraphrases the rest of the output,
    // this exact tag may survive in the tool result text or the assistant's summary.
    const markerMatch = text.match(/<<FINISH_VIEW_ID=(\w+)>>/);
    if (markerMatch) {
      this._log(`[_parseFinishResult] Strategy 0 matched (structured marker): view_id=${markerMatch[1]}`);
      const rationaleMatch = text.match(/Rationale:\s*(.+?)(?:\n|$)/);
      return {
        type: 'finish',
        view_id: markerMatch[1],
        rationale: rationaleMatch?.[1] || text.slice(0, 500),
      };
    }

    // Strategy 1: Exact tool output — "Finished (quality gates PASSED). Best: <view_id>"
    const finishMatch = text.match(/Finished\b[^.]*\.\s*Best:\s*(\w+)/);
    if (finishMatch) {
      this._log(`[_parseFinishResult] Strategy 1 matched (exact tool output): view_id=${finishMatch[1]}`);
      const rationaleMatch = text.match(/Rationale:\s*(.+?)(?:\n|$)/);
      return {
        type: 'finish',
        view_id: finishMatch[1],
        rationale: rationaleMatch?.[1] || text.slice(0, 500),
      };
    }

    // Strategy 2: Agent says "Best: VIEW_ID" anywhere (common in summaries)
    const bestMatch = text.match(/\bBest:\s*[`'"]?(\w+)[`'"]?/i) ||
                      text.match(/\bbest result[:\s]+[`'"]?(\w+)[`'"]?/i) ||
                      text.match(/\bwinner[:\s]+[`'"]?(\w+)[`'"]?/i);
    if (bestMatch) {
      this._log(`[_parseFinishResult] Strategy 2 matched (Best/winner pattern): view_id=${bestMatch[1]}`);
      return {
        type: 'finish',
        view_id: bestMatch[1],
        rationale: text.slice(0, 500),
      };
    }

    // Strategy 3: Agent mentions "finish" tool with view_id parameter
    // e.g., "I called finish with view_id COMP_balanced" or "finish(view_id='COMP_balanced')"
    const finishCallMatch = text.match(/finish\b.*?\bview[_\s]?id[:\s=]+[`'"]*(\w+)/i) ||
                            text.match(/\bfinish\b.*?[`'"](\w+)[`'"]/i);
    if (finishCallMatch) {
      this._log(`[_parseFinishResult] Strategy 3 matched (finish call pattern): view_id=${finishCallMatch[1]}`);
      return {
        type: 'finish',
        view_id: finishCallMatch[1],
        rationale: text.slice(0, 500),
      };
    }

    // Strategy 4: view_id mentioned in various forms
    const viewMatch = text.match(/view[_\s]?id[:\s]+[`'"]*(\w+)/i);
    if (viewMatch) {
      this._log(`[_parseFinishResult] Strategy 4 matched (view_id pattern): view_id=${viewMatch[1]}`);
      return {
        type: 'finish',
        view_id: viewMatch[1],
        rationale: text.slice(0, 500),
      };
    }

    // Strategy 5: Look for "final image/result is VIEW_ID" or "finalized VIEW_ID"
    // Only match identifiers that look like PixInsight view IDs (contain underscore,
    // start with uppercase, or use known prefixes like variant_, COMP_, FINAL_).
    // This avoids matching common English words like "safely", "successfully", etc.
    const finalMatch = text.match(/\bfinal(?:ized?)?\s+(?:image|result|view|output)\s+(?:is\s+)?[`'"]*([A-Z]\w*_\w+|variant_\w+|\w+_\d+)[`'"]?/i);
    if (finalMatch) {
      this._log(`[_parseFinishResult] Strategy 5 matched (finalized pattern): view_id=${finalMatch[1]}`);
      return {
        type: 'finish',
        view_id: finalMatch[1],
        rationale: text.slice(0, 500),
      };
    }

    // Strategy 6: Look for COMP_ or FINAL_ prefixed view names (common naming convention)
    const compMatch = text.match(/\b(COMP_\w+)\b/) ||
                      text.match(/\b(FINAL_\w+)\b/) ||
                      text.match(/\b([A-Za-z]\w*_FINAL)\b/);
    if (compMatch) {
      this._log(`[_parseFinishResult] Strategy 6 matched (COMP_/FINAL_ naming): view_id=${compMatch[1]}`);
      return {
        type: 'finish',
        view_id: compMatch[1],
        rationale: text.slice(0, 500),
      };
    }

    // Look for submit_scores output (critic agents)
    const verdictMatch = text.match(/Verdict:\s*(accept|reject)/i);
    if (verdictMatch) {
      this._log(`[_parseFinishResult] Matched verdict: ${verdictMatch[1]}`);
      const feedbackMatch = text.match(/feedback[:\s]+['"]*(.+?)['"]*(?:\n|$)/i);
      return {
        type: 'scores',
        verdict: verdictMatch[1].toLowerCase(),
        feedback: feedbackMatch?.[1] || '',
      };
    }

    // Fallback: no pattern matched
    this._log(`[_parseFinishResult] No pattern matched — returning null view_id. Last 300 chars: ${text.slice(-300).replace(/\n/g, '\\n')}`);
    return {
      type: 'finish',
      view_id: null,
      rationale: text.slice(0, 500),
    };
  }

  getTranscript() { return []; }
  getFinishResult() { return this.finishResult; }

  _log(msg) {
    const elapsed = this.startTime ? `${Math.round((Date.now() - this.startTime) / 1000)}s` : '0s';
    console.log(`  [${this.name}][max][${elapsed}] ${msg}`);
  }
}
