// Delegation-Gate Plugin — HOW: prompt validation, field extraction, template injection
//
// Hooks: tool.execute.before (subagent/task tool only)
// Scope: All dispatching agents (Overseer, Artisan, any agent that delegates via subagent).
//
// Extracts structured fields from delegation prompts, validates completeness,
// loads the appropriate template from plugins/delegation-gate/templates/, renders
// it with the extracted fields, and replaces the prompt with the rendered output.
// Also injects delegation format into tool docs so agents know how to structure
// prompts before the first delegation attempt.
//
// This plugin owns delegation prompt formatting. Protocol-gate owns state machine
// enforcement (WHEN). They are independent — either can be deactivated without
// breaking the other.
//
// Debug enablement (sentinel-first): set DELEGATION_GATE_DEBUG=1 in the
// environment to enable, or create the `.debug` sentinel file next to the
// plugin at plugins/delegation-gate/.debug (absolute: join(PLUGIN_DIR,
// ".debug") derived from this file's own directory, so it works from any
// startup cwd — logs always land INSIDE the config dir). The env var only
// reaches the plugin host when the background service itself starts with
// it — a later client launch cannot inject it into a running service — so
// the sentinel file is the reliable switch across workspaces. Precedence:
// env >= sentinel (either one enables; see getEnablementState()).
// Writes to plugins/logs/delegation-gate.log; set DELEGATION_GATE_LOG_DIR to
// override the directory — the seam the test suite uses to isolate writes.
// Set DELEGATION_GATE_DEBUG_FILE to redirect the sentinel path in tests.
// Always-on load-signal: every load overwrites the tiny status file
// <resolved-log-dir>/delegation-gate.status (default
// plugins/logs/delegation-gate.status) with { gate, ts, seq, pid, enabled,
// via, sentinelPath, logFile, logWritable } — readable even when logging is
// so "loaded, logging off" is distinguishable from "not loaded". When
// enabled, a timestamped pid-attributed `gate loaded` line is appended to
// the log. Write/mkdir failures are counted via getDroppedLogCount() and
// surfaced in the enablement state — never silently dropped, never stderr.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { Plugin } from "@opencode/plugin";

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_DIR = dirname(__filename);

// V2 rename (opencode.ai/v2/docs/migrate-v1): task->subagent. Accept both
// (plus namespaced variants like `default.subagent`) so V1 callers, V1 tests,
// and V2 runtimes share one path.
function canonicalDelegationTool(t) {
  let name = t;
  if (typeof name === "string" && name.includes(".")) {
    const base = name.slice(name.lastIndexOf(".") + 1);
    if (base.length > 0) name = base;
  }
  if (name === "task") return "subagent";
  return name;
}

function isSubagentTool(t) {
  return canonicalDelegationTool(t) === "subagent";
}

class DelegationGateError extends Error {
  constructor(code, message, guidance) {
    super(message);
    this.name = "DelegationGateError";
    this.code = code;
    this.guidance = guidance;
  }
}

const ERRORS = {
  CODE_BLOCK: { code: "CODE_BLOCK", message: "Code blocks detected in prompt", guidance: "Remove all code blocks from delegation prompt" },
  FOREIGN_PATH: { code: "FOREIGN_PATH", message: "Foreign paths detected", guidance: "Use only knowledge/*.md paths" },
  BARE_KD_PATH: { code: "BARE_KD_PATH", message: "Bare KD path without structured fields", guidance: "Include required fields: agent, mode, intent_kd, session_date" },
  MISSING_STRUCTURED_FIELDS: { code: "MISSING_STRUCTURED_FIELDS", message: "Missing required structured fields", guidance: "Put the delegation fields as KEY: value lines in the prompt parameter, one per line. Required: agent (DISPATCH TO), mode (MODE), session_date (SESSION DATE), intent_kd (INTENT KD) for every mode except checkpoint and cleanup, and result_kd (RESULT KD) for KD-producing modes. Optional line fields: SCOPE, GENERATION, SESSION ID" },
  INVALID_SCOPE: { code: "INVALID_SCOPE", message: "Scope validation failed", guidance: "Scope should not contain code blocks (security) or absolute /home/ paths (info leak)" },
  INVALID_RESULT_KD: { code: "INVALID_RESULT_KD", message: "Invalid result KD path", guidance: "When provided, result KD must match knowledge/*.md pattern" },
  MISSING_KD_REFERENCE: { code: "MISSING_KD_REFERENCE", message: "No KD path reference found", guidance: "Include at least one knowledge/*.md path" },
  MISSING_RESULT_KD: { code: "MISSING_RESULT_KD", message: "KD-producing mode requires result_kd field", guidance: "Include result_kd: knowledge/<type>-<name>.md" },
  MULTI_MILESTONE: { code: "MULTI_MILESTONE", message: "Multiple milestones in single dispatch", guidance: "Include exactly one MILESTONE ID: <milestone-id> field per dispatch" },
  INVALID_MILESTONE_ID: { code: "INVALID_MILESTONE_ID", message: "Invalid MILESTONE ID format", guidance: "MILESTONE ID must match /^[A-Za-z0-9][A-Za-z0-9_-]*$/" },
  INVALID_TASK_ID: { code: "INVALID_TASK_ID", message: "Resume handle equals the dispatching SESSION ID", guidance: "The subagent call's sessionID argument is the resume handle and SESSION ID is the lifecycle session — pass the prior call's sessionID to reuse the same instance, or omit it for a fresh one" },

  RESULT_KD_MILESTONE_MISMATCH: { code: "RESULT_KD_MILESTONE_MISMATCH", message: "Swarm result KD does not match the MILESTONE ID", guidance: "Name the impl KD knowledge/impl-<milestone-id>-<name>-<session-id>[-gen{N}].md with the dispatched MILESTONE ID as the first token after impl-" }
};

// All recognized delegation modes — used for template lookup and natural-language inference.
// `audit` was merged into `review`: the VERIFY dispatch produces ONE review KD whose
// body carries both the Review Findings and the Audit sections.
const KNOWN_MODES = [
  "checkpoint", "preflight", "cleanup",
  "explore", "investigate", "align", "decompose",
  "swarm", "review", "extract", "evolve"
];

// Modes that produce Knowledge Documents — result_kd is mandatory for these.
const KD_PRODUCING_MODES = [
  "preflight",
  "explore", "investigate", "align", "decompose",
  "swarm", "review", "extract", "evolve",
  "checkpoint", "cleanup"
];

// Maps each delegation mode to the KD type prefix(es) it produces.
const MODE_TO_KD_PREFIXES = {
  explore:     ["exploration"],
  investigate: ["analysis"],
  align:       ["spec"],
  decompose:   ["plan"],
  swarm:       ["impl"],
  review:      ["review"],
  extract:     ["composed"],
  evolve:      ["process"],
  preflight:   ["preflight"],
  checkpoint:  ["checkpoint"],
  cleanup:     ["cleanup"]
};

// Log/debug seam ownership: this gate keeps its own getLogFile /
// isDebugEnabled / debug / warn seam instead of importing a shared
// plugins/lib helper. Each gate runs as an independent plugin host entry
// and stays independently deactivatable — a shared import would turn one
// helper regression into a three-gate outage and couple release cadence.
// The collapse counter below is per-gate for the same reason: process-local
// counts mean no gate's log volume can starve another gate's visibility.
let _logFile = null;

function getLogFile() {
  const logDir = process.env.DELEGATION_GATE_LOG_DIR || join(PLUGIN_DIR, "..", "logs");
  // Re-bind the cached path when the env seam moves the log directory — a
  // stale cache would keep appending to the previously resolved path.
  if (!_logFile || dirname(_logFile) !== logDir) {
    try { mkdirSync(logDir, { recursive: true }); } catch (_) { _droppedLogCount++; }
    _logFile = join(logDir, "delegation-gate.log");
  }
  return _logFile;
}

function debugFlagFile() {
  return process.env.DELEGATION_GATE_DEBUG_FILE || join(PLUGIN_DIR, ".debug");
}

function isEnvDebugEnabled() {
  const raw = (process.env.DELEGATION_GATE_DEBUG || "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

// Logging enablement: the per-gate DEBUG env var or the sentinel file
// above. A single `VAR=1 opencode` launch cannot enable logging when the
// TUI attaches to an already-running background service started without
// the var, so the on-disk sentinel — visible to every host process — is
// checked as well. DEBUG_FILE is the test seam (mirrors LOG_DIR).
// Only the values 1/true (case-insensitive) switch on via env; anything
// else (including 0/false) leaves the env signal off so the sentinel stays
// the unambiguous switch.
function isDebugEnabled() {
  if (isEnvDebugEnabled()) return true;
  try { return existsSync(debugFlagFile()); } catch (_) { return false; }
}

// Dropped-log counter: every log-seam write/mkdir failure lands here, so a
// failure is countable from the enablement state instead of vanishing.
// Never stderr — stderr bleeds into model prompt context.
let _droppedLogCount = 0;

function getDroppedLogCount() {
  return _droppedLogCount;
}

function resetDroppedLogCount() {
  _droppedLogCount = 0;
}

// Per-process load-signal sequence: every emit in this host process takes
// the next number, so two starts in the same millisecond still leave two
// distinguishable loaded lines for incident attribution.
let _loadSignalSeq = 0;

function debug(msg) {
  if (isDebugEnabled()) {
    try {
      appendFileSync(getLogFile(), `[${new Date().toISOString()}] [delegation-gate] ${msg}\n`);
    } catch (_) {
      _droppedLogCount++;
    }
  }
}

// Structured enablement snapshot: one object carrying every input the
// load-signal reports, so tests and operators read a single source instead
// of re-deriving precedence. Either signal switches on; env is reported
// first when both are present. The log-dir probe result rides along so an
// unwritable directory shows up as data, not as a missing file.
function probeLogDirWritable(logFile) {
  const dir = dirname(logFile);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { writable: false, reason: `log dir mkdir failed (${dir}): ${e.message}` };
  }
  const probe = join(dir, `.writability-probe-${process.pid}`);
  try {
    writeFileSync(probe, "");
    unlinkSync(probe);
  } catch (e) {
    return { writable: false, reason: `log dir not writable (${dir}): ${e.message}` };
  }
  return { writable: true };
}

function getEnablementState() {
  const sentinelPath = debugFlagFile();
  const logFile = getLogFile();
  let enabled = false;
  let via = "none";
  if (isEnvDebugEnabled()) {
    enabled = true;
    via = "env";
  } else {
    try {
      if (existsSync(sentinelPath)) {
        enabled = true;
        via = "sentinel";
      }
    } catch (_) {}
  }
  const probe = probeLogDirWritable(logFile);
  const state = { enabled, via, sentinelPath, logFile, logWritable: probe.writable };
  if (!probe.writable) state.reason = probe.reason;
  if (_droppedLogCount > 0) state.droppedLogs = _droppedLogCount;
  return state;
}

function getStatusFile(state) {
  return join(dirname(state.logFile), "delegation-gate.status");
}

// Always-on load-signal: overwrites the tiny status file on every load —
// even with logging off — so "loaded, logging off" reads differently from
// "not loaded". When logging is on, a timestamped pid-attributed loaded
// line is appended to the gate log, one per process start, so incident
// windows stay attributable. Write failures bump the dropped counter and
// surface on the next state read; nothing here touches stderr.
function emitLoadSignal(state) {
  const statusFile = getStatusFile(state);
  _loadSignalSeq++;
  const payload = {
    gate: "delegation-gate",
    ts: new Date().toISOString(),
    seq: _loadSignalSeq,
    pid: process.pid,
    enabled: state.enabled,
    via: state.via,
    sentinelPath: state.sentinelPath,
    logFile: state.logFile,
    logWritable: state.logWritable
  };
  if (state.reason) payload.reason = state.reason;
  if (state.droppedLogs) payload.droppedLogs = state.droppedLogs;
  try {
    writeFileSync(statusFile, JSON.stringify(payload) + "\n");
  } catch (_) {
    _droppedLogCount++;
  }
  if (state.enabled) {
    try {
      appendFileSync(state.logFile, `[${payload.ts}] [delegation-gate] gate loaded #${payload.seq} (pid ${process.pid}, via ${state.via}, status ${statusFile})\n`);
    } catch (_) {
      _droppedLogCount++;
    }
  }
}

// Startup load-signal: unconditional — a present status file proves the
// gate loaded in this host process, and the loaded line in the log (when
// enabled) pins the incident window. The sentinel file above is the
// reliable switch when client-launch env vars cannot reach an
// already-running background service.
emitLoadSignal(getEnablementState());

// Log-collapse budget (first-N-plus-count): repetitive per-call debug lines
// log the first LOG_COLLAPSE_N verbatim; the (N+1)th call logs one summary
// line carrying the running total and further calls stay silent. N is fixed
// for this gate (3). Validation-failure and error lines never route through
// here — only the high-volume tool.definition annotation repeat.
const LOG_COLLAPSE_N = 3;
const _collapseCounts = {};
function debugCollapsed(key, line) {
  _collapseCounts[key] = (_collapseCounts[key] || 0) + 1;
  const n = _collapseCounts[key];
  if (n <= LOG_COLLAPSE_N) { debug(line); return; }
  if (n === LOG_COLLAPSE_N + 1) debug(`${key}: first ${LOG_COLLAPSE_N} shown; further repeats collapsed (total ${n})`);
}
function resetLogCollapse() {
  for (const k of Object.keys(_collapseCounts)) delete _collapseCounts[k];
}

// File-only logging gated behind DELEGATION_GATE_DEBUG.
// Previously wrote to stderr which bled into user prompts; moved to file.
// Emissions are per-event and rare by nature.
//
// Write-time size-bounded retention: an advisory-warn log left unchecked
// grows across restarts, so the cap lives at this gate's record seam and
// stays honest on disk. Before appending, a log over the cap is rewritten to
// its tail (cap/2, cut only at complete-line boundaries) plus one LOG_TRIMMED
// record, keeping the newest records visible. The cap is per-gate through the
// env seam below; a rare multi-process double-trim only costs one redundant
// record, so no lock is introduced. Same file, no rotation siblings —
// siblings would be new residue the same retention effort retires.
const LOG_MAX_BYTES_DEFAULT = 2_000_000;

function logCapBytes() {
  const raw = parseInt(process.env.DELEGATION_GATE_LOG_MAX_BYTES, 10);
  return Number.isFinite(raw) && raw > 0 ? raw : LOG_MAX_BYTES_DEFAULT;
}

function trimLogTail(logFile) {
  let size;
  try {
    size = statSync(logFile).size;
  } catch (_) {
    return; // no log yet — nothing to retain
  }
  const cap = logCapBytes();
  if (size <= cap) return;
  try {
    const buf = readFileSync(logFile);
    const window = buf.subarray(Math.max(0, buf.length - Math.floor(cap / 2)));
    const boundary = window.indexOf(0x0a);
    const kept = boundary === -1 ? Buffer.alloc(0) : window.subarray(boundary + 1);
    let totalLines = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) totalLines++;
    let keptLines = 0;
    for (let i = 0; i < kept.length; i++) if (kept[i] === 0x0a) keptLines++;
    const trimLine = `[${new Date().toISOString()}] [delegation-gate] LOG_TRIMMED: kept ${kept.length} of ${buf.length}, dropped ${totalLines - keptLines} lines\n`;
    writeFileSync(logFile, Buffer.concat([kept, Buffer.from(trimLine, "utf8")]));
  } catch (_) {
    _droppedLogCount++;
  }
}

function warn(msg) {
  if (isDebugEnabled()) {
    try {
      const logFile = getLogFile();
      trimLogTail(logFile);
      appendFileSync(logFile, `[${new Date().toISOString()}] [delegation-gate] WARNING: ${msg}\n`);
    } catch (_) {
      _droppedLogCount++;
    }
  }
}

function loadConfig() {
  try {
    const configPath = join(PLUGIN_DIR, "config.json");
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    debug("Config load failed, using defaults");
    return { templatesDir: "templates" };
  }
}

function loadTemplates(config) {
  const templates = {};
  const templatesDir = config.templatesDir || "templates";

  const defaultTemplates = {
    explore: "Load the kd-system skill. Read the INTENT KD at {intent_kd}. Explore the codebase per the scope above. Produce an EXPLORATION KD at {result_kd}.",
    investigate: "Load the kd-system skill. Read the INTENT KD at {intent_kd}. Investigate the codebase per the scope above. Produce an ANALYSIS KD at {result_kd}.",
    align: "Load the kd-system skill. Read the INTENT KD at {intent_kd}. Align the requirements per the scope above. Produce a SPEC KD at {result_kd}.",
    decompose: "Load the kd-system skill. Read the INTENT KD at {intent_kd}. Decompose the project per the scope above. Produce a PLAN KD at {result_kd}.",
    swarm: "Working-tree reconciliation first: read `git status --porcelain` and confirm every cited line and file state against the working tree before the milestone acts on it. Execute ONE milestone only. Load the kd-system skill. Read the INTENT KD at {intent_kd}. Read SPEC KDs and PLAN KDs from KD PATHS. Execute the swarm phase for MILESTONE ID {milestone_id} — read the milestone's scope from its PLAN section named in KD PATHS; the dispatcher supplies state and IDs. Record the continuity choice in SCOPE — `same`, `fresh: new-task` for a first dispatch or a genuinely new task, or `fresh: <class>` naming the failure a re-dispatch recovered from — record the decision itself rather than the handle value, because the resume handle travels only as the subagent call's `sessionID` argument and the tool's resume behavior is harness-side: pass the prior call's `sessionID` to reuse the same instance for the same artifact (same RESULT KD, same milestone row, same KD amendment; including an empty result, a mid-task stop, an exhausted token budget, an idle tool-call-text stop, and a VERIFY-FAIL-reopened milestone), omit it for a genuinely new task (looping, misbehaving, stale or evicted session). Apply the artifact-identity test in the loaded `kd-system` skill under its `## Artifact Identity Test` heading: that section holds the criterion that decides whether the dispatch targets an existing artifact or a new task. Recover a failed dispatch by the class its failure text names when the host names one, recording the class in SCOPE: `session not found` means the handle is dead, so re-dispatch fresh with `fresh: session-not-found`; an agent-resolution or binding failure means the agent name resolves and the handle is not dead, so re-dispatch the same agent fresh with `fresh: agent-resolution`; a quota denial means the dispatch was refused, so retry the same handle, escalate through the Overseer when refused again, and record `fresh: quota-denied` when a fresh instance is used. A failure text that names no class, or names one that does not match what the failure did, leaves the class unidentifiable: record `fresh: unclassified`, re-dispatch the same agent fresh, and report the ambiguity through the Overseer. After each plan step, dispatch the Committer in checkpoint mode with the checkpoint field set — this dispatch is unconditional and happens whether or not the scope above mentions checkpoint fields. Produce an IMPLEMENTATION SUMMARY KD at {result_kd} using the naming convention: knowledge/impl-<milestone-id>-<descriptive-name>-<session_id>-gen{generation}.md (e.g., knowledge/impl-M4-fix-auth-flow-ses_123-gen2.md).",
    review: "Load the kd-system skill. Read the INTENT KD at {intent_kd}. Review the implementation AND run the security audit per the scope above. Produce a REVIEW KD (review findings + audit section) at {result_kd}.",
    extract: "Load the kd-system skill. Read the INTENT KD at {intent_kd}. Extract and compose the documentation per the scope above. Produce a COMPOSED KD at {result_kd}.",
    evolve: "Load the kd-system skill. Read the INTENT KD at {intent_kd}. Evolve the process per the scope above. Write the PROCESS KD and manage issues through the knowledge-gate tools (`issue_write`, `issue_move`, `issue_update`). Produce a PROCESS KD at {result_kd}.",
    checkpoint: "Load the kd-system skill. Load the committer-checkpoint skill. Create a checkpoint commit per the scope above. Write a CHECKPOINT KD at the RESULT KD path.",
    cleanup: "Load the kd-system skill. Load the committer-cleanup skill. Commit and push remaining changes per the scope above. Write a CLEANUP KD at {result_kd} using the `template-cleanup` skill to signal completion.",
    preflight: "Load the kd-system skill and the committer-preflight skill. Perform preflight checks per the scope above. Write a PREFLIGHT KD at {result_kd} using the `template-preflight` skill to signal completion."
  };

  // Committer-owned fallback headers mirror the disk templates. Cleanup and
  // checkpoint keep their no-INTENT-KD header shape (matching
  // templates/cleanup.json and templates/checkpoint.json); all other
  // modes keep the shared header with INTENT KD. Swarm carries its
  // MILESTONE ID line (matching templates/swarm.json); every mode except
  // explore carries the KD PATHS line (matching its disk template — only
  // templates/explore.json omits it). The drift-pinning test fails the suite
  // when this header diverges from any disk template header, so the fallback
  // stays single-sourced from disk. Both error
  // paths render the same header so the fallback can never drift from the
  // disk shape (the older fallback was also missing GENERATION entirely).
  //
  // The swarm fallback body carries the disk template's carrier sentence,
  // continuity vocabulary and checkpoint dispatch sentence: chosen over
  // deriving the body from the parsed template at load time, because the
  // fallback is what renders when that template file is missing or unreadable,
  // so a load-time derivation would leave nothing to fall back on. The
  // drift-pinning test compares those facts on each side, so a legitimate
  // prose edit survives while a dropped fact reds.
  const fallbackHeader = (mode) => {
    const intentKdLine = mode === "cleanup" || mode === "checkpoint" ? "" : "INTENT KD: {intent_kd}\n";
    const milestoneLine = mode === "swarm" ? "MILESTONE ID: {milestone_id}\n" : "";
    const kdPathsLine = mode === "explore" ? "" : "KD PATHS: {kd_paths}\n";
    return `DISPATCH TO: {agent}\nMODE: ${mode}\n${milestoneLine}${intentKdLine}SESSION DATE: {session_date}\nSESSION ID: {session_id}\nGENERATION: {generation}\nSCOPE: {scope}\nRESULT KD: {result_kd}\n${kdPathsLine}\n---\n\n`;
  };

  for (const [mode, content] of Object.entries(defaultTemplates)) {
    try {
      const templatePath = join(PLUGIN_DIR, templatesDir, `${mode}.json`);
      const templateData = JSON.parse(readFileSync(templatePath, "utf8"));
      if (!templateData.template || typeof templateData.template !== "string") {
        debug(`Template ${mode}: disk file missing 'template' field — using fallback`);
        templates[mode] = fallbackHeader(mode) + content;
      } else {
        debug(`Template ${mode}: loaded from disk`);
        templates[mode] = templateData.template;
      }
    } catch (e) {
      debug(`Template ${mode}: not found on disk — using fallback`);
      templates[mode] = fallbackHeader(mode) + content;
    }
  }

  return { templates, defaultTemplates, fallbackHeader };
}

// Scan a text block for structured delegation fields. Returns fields found.
// When override is true, existing field values are overwritten (used for prompt-after-description).
// A key-less line is treated as a SCOPE continuation: scopes are free-form
// prose that legitimately wraps across lines, while every other field stays
// single-line key-value. Accumulation stops at the next key-prefixed line.
function extractFromText(text, fields, override = false) {
  if (!text) return;
  let scopeActive = false;
  for (const line of text.split("\n")) {
    // Accept both "AGENT:" and "DISPATCH TO:" with optional Markdown heading prefix (##, ###, etc.)
    const agentMatch = line.match(/^(?:#{1,6}\s*)?(?:\*\*)?(AGENT|DISPATCH TO)(?:\*\*)?:\s*(.*)/i);
    if (agentMatch) {
      // Strip Markdown bold markers — agents sometimes write `**Mode:** **checkpoint**`
      if (override || !fields["agent"]) fields["agent"] = agentMatch[2].trim().replace(/\*\*/g, "").trim();
      continue;
    }
    // Match full multi-word keys (e.g. SESSION ID) as well as the
    // underscore/lowercase variants (intent_kd, session_date). The alternation
    // lists every recognized field; the key is normalized (lowercase,
    // spaces/dots → underscores) so SESSION ID → session_id.
    // Leading indentation is tolerated: optional fields carry no required-field
    // check, so a line the extractor skips renders as an empty header with no
    // error at all. Indentation must not cost a field silently.
    const match = line.match(/^[ \t]*(?:#{1,6}\s*)?(?:\*\*)?(MODE|MILESTONE[. _]ID|INTENT[. _]KD|SESSION[. _]DATE|SESSION[. _]ID|GENERATION|SCOPE|RESULT[. _]KD|KD[. _]PATHS)(?:\*\*)?:\s*(.*)/i);
    if (match) {
      let key = match[1].toLowerCase().replace(/[\s.]+/g, "_");
      const assigned = override || !fields[key];
      if (assigned) fields[key] = match[2].trim().replace(/\*\*/g, "").trim();
      // Only a SCOPE assignment opens accumulation; the next key-prefixed line closes it.
      scopeActive = assigned && key === "scope";
      continue;
    }
    if (scopeActive) {
      const continuation = line.trim();
      if (continuation) {
        fields.scope = fields.scope ? `${fields.scope}\n${continuation}` : continuation;
      }
    }
  }
}

// The delegation format hint injected into tool descriptions (injectToolDocs /
// dispatcherFormatHint) is instructional — its KEY: value lines (e.g.
// "KD PATHS: upstream KD paths, comma-separated (optional)", "RESULT KD:
// knowledge/<type>-<name>-<session_id>[-gen<N>].md (when subagent produces a
// KD)") must never be re-extracted as bogus field values on a subsequent
// dispatch. The hint is always appended at the end of the description, so
// stripping from the marker to end-of-text removes exactly the hint block.
function stripFormatHint(text) {
  if (!text) return text;
  return text.replace(/\n?Delegation Prompt Format:[\s\S]*$/, "");
}

// subagentType is the primary agent source — the Overseer puts agent in
// output.args.subagent_type, not in prompt text. Description is scanned as
// a lower-priority fallback: if prompt doesn't contain a field, try description.
// Prompt overrides description.
// Format hints (e.g. INTENT KD: knowledge/intent-<name>.md) use <name> as
// placeholder — these get overridden by any real value found in prompt, or
// accepted as-is when no prompt value exists (better than hard failure).
//
// Agent resolution: subagentType always wins when available, because it comes
// from the structured task() call args, not from free-form prompt text. This
// prevents incorrect agent values from prompt hallucinations or template
// leftovers from overriding the caller's explicit subagent_type.
function extractFieldsFromPrompt(prompt, subagentType, description) {
  const fields = {};
  if (description) extractFromText(stripFormatHint(description), fields);  // lower priority
  extractFromText(stripFormatHint(prompt), fields, true);                   // higher priority, overrides description

  // Track whether prompt explicitly contains an agent directive (DISPATCH TO: or AGENT:).
  // If not, subagent_type is the only source. If yes, subagent_type still wins when
  // available — it reflects the caller's intent, whereas prompt-extracted agent may
  // be stale text from a template or hallucination.
  const promptHasExplicitAgent = prompt && /(?:#{1,6}\s*)?(?:\*\*)?(?:AGENT|DISPATCH TO)(?:\*\*)?:/i.test(prompt);

  if (subagentType) {
    fields["agent"] = subagentType;
  } else if (!fields["agent"] && !promptHasExplicitAgent) {
    // No subagentType and no explicit agent in prompt — already undefined, will fail validation
  }
  // Fallback: extract intent_kd from prose-format prompts when structured
  // extraction missed it. Searches the full text for knowledge/intent-*.md
  // patterns associated with intent_kd keywords (not just at line starts).
  if (!fields["intent_kd"] && prompt) {
    const intentMatch = prompt.match(/(?:intent[_ ]kd|INTENT[ _]KD)\s+(?:at\s+)?(knowledge\/intent-[a-zA-Z0-9][a-zA-Z0-9_.+-]*\.md)/i);
    if (intentMatch) {
      fields["intent_kd"] = intentMatch[1];
    }
  }

  // Infer mode from natural language when no explicit MODE: field found —
  // agents sometimes write "in checkpoint mode" instead of "MODE: checkpoint".
  // Explicit MODE: always takes precedence because extractFromText runs first.
  if (!fields["mode"] && prompt) {
    for (const mode of KNOWN_MODES) {
      const pattern = new RegExp(`\\b${mode}\\b`, "i");
      if (pattern.test(prompt)) {
        fields["mode"] = mode;
        break;
      }
    }
  }
  return fields;
}

// Scope is advisory — validates quality but never blocks delegation.
// Only rejects code blocks (security concern) and absolute home paths (info leak).
function validateScope(scope) {
  if (!scope || scope.trim() === "") {
    return false;
  }
  // Code blocks in scope are a security concern — could inject instructions
  if (/```[\s\S]*?```|~~~[\s\S]*?~~~/.test(scope)) {
    return false;
  }
  // Absolute paths under /home/ leak local filesystem structure
  if (/\/home\/\S+/.test(scope)) {
    return false;
  }
  return true;
}

// Reserved KD PATHS token: expands at render time to every on-disk
// KD of the dispatching session's CURRENT lifecycle generation, so all-upstream
// dispatches are complete by construction instead of hand-enumerated (11–17 of
// 22 lifecycle KDs were routinely omitted). Exact uppercase match only.
const SESSION_KDS_TOKEN = "SESSION_KDS";

// Template sentence marking an all-upstream dispatch — only templates carrying
// it get the under-enumeration advisory. Subset templates (swarm's SPEC+PLAN,
// review's SPEC+PLAN+IMPL) are legitimate partial lists and stay silent.
const ALL_UPSTREAM_KD_SENTENCE = "Read all upstream KDs";

function getKnowledgeDir() {
  // Same project-root seam precedence as protocol-gate/knowledge-gate so every
  // plugin resolves one lifecycle's KDs to the same directory.
  if (process.env.PROTOCOL_GATE_KNOWLEDGE_DIR) {
    return resolve(process.env.PROTOCOL_GATE_KNOWLEDGE_DIR);
  }
  if (process.env.KNOWLEDGE_GATE_PROJECT_ROOT) {
    return join(resolve(process.env.KNOWLEDGE_GATE_PROJECT_ROOT), "knowledge");
  }
  return join(process.cwd(), "knowledge");
}

// Current lifecycle generation for a session — direct read of protocol-gate
// state (same file and seam the GENERATION fallback uses). Returns null when
// unresolvable; callers then match the legacy bare filename form only.
function resolveLifecycleGeneration(sessionId) {
  if (!sessionId) return null;
  try {
    const stateDir = process.env.PROTOCOL_GATE_STATE_DIR || join(PLUGIN_DIR, "..", "protocol-gate", ".state");
    const stateData = JSON.parse(readFileSync(join(stateDir, `.protocol-state-${sessionId}.json`), "utf8"));
    if (stateData.generation !== undefined) return String(stateData.generation);
  } catch (_) {}
  return null;
}

// All on-disk KDs of a session's lifecycle at the given generation — single
// top-level readdir, no recursive walk. Generation is taken from each FILENAME;
// generation 0 (and unresolvable generation) additionally matches the legacy
// bare form without a -gen suffix, mirroring injectToolDocs' precedent.
function listSessionKdPaths(sessionId, generation) {
  let files;
  try { files = readdirSync(getKnowledgeDir()); } catch (_) { return []; }
  const gen = generation === null || generation === undefined || generation === "" ? "0" : String(generation);
  const escaped = sessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const genForm = new RegExp(`^(?:.+)-${escaped}-gen(\\d+)\\.md$`);
  const legacyForm = new RegExp(`^(?:.+)-${escaped}\\.md$`);
  return files
    .filter(f => {
      const m = f.match(genForm);
      if (m) return m[1] === gen;
      return gen === "0" && legacyForm.test(f);
    })
    .sort()
    .map(f => `knowledge/${f}`);
}

// Expands SESSION_KDS within a KD PATHS value. Literal paths keep their listed
// order; expanded entries append in sorted order; duplicates collapse. An empty
// result renders as today's absent-field behavior (renderTemplate drops the
// header line and read sentence when kd_paths is falsy).
function expandKdPaths(kdPathsValue, sessionId, generation) {
  const literals = [];
  let hasToken = false;
  for (const raw of kdPathsValue.split(",")) {
    const p = raw.trim();
    if (!p) continue;
    if (p === SESSION_KDS_TOKEN) { hasToken = true; continue; }
    if (!literals.includes(p)) literals.push(p);
  }
  if (!hasToken) return { value: literals.join(", "), hasToken, listedCount: literals.length };
  const merged = [...literals];
  for (const p of listSessionKdPaths(sessionId, generation)) {
    if (!merged.includes(p)) merged.push(p);
  }
  return { value: merged.join(", "), hasToken, listedCount: merged.length };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A retired artifact is one whose frontmatter marks it superseded or
// abandoned: status superseded/abandoned, a non-null superseded_by, or an
// explicit abandonment flag. Retired artifacts are not live evidence for a
// continuity choice, so the advisory treats them as absent.
function isRetiredArtifact(content) {
  const block = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!block) return false;
  const field = (name) => {
    const match = block[1].match(new RegExp(`^${name}\\s*:\\s*(.*)$`, "mi"));
    return match ? match[1].trim().replace(/^["']|["']$/g, "") : null;
  };
  const status = (field("status") || "").toLowerCase();
  if (status === "superseded" || status === "abandoned") return true;
  const supersededBy = (field("superseded_by") || "").toLowerCase();
  if (supersededBy && supersededBy !== "null" && supersededBy !== "~" && supersededBy !== "none") return true;
  const abandoned = (field("abandoned") || "").toLowerCase();
  return abandoned === "true" || abandoned === "yes" || abandoned === "1";
}

// Canonical identity for continuity comparison: an impl KD keys on the SWARM
// registry row's milestone token, every other KD type on its fixed naming
// stem. Raw path strings are never compared, so one artifact dispatched under
// a different descriptive name still resolves to the same identity.
function canonicalArtifactKey(kdPath, sessionId, milestoneId) {
  const file = String(kdPath).split(/[\\/]/).pop() || "";
  let stem = file.replace(/\.md$/i, "");
  if (sessionId) {
    stem = stem.replace(new RegExp(`-${escapeRegExp(sessionId)}(?:-gen\\d+)?$`, "i"), "");
  }
  stem = stem.replace(/-gen\d+$/i, "");
  const lower = stem.toLowerCase();
  if (lower.startsWith("impl-")) {
    const rest = lower.slice("impl-".length);
    const milestone = String(milestoneId || "").toLowerCase();
    if (milestone && rest.startsWith(`${milestone}-`)) return `impl:${milestone}`;
    return `impl:${rest.split("-")[0]}`;
  }
  return lower;
}

// Returns the on-disk path of a live current-session/current-generation
// artifact matching the RESULT KD's canonical identity, or null when the
// canonical artifact is absent or only retired versions exist.
function findLiveCanonicalArtifact(resultKd, sessionId, generation, milestoneId) {
  if (!resultKd || !sessionId) return null;
  const wanted = canonicalArtifactKey(resultKd, sessionId, milestoneId);
  for (const kdPath of listSessionKdPaths(sessionId, generation)) {
    if (canonicalArtifactKey(kdPath, sessionId, milestoneId) !== wanted) continue;
    let content;
    try {
      content = readFileSync(join(getKnowledgeDir(), kdPath.split("/").pop()), "utf8");
    } catch (_) {
      continue;
    }
    if (!isRetiredArtifact(content)) return kdPath;
  }
  return null;
}

// Compares the SCOPE continuity token against result_kd existence at the
// current session/generation. Advisory only: returns the gate-record strings
// to warn with, and never refuses a dispatch. A `fresh: new-task` token beside
// a live canonical artifact, or a `same` token beside an absent or retired
// one, is the mismatch the artifact-identity test decides.
function continuityAdvisoryFindings(fields, generation) {
  const scope = fields.scope || "";
  const freshNewTask = /\bfresh:\s*new-task\b/i.test(scope);
  const sameToken = /\bcontinuity\b[^.\n]{0,40}?\bsame\b/i.test(scope);
  if (!fields.result_kd || !fields.session_id || (!freshNewTask && !sameToken)) return [];
  const live = findLiveCanonicalArtifact(fields.result_kd, fields.session_id, generation, fields.milestone_id);
  if (freshNewTask && live) {
    return [
      `CONTINUITY ADVISORY: SCOPE records \`fresh: new-task\` but a live current-session/current-generation artifact exists at the canonical name (${live}) — the artifact-identity test decides continuity \`same\` for a live artifact; dispatch proceeds`,
    ];
  }
  if (sameToken && !live) {
    return [
      `CONTINUITY ADVISORY: SCOPE records \`same\` but no live current-session/current-generation artifact exists at the canonical name for ${fields.result_kd} — the artifact-identity test decides \`fresh: new-task\` for an absent or retired artifact; dispatch proceeds`,
    ];
  }
  return [];
}

function validateKDPath(path) {
  // Accept knowledge/<name>.md where name may contain letters, digits, hyphens,
  // underscores, dots, and slashes (subdirectory paths). Reject globs (*),
  // absolute paths, and traversal paths (../).
  // Normalize backslashes to forward slashes for cross-platform compatibility.
  const normalized = path.replace(/\\/g, "/");
  return /^knowledge\/[a-zA-Z0-9][a-zA-Z0-9_./+-]*\.md$/.test(normalized);
}

function detectCodeBlocks(prompt) {
  return /```[\s\S]*?```|~~~[\s\S]*?~~~/.test(prompt);
}

function detectForeignPaths(prompt) {
  const lines = prompt.split("\n");
  for (const line of lines) {
    const trimmed = line.trim().replace(/\\/g, "/");
    if (!trimmed || /^(?:\*\*)?(AGENT|DISPATCH TO|MODE|MILESTONE[. _]ID|INTENT[. _]KD|SESSION[. _]DATE|SESSION[. _]ID|GENERATION|SCOPE|RESULT[. _]KD|KD[. _]PATHS)(?:\*\*)?:/i.test(trimmed)) continue;
    if (/^knowledge\/[a-zA-Z0-9][a-zA-Z0-9_.+-]*\.md$/i.test(trimmed)) continue;
    if (/^\//.test(trimmed)) return true;
    // Drive-letter paths are normalized to forward slashes above (C:\Windows →
    // C:/Windows), so match the normalized form.
    if (/^[A-Z]:\//.test(trimmed)) return true;
    if (/\.\.[\/\\]/.test(trimmed)) return true;
    // Reject glob patterns only on path-bearing lines. A `*` in arbitrary
    // prose (e.g. "update the agents/*.md files") is a mention, not a foreign
    // path — only a line that is itself a path (starts with a path prefix) is
    // a genuine glob path (e.g. knowledge/*.md) and is rejected.
    if (/\*/.test(trimmed) && /^(knowledge\/|\/|[A-Z]:\/)|\.\.[\/\\]/.test(trimmed)) return true;
    // Allow lines containing knowledge/ paths (positive whitelist)
    // This handles KD paths embedded in body text from template rendering or agent text,
    // including subdirectory paths under knowledge/issues/
    if (/^knowledge\//i.test(trimmed)) continue;
  }
  return false;
}

function isBareKDPath(prompt) {
  // Normalize backslashes to forward slashes for cross-platform compatibility.
  const normalized = prompt.trim().replace(/\\/g, "/");
  return /^knowledge\/[a-zA-Z0-9][a-zA-Z0-9_.+-]*\.md$/.test(normalized);
}

// Collects every MILESTONE ID field value from a prompt — one entry per
// `MILESTONE ID:` / `MILESTONE_ID:` line, with Markdown bold markers stripped.
// Mirrors protocol-gate's collectMilestoneIds so both gates agree on
// cardinality. A comma inside a single value means multiple milestones were
// crammed into one field; both cases are rejected as MULTI_MILESTONE.
// Leading indentation is tolerated for the same reason the field extractor
// tolerates it: the cardinality check and the field matcher read one grammar.
function collectMilestoneIds(prompt) {
  if (typeof prompt !== "string") return [];
  const ids = [];
  for (const line of prompt.split("\n")) {
    const match = line.match(/^[ \t]*(?:#{1,6}\s*)?(?:\*\*)?MILESTONE[. _]ID(?:\*\*)?:\s*(.*)/i);
    if (match) {
      const value = match[1].trim().replace(/\*\*/g, "").trim();
      if (value) ids.push(value);
    }
  }
  return ids;
}

// Detects literal placeholder patterns that pass structural extraction but are
// meaningless: brace placeholders ({scope}, {result_kd}) AND whole-value
// angle-bracket placeholders (<mode>, <session-id>, <optional context>) leaked
// from format hints. Whole-value semantics only — `knowledge/<type>-<name>.md`
// and `Implement <x> in <y>` (not wholly bracketed) render as prose and are
// handled by validateKDPath where they matter.
function containsPlaceholder(value) {
  const v = value.trim();
  return /^\{[a-zA-Z_][a-zA-Z0-9_]*\}$/.test(v) || /^<[^<>]+>$/.test(v);
}

// Extracts the milestone token from a swarm result KD path per the
// milestone-scoped impl naming contract `impl-<milestone-id>-<name>-<session>[-gen{N}].md`.
// When a known milestone ID is provided, the name portion after `impl-` must
// start with `<milestoneId>-` (case-insensitive) — this is what lets hyphenated
// milestone IDs (e.g. `M-core`) survive extraction, since the legacy first-token
// split truncates them to `M`. On a prefix match the filename's own token is
// returned (filename casing preserved); on mismatch the legacy first-token is
// used. Without a known ID the legacy first-token behavior is unchanged.
// Returns null when the path is not an impl KD at all.
function extractMilestoneTokenFromResultKd(resultKd, milestoneId) {
  if (typeof resultKd !== "string") return null;
  const base = resultKd.replace(/\\/g, "/").split("/").pop();
  if (!/^impl-/i.test(base)) return null;
  const name = base.replace(/\.md$/, "");
  const namePortion = name.replace(/^impl-/i, "");
  if (typeof milestoneId === "string" && milestoneId.length > 0) {
    const prefix = `${milestoneId}-`;
    if (namePortion.toLowerCase().startsWith(prefix.toLowerCase())) {
      return namePortion.slice(0, milestoneId.length) || null;
    }
  }
  return namePortion.split("-")[0] || null;
}

function renderTemplate(template, fields) {
  let result = template;
  for (const [key, value] of Object.entries(fields)) {
    // Function replacement avoids $-special-character interpretation in replacement strings
    result = result.replace(new RegExp(`\\{${key}\\}`, "g"), () => value);
  }
  // Strip unresolved placeholders (e.g. {scope} when scope wasn't provided)
  result = result.replace(/\{[a-zA-Z_][a-zA-Z0-9_]*\}/g, "");
  // KD PATHS is optional — when kd_paths is falsy, drop the
  // `KD PATHS:` header line and the "Read ... from KD PATHS." body sentence so
  // preflight/checkpoint/cleanup dispatches without upstream paths render no
  // empty header and no dangling read instruction. When kd_paths is present,
  // no post-processing — legitimate modes (swarm, review, investigate, ...)
  // keep the header and sentence unchanged. One generic path, no per-template
  // text forks.
  if (!fields.kd_paths) {
    result = result.replace(/^KD PATHS:.*$/m, "");
    result = result.replace(/Read [^.]*KD PATHS[^.]*\./g, "");
  }
  return result;
}

// Dispatcher-visible delegation format hint. The tool.definition hook
// annotates the task tool description so the dispatching agent sees the
// KEY: value-in-prompt rule BEFORE composing — closing the audience/timing
// gap where injectToolDocs' hint lands only in the subagent-facing description
// after compose. Mirrors protocol-gate's tool.definition pattern.
// The hint is mode-agnostic — it is injected before the dispatch mode is
// known — so the swarm MILESTONE ID line carries the "(swarm mode only)"
// qualifier (mirroring injectToolDocs' swarm-only line placement right after
// MODE), and the KD PATHS line documents the comma-separated convention the
// validation split() expects.
// The hint values are bracket-free instructional wording — a literal
// angle-bracket placeholder (<session-id>) copied verbatim from the hint used
// to be captured by extraction as a field value and leak into the rendered
// prompt. Instructional wording can be copied safely; the retained RESULT KD
// template form (knowledge/<type>-<name>-<session_id>[-gen<N>].md) is
// deliberately kept because it is not a standalone whole-value <...> line and
// fails validateKDPath loudly if copied verbatim.
function dispatcherFormatHint() {
  return `
Delegation Prompt Format:
Put delegation fields as KEY: value lines INSIDE the prompt parameter, one per line:
DISPATCH TO: agent name (e.g. explorer)
MODE: delegation mode (e.g. explore)
MILESTONE ID: milestone id — swarm mode only, exactly one, required
SESSION DATE: today's date (e.g. 2026-08-08)
SESSION ID: your session id (e.g. ses_abc)
GENERATION: the lifecycle generation number
SCOPE: optional context
RESULT KD: knowledge/<type>-<name>-<session_id>[-gen<N>].md (when subagent produces a KD)
KD PATHS: upstream KD paths, comma-separated (optional)
SESSION ID is the lifecycle session (auto-fallback); the subagent call's \`sessionID\` argument is the resume handle — pass the prior call's \`sessionID\` to reuse an instance, or omit it for a fresh one. The tool's use of that handle is harness-side.
`;
}

function injectToolDocs(output, agentName, mode, generation) {
  const today = new Date().toISOString().slice(0, 10);
  const displayAgent = agentName || "explorer";
  const displayMode = mode || "explore";
  // Generation suffix: when a lifecycle generation is known, KD names carry
  // `-gen{N}` after the session ID so stale prior-lifecycle KDs never match.
  // Generation 0 / unknown keeps the legacy bare suffix.
  const genSuffix = generation !== undefined && generation !== "" ? `-gen${generation}` : "";
  // MODE_TO_KD_PREFIXES maps current mode to its KD type prefix(es) — only the relevant
  // entry is injected so the LLM sees only the naming convention for this dispatch.
  // Genuine variables use parenthetical wording ((your session id), (optional
  // context)) instead of angle-bracket placeholders — a literal <...> copied
  // from this hint was captured by extraction as a field value. Only the
  // RESULT KD example paths retain <name>-<session_id> components: those lines
  // are not whole-value placeholders.
  const modePrefixes = MODE_TO_KD_PREFIXES[displayMode] || ["<type>"];
  // Swarm result KDs carry the dispatched milestone as the first token after
  // impl- — knowledge/impl-<milestone-id>-<name>-... Only
  // injected for swarm so other modes don't see the contract they must not use.
  const milestoneToken = displayMode === "swarm" ? "<milestone-id>-" : "";
  const resultKdExamples = modePrefixes
    .map(p => `knowledge/${p}-${milestoneToken}<name>-<session_id>${genSuffix}.md`)
    .join(", ");
  // Swarm dispatches carry exactly one MILESTONE ID — the structural field the
  // protocol-gate registry transition keys on. Only injected for swarm
  // so other modes don't see a field they must not include.
  const milestoneLine = displayMode === "swarm" ? "MILESTONE ID: (exactly one, required for swarm)\n" : "";
  const formatHint = `
Delegation Prompt Format:
DISPATCH TO: ${displayAgent}
MODE: ${displayMode}
${milestoneLine}INTENT KD: knowledge/intent-(name).md
SESSION DATE: ${today}
SESSION ID: (your session id)
GENERATION: (the lifecycle generation number)
SCOPE: (optional context)
RESULT KD: ${resultKdExamples} (when subagent produces a KD)
SESSION ID is the lifecycle session (auto-fallback); the subagent call's \`sessionID\` argument is the resume handle — pass the prior call's \`sessionID\` to reuse an instance, or omit it for a fresh one. The tool's use of that handle is harness-side.

RESULT KD Naming Convention${modePrefixes.length > 1 ? "s" : ""}:
- ${displayMode}: ${resultKdExamples}
`;

  if (!output.args) output.args = {};
  if (!output.args.description?.includes("Delegation Prompt Format:")) {
    output.args.description = (output.args.description || "") + formatHint;
  }
}

async function delegationGateServer(input, options) {
    // Re-emit the load-signal per server instance: the module-level emit ran
    // with import-time env, while test seams (and host restarts) bind later.
    // Overwrites the same status file with freshly resolved paths.
    emitLoadSignal(getEnablementState());
    const config = loadConfig();
    const { templates, defaultTemplates, fallbackHeader } = loadTemplates(config);

    debug(`Loaded config: templatesDir=${config.templatesDir || "templates"}`);
    debug(`Loaded ${Object.keys(templates).length} templates: ${Object.keys(templates).join(", ")}`);

    // --- Hook: tool.execute.before ---
    async function toolExecuteBefore(hookInput, output) {
      const { tool, sessionID, callID } = hookInput;
      // opencode API: tool args live on output.args, not input.args
      const args = output.args || {};

      if (!isSubagentTool(tool)) return;

      debug(`tool.execute.before: subagent tool — processing delegation prompt`);

      // Capture original description before injectToolDocs appends format hint
      const prompt = args?.prompt || "";
      // The Overseer puts agent in subagent_type (V1) or agent (V2), not in
      // prompt text — pass as fallback. Explicit subagent_type still wins.
      const subagentType = args?.subagent_type || args?.agent || "";
      const description = args?.description || "";

      // Log raw inputs before any mutation — critical for debugging delegation failures.
      // The debug channel writes to the plugin's log file, and only while the plugin's
      // debug switch is on.
      debug(`RAW PROMPT (${prompt.length} chars): ${prompt}`);
      debug(`RAW DESCRIPTION (${description.length} chars): ${description}`);
      debug(`RAW SUBAGENT_TYPE: ${subagentType}`);

      if (isBareKDPath(prompt)) {
        debug(`VALIDATION FAILED: bare KD path without structured fields`);
        throw new DelegationGateError(ERRORS.BARE_KD_PATH.code, ERRORS.BARE_KD_PATH.message, ERRORS.BARE_KD_PATH.guidance);
      }

      if (detectCodeBlocks(prompt)) {
        debug(`VALIDATION FAILED: code blocks detected in prompt`);
        throw new DelegationGateError(ERRORS.CODE_BLOCK.code, ERRORS.CODE_BLOCK.message, ERRORS.CODE_BLOCK.guidance);
      }

      if (detectForeignPaths(prompt)) {
        debug(`VALIDATION FAILED: foreign paths detected in prompt`);
        throw new DelegationGateError(ERRORS.FOREIGN_PATH.code, ERRORS.FOREIGN_PATH.message, ERRORS.FOREIGN_PATH.guidance);
      }

      const fields = extractFieldsFromPrompt(prompt, subagentType, description);

      // Resume-handle guard: the handle lives only on the subagent call's
      // `sessionID` argument, and a handle equal to the dispatching SESSION ID
      // is the lifecycle session standing where a resume handle belongs.
      // Reject with reuse guidance and forward nothing — unknown handles still
      // pass through verbatim; the self-session mixup stops here. The hook
      // sessionID covers prompts that omit the SESSION ID line, so the mixup
      // stops in both spellings.
      const resumeHandle = output.args?.sessionID;
      const dispatchSessionId = fields.session_id || sessionID;
      if (resumeHandle && dispatchSessionId && resumeHandle === dispatchSessionId) {
        debug(`VALIDATION FAILED: resume handle equals dispatching SESSION ID`);
        throw new DelegationGateError(ERRORS.INVALID_TASK_ID.code, `${ERRORS.INVALID_TASK_ID.message} (SESSION ID ${dispatchSessionId}, resume handle ${resumeHandle}) — ${ERRORS.INVALID_TASK_ID.guidance}`, ERRORS.INVALID_TASK_ID.guidance);
      }

      // session_id from opencode hook input — fills {session_id} when prompt omits SESSION ID:
      if (!fields["session_id"] && sessionID) {
        fields["session_id"] = sessionID;
      }

      // generation from protocol-gate state file — fills {generation} when the
      // prompt omits GENERATION. Mirrors the SESSION ID fallback above;
      // saveState always writes generation, so an active session has a value.
      // The state dir follows protocol-gate's PROTOCOL_GATE_STATE_DIR seam so
      // isolated test runs never race on the real .state dir.
      if (!fields["generation"] && sessionID) {
        try {
          const stateDir = process.env.PROTOCOL_GATE_STATE_DIR || join(PLUGIN_DIR, "..", "protocol-gate", ".state");
          const statePath = join(stateDir, `.protocol-state-${sessionID}.json`);
          const stateData = JSON.parse(readFileSync(statePath, "utf8"));
          if (stateData.generation !== undefined) {
            fields["generation"] = String(stateData.generation);
            debug(`GENERATION fallback: read generation=${stateData.generation} from protocol-gate state`);
          }
        } catch (_) {
          debug(`GENERATION fallback: no protocol-gate state file for ${sessionID}`);
        }
      }

      // scope is optional — provides domain context but doesn't block delegation
      // intent_kd is not required for the committer-owned modes (checkpoint,
      // cleanup) — their templates render no INTENT KD reference, so requiring
      // the field serves no purpose. Only non-committer modes need intent_kd
      // to identify the upstream KD. Tree state lives in the tree: the gate
      // requires only the fields every dispatch can be checked against, and
      // the implementing agent reconciles the working tree on its first step.
      const requiredFields = ["agent", "mode", "session_date"];
      if (fields.mode?.toLowerCase() !== "checkpoint" && fields.mode?.toLowerCase() !== "cleanup") {
        requiredFields.push("intent_kd");
      }
      debug(`Extracted fields: ${Object.keys(fields).join(", ")}`);

      // Reject literal placeholder patterns (e.g. {scope}, {result_kd}) — these indicate
      // the Overseer failed to substitute values into the delegation prompt.
      for (const [key, value] of Object.entries(fields)) {
        if (containsPlaceholder(value)) {
          debug(`VALIDATION FAILED: field '${key}' contains unresolved placeholder '${value}'`);
          throw new DelegationGateError(ERRORS.MISSING_STRUCTURED_FIELDS.code, `Field '${key}' contains unresolved placeholder '${value}'`, `Replace placeholder values with actual values — fields are KEY: value lines in the prompt parameter`);
        }
      }

      for (const field of requiredFields) {
        // Empty or whitespace-only counts as missing: the extractor trims, so
        // `SESSION DATE:` with no value lands here as "" and must not pass.
        const value = fields[field];
        if (value === undefined || value === null || String(value).trim() === "") {
          debug(`VALIDATION FAILED: missing required field '${field}'`);
          throw new DelegationGateError(ERRORS.MISSING_STRUCTURED_FIELDS.code, ERRORS.MISSING_STRUCTURED_FIELDS.message, ERRORS.MISSING_STRUCTURED_FIELDS.guidance);
        }
      }

      // Scope validation — advisory only, never blocks delegation
      if (fields.scope !== undefined && !validateScope(fields.scope)) {
        debug(`WARNING: scope validation failed (len=${fields.scope.length}, content='${fields.scope}') — proceeding anyway`);
      }

      // SWARM mode multi-milestone scope warning — large plans overload
      // artisan context. Advisory only: warns but does not block delegation.
      // The structural fix (one artisan per milestone) requires Pathfinder to
      // produce milestone-scoped plans.
      if (fields.mode?.toLowerCase() === "swarm" && fields.scope) {
        if (/M\d+.*M\d+|milestones?\s*\d[\s,]*\d/i.test(fields.scope)) {
          debug(`WARNING: SWARM mode scope references multiple milestones — artisan overload risk. Consider one artisan per milestone.`);
        }
      }

      // Validate result_kd only when provided — falsy check treats "" same as omitted
      if (fields.result_kd && !validateKDPath(fields.result_kd)) {
        debug(`VALIDATION FAILED: invalid result KD path '${fields.result_kd}'`);
        throw new DelegationGateError(ERRORS.INVALID_RESULT_KD.code, ERRORS.INVALID_RESULT_KD.message, ERRORS.INVALID_RESULT_KD.guidance);
      }

      if (fields.kd_paths) {
        const paths = fields.kd_paths.split(",").map(p => p.trim()).filter(Boolean);
        for (const path of paths) {
          // Reserved expansion token — exact-match validated here, expanded
          // after template lookup; literal entries stay strictly validated.
          if (path === SESSION_KDS_TOKEN) continue;
          if (!validateKDPath(path)) {
            debug(`VALIDATION FAILED: invalid KD path '${path}'`);
            throw new DelegationGateError(ERRORS.FOREIGN_PATH.code, ERRORS.FOREIGN_PATH.message, ERRORS.FOREIGN_PATH.guidance);
          }
        }
      }

      debug(`ALLOW delegation: agent=${fields.agent} mode=${fields.mode} intent_kd=${fields.intent_kd} result_kd=${fields.result_kd}`);

      // Inject format hint after field extraction — mode is now available
      injectToolDocs(output, fields.agent, fields.mode, fields.generation);

      const template = templates[fields.mode?.toLowerCase()];
      if (!template) {
        debug(`VALIDATION FAILED: no template found for mode '${fields.mode}'`);
        throw new DelegationGateError(ERRORS.MISSING_STRUCTURED_FIELDS.code, `No template found for mode: ${fields.mode}`, "Check plugins/delegation-gate/templates directory");
      }

      // KD-producing modes must have result_kd — without it, templates render empty path "at ."
      if (KD_PRODUCING_MODES.includes(fields.mode?.toLowerCase()) && !fields.result_kd) {
        debug(`VALIDATION FAILED: KD-producing mode '${fields.mode}' requires result_kd`);
        throw new DelegationGateError(ERRORS.MISSING_RESULT_KD.code, ERRORS.MISSING_RESULT_KD.message, ERRORS.MISSING_RESULT_KD.guidance);
      }

      // Swarm dispatches require exactly one valid MILESTONE ID. Runs after
      // the result_kd check so a missing result_kd reports the more specific
      // error first. Multiple milestones in one dispatch are rejected
      // structurally (MULTI_MILESTONE) instead of warned about — the advisory
      // regex only caught prose references, never enforced anything.
      if (fields.mode?.toLowerCase() === "swarm") {
        const milestoneIds = collectMilestoneIds(prompt);
        if (milestoneIds.length === 0) {
          debug(`VALIDATION FAILED: swarm mode requires MILESTONE ID`);
          throw new DelegationGateError(ERRORS.MISSING_STRUCTURED_FIELDS.code, ERRORS.MISSING_STRUCTURED_FIELDS.message, "Include exactly one MILESTONE ID: <milestone-id> field in swarm dispatches");
        }
        if (milestoneIds.length > 1 || /,/.test(milestoneIds[0])) {
          debug(`VALIDATION FAILED: multiple milestones in single swarm dispatch: ${JSON.stringify(milestoneIds)}`);
          throw new DelegationGateError(ERRORS.MULTI_MILESTONE.code, ERRORS.MULTI_MILESTONE.message, ERRORS.MULTI_MILESTONE.guidance);
        }
        const milestoneId = milestoneIds[0];
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(milestoneId)) {
          debug(`VALIDATION FAILED: invalid MILESTONE ID format '${milestoneId}'`);
          throw new DelegationGateError(ERRORS.INVALID_MILESTONE_ID.code, ERRORS.INVALID_MILESTONE_ID.message, ERRORS.INVALID_MILESTONE_ID.guidance);
        }
        fields["milestone_id"] = milestoneId;
        debug(`ALLOW swarm dispatch for milestone: ${milestoneId}`);

        // The swarm result KD must be milestone-scoped — the first token after
        // impl- is the dispatched milestone ID. This naming is the check-off
        // contract the protocol-gate reads back: the impl KD on disk is the
        // verifiable evidence of the milestone's completion. Matching is
        // case-insensitive so a lowercase milestone token satisfies the
        // uppercase milestone ID.
        if (fields.result_kd) {
          const resultToken = extractMilestoneTokenFromResultKd(fields.result_kd, milestoneId);
          if (!resultToken || resultToken.toLowerCase() !== milestoneId.toLowerCase()) {
            debug(`VALIDATION FAILED: swarm result KD '${fields.result_kd}' does not carry milestone '${milestoneId}'`);
            throw new DelegationGateError(ERRORS.RESULT_KD_MILESTONE_MISMATCH.code, ERRORS.RESULT_KD_MILESTONE_MISMATCH.message, ERRORS.RESULT_KD_MILESTONE_MISMATCH.guidance);
          }
        }
      }

      debug(`Rendering template for mode='${fields.mode}', agent='${fields.agent}'`);

      // Expand the reserved SESSION_KDS token at render time and
      // advise on under-enumerated all-upstream dispatches. Runs after
      // validation so literal-path strictness is unchanged; the advisory is
      // non-blocking. SESSION_KDS lists are exempt from the advisory —
      // they enumerate every current-generation KD, so a shortfall is
      // impossible by construction.
      if (fields.kd_paths) {
        const generation = fields.generation !== undefined && fields.generation !== ""
          ? fields.generation
          : resolveLifecycleGeneration(fields.session_id);
        const expanded = expandKdPaths(fields.kd_paths, fields.session_id, generation);
        fields.kd_paths = expanded.value;
        if (!expanded.hasToken && fields.session_id && template.includes(ALL_UPSTREAM_KD_SENTENCE)) {
          const onDiskCount = listSessionKdPaths(fields.session_id, generation).length;
          if (expanded.listedCount < onDiskCount) {
            warn(`KD PATHS under-enumeration: ${expanded.listedCount} listed vs ${onDiskCount} on-disk lifecycle KDs for ${fields.session_id} — pass SESSION_KDS to enumerate every current-generation KD`);
          }
        }
      }

      // Continuity-token advisory: compare the SCOPE continuity choice with the
      // canonical artifact's on-disk state at the current session and
      // generation. Non-blocking — a disagreeing token logs a gate record and
      // the dispatch proceeds.
      if (fields.result_kd && fields.session_id) {
        const continuityGeneration = fields.generation !== undefined && fields.generation !== ""
          ? fields.generation
          : resolveLifecycleGeneration(fields.session_id);
        for (const finding of continuityAdvisoryFindings(fields, continuityGeneration)) {
          warn(finding);
        }
      }

      const rendered = renderTemplate(template, fields);
      output.args.prompt = rendered;
      debug(`Prompt rendered successfully (${rendered.length} chars)`);
    }

    // --- Hook: tool.definition ---
    // Annotate the task tool definition so the format hint is visible to the
    // dispatcher before composing. Dedupe guard: never show the hint twice on
    // one surface — injectToolDocs applies the same includes() guard to the
    // subagent-facing description after compose.
    async function toolDefinition(input, output) {
      const { toolID } = input;
      if (!isSubagentTool(toolID)) return;
      if (output.description?.includes("Delegation Prompt Format:")) return;
      output.description = (output.description || "") + dispatcherFormatHint();
      debugCollapsed("tool-definition-annotated", `tool.definition: annotated subagent tool description with delegation format hint`);
    }

    return {
      "tool.execute.before": toolExecuteBefore,
      "tool.definition": toolDefinition,
      // Test-access properties
      DelegationGateError,
      ERRORS,
      templates,
      // Fallback-template single-source seam: the in-code fallbacks pinned
      // against the disk templates by the drift-pinning test, plus the
      // log-collapse counter reset so collapse tests start from zero.
      defaultTemplates,
      fallbackHeader,
      resetLogCollapse,
      // Enablement introspection: structured state, load-signal trigger,
      // status-file path, writability probe, and the dropped-write counter
      // so the standing suite reads behavior off the public surface.
      getEnablementState,
      emitLoadSignal,
      getStatusFile,
      probeLogDirWritable,
      getDroppedLogCount,
      resetDroppedLogCount
    };
  }

  // --- V2 entrypoint (OpenCode V2 requires id + setup/effect) ---
  // Reuses the V1 server() closure above so delegation logic stays single-source.
  async function delegationGateSetup(ctx) {
    const v1 = await delegationGateServer(
      { directory: ctx?.location?.directory },
      ctx?.options
    );
    await ctx.tool.hook("execute.before", async (event) => {
      // V2 event shape carries args on event.input (tests) or event.args;
      // the call id arrives as callID (server) or id (trace replay).
      const args = event?.input ?? event?.args;
      if (!args || typeof args !== "object") return;
      if (!isSubagentTool(event?.tool)) return;
      // Pass the original object through (not a copy) so prompt rendering
      // is visible on the caller's reference as well as event.input/args.
      const v1Out = { args };
      await v1["tool.execute.before"]?.(
        { tool: event?.tool, sessionID: event?.sessionID, callID: event?.callID ?? event?.id },
        v1Out
      );
      if (event && "input" in event) event.input = v1Out.args;
      if (event && "args" in event) event.args = v1Out.args;
    });
    // subagent-tool format hint: V1 tool.definition is async, so apply it in the
    // async context hook (transform callbacks must stay synchronous).
    // Handles both `subagent` (V2) and legacy `task` (V1) tool keys.
    const annotateTaskTool = async (event) => {
      try {
        const key = event?.tools?.subagent ? "subagent" : (event?.tools?.task ? "task" : null);
        if (!key) return;
        const current = event.tools[key];
        if (!current) return;
        const output = { description: current.description };
        await v1["tool.definition"]?.({ toolID: key }, output);
        if (output.description && output.description !== current.description) {
          event.tools[key] = { ...current, description: output.description };
        }
      } catch {}
    };
    // Session hooks are optional in minimal hosts (e.g. unit tests that only
    // capture tool hooks) — a missing session domain must not fail setup.
    try { await ctx.session.hook("context", annotateTaskTool); } catch {}
    try { await ctx.session.hook("compaction", annotateTaskTool); } catch {}
    try { await ctx.session.hook("generate", annotateTaskTool); } catch {}
  }

  export default {
    id: "delegation-gate",
    setup: delegationGateSetup,
    server: delegationGateServer,
  };
