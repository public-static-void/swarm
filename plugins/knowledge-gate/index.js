// Knowledge-Gate Plugin — persistent memory search + issue tracking
//
// Hooks: chat.params, tool.definition,
//        experimental.chat.system.transform
// Scope: Scribe (memory writes), Habit Builder (issue detection),
//        all agents (memory_search queries), Overseer (open issue surfacing)
//
// Provides three capabilities:
// 1. memory_search tool — agents query knowledge/memory/ for prior insights
// 2. Issue scanning — detects high-severity open issues during EVOLVE phase,
//    triggers backward transitions via protocol-gate
// 3. Issue surfacing — scans knowledge/issues/ for open items in every phase
//    and appends the Triage-Notes directive only while the phase is INTENT
//
// Store-routing guard: the `tool.execute.before` hook runs over the registered
// tool surfaces and refuses a direct store write from a role outside that
// store's curator before the tool runs. Curator-route tools write through
// their own handlers, and every other channel is outside the hook by
// construction — a shell command that reaches a store path runs unguarded.
// The routing rule therefore binds behaviour on every channel, while the hook
// covers the calls it observes; the guard lives on this plugin's own surface
// while AGENTS.md carries the all-agent rule that store writes route through
// the gate's issue and memory tools.
//
// Debug enablement (sentinel-first): set KNOWLEDGE_GATE_DEBUG=1 in the
// environment to enable, or create the `.debug` sentinel file next to the
// plugin at plugins/knowledge-gate/.debug (absolute: join(PLUGIN_DIR,
// ".debug") derived from this file's own directory, so it works from any
// startup cwd — logs always land INSIDE the config dir). The env var only
// reaches the plugin host when the background service itself starts with
// it — a later client launch cannot inject it into a running service — so
// the sentinel file is the reliable switch across workspaces. Precedence:
// env >= sentinel (either one enables; see getEnablementState()).
// Writes to plugins/logs/knowledge-gate.log; set KNOWLEDGE_GATE_LOG_DIR to
// override the directory — the seam the test suite uses to isolate writes.
// Always-on load-signal: every load overwrites the tiny status file
// <resolved-log-dir>/knowledge-gate.status (default
// plugins/logs/knowledge-gate.status) with { gate, ts, seq, pid, enabled,
// via, sentinelPath, logFile, logWritable } — readable even when logging is
// so "loaded, logging off" is distinguishable from "not loaded". When
// enabled, a timestamped pid-attributed `gate loaded` line is appended to
// the log. Write/mkdir failures are counted via getDroppedLogCount() and
// surfaced in the enablement state — never silently dropped, never stderr.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, existsSync, unlinkSync } from "fs";
import { join, dirname, basename, resolve, relative, isAbsolute, sep } from "path";
import { fileURLToPath } from "url";
// Tool definitions below are plain { description, args, execute } objects —
// the legacy V1 plugin dependency is removed from package.json, so there is
// no wrapper import.
// Each `args` points at its V2_SCHEMAS entry (the JSON schema the V2 setup()
// adapter registers), so the schema lives in exactly one place; validation
// itself is manual via validateMemoryEntry/validateIssue. The shape stays
// intact for both the server() return map and the V2 setup() adapter below.
import { Plugin } from "@opencode/plugin";

// Agent role names — one home for "every agent role" checks (issue_read
// reachability and recommendation provenance) and the memory tag taxonomy.
const AGENT_ROLES = ["overseer", "scribe", "analyzer", "artisan", "inspector", "committer", "explorer", "pathfinder", "spec-weaver", "habit-builder"];

// Issue record schema — the single source of truth for the issue_write keys,
// the issue_update mutable field set, validation, and frontmatter
// serialization. Deriving the tool surface from one declaration keeps a key
// the record declares from being missing at the boundary (severity) and a
// key the record does not declare from being silently dropped.
//   required    — required at creation (issue_write)
//   mutable     — frontmatter field issue_update.changes accepts
//   writeEnum   — creation-time enum override when narrower than update
//   bodySection — optional body field serialized under `## <heading>`
const ISSUE_RECORD_SCHEMA = {
  id: { type: "integer" },
  title: { type: "string", required: true },
  severity: { type: "string", enum: ["high", "medium", "low"], required: true, mutable: true },
  status: { type: "string", enum: ["open", "resolved"], writeEnum: ["open"], required: true, mutable: true },
  created: { type: "string", required: true },
  session: { type: "string", required: true },
  assigned_to: { type: ["string", "null"], mutable: true },
  tags: { type: "array", items: "string", mutable: true },
  scope: { type: "string", enum: ["project", "generic", "swarm"], required: true },
  recommended_by: { type: "string", mutable: true },
  recommendation: { type: "string", mutable: true },
  description: { type: "string", bodySection: "Description" },
  source_kd_reference: { type: "string", bodySection: "Source KD Reference" },
  recommended_fix: { type: "string", bodySection: "Recommended Fix" },
  acceptance_criteria: { type: "string", bodySection: "Acceptance Criteria" },
};

const ISSUE_WRITE_KEYS = Object.keys(ISSUE_RECORD_SCHEMA);
const ISSUE_REQUIRED_WRITE_KEYS = ISSUE_WRITE_KEYS.filter(k => ISSUE_RECORD_SCHEMA[k].required);
const ISSUE_MUTABLE_KEYS = ISSUE_WRITE_KEYS.filter(k => ISSUE_RECORD_SCHEMA[k].mutable);
const ISSUE_FRONTMATTER_FIELDS = ISSUE_WRITE_KEYS.filter(k => !ISSUE_RECORD_SCHEMA[k].bodySection);
const ISSUE_BODY_FIELDS = ISSUE_WRITE_KEYS
  .filter(k => ISSUE_RECORD_SCHEMA[k].bodySection)
  .map(k => [k, ISSUE_RECORD_SCHEMA[k].bodySection]);
// Update-only change keys: not frontmatter fields of the record, but part of
// the update surface whose existing behavior is unchanged.
const ISSUE_UPDATE_ONLY_KEYS = ["resolution", "append_section"];
const ISSUE_CHANGE_KEYS = [...ISSUE_MUTABLE_KEYS, ...ISSUE_UPDATE_ONLY_KEYS];

// JSON-schema fragment for one issue field. `mode` selects the creation-time
// enum override where the record narrows an update enum (`status: open`).
function issueJsonSchema(key, mode = "write") {
  const spec = ISSUE_RECORD_SCHEMA[key];
  const out = { type: spec.type };
  const enumValues = mode === "write" && spec.writeEnum ? spec.writeEnum : spec.enum;
  if (enumValues) out.enum = enumValues;
  if (spec.items) out.items = { type: spec.items };
  return out;
}

// V2 JSON Schemas for the 12 knowledge-gate tools, also referenced as each
// tool definition's `args` below.
const V2_SCHEMAS = {
  memory_search: {
    type: "object",
    properties: {
      tags: { type: "array", items: { type: "string" }, description: "Tags to match against entry tags" },
      topic: { type: "string", description: "Topic substring to match" },
      limit: { type: "integer", description: "Maximum number of results (default 5)" },
      store: { type: "string", enum: ["project", "generic", "swarm"], description: "Restrict search to one store" },
    },
    additionalProperties: false,
  },
  memory_write: {
    type: "object",
    properties: {
      entry: {
        type: "object",
        properties: {
          id: { type: "string" },
          source_kd: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          topic: { type: "string" },
          insight: { type: "string" },
          type: { type: "string", enum: ["fact", "decision", "pattern", "warning", "context"] },
          created: { type: "string" },
          session: { type: "string" },
          version: { type: "string" },
        },
        required: ["source_kd", "tags", "topic", "insight", "type", "created", "session", "version"],
        additionalProperties: true,
      },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
      project_name: { type: "string" },
    },
    required: ["entry", "scope"],
    additionalProperties: false,
  },
  memory_update: {
    type: "object",
    properties: {
      id: { type: "string" },
      entry: {
        type: "object",
        properties: {
          topic: { type: "string" },
          insight: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          source_kd: { type: "string" },
          type: { type: "string", enum: ["fact", "decision", "pattern", "warning", "context"] },
          superseded_by: { type: ["string", "null"] },
        },
        additionalProperties: true,
      },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
    },
    required: ["id"],
    additionalProperties: false,
  },
  memory_delete: {
    type: "object",
    properties: {
      id: { type: "string" },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
    },
    required: ["id"],
    additionalProperties: false,
  },
  issue_write: {
    type: "object",
    properties: {
      issue: {
        type: "object",
        properties: Object.fromEntries(ISSUE_WRITE_KEYS.map(k => [k, issueJsonSchema(k, "write")])),
        required: ISSUE_REQUIRED_WRITE_KEYS,
        additionalProperties: false,
      },
      project_name: { type: "string" },
    },
    required: ["issue"],
    additionalProperties: false,
  },
  issue_update: {
    type: "object",
    properties: {
      id: { type: "integer" },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
      changes: {
        type: "object",
        properties: {
          ...Object.fromEntries(ISSUE_MUTABLE_KEYS.map(k => [k, issueJsonSchema(k, "update")])),
          resolution: { type: "string" },
          append_section: {
            type: "object",
            properties: {
              heading: { type: "string" },
              body: { type: "string" },
            },
            required: ["heading", "body"],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      project_name: { type: "string" },
    },
    required: ["id", "scope", "changes"],
    additionalProperties: false,
  },
  issue_move: {
    type: "object",
    properties: {
      id: { type: "integer" },
      from_scope: { type: "string", enum: ["project", "generic", "swarm"] },
      to_scope: { type: "string", enum: ["project", "generic", "swarm"] },
      reason: { type: "string" },
      project_name: { type: "string" },
    },
    required: ["id", "from_scope", "to_scope"],
    additionalProperties: false,
  },
  issue_read: {
    type: "object",
    properties: {
      id: { type: "integer" },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
      project_name: { type: "string" },
    },
    required: ["id", "scope"],
    additionalProperties: false,
  },
  memory_note: {
    type: "object",
    properties: {
      topic: { type: "string" },
      content: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
    },
    required: ["topic", "content"],
    additionalProperties: false,
  },
  memory_note_read: {
    type: "object",
    properties: {
      id: { type: "string" },
      agent: { type: "string" },
      session: { type: "string" },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
    },
    additionalProperties: false,
  },
  memory_notes_list: {
    type: "object",
    properties: {
      agent: { type: "string" },
      session: { type: "string" },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
    },
    additionalProperties: false,
  },
  memory_note_delete: {
    type: "object",
    properties: {
      id: { type: "string" },
      scope: { type: "string", enum: ["project", "generic", "swarm"] },
    },
    required: ["id"],
    additionalProperties: false,
  },
};

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_DIR = dirname(__filename);

// --- Two-store scheme ---
// CONFIG_STORE_ROOT owns swarm-config issues/memories — the historical
// default store (all existing issues belong here and stay put). It resolves
// from the plugin location, which is known at module load.
// PROJECT_STORE_ROOT owns project issues/memories and is captured at server
// init instead: `input` (and thus input.directory) is unavailable at import
// time, and an eager process.cwd() at module load is fragile (precedents:
// impl-agent-autoload-2026-07-06, analysis-logging-path-resolution-2026-07-16).
const CONFIG_STORE_ROOT = process.env.KNOWLEDGE_GATE_CONFIG_ROOT
  ? resolve(process.env.KNOWLEDGE_GATE_CONFIG_ROOT)
  : join(PLUGIN_DIR, "..", "..");

// Generic store root: cross-project learnings visible in all contexts.
// Physically nested under CONFIG_STORE_ROOT to keep a single knowledge/
// tree while maintaining logical separation from swarm-scoped data.
const GENERIC_STORE_ROOT = join(CONFIG_STORE_ROOT, "knowledge", "generic");

// Test seam: KNOWLEDGE_GATE_MEMORY_DIR / KNOWLEDGE_GATE_ISSUES_DIR /
// KNOWLEDGE_GATE_SHORT_TERM_DIR override the corresponding dir in BOTH
// stores so the test suite can point the plugin at isolated temp dirs
// instead of mocking the fs module process-wide (which leaks into sibling
// suites under bun). Production defaults are unchanged. Read once at module
// load — the suite sets them in beforeAll before the static import.
const SEAM_DIR_OVERRIDES = {
  memory: process.env.KNOWLEDGE_GATE_MEMORY_DIR ? resolve(process.env.KNOWLEDGE_GATE_MEMORY_DIR) : null,
  issues: process.env.KNOWLEDGE_GATE_ISSUES_DIR ? resolve(process.env.KNOWLEDGE_GATE_ISSUES_DIR) : null,
  "short-term": process.env.KNOWLEDGE_GATE_SHORT_TERM_DIR ? resolve(process.env.KNOWLEDGE_GATE_SHORT_TERM_DIR) : null
};

// Per-store dir resolution: maps {storeRoot}/knowledge/{issues|memory|short-term}
// for either store root (config or project). The legacy seam overrides the
// corresponding dir in BOTH stores when set, so the single-store test setup
// stays hermetic. `storeRoot` for the project store is captured at server
// init (see knowledgeGateServer).
function storeDirFor(kind, storeRoot) {
  const seam = SEAM_DIR_OVERRIDES[kind];
  if (seam) return seam;
  return join(storeRoot, "knowledge", kind);
}

// Issue curator set: the roles that curate the issue stores (the
// `issue_write`/`issue_update`/`issue_move` handlers gate on this set). Every
// agent role reads through `issue_read`; non-agent callers are refused before
// any store access. The executor checks this set before any store mutation
// and each write handler's description advertises it, so the advertised reach
// never exceeds the enforced one.
const ISSUE_CURATORS = ["habit-builder"];
const ISSUE_CURATOR_LABEL = "Habit Builder";

function isIssueCurator(agent) {
  return ISSUE_CURATORS.includes(agent);
}

function isAgentRole(agent) {
  return AGENT_ROLES.includes(agent);
}

// `recommended_by` names who recommended the disposition: the user, or a
// specific agent role.
function isValidRecommendedBy(value) {
  return value === "user"
    || (typeof value === "string" && value.startsWith("agent:") && AGENT_ROLES.includes(value.slice("agent:".length)));
}

// Config-store dirs (swarm scope) — the historical single-store defaults,
// routed through the per-store helper so both stores share the seam.
const MEMORY_DIR = storeDirFor("memory", CONFIG_STORE_ROOT);
const ISSUES_DIR = storeDirFor("issues", CONFIG_STORE_ROOT);
// Short-term layer seam: session-scoped scratch notes live outside the
// long-term memory store and are excluded from memory_search by structure.
const SHORT_TERM_DIR = storeDirFor("short-term", CONFIG_STORE_ROOT);

// Derived memory search index. The .jsonl filename is a naming constraint
// in action: it must NOT match f.endsWith(".json") and must NOT start with
// "entry-", so every existing .json/entry- filter in the plugin
// (isCacheValid, loadEntriesFromDisk, getNextMemoryIdForStore) and the test suite
// stays intact. The index is a rebuildable projection — the entry files
// remain the single source of truth.
const MEMORY_INDEX_FILE = "memory-search-index.jsonl";
const MEMORY_INDEX_PATH = join(MEMORY_DIR, MEMORY_INDEX_FILE);

// --- Scope resolution helpers ---
// Resolves the target store from an explicit scope only. Returns null when
// the caller omits or passes an invalid scope so the write path can reject
// loudly — Scribe must classify every entry explicitly (no inference from
// source-KD frontmatter, no silent "swarm" default).
function resolveMemoryScope(explicitScope) {
  if (explicitScope === "project" || explicitScope === "generic" || explicitScope === "swarm") return explicitScope;
  return null;
}

// --- Debug logging ---

// Log/debug seam ownership: this gate keeps its own getLogFile /
// isDebugEnabled / debug / warn seam instead of importing a shared
// plugins/lib helper. Each gate runs as an independent plugin host entry
// and stays independently deactivatable — a shared import would turn one
// helper regression into a three-gate outage and couple release cadence.
// The collapse counter below is per-gate for the same reason: process-local
// counts mean no gate's log volume can starve another gate's visibility.
let _logFile = null;

function getLogFile() {
  const logDir = process.env.KNOWLEDGE_GATE_LOG_DIR || join(PLUGIN_DIR, "..", "logs");
  // Re-bind the cached path when the env seam moves the log directory — a
  // stale cache would keep appending to the previously resolved path.
  if (!_logFile || dirname(_logFile) !== logDir) {
    try { mkdirSync(logDir, { recursive: true }); } catch (_) { _droppedLogCount++; }
    _logFile = join(logDir, "knowledge-gate.log");
  }
  return _logFile;
}

function debugFlagFile() {
  return process.env.KNOWLEDGE_GATE_DEBUG_FILE || join(PLUGIN_DIR, ".debug");
}

function isEnvDebugEnabled() {
  const raw = (process.env.KNOWLEDGE_GATE_DEBUG || "").trim().toLowerCase();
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
      appendFileSync(getLogFile(), `[${new Date().toISOString()}] [knowledge-gate] ${msg}\n`);
    } catch (_) {
      _droppedLogCount++;
    }
  }
}

// Always-on records: an operator-visible line that lands whether or not debug
// is enabled, for conditions an operator must be able to see after the fact —
// currently a refused tool call. Signature, rendered shape and dedupe
// semantics mirror protocol-gate's gateRecordEvent, so both gates' logs read
// alike. Keys are process-local and never released: a refused call under
// unchanged state adds no second line, which is what keeps a repeated refusal
// from flooding the log.
const _gateRecordKeys = new Set();

// Write-time size-bounded retention: the probe dedupe above bounds a
// process's record count, but the file itself grows across restarts, so the
// cap lives at the only disk seam that writes it and stays honest on disk.
// Before appending, a log over the cap is rewritten to its tail (cap/2, cut
// only at complete-line boundaries) plus one LOG_TRIMMED record, keeping the
// newest records visible. The cap is per-gate through the env seam below; a
// rare multi-process double-trim only costs one redundant record, so no lock
// is introduced. Same file, no rotation siblings — siblings would be new
// residue the same retention effort retires.
const LOG_MAX_BYTES_DEFAULT = 2_000_000;

function logCapBytes() {
  const raw = parseInt(process.env.KNOWLEDGE_GATE_LOG_MAX_BYTES, 10);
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
    const trimLine = `[${new Date().toISOString()}] [knowledge-gate] LOG_TRIMMED: kept ${kept.length} of ${buf.length}, dropped ${totalLines - keptLines} lines\n`;
    writeFileSync(logFile, Buffer.concat([kept, Buffer.from(trimLine, "utf8")]));
  } catch (_) {
    _droppedLogCount++;
  }
}

function gateRecord(line) {
  try {
    const logFile = getLogFile();
    trimLogTail(logFile);
    appendFileSync(logFile, `[${new Date().toISOString()}] [knowledge-gate] ${line}\n`);
  } catch (_) {
    _droppedLogCount++;
  }
}

function gateRecordEvent(token, fields, cause, dedupeKey) {
  if (dedupeKey) {
    if (_gateRecordKeys.has(dedupeKey)) return false;
    _gateRecordKeys.add(dedupeKey);
  }
  const rendered = fields.map(([k, v]) => `${k}=${v}`).join(" ");
  gateRecord(cause ? `${token}: ${rendered} cause=${cause}` : `${token}: ${rendered}`);
  return true;
}

function resetGateRecordKeys() {
  _gateRecordKeys.clear();
}

// Log-collapse budget (first-N-plus-count): repetitive per-call debug lines
// log the first LOG_COLLAPSE_N verbatim; the (N+1)th call logs one summary
// line carrying the running total and further calls stay silent. N is fixed
// for this gate (3). Verdict, error, and rejection lines never route through
// here — only high-volume per-call repeats (memory_search call/result pair).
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

// Per-tool V2 registration outcomes, keyed by tool name and scoped to the
// process: the V2 adapter adds each tool through `editor.add`, and a throw
// there leaves the tool absent from the agent's callable surface while every
// grant layer still allows it. Recording the outcome lets the advertisement
// claim only what this process actually registered, and gives an operator a
// name to search for when a tool is missing. An absent entry is "not
// attempted", not "failed" — the V1 server() path registers nothing.
const _registrationOutcomes = new Map();

function getRegistrationOutcomes() {
  return Object.fromEntries(_registrationOutcomes);
}

function resetRegistrationOutcomes() {
  _registrationOutcomes.clear();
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
  return join(dirname(state.logFile), "knowledge-gate.status");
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
    gate: "knowledge-gate",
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
      appendFileSync(state.logFile, `[${payload.ts}] [knowledge-gate] gate loaded #${payload.seq} (pid ${process.pid}, via ${state.via}, status ${statusFile})\n`);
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

// --- Memory validation ---

/**
 * Controlled vocabulary for memory entry tags.
 * Tags are singular nouns, lowercase, hyphenated compounds allowed.
 * Organized by category for deriveSearchHints().
 */
const TAG_TAXONOMY = {
  plugin: ["protocol-gate", "delegation-gate", "knowledge-gate"],
  agent: AGENT_ROLES,
  mode: ["explore", "investigate", "align", "decompose", "swarm", "review", "extract", "evolve"],
  domain: ["permissions", "auth", "state-machine", "phase-transition", "bug", "testing", "commit", "template", "scope", "lifecycle", "regression", "cache", "injection", "hook", "schema", "validation"],
  severity: ["critical", "major", "minor"],
  type: ["fact", "decision", "pattern", "warning", "context"]
};

// Flat set of all valid tags for quick lookup
const ALL_VALID_TAGS = new Set(Object.values(TAG_TAXONOMY).flat());

// MODE → primary tags for deriveSearchHints()
const MODE_TAG_MAP = {
  explore: ["exploration", "architecture", "investigation"],
  investigate: ["analysis", "root-cause", "bug"],
  align: ["specification", "design", "decision"],
  decompose: ["planning", "tasks", "dependencies"],
  swarm: ["implementation", "code", "pattern"],
  review: ["review", "quality"],
  extract: ["knowledge", "insight", "documentation"],
  evolve: ["process", "friction", "improvement"]
};

// Agent type → additional tags for deriveSearchHints()
// Maps each agent to domain-specific tags for memory retrieval
const AGENT_TAG_MAP = {
  explorer: ["investigation", "architecture"],
  analyzer: ["analysis", "root-cause"],
  "spec-weaver": ["specification", "design"],
  pathfinder: ["planning", "decomposition"],
  artisan: ["implementation", "code"],
  inspector: ["review", "quality"],
  scribe: ["knowledge", "documentation"],
  overseer: ["orchestration", "process"],
  "habit-builder": ["process", "friction"]
};

// Stop words for SCOPE keyword extraction (common English words that carry no topical signal)
const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for",
  "of", "with", "by", "from", "as", "is", "was", "are", "were", "be",
  "been", "being", "have", "has", "had", "do", "does", "did", "will",
  "would", "could", "should", "may", "might", "shall", "can", "need",
  "this", "that", "these", "those", "it", "its", "not", "no", "nor",
  "so", "if", "then", "than", "too", "very", "just", "about", "also",
  "into", "over", "after", "before", "between", "through", "during",
  "each", "every", "all", "both", "few", "more", "most", "other",
  "some", "such", "only", "own", "same", "here", "there", "when",
  "where", "why", "how", "which", "who", "whom", "what", "per"
]);

// Noise words for SCOPE extraction — generic task verbs that carry no topical signal
const NOISE_WORDS = new Set([
  "investigate", "implement", "build", "create", "add",
  "remove", "update", "fix", "change", "review", "check",
  "verify", "ensure", "make", "write", "read"
]);

const VALID_TYPES = ["fact", "decision", "pattern", "warning", "context"];

/**
 * Gets the next sequential memory ID within ONE store dir (per-store
 * assignment): `max(numeric entry id)+1`. Each store owns an independent ID
 * sequence, so callers must scan the scope-resolved target dir — scanning
 * the swarm MEMORY_DIR for a non-swarm write would hand out IDs that can
 * collide with (and overwrite) existing target-store entries. Mirrors
 * getNextIssueIdForStore().
 */
function getNextMemoryIdForStore(memoryDir) {
  if (!existsSync(memoryDir)) return "MEM-001";

  let files;
  try {
    files = readdirSync(memoryDir).filter(f => f.startsWith("entry-") && f.endsWith(".json"));
  } catch (_) {
    return "MEM-001";
  }

  let maxNum = 0;
  for (const file of files) {
    const numMatch = file.match(/entry-(\d+)\.json/);
    if (numMatch) {
      const num = parseInt(numMatch[1], 10);
      if (num > maxNum) maxNum = num;
    }
  }

  return `MEM-${String(maxNum + 1).padStart(3, "0")}`;
}

/**
 * Validates a memory entry against the canonical schema.
 * Returns { valid: boolean, error?: string }.
 * Canonical schema:
 *   id (MEM-\d{3}), source_kd (string), tags (array 2-8),
 *   topic (string ≤100), insight (string ≤500), type (enum),
 *   created (ISO 8601 with time), session (string), version ("1.0.0"),
 *   scope ("project"|"generic"|"swarm", optional — injected at write time),
 *   superseded_by (string MEM-\d{3}, optional) — tombstone set via
 *   memory_update; superseded entries are excluded from search results
 */
const VALID_SCOPES = ["project", "generic", "swarm"];
function validateMemoryEntry(entry) {
  if (!entry || typeof entry !== "object") {
    return { valid: false, error: "Entry must be a non-null object" };
  }
  if (!/^MEM-\d{3}$/.test(entry.id)) {
    return { valid: false, error: `id must match MEM-\\d{3}, got "${entry.id}"` };
  }
  if (typeof entry.source_kd !== "string" || !entry.source_kd) {
    return { valid: false, error: "source_kd must be a non-empty string" };
  }
  if (!Array.isArray(entry.tags) || entry.tags.length < 2 || entry.tags.length > 8) {
    return { valid: false, error: "tags must be an array with 2-8 items" };
  }
  if (typeof entry.topic !== "string" || entry.topic.length > 100) {
    return { valid: false, error: `topic must be a string ≤100 chars, got length ${entry.topic?.length || 0}` };
  }
  if (typeof entry.insight !== "string" || entry.insight.length > 500) {
    return { valid: false, error: `insight must be a string ≤500 chars, got length ${entry.insight?.length || 0}` };
  }
  if (!VALID_TYPES.includes(entry.type)) {
    return { valid: false, error: `type must be one of: ${VALID_TYPES.join(", ")}, got "${entry.type}"` };
  }
  if (typeof entry.created !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(entry.created)) {
    return { valid: false, error: `created must be ISO 8601 with time, got "${entry.created}"` };
  }
  if (typeof entry.session !== "string" || !entry.session) {
    return { valid: false, error: "session must be a non-empty string" };
  }
  if (entry.version !== "1.0.0") {
    return { valid: false, error: 'version must be "1.0.0"' };
  }
  // Optional scope field: injected at write time; validated when present.
  if (entry.scope !== undefined && !VALID_SCOPES.includes(entry.scope)) {
    return { valid: false, error: `scope must be one of: ${VALID_SCOPES.join(", ")}, got "${entry.scope}"` };
  }
  return { valid: true };
}

// --- Output formatting ---

/**
 * Formats a memory entry for either tool response (JSON) or prompt injection (markdown).
 * @param {Object} entry - Memory entry object
 * @param {string} format - "json" or "markdown"
 * @returns {Object|string} Formatted output
 */
function formatMemoryEntry(entry, format) {
  if (format === "markdown") {
    return `- [${entry.id}] (${entry.type || "unknown"}) ${entry.topic}: ${entry.insight} (source: ${entry.source_kd})`;
  }
  return entry; // json format returns raw object
}

// --- Issue scanning ---

function ensureIssuesDir() {
  try {
    mkdirSync(ISSUES_DIR, { recursive: true });
  } catch (_) {
    // Non-fatal — if mkdir fails, issue operations will return empty
  }
}

// Shared registry read: one readdir + filter + read + parse pass with
// per-file failure isolation, behind both issue scans so ordering, filtering,
// and error handling cannot diverge between them.
function readAllIssueFiles() {
  ensureIssuesDir();
  if (!existsSync(ISSUES_DIR)) return [];

  let files;
  try {
    files = readdirSync(ISSUES_DIR).filter(f => f.startsWith("issue-") && f.endsWith(".md"));
  } catch (e) {
    debug(`issue scan: failed to read issues dir: ${e.message}`);
    return [];
  }

  const issues = [];
  for (const file of files) {
    try {
      const raw = readFileSync(join(ISSUES_DIR, file), "utf8");
      const issue = parseIssueFile(raw, file);
      if (issue) issues.push(issue);
    } catch (e) {
      debug(`issue scan: skipping ${file}: ${e.message}`);
    }
  }
  return issues;
}

/**
 * Parses an issue markdown file's YAML frontmatter.
 * Minimal parser — does not require a YAML library.
 *
 * Value capture is tolerant:
 * - quoted values (start `"`) try JSON.parse (handles `\"` escapes) and fall
 *   back to stripping the surrounding quote pair (preserves embedded quotes)
 * - array values (`tags: [a, b]`) fold into the value dispatch → arrays
 * - a value starting with `"` that never closes on the line accumulates
 *   continuation lines until the closing quote (joined with `\n`)
 * - content without frontmatter returns null (unchanged)
 */
function parseIssueFile(content, filename) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const result = { filename };
  const lines = frontmatter.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (!kv) continue;

    const key = kv[1];
    const rawValue = kv[2];

    // Array values: tags: [auth, permission]
    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      result[key] = rawValue.slice(1, -1).split(",").map(s => s.trim());
      continue;
    }

    // Quoted values: accumulate continuation lines until the closing quote,
    // then parse — JSON.parse first, quote-pair strip as fallback.
    if (rawValue.startsWith("\"")) {
      let buffer = rawValue;
      while (!hasClosingQuote(buffer) && i + 1 < lines.length) {
        i++;
        buffer += "\n" + lines[i];
      }
      result[key] = parseQuotedValue(buffer);
      continue;
    }

    result[key] = rawValue;
  }

  return result;
}

// True when a quoted value (starting with `"`) contains a closing unescaped
// quote. Used to bound multiline accumulation to the value.
function hasClosingQuote(value) {
  let escaped = false;
  for (let i = 1; i < value.length; i++) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === "\"") {
      return true;
    }
  }
  return false;
}

// Parses a quoted value: JSON.parse first (handles `\"` escapes), then falls
// back to stripping the surrounding quote pair (preserves embedded quotes).
// Non-string JSON results fall back to the strip so value types never change
// (a quoted "42" stays the string "42", matching the legacy parser).
function parseQuotedValue(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "string") return parsed;
  } catch (_) {
    // Not valid JSON (e.g. literal newline) — strip below
  }
  if (raw.length >= 2 && raw[0] === "\"" && raw[raw.length - 1] === "\"") {
    return raw.slice(1, -1);
  }
  return raw;
}

/**
 * Scans knowledge/issues/ for ALL open issues (any severity).
 * Feeds the Overseer's cross-phase issue snapshot and the EVOLVE close loop.
 *
 * @param {object} [options]
 * @param {number} [options.cap] - positive integer → return at most `cap`
 *   issues taken AFTER the stable severity/id sort; undefined/0/invalid → no cap.
 */
function scanOpenIssues(options = {}) {
  const openIssues = readAllIssueFiles().filter(issue => issue && issue.status === "open");
  // readdirSync order is filesystem-dependent, so surfacing is non-deterministic
  // without an explicit sort. Rank by severity (high → medium → low) and break
  // ties by ascending numeric id so INTENT/EVOLVE injection is stable.
  openIssues.sort((a, b) => {
    const bySeverity = issueSeverityRank(a.severity) - issueSeverityRank(b.severity);
    if (bySeverity !== 0) return bySeverity;
    return issueNumericId(a) - issueNumericId(b);
  });
  return applyCap(openIssues, options.cap);
}

// Severity rank for issue surfacing: high(0) → medium(1) → low(2).
// Unknown severities sort after low so they never displace ranked issues.
function issueSeverityRank(severity) {
  return { high: 0, medium: 1, low: 2 }[severity] ?? 3;
}

// Numeric id for stable tie-breaks within a severity. Real registry ids are
// numeric ("14"); test fixtures and legacy files use "ISSUE-001" form.
function issueNumericId(issue) {
  const num = parseInt(String(issue.id).replace(/\D/g, ""), 10);
  return Number.isNaN(num) ? Number.MAX_SAFE_INTEGER : num;
}

// Injected issue line shared by both injection builders: one line carrying
// the disposition and its provenance beside the title, with `none` defaults
// when the record has no recommendation so the shape stays stable.
function formatInjectedIssueLine(issue) {
  return `- [${issue.scope}/${issue.id}] (${issue.severity}) ${issue.title} — assigned to ${issue.assigned_to || "unassigned"} — disposition: ${issue.recommendation || "none"} [recommended by: ${issue.recommended_by || "none"}]`;
}

// Bounded injection: positive integer → first N issues in the given
// (already severity-sorted) order; undefined/0/invalid → no cap. Shared by
// scanOpenIssues({ cap }) and the overseer branch's env-derived cap.
function applyCap(issues, cap) {
  return typeof cap === "number" && Number.isInteger(cap) && cap > 0
    ? issues.slice(0, cap)
    : issues;
}

// Cap for the overseer INTENT injection, read at transform call time
// (not module load — required for per-test env control). Env contract:
// unset/empty/invalid/negative → 10 (default); "0" → unbounded (0 = no cap);
// positive integer → that value. When the cap truncates the set, the
// injection carries a trailing notice line with the residual count.
function envOpenIssueCap() {
  const raw = (process.env.KNOWLEDGE_GATE_MAX_OPEN_ISSUES || "").trim();
  if (raw === "") return 10;
  if (raw === "0") return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 10;
}

// INTENT is phase 1 in the protocol-gate STATES enum — the intent KD is the
// only artifact the Triage-Notes directive asks the Overseer to write.
const INTENT_PHASE = 1;

// The knowledge-gate owns no lifecycle state, so the persisted protocol-gate
// session file is read read-only at transform time. Any missing, unreadable,
// or unparsable state leaves the phase unknown (null); callers treat null as
// non-INTENT rather than guessing from a file's presence.
function readLifecyclePhase(sessionID) {
  const safe = sanitizeToken(sessionID);
  if (!safe) return null;
  const stateDir = process.env.PROTOCOL_GATE_STATE_DIR
    ? resolve(process.env.PROTOCOL_GATE_STATE_DIR)
    : join(PLUGIN_DIR, "..", "protocol-gate", ".state");
  try {
    const state = JSON.parse(readFileSync(join(stateDir, `.protocol-state-${safe}.json`), "utf8"));
    return typeof state?.phase === "number" ? state.phase : null;
  } catch (e) {
    debug(`readLifecyclePhase: phase unknown for session="${sessionID}": ${e.message}`);
    return null;
  }
}

// Opt-in audience routing for the overseer INTENT injection, read at
// transform call time. KNOWLEDGE_GATE_ISSUE_AUDIENCE is a comma-separated
// list of case-insensitive substrings matched against `assigned_to`. Issues
// with no/empty `assigned_to` are ALWAYS included (unowned → need triage).
// Unset/empty/whitespace-only → no filter (today's behavior). Preserves the
// Sort order of the input list; the cap applies afterwards.
function filterByAudience(issues, audienceEnv) {
  const raw = (audienceEnv || "").trim();
  if (raw === "") return issues;
  const needles = raw.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  if (needles.length === 0) return issues;
  return issues.filter(issue => {
    const assigned = String(issue.assigned_to || "").trim().toLowerCase();
    if (assigned === "") return true;
    return needles.some(n => assigned.includes(n));
  });
}

/**
 * Gets the next numeric issue ID within ONE store dir (per-store
 * assignment): `max(numeric id)+1`, tolerating legacy padded ids. The
 * frontmatter id wins when parseable; a malformed file falls back to the
 * numeric part of its filename. Returns 1 for an empty/missing dir.
 */
function getNextIssueIdForStore(issuesDir) {
  if (!existsSync(issuesDir)) return 1;

  let files;
  try {
    files = readdirSync(issuesDir).filter(f => f.startsWith("issue-") && f.endsWith(".md"));
  } catch (_) {
    return 1;
  }

  let maxNum = 0;
  for (const file of files) {
    let num = NaN;
    try {
      const issue = parseIssueFile(readFileSync(join(issuesDir, file), "utf8"), file);
      if (issue && issue.id !== undefined) {
        const n = parseInt(String(issue.id).replace(/\D/g, ""), 10);
        if (!Number.isNaN(n)) num = n;
      }
    } catch (_) {
      // Malformed file — fall through to the filename below
    }
    if (Number.isNaN(num)) {
      const m = file.match(/issue-(\d+)\.md/);
      if (m) num = parseInt(m[1], 10);
    }
    if (!Number.isNaN(num) && num > maxNum) maxNum = num;
  }
  return maxNum + 1;
}

/**
 * Validates an issue against the persisted frontmatter schema.
 * `scope: "project"|"swarm"` is REQUIRED — a write without a resolvable
 * scope is rejected, never inferred. `id` is optional;
 * when present it must be a positive integer (auto-assigned per store
 * otherwise). Body fields are optional strings. Returns
 * { valid, error? } mirroring validateMemoryEntry.
 */
function validateIssue(issue) {
  if (!issue || typeof issue !== "object") {
    return { valid: false, error: "Issue must be a non-null object" };
  }
  // The accepted write keys are the issue-record schema: an undeclared key is
  // a loud error naming the key, never a silent no-op.
  for (const key of Object.keys(issue)) {
    if (!Object.prototype.hasOwnProperty.call(ISSUE_RECORD_SCHEMA, key)) {
      return { valid: false, error: `Unknown issue key "${key}" — declared keys are ${ISSUE_WRITE_KEYS.join(", ")}` };
    }
  }
  if (issue.id !== undefined && (!Number.isInteger(issue.id) || issue.id < 1)) {
    return { valid: false, error: `id must be a positive integer, got "${issue.id}"` };
  }
  if (typeof issue.title !== "string" || !issue.title.trim()) {
    return { valid: false, error: "title must be a non-empty string" };
  }
  if (!ISSUE_RECORD_SCHEMA.severity.enum.includes(issue.severity)) {
    return { valid: false, error: `severity must be one of: ${ISSUE_RECORD_SCHEMA.severity.enum.join(", ")}, got "${issue.severity}"` };
  }
  if (issue.status !== undefined && issue.status !== "open") {
    return { valid: false, error: `status must be "open" at creation, got "${issue.status}"` };
  }
  if (typeof issue.created !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(issue.created)) {
    return { valid: false, error: `created must be a YYYY-MM-DD date, got "${issue.created}"` };
  }
  if (typeof issue.session !== "string" || !issue.session) {
    return { valid: false, error: "session must be a non-empty string" };
  }
  if (issue.assigned_to !== undefined && issue.assigned_to !== null && typeof issue.assigned_to !== "string") {
    return { valid: false, error: "assigned_to must be a string or null" };
  }
  if (issue.tags !== undefined && (!Array.isArray(issue.tags) || issue.tags.some(t => typeof t !== "string"))) {
    return { valid: false, error: "tags must be an array of strings" };
  }
  if (issue.scope !== "project" && issue.scope !== "generic" && issue.scope !== "swarm") {
    return { valid: false, error: `scope must be one of: project, generic, swarm, got "${issue.scope}"` };
  }
  if (issue.recommended_by !== undefined && !isValidRecommendedBy(issue.recommended_by)) {
    return { valid: false, error: `recommended_by must be "user" or "agent:<role>" (role one of: ${AGENT_ROLES.join(", ")}), got "${issue.recommended_by}"` };
  }
  if (issue.recommendation !== undefined && (typeof issue.recommendation !== "string" || /[\r\n]/.test(issue.recommendation))) {
    return { valid: false, error: "recommendation must be a one-line string" };
  }
  for (const [field] of ISSUE_BODY_FIELDS) {
    if (issue[field] !== undefined && typeof issue[field] !== "string") {
      return { valid: false, error: `${field} must be a string` };
    }
  }
  return { valid: true };
}

// Serializes one frontmatter line from the schema field kind: free text is
// quoted so parseIssueFile round-trips it, arrays render as inline lists,
// token fields render plain.
function serializeIssueFrontmatterField(key, value) {
  if (key === "title" || key === "recommendation") return `${key}: ${JSON.stringify(value)}`;
  if (key === "assigned_to") return `assigned_to: ${value === null ? "" : JSON.stringify(value)}`;
  if (key === "tags") return `tags: [${value.join(", ")}]`;
  return `${key}: ${value}`;
}

/**
 * Serializes an issue to the on-disk markdown form: YAML frontmatter
 * (persisted schema incl. `scope`) + `# Issue {id}: {title}` heading and the
 * canonical body sections (Description, Source KD Reference, Recommended Fix,
 * Acceptance Criteria). Quoted values round-trip through parseIssueFile.
 */
function serializeIssueFile(doc, bodySections = []) {
  const lines = ["---"];
  for (const key of ISSUE_FRONTMATTER_FIELDS) {
    if (doc[key] === undefined) continue;
    lines.push(serializeIssueFrontmatterField(key, doc[key]));
  }
  lines.push("---");
  lines.push("");
  lines.push(`# Issue ${doc.id}: ${doc.title}`);
  for (const [heading, text] of bodySections) {
    lines.push("");
    lines.push(`## ${heading}`);
    lines.push("");
    lines.push(text.replace(/\s+$/, ""));
  }
  return lines.join("\n") + "\n";
}

// --- Short-term memory (session-scoped scratch notes) ---
//
// knowledge/short-term/{sessionID}/{agent}/note-{NNN}.json — per-agent
// per-session notes every agent can write into its own namespace and the
// owner plus Scribe can read (the promotion path). Notes are session-scoped
// scratch state: bounded by the per-agent cap with oldest-first eviction,
// structurally excluded from long-term memory_search, and cleared at
// lifecycle end by protocol-gate. All short-term logic lives here — no
// cross-plugin imports.

const NOTE_VERSION = "1.0.0";
const NOTE_CAP = 100;

// Namespace for project-scope data that must live inside the config store:
// explicit project_name override (issue_move/memory_write), else the
// KNOWLEDGE_GATE_PROJECT_NAME env override, else the workspace directory's
// basename. Sanitized — the name becomes a path segment.
function projectNamespaceName(projectRoot, projectName) {
  return sanitizeToken(projectName)
    || sanitizeToken(process.env.KNOWLEDGE_GATE_PROJECT_NAME)
    || sanitizeToken(basename(projectRoot))
    || "project";
}

// Project-scope dir resolution (GAP-001): project data always lives under
// knowledge/projects/{name}/ inside the config store — never in the project
// workspace itself. This keeps project, swarm, and generic data physically
// distinct regardless of where opencode runs (config dir or a project dir).
// The seam check comes first — the test suite relies on the seam collapsing
// stores.
function projectDataDirFor(kind, projectRoot, projectName) {
  const seam = SEAM_DIR_OVERRIDES[kind];
  if (seam) return seam;
  return join(CONFIG_STORE_ROOT, "knowledge", "projects", projectNamespaceName(projectRoot, projectName), kind);
}

// Per-store short-term dir resolution: maps scope to the correct store's
// short-term directory. Same pattern as memoryDirForScope/issuesDirForScope
// but at module scope so noteDirFor (also module-scope) can call it.
function shortTermDirForScope(scope) {
  if (scope === "generic") {
    const seam = SEAM_DIR_OVERRIDES["short-term"];
    if (seam) return seam;
    return join(GENERIC_STORE_ROOT, "short-term");
  }
  if (scope === "project") {
    // PROJECT_STORE_ROOT is resolved at server init; for module-scope callers
    // we fall back to process.cwd() (the opencode workspace root).
    const projectRoot = process.env.KNOWLEDGE_GATE_PROJECT_ROOT
      ? resolve(process.env.KNOWLEDGE_GATE_PROJECT_ROOT)
      : process.cwd();
    return projectDataDirFor("short-term", projectRoot);
  }
  // Default: swarm scope (the historical single-store default)
  return SHORT_TERM_DIR;
}

// Rejects path traversal in session/agent tokens before they become directory
// names under the short-term store (mirrors sanitizeSessionID in
// protocol-gate — session IDs reach file paths and can be attacker-influenced).
function sanitizeToken(token) {
  if (typeof token !== "string" || token.length === 0) return null;
  if (token === "." || token === "..") return null;
  if (/[\\/\0]/.test(token)) return null;
  return token;
}

// Resolves the agent namespace directory for a session+agent pair, or null
// when either token fails sanitization (the traversal guard).
// Scope-aware: routes to the correct store's short-term directory.
function noteDirFor(session, agent, scope) {
  const safeSession = sanitizeToken(session);
  const safeAgent = sanitizeToken(agent);
  if (!safeSession || !safeAgent) return null;
  const stDir = shortTermDirForScope(scope || "swarm");
  return join(stDir, safeSession, safeAgent);
}

// Resolves the note file for a session+agent+sequence number, or null when
// the tokens fail sanitization.
function noteFilePath(session, agent, num, scope) {
  const dir = noteDirFor(session, agent, scope);
  if (!dir) return null;
  return join(dir, `note-${String(num).padStart(3, "0")}.json`);
}

// Builds the canonical note id: ST-{session}-{agent}-{NNN}. The id embeds the
// same tokens the path uses, so a read/delete by id round-trips to the file.
function noteIdFor(session, agent, num) {
  return `ST-${session}-${agent}-${String(num).padStart(3, "0")}`;
}

// Parses a canonical note id back into { session, agent, num }. The greedy
// session group absorbs extra hyphens so hyphenated agent names round-trip:
// `ST-ses_1-spec-weaver-007` → session ses_1, agent spec-weaver, num 007.
function parseNoteId(id) {
  if (typeof id !== "string" || !id.startsWith("ST-")) return null;
  const m = id.slice(3).match(/^(.+)-(.+)-(\d{3})$/);
  if (!m) return null;
  return { session: m[1], agent: m[2], num: m[3] };
}

// Validates a note against the short-term schema. The long-term validator
// (validateMemoryEntry) stays untouched — the two layers have disjoint
// schemas and id namespaces by design.
function validateNote(note) {
  if (!note || typeof note !== "object") {
    return { valid: false, error: "Note must be a non-null object" };
  }
  if (typeof note.id !== "string" || !parseNoteId(note.id)) {
    return { valid: false, error: `id must match ST-{session}-{agent}-{NNN}, got "${note.id}"` };
  }
  if (typeof note.agent !== "string" || !note.agent) {
    return { valid: false, error: "agent must be a non-empty string" };
  }
  if (typeof note.session !== "string" || !note.session) {
    return { valid: false, error: "session must be a non-empty string" };
  }
  if (typeof note.created !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(note.created)) {
    return { valid: false, error: `created must be ISO 8601 with time, got "${note.created}"` };
  }
  if (typeof note.topic !== "string" || note.topic.length > 100) {
    return { valid: false, error: `topic must be a string ≤100 chars, got length ${note.topic?.length || 0}` };
  }
  if (typeof note.content !== "string" || note.content.length > 2000) {
    return { valid: false, error: `content must be a string ≤2000 chars, got length ${note.content?.length || 0}` };
  }
  if (note.tags !== undefined) {
    if (!Array.isArray(note.tags) || note.tags.length > 5) {
      return { valid: false, error: "tags must be an array with 0-5 items" };
    }
    if (note.tags.some(t => typeof t !== "string")) {
      return { valid: false, error: "tags must contain only strings" };
    }
  }
  if (note.version !== NOTE_VERSION) {
    return { valid: false, error: `version must be "${NOTE_VERSION}"` };
  }
  return { valid: true };
}

// Lists the note sequence numbers in an agent namespace, ascending. The count
// reflects physical note-*.json files (malformed content still occupies a
// bounded slot); readers skip malformed files.
function listNoteNumbers(session, agent, scope) {
  const dir = noteDirFor(session, agent, scope);
  if (!dir || !existsSync(dir)) return [];
  let files;
  try {
    files = readdirSync(dir).filter(f => /^note-\d{3}\.json$/.test(f));
  } catch (e) {
    debug(`listNoteNumbers: failed to read ${dir}: ${e.message}`);
    return [];
  }
  return files
    .map(f => parseInt(f.match(/note-(\d{3})\.json/)[1], 10))
    .sort((a, b) => a - b);
}

// Next sequence number for an agent namespace: max on disk + 1 (starts at 1).
function getNextNoteNumber(session, agent, scope) {
  const nums = listNoteNumbers(session, agent, scope);
  return nums.reduce((m, n) => Math.max(m, n), 0) + 1;
}

// Reads every note in a namespace, ascending by sequence number. Malformed
// note JSON is skipped with a debug log (mirrors loadEntriesFromDisk).
function readNotesFromDisk(session, agent, scope) {
  const notes = [];
  for (const num of listNoteNumbers(session, agent, scope)) {
    const filePath = noteFilePath(session, agent, num, scope);
    try {
      notes.push(JSON.parse(readFileSync(filePath, "utf8")));
    } catch (e) {
      debug(`readNotesFromDisk: skipping malformed ${filePath}: ${e.message}`);
    }
  }
  return notes;
}

// Enforces the per-agent per-session cap: when the namespace holds NOTE_CAP
// notes, the oldest (lowest sequence number) is evicted before the next write.
// The scratch store stays bounded; eviction is logged. Race tolerance: two
// same-agent writes in one tick can momentarily reach cap+1, and the next
// write restores the steady state.
function evictOldestIfAtCap(session, agent, scope) {
  const nums = listNoteNumbers(session, agent, scope);
  if (nums.length < NOTE_CAP) return;
  const oldest = nums[0];
  const filePath = noteFilePath(session, agent, oldest, scope);
  try {
    unlinkSync(filePath);
    debug(`evictOldestIfAtCap: evicted ${filePath} (cap ${NOTE_CAP})`);
  } catch (e) {
    debug(`evictOldestIfAtCap: eviction failed for ${filePath}: ${e.message}`);
  }
}

// --- Main plugin export ---

async function knowledgeGateServer(input, options) {
    // Re-emit the load-signal per server instance: the module-level emit ran
    // with import-time env, while test seams (and host restarts) bind later.
    // Overwrites the same status file with freshly resolved paths.
    emitLoadSignal(getEnablementState());
    const sessionAgentMap = new Map(); // sessionID → agent name

    // Project store root: captured once per server instance at init.
    // Precedence: env KNOWLEDGE_GATE_PROJECT_ROOT ?? input.directory ??
    // process.cwd() — env first (test seam), then the opencode PluginInput
    // workspace, then the cwd fallback (tests call server({}, {})). When the
    // workspace IS the config dir, projectDataDirFor redirects project-scope
    // paths into knowledge/projects/{name}/ so the stores stay distinct.
    const PROJECT_STORE_ROOT = process.env.KNOWLEDGE_GATE_PROJECT_ROOT
      ? resolve(process.env.KNOWLEDGE_GATE_PROJECT_ROOT)
      : (input && input.directory ? resolve(input.directory) : process.cwd());

    // Workspace discriminator: true when the current project IS the opencode
    // config directory. Used by scopesForInjection() to select which issue
    // scopes are injected into Overseer/Habit Builder context.
    const isInConfigDir = PROJECT_STORE_ROOT === CONFIG_STORE_ROOT;

    // Classification → store root. Explicit scope only: an invalid
    // scope maps to null so the write path can reject it loudly instead of
    // silently routing to a default store. Project scope resolves to the
    // config store root — projectDataDirFor appends the project namespace.
    function storeRootForScope(scope) {
      if (scope === "project") return CONFIG_STORE_ROOT;
      if (scope === "swarm") return CONFIG_STORE_ROOT;
      if (scope === "generic") return GENERIC_STORE_ROOT;
      return null;
    }

    // Per-store memory dir resolution: resolves the memory directory
    // for a given store scope. The legacy seam overrides apply to both stores.
    // Generic store nests under CONFIG_STORE_ROOT/knowledge/generic/ — bypass
    // storeDirFor which would double the "knowledge" segment.
    function memoryDirForScope(scope, projectName) {
      if (scope === "generic") {
        const seam = SEAM_DIR_OVERRIDES["memory"];
        if (seam) return seam;
        return join(GENERIC_STORE_ROOT, "memory");
      }
      if (scope === "project") return projectDataDirFor("memory", PROJECT_STORE_ROOT, projectName);
      return storeDirFor("memory", storeRootForScope(scope));
    }

    // Per-store issues dir resolution: same pattern as memoryDirForScope.
    // Used by issue_write and issue_update to resolve the correct store dir.
    function issuesDirForScope(scope, projectName) {
      if (scope === "generic") {
        const seam = SEAM_DIR_OVERRIDES["issues"];
        if (seam) return seam;
        return join(GENERIC_STORE_ROOT, "issues");
      }
      if (scope === "project") return projectDataDirFor("issues", PROJECT_STORE_ROOT, projectName);
      return storeDirFor("issues", storeRootForScope(scope));
    }

    // Per-store memory index path: each store owns its own
    // memory-search-index.jsonl.
    function memoryIndexPathForScope(scope) {
      return join(memoryDirForScope(scope), MEMORY_INDEX_FILE);
    }

    // --- Per-store in-memory cache (per server instance) ---
    // Each store gets its own cache with its own TTL, file count, and entry
    // list. The cache lives in the server closure, not module scope, so every
    // server() call yields fresh caches — tests get clean state without
    // re-importing the module.
    function makeCache() {
      return {
        entries: null,
        lastLoaded: null,
        ttlMs: parseInt(process.env.MEMORY_CACHE_TTL_MS || "30000", 10),
        isLoading: false,
        fileCount: 0
      };
    }
    const perStoreCaches = {
      project: makeCache(),
      generic: makeCache(),
      swarm: makeCache()
    };

    function getCacheForScope(scope) {
      return perStoreCaches[scope] || perStoreCaches.swarm;
    }

    function isCacheValid(scope) {
      const cache = getCacheForScope(scope);
      if (cache.entries === null || cache.lastLoaded === null) return false;
      if ((Date.now() - cache.lastLoaded) >= cache.ttlMs) return false;
      // Detect external file changes by comparing file count
      const dir = memoryDirForScope(scope);
      try {
        const currentCount = readdirSync(dir).filter(f => f.endsWith(".json")).length;
        if (currentCount !== cache.fileCount) {
          cache.entries = null;
          cache.lastLoaded = null;
          return false;
        }
      } catch (_) {
        return false;
      }
      return true;
    }

    function loadEntriesFromDisk(scope) {
      const dir = memoryDirForScope(scope);
      const cache = getCacheForScope(scope);
      if (!existsSync(dir)) {
        debug(`loadEntriesFromDisk: memory dir does not exist for scope ${scope}`);
        return [];
      }

      let files;
      try {
        files = readdirSync(dir).filter(f => f.endsWith(".json"));
      } catch (e) {
        debug(`loadEntriesFromDisk: failed to read memory dir: ${e.message}`);
        return [];
      }

      // Detect file count change — invalidates cache
      if (cache.entries !== null && files.length !== cache.fileCount) {
        debug(`loadEntriesFromDisk: file count changed (${cache.fileCount} → ${files.length}), cache invalidated`);
        cache.entries = null;
        cache.lastLoaded = null;
      }

      const entries = [];
      for (const file of files) {
        try {
          const raw = readFileSync(join(dir, file), "utf8");
          const entry = JSON.parse(raw);
          entries.push(entry);
        } catch (e) {
          debug(`loadEntriesFromDisk: skipping malformed ${file}: ${e.message}`);
        }
      }

      cache.entries = entries;
      cache.lastLoaded = Date.now();
      cache.fileCount = files.length;
      return entries;
    }

    // --- Derived memory search index ---
    // The index is a derived projection of the entry files: it never replaces
    // them as the source of truth, and rebuilding it never modifies an entry.

    // The same file-count signal isCacheValid already uses (L645)
    function getMemoryEntryFileCount(scope) {
      const dir = memoryDirForScope(scope);
      try {
        return readdirSync(dir).filter(f => f.endsWith(".json")).length;
      } catch (_) {
        return 0;
      }
    }

    // Usable iff it exists, parses, version === 1, and entryCount
    // matches the on-disk entry file count. `updated` is diagnostics-only.
    function isMemoryIndexValid(doc, scope) {
      if (!doc || typeof doc !== "object") return false;
      if (doc.version !== 1) return false;
      if (!Number.isInteger(doc.entryCount) || doc.entryCount < 0) return false;
      if (!Array.isArray(doc.entries)) return false;
      return doc.entryCount === getMemoryEntryFileCount(scope);
    }

    // The exact searchable projection searchMemory needs, plus the
    // tombstone marker. Tombstoned entries stay in the index with
    // superseded_by preserved; the unchanged !e.superseded_by filter in
    // searchMemory remains the exclusion mechanism.
    function projectMemoryEntry(e) {
      return {
        id: e.id,
        source_kd: e.source_kd,
        tags: e.tags || [],
        topic: e.topic || "",
        insight: e.insight || "",
        type: e.type,
        created: e.created,
        session: e.session,
        version: e.version,
        superseded_by: e.superseded_by ?? null
      };
    }

    // Backfill builder — reuses the existing readdir+parse scan; entry
    // files are never modified by a rebuild.
    function buildMemoryIndexDoc(scope) {
      const entries = loadEntriesFromDisk(scope);
      const cache = getCacheForScope(scope);
      return {
        version: 1,
        updated: new Date().toISOString(),
        entryCount: cache.fileCount,
        entries: entries.map(projectMemoryEntry)
      };
    }

    // Atomicity — tmp-file + rename so a crash never leaves a
    // truncated-but-parseable index; a truncated file is corrupt and rebuilds
    // on the next miss. Non-throwing: a failed index write is logged and the
    // scan-backed cache remains the fallback (failure isolation).
    function writeMemoryIndex(doc, scope) {
      const dir = memoryDirForScope(scope);
      // An absent store memory dir means a never-written store: an
      // empty store has nothing to index, so skip the write instead of
      // failing ENOENT on the tmp file. The scan-backed cache serves the
      // empty result set (failure isolation).
      if (!existsSync(dir)) {
        debug(`memory index: store dir absent for scope ${scope} — skipping index write`);
        return false;
      }
      const indexPath = memoryIndexPathForScope(scope);
      const tmpPath = `${indexPath}.tmp`;
      try {
        // Same ensure-parent pattern as memory_write/issue_write — the
        // tmp+rename sequence assumes a writable target directory.
        try { mkdirSync(dirname(indexPath), { recursive: true }); } catch (_) {}
        writeFileSync(tmpPath, JSON.stringify(doc), "utf8");
        renameSync(tmpPath, indexPath);
        return true;
      } catch (e) {
        debug(`memory index: write failed for scope ${scope} — ${e.message}`);
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch (_) {}
        return false;
      }
    }

    // Single rebuild path for write-through and backfill. Guarded
    // by the existing cache.isLoading flag; the sync body makes a real
    // overlap impossible, but the guard pins the contract. Never throws:
    // a rebuild failure leaves the store fully functional and the missing/
    // stale index self-heals on the next cache miss.
    function rebuildMemoryIndex(scope) {
      const cache = getCacheForScope(scope);
      if (cache.isLoading) return cache.entries || [];
      cache.isLoading = true;
      try {
        // Short-circuit never-written stores before the write path:
        // a merged search over absent stores stays diagnostic-silent and
        // creates zero directories; the scan serves the empty set.
        if (!existsSync(memoryDirForScope(scope))) {
          debug(`memory index: store dir absent for scope ${scope} — scan served, index write skipped`);
          return loadEntriesFromDisk(scope);
        }
        const doc = buildMemoryIndexDoc(scope);
        if (writeMemoryIndex(doc, scope)) {
          debug(`memory index: rebuilt ${doc.entryCount} entries for scope ${scope}`);
        } else {
          debug(`memory index: rebuild write failed for scope ${scope} — scan fallback remains`);
        }
        return doc.entries;
      } finally {
        cache.isLoading = false;
      }
    }

    // Cache-miss load path: serve from the single index document
    // when valid, otherwise rebuild (backfill) and serve. All scoring, sort,
    // limit, and result-shaping in searchMemory stays unchanged.
    function loadEntriesForSearch(scope) {
      const indexPath = memoryIndexPathForScope(scope);
      let doc;
      try {
        if (!existsSync(indexPath)) return rebuildMemoryIndex(scope);
        doc = JSON.parse(readFileSync(indexPath, "utf8"));
      } catch (e) {
        debug(`memory index: corrupt or unreadable for scope ${scope} — ${e.message}; rebuilding`);
        return rebuildMemoryIndex(scope);
      }
      if (!isMemoryIndexValid(doc, scope)) {
        debug(`memory index: invalid for scope ${scope} (version/count mismatch) — rebuilding`);
        return rebuildMemoryIndex(scope);
      }
      debug(`memory index: serving ${doc.entryCount} entries for scope ${scope}`);
      const cache = getCacheForScope(scope);
      cache.entries = doc.entries;
      cache.lastLoaded = Date.now();
      cache.fileCount = doc.entryCount;
      return cache.entries;
    }

    // --- Memory search ---

    /**
     * Scans knowledge/memory/ for JSON entries matching query parameters.
     * Uses per-store in-memory cache with configurable TTL to reduce disk I/O.
     * Returns entries sorted by tag-match count (descending), then recency.
     * When store is omitted, searches all stores and merges results; each
     * result carries a `store: "project"|"generic"|"swarm"` field.
     */
    function searchMemory(query) {
      const { tags = [], topic = "", limit = 5, store: storeFilter } = query;

      // Determine which stores to search
      const scopes = storeFilter ? [storeFilter] : ["swarm", "project", "generic"];

      // Collect entries from all target stores, each tagged with its scope.
      // Deduplicate by ID when the same entry exists in multiple stores (can
      // happen when stores resolve to the same dir under the test seam);
      // swarm takes precedence for backward compatibility.
      const seenIds = new Set();
      let allEntries = [];
      for (const scope of scopes) {
        const cache = getCacheForScope(scope);
        let entries;
        if (isCacheValid(scope)) {
          entries = cache.entries;
          debug(`searchMemory: cache hit for ${scope} (${entries.length} entries)`);
        } else {
          entries = loadEntriesForSearch(scope);
          debug(`searchMemory: cache miss for ${scope}, loaded ${entries.length} entries`);
        }
        for (const e of entries) {
          if (!seenIds.has(e.id)) {
            seenIds.add(e.id);
            allEntries.push({ ...e, _store: scope });
          }
        }
      }

      // Exclude superseded entries (tombstoned via memory_update superseded_by)
      // before scoring — a tombstoned entry no longer participates in search,
      // dedup matching (checkDuplicateMemory), or hint derivation.
      allEntries = allEntries.filter(e => !e.superseded_by);

      if (allEntries.length === 0) return [];

      // Score each entry by tag overlap count
      const scored = allEntries.map(entry => {
        const entryTags = entry.tags || [];
        const tagOverlap = tags.filter(t => entryTags.includes(t)).length;
        // Topic match: substring check, case-insensitive
        const topicMatch = topic && entry.topic
          ? entry.topic.toLowerCase().includes(topic.toLowerCase()) ? 1 : 0
          : 0;
        return { entry, score: tagOverlap + topicMatch * 2 };
      });

      // Sort by score descending, then by created timestamp descending (newest first)
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const aTime = new Date(a.entry.created || 0).getTime();
        const bTime = new Date(b.entry.created || 0).getTime();
        return bTime - aTime;
      });

      return scored
        .filter(s => s.score > 0 || (tags.length === 0 && !topic))
        .slice(0, limit)
        .map(s => ({
          id: s.entry.id,
          source_kd: s.entry.source_kd,
          tags: s.entry.tags || [],
          topic: s.entry.topic || "",
          insight: s.entry.insight || "",
          store: s.entry._store
        }));
    }

    // --- Hint derivation + dedup (depend on the per-server searchMemory) ---

    function deriveSearchHints(context) {
      const { mode = "", agentType = "", phase = "", scope = "" } = context || {};

      // Mechanical modes skip entirely — no hint overhead for trivial dispatches
      if (["preflight", "checkpoint", "cleanup"].includes(mode)) {
        return { hints: [], shouldHint: false };
      }

      // Collect tags from MODE mapping
      const tags = [...(MODE_TAG_MAP[mode] || [])];

      // Add agent-type tags
      const agentTags = AGENT_TAG_MAP[agentType] || [];
      tags.push(...agentTags);

      // Extract noun keywords from SCOPE (top 3)
      if (scope) {
        const keywords = scope
          .toLowerCase()
          .replace(/[^a-zA-Z0-9\s-]/g, " ")
          .split(/\s+/)
          .filter(w => w.length >= 3 && !STOP_WORDS.has(w) && !NOISE_WORDS.has(w));
        // Remove duplicates while preserving order, take top 3
        const unique = [...new Set(keywords)];
        tags.push(...unique.slice(0, 3));
      }

      // Deduplicate all tags
      const uniqueTags = [...new Set(tags)];

      if (uniqueTags.length === 0) {
        return { hints: [], shouldHint: false };
      }

      // Search memory with derived tags — call searchMemory directly (internal function)
      const results = searchMemory({ tags: uniqueTags, limit: 5 });
      if (results.length === 0) {
        return { hints: [], shouldHint: false };
      }

      // Generate hint lines from results
      const primaryTags = uniqueTags.slice(0, 2);
      const hints = generateHintLines(results, primaryTags);

      return { hints, shouldHint: hints.length > 0 };
    }

    function generateHintLines(results, primaryTags) {
      const lines = [];

      for (const tag of primaryTags) {
        if (lines.length >= 3) break;
        const count = results.filter(r => (r.tags || []).includes(tag)).length;
        if (count > 0) {
          const line = `[Memory: ${count} entries match "${tag}". Use memory_search("${tag}") to retrieve.]`;
          // Enforce byte limit — skip if line exceeds 300 bytes (hint must be compact)
          if (Buffer.byteLength(line, "utf8") <= 300) {
            lines.push(line);
          }
        }
      }

      // Fallback: if no tag-grouping worked, use generic line
      if (lines.length === 0 && results.length > 0) {
        const line = `[Memory: ${results.length} entries match current context. Use memory_search(tags=[...]) to retrieve.]`;
        if (Buffer.byteLength(line, "utf8") <= 300) {
          lines.push(line);
        }
      }

      return lines.slice(0, 3);
    }

    function checkDuplicateMemory(entry, threshold = 3) {
      if (!entry || !entry.topic) return null;

      const results = searchMemory({ tags: entry.tags || [], topic: entry.topic, limit: 5 });
      for (const r of results) {
        // Calculate overlap score: tag match + topic match
        const tagOverlap = (entry.tags || []).filter(t => (r.tags || []).includes(t)).length;
        const topicMatch = r.topic && entry.topic
          ? r.topic.toLowerCase().includes(entry.topic.toLowerCase()) ||
            entry.topic.toLowerCase().includes(r.topic.toLowerCase()) ? 2 : 0
          : 0;
        const score = tagOverlap + topicMatch;
        // Duplicate only when topic overlaps AND score clears the threshold —
        // shared tags alone (unrelated topics) must not skip a write.
        if (topicMatch && score >= threshold) {
          return r;
        }
      }

      return null;
    }

    debug("Knowledge Gate loaded");

    // --- Registered tools: memory tools + issue tools ---
    // Custom tools are registered through the plugin `tool` hook map so they
    // appear in the agent's callable tool list. Scribe-only gating (memory)
    // and Habit-Builder-only gating (issues) use ToolContext.agent (the
    // runtime passes it per call), falling back to the session map when the
    // context omits it.
    const pluginTools = {
      memory_search: {
        description: "Search knowledge/memory/ for prior session insights. Args: tags (string array), topic (string), limit (integer, default 5), store (optional project|generic|swarm — restricts search to one store). Returns JSON array of matching entries, each carrying a store field.",
        args: V2_SCHEMAS.memory_search,
        async execute(args, context) {
          const agent = (context?.agent || sessionAgentMap.get(context?.sessionID) || "unknown").toLowerCase();
          const query = {
            tags: args.tags || [],
            topic: args.topic || "",
            limit: args.limit || 5,
            store: args.store
          };
          debugCollapsed("memory_search", `memory_search: called by agent="${agent}" session="${context?.sessionID || "unknown"}" tags=${JSON.stringify(query.tags)} topic="${query.topic}" limit=${query.limit} store=${query.store || "all"}`);
          const results = searchMemory(query);
          debugCollapsed("memory_search", `memory_search: ${results.length} result(s) returned for agent="${agent}"`);
          return JSON.stringify(results, null, 2);
        }
      },
      memory_write: {
        description: "Write a validated memory entry to knowledge/memory/. Only Scribe may write. Args: entry (object with fields: id (optional), source_kd, tags, topic, insight, type, created, session, version), scope (required project|generic|swarm), project_name (optional — overrides the project subfolder when scope is project). Validates schema, checks tags against controlled vocabulary, deduplicates, auto-assigns ID, and writes to disk.",
        args: V2_SCHEMAS.memory_write,
        async execute(args, context) {
          const entry = args.entry;
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();

          // Permission check: only Scribe can write memory entries
          if (agent !== "scribe") {
            debug(`memory_write: rejected — called by non-Scribe agent "${agent}"`);
            return JSON.stringify({ error: "Only Scribe agent has permission to write memory entries. Called by: " + (agent || "unknown") });
          }

          // Scope resolution: explicit only — Scribe must classify the entry.
          const scope = resolveMemoryScope(args.scope);
          if (!scope) {
            return JSON.stringify({ error: "scope is required for memory_write — Scribe must classify the entry as project, generic, or swarm" });
          }
          // project_name override: sanitized before it becomes a path segment.
          const projectName = sanitizeToken(args.project_name);
          if (args.project_name !== undefined && !projectName) {
            return JSON.stringify({ error: "project_name must be a non-empty string without path separators" });
          }
          // Inject resolved scope into entry JSON before validation and
          // serialization — every entry on disk carries its scope.
          entry.scope = scope;
          const targetDir = memoryDirForScope(scope, projectName);

          // Ensure memory directory exists
          try { mkdirSync(targetDir, { recursive: true }); } catch (_) {}

          // Auto-assign ID before validation — so validateMemoryEntry sees a valid ID
          if (!entry.id || entry.id === "MEM-XXX") {
            // Per-store ID assignment: scan the target store for the next ID
            const cache = getCacheForScope(scope);
            let files;
            try {
              files = readdirSync(targetDir).filter(f => f.startsWith("entry-") && f.endsWith(".json"));
            } catch (_) {
              files = [];
            }
            let maxNum = 0;
            for (const file of files) {
              const numMatch = file.match(/entry-(\d+)\.json/);
              if (numMatch) {
                const num = parseInt(numMatch[1], 10);
                if (num > maxNum) maxNum = num;
              }
            }
            entry.id = `MEM-${String(maxNum + 1).padStart(3, "0")}`;
          }

          // Validate entry against canonical schema
          const validation = validateMemoryEntry(entry);
          if (!validation.valid) {
            debug(`memory_write: validation failed — ${validation.error}`);
            return JSON.stringify({ error: validation.error });
          }

          // Validate tags against controlled vocabulary (warn on unknown, still accept)
          const unknownTags = (entry.tags || []).filter(t => !ALL_VALID_TAGS.has(t));
          if (unknownTags.length > 0) {
            debug(`memory_write: unknown tags detected: ${unknownTags.join(", ")} — accepted with warning`);
          }

          // Check for duplicates (search memory excluding this entry's own ID if already known)
          const duplicate = checkDuplicateMemory(entry);
          if (duplicate && duplicate.id !== entry.id) {
            debug(`memory_write: duplicate detected — existing=${duplicate.id}, skipped`);
            return JSON.stringify({ message: "Duplicate entry detected, skipped", existing: duplicate.id });
          }

          // Write entry to disk
          const entryId = entry.id.replace("MEM-", "");
          const filePath = join(targetDir, `entry-${entryId}.json`);
          if (existsSync(filePath)) {
            debug(`memory_write: collision — ${filePath} already exists`);
            return JSON.stringify({ error: `Memory entry ${entry.id} already exists — use memory_update to modify it` });
          }
          try {
            writeFileSync(filePath, JSON.stringify(entry, null, 2), "utf8");
            // Invalidate cache so next search picks up the new entry
            const cache = getCacheForScope(scope);
            cache.entries = null;
            cache.lastLoaded = null;
            // Write-through: rebuild the derived index after the write
            rebuildMemoryIndex(scope);
            debug(`memory_write: written ${filePath} (scope: ${scope})`);
            return JSON.stringify({ message: "Memory entry written", id: entry.id, scope });
          } catch (e) {
            debug(`memory_write: write failed — ${e.message}`);
            return JSON.stringify({ error: `Failed to write memory entry: ${e.message}` });
          }
        }
      },
      memory_update: {
        description: "Update an existing memory entry in knowledge/memory/. Only Scribe may update. Args: id (string MEM-XXX), entry (object with any of: topic, insight, tags, source_kd, type, superseded_by), scope (optional project|generic|swarm). Preserves id/created/session/version. Setting superseded_by to a MEM-XXX ID tombstones the entry: it is excluded from future memory_search results. Passing \"\" or null as superseded_by clears the tombstone and restores the entry to search visibility.",
        args: V2_SCHEMAS.memory_update,
        async execute(args, context) {
          const { id, entry, scope: explicitScope } = args;
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();

          // Permission check: only Scribe can update memory entries
          if (agent !== "scribe") {
            debug(`memory_update: rejected — called by non-Scribe agent "${agent}"`);
            return JSON.stringify({ error: "Only Scribe agent has permission to update memory entries. Called by: " + (agent || "unknown") });
          }

          // id must match the canonical format (also guards path traversal)
          if (typeof id !== "string" || !/^MEM-\d{3}$/.test(id)) {
            debug(`memory_update: invalid or missing id — ${id}`);
            return JSON.stringify({ error: "Memory entry not found: " + id });
          }

          // Locate: named store first, then all stores by id (cross-store).
          // When scope is given, search only that store; when omitted, search
          // swarm first then project then generic — an id found in multiple
          // targets the first match (swarm takes priority for backward compat).
          const lookupScopes = explicitScope ? [explicitScope] : ["swarm", "project", "generic"];
          let found = null;
          for (const s of lookupScopes) {
            const candidate = join(memoryDirForScope(s), `entry-${id.replace("MEM-", "")}.json`);
            if (existsSync(candidate)) {
              found = { scope: s, filePath: candidate };
              break;
            }
          }
          if (!found) {
            const searched = explicitScope ? `store "${explicitScope}"` : "any store (swarm, project, generic)";
            debug(`memory_update: entry not found — ${id} in ${searched}`);
            return JSON.stringify({ error: "Memory entry not found: " + id });
          }

          // Empty patch — no updatable field supplied
          const UPDATABLE_FIELDS = ["topic", "insight", "tags", "source_kd", "type", "superseded_by"];
          if (!entry || typeof entry !== "object" || !UPDATABLE_FIELDS.some(f => f in entry)) {
            return JSON.stringify({ error: "Nothing to update" });
          }

          // Tombstone format check (format-only; entries are self-contained).
          // "" and null are explicit clear sentinels — they remove the tombstone
          // instead of validating as replacement IDs (the un-supersede path).
          if (
            entry.superseded_by !== undefined &&
            entry.superseded_by !== null &&
            entry.superseded_by !== "" &&
            !/^MEM-\d{3}$/.test(entry.superseded_by)
          ) {
            return JSON.stringify({ error: `superseded_by must match MEM-\\d{3}, got "${entry.superseded_by}"` });
          }

          // Load the existing entry and merge the partial patch
          let existing;
          try {
            existing = JSON.parse(readFileSync(found.filePath, "utf8"));
          } catch (e) {
            debug(`memory_update: failed to read ${found.filePath} — ${e.message}`);
            return JSON.stringify({ error: "Memory entry not found: " + id });
          }

          const merged = { ...existing, ...entry };
          // Preserve immutable fields from the on-disk entry
          merged.id = existing.id;
          merged.created = existing.created;
          merged.session = existing.session;
          merged.version = existing.version;

          // Validate the merged entry before writing
          const validation = validateMemoryEntry(merged);
          if (!validation.valid) {
            debug(`memory_update: validation failed — ${validation.error}`);
            return JSON.stringify({ error: validation.error });
          }

          try {
            writeFileSync(found.filePath, JSON.stringify(merged, null, 2), "utf8");
            // Invalidate cache so next search picks up the updated entry
            const cache = getCacheForScope(found.scope);
            cache.entries = null;
            cache.lastLoaded = null;
            // Write-through: rebuild the derived index after the update
            rebuildMemoryIndex(found.scope);
            debug(`memory_update: updated ${found.filePath} (scope: ${found.scope})`);
            return JSON.stringify({ message: "Memory entry updated", id: existing.id, scope: found.scope });
          } catch (e) {
            debug(`memory_update: write failed — ${e.message}`);
            return JSON.stringify({ error: `Failed to update memory entry: ${e.message}` });
          }
        }
      },
      memory_delete: {
        description: "Delete a memory entry from knowledge/memory/. Only Scribe may delete. Args: id (string MEM-XXX), scope (optional project|generic|swarm). Removes entry-{num}.json permanently — there is no VCS recovery (knowledge/ is gitignored). Prefer memory_update with superseded_by for supersession.",
        args: V2_SCHEMAS.memory_delete,
        async execute(args, context) {
          const { id, scope: explicitScope } = args;
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();

          // Permission check: only Scribe can delete memory entries
          if (agent !== "scribe") {
            debug(`memory_delete: rejected — called by non-Scribe agent "${agent}"`);
            return JSON.stringify({ error: "Only Scribe agent has permission to delete memory entries. Called by: " + (agent || "unknown") });
          }

          // id must match the canonical format (also guards path traversal)
          if (typeof id !== "string" || !/^MEM-\d{3}$/.test(id)) {
            debug(`memory_delete: invalid or missing id — ${id}`);
            return JSON.stringify({ error: "Memory entry not found: " + id });
          }

          // Locate: named store first, then all stores by id (cross-store).
          const lookupScopes = explicitScope ? [explicitScope] : ["swarm", "project", "generic"];
          let found = null;
          for (const s of lookupScopes) {
            const candidate = join(memoryDirForScope(s), `entry-${id.replace("MEM-", "")}.json`);
            if (existsSync(candidate)) {
              found = { scope: s, filePath: candidate };
              break;
            }
          }
          if (!found) {
            const searched = explicitScope ? `store "${explicitScope}"` : "any store (swarm, project, generic)";
            debug(`memory_delete: entry not found — ${id} in ${searched}`);
            return JSON.stringify({ error: "Memory entry not found: " + id });
          }

          try {
            unlinkSync(found.filePath);
            // Invalidate cache so next search drops the deleted entry
            const cache = getCacheForScope(found.scope);
            cache.entries = null;
            cache.lastLoaded = null;
            // Write-through: rebuild the derived index after the delete
            rebuildMemoryIndex(found.scope);
            debug(`memory_delete: deleted ${found.filePath} (scope: ${found.scope})`);
            return JSON.stringify({ message: "Memory entry deleted", id, scope: found.scope });
          } catch (e) {
            debug(`memory_delete: delete failed — ${e.message}`);
            return JSON.stringify({ error: `Failed to delete memory entry: ${e.message}` });
          }
        }
      },
      issue_write: {
        description: "Write a validated issue to the store named by scope (project|generic|swarm). Only Habit Builder may write. Args: issue (object with fields derived from the issue-record schema: id (optional), title, severity, status, created, session, assigned_to, tags, scope, recommended_by, recommendation, description, source_kd_reference, recommended_fix, acceptance_criteria), project_name (optional — overrides the project subfolder when scope is project). Unknown keys are rejected with an error naming the key. Validates schema, auto-assigns per-store numeric ID, and writes {store}/knowledge/issues/issue-{N}.md with scope persisted in frontmatter.",
        args: V2_SCHEMAS.issue_write,
        async execute(args, context) {
          const issue = args.issue;
          const project_name = args.project_name;
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();

          // Permission check: only Habit Builder can write issues (mirrors
          // the memory_write Scribe gate — agent check, no opencode
          // permission surface).
          if (agent !== "habit-builder") {
            debug(`issue_write: rejected — called by non-habit-builder agent "${agent}"`);
            return JSON.stringify({ error: "Only Habit Builder agent has permission to write issues. Called by: " + (agent || "unknown") });
          }

          // Validation covers the required scope — missing/invalid scope is
          // rejected here, never inferred.
          const validation = validateIssue(issue);
          if (!validation.valid) {
            debug(`issue_write: validation failed — ${validation.error}`);
            return JSON.stringify({ error: validation.error });
          }

          // project_name override: sanitized before it becomes a path segment.
          const projectName = sanitizeToken(project_name);
          if (project_name !== undefined && !projectName) {
            return JSON.stringify({ error: "project_name must be a non-empty string without path separators" });
          }

          const issuesDir = issuesDirForScope(issue.scope, projectName);
          // mkdir -p on write: the target store's issues dir may not exist yet
          try { mkdirSync(issuesDir, { recursive: true }); } catch (_) {}

          // Per-store numeric ID assignment: explicit id honored,
          // otherwise max(id)+1 within the target store.
          const id = issue.id !== undefined ? issue.id : getNextIssueIdForStore(issuesDir);

          // Persisted frontmatter derived from the schema field order; status
          // is open at creation and null assigned_to is omitted (unchanged).
          const issueDoc = {};
          for (const key of ISSUE_FRONTMATTER_FIELDS) {
            if (key === "id") { issueDoc.id = id; continue; }
            if (key === "status") { issueDoc.status = "open"; continue; }
            if (issue[key] === undefined) continue;
            if (key === "assigned_to" && issue[key] === null) continue;
            issueDoc[key] = issue[key];
          }

          // Body sections derived from the schema's bodySection fields in
          // declaration order (Description, Source KD Reference, Recommended
          // Fix, Acceptance Criteria).
          const bodySections = ISSUE_BODY_FIELDS
            .filter(([field]) => issue[field] !== undefined)
            .map(([field, heading]) => [heading, issue[field]]);

          const filePath = join(issuesDir, `issue-${id}.md`);
          try {
            writeFileSync(filePath, serializeIssueFile(issueDoc, bodySections), "utf8");
            debug(`issue_write: written ${filePath}`);
            return JSON.stringify({ message: "Issue written", id, scope: issue.scope, path: filePath });
          } catch (e) {
            debug(`issue_write: write failed — ${e.message}`);
            return JSON.stringify({ error: `Failed to write issue: ${e.message}` });
          }
        }
      },
      issue_update: {
        description: "Update an existing issue in the store named by scope. Only Habit Builder may update. Args: id (number), scope (required project|generic|swarm), changes (object with any mutable field declared by the issue-record schema — status, severity, assigned_to, tags, recommended_by, recommendation — plus resolution and append_section {heading, body}), project_name (optional — overrides the project subfolder when scope is project). Flipping status to resolved and/or passing a resolution closes the issue: status flips and a ## Resolution (YYYY-MM-DD) section is appended. append_section appends a ## heading section with the supplied body, leaving the frontmatter and every pre-existing body byte untouched and the status unchanged; appending to a resolved issue requires status in the same call. Any other changes key is an error naming the key. Returns { message, id, path } — plus byte_delta { before, after, appended } on an append — or { error }.",
        args: V2_SCHEMAS.issue_update,
        async execute(args, context) {
          const { id, scope, changes, project_name } = args;
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();

          // Permission check: only Habit Builder can update issues
          if (agent !== "habit-builder") {
            debug(`issue_update: rejected — called by non-habit-builder agent "${agent}"`);
            return JSON.stringify({ error: "Only Habit Builder agent has permission to update issues. Called by: " + (agent || "unknown") });
          }

          // id must be a positive integer (also guards path traversal into
          // the store dirs, mirroring the memory_write id-guard)
          if (!Number.isInteger(id) || id < 1) {
            return JSON.stringify({ error: `id must be a positive integer, got "${id}"` });
          }
          // scope is required — ambiguous scope-omission removed
          if (!scope || (scope !== "project" && scope !== "generic" && scope !== "swarm")) {
            return JSON.stringify({ error: "scope parameter is required for issue_update" });
          }
          if (!changes || typeof changes !== "object") {
            return JSON.stringify({ error: "changes must be an object" });
          }
          // An unknown key is a hard error naming the key: the declared change
          // keys derive from the issue-record schema (every mutable frontmatter
          // field plus the update-only verbs), so an undeclared key cannot
          // vanish behind a success response and no mutable field is missing.
          const declaredChangeKeys = ISSUE_CHANGE_KEYS;
          for (const key of Object.keys(changes)) {
            if (!declaredChangeKeys.includes(key)) {
              debug(`issue_update: rejected unknown changes key "${key}"`);
              return JSON.stringify({
                error: `Unknown changes key "${key}" — declared keys are ${declaredChangeKeys.join(", ")}`,
              });
            }
          }
          if (changes.status !== undefined && !ISSUE_RECORD_SCHEMA.status.enum.includes(changes.status)) {
            return JSON.stringify({ error: `status must be "open" or "resolved", got "${changes.status}"` });
          }
          if (changes.severity !== undefined && !ISSUE_RECORD_SCHEMA.severity.enum.includes(changes.severity)) {
            return JSON.stringify({ error: `severity must be one of: ${ISSUE_RECORD_SCHEMA.severity.enum.join(", ")}, got "${changes.severity}"` });
          }
          if (changes.resolution !== undefined && typeof changes.resolution !== "string") {
            return JSON.stringify({ error: "resolution must be a string" });
          }
          if (changes.assigned_to !== undefined && changes.assigned_to !== null && typeof changes.assigned_to !== "string") {
            return JSON.stringify({ error: "assigned_to must be a string or null" });
          }
          if (changes.tags !== undefined && (!Array.isArray(changes.tags) || changes.tags.some(t => typeof t !== "string"))) {
            return JSON.stringify({ error: "tags must be an array of strings" });
          }
          if (changes.recommended_by !== undefined && !isValidRecommendedBy(changes.recommended_by)) {
            return JSON.stringify({ error: `recommended_by must be "user" or "agent:<role>" (role one of: ${AGENT_ROLES.join(", ")}), got "${changes.recommended_by}"` });
          }
          if (changes.recommendation !== undefined && (typeof changes.recommendation !== "string" || /[\r\n]/.test(changes.recommendation))) {
            return JSON.stringify({ error: "recommendation must be a one-line string" });
          }
          const appendSection = changes.append_section;
          if (appendSection !== undefined) {
            if (appendSection === null || typeof appendSection !== "object" || Array.isArray(appendSection)) {
              return JSON.stringify({ error: "append_section must be an object with heading and body" });
            }
            if (typeof appendSection.heading !== "string" || !appendSection.heading.trim() || /[\r\n]/.test(appendSection.heading)) {
              return JSON.stringify({ error: "append_section.heading must be a single-line non-empty string without the \"## \" marker" });
            }
            if (typeof appendSection.body !== "string") {
              return JSON.stringify({ error: "append_section.body must be a string" });
            }
          }
          // Frontmatter writes derived from the mutable schema fields present
          // in `changes`; a resolution implies closing (unchanged).
          const frontmatterUpdates = {};
          for (const key of Object.keys(changes)) {
            if (ISSUE_RECORD_SCHEMA[key]?.mutable && changes[key] !== undefined) {
              frontmatterUpdates[key] = changes[key];
            }
          }
          if (changes.status === undefined && changes.resolution !== undefined) {
            frontmatterUpdates.status = "resolved";
          }
          if (Object.keys(frontmatterUpdates).length === 0 && appendSection === undefined) {
            return JSON.stringify({ error: "Nothing to update" });
          }

          // project_name override: sanitized before it becomes a path segment.
          const projectName = sanitizeToken(project_name);
          if (project_name !== undefined && !projectName) {
            return JSON.stringify({ error: "project_name must be a non-empty string without path separators" });
          }

          // Locate issue in the specified store (scope is required)
          const issuesDir = issuesDirForScope(scope, projectName);
          const filePath = join(issuesDir, `issue-${id}.md`);
          if (!existsSync(filePath)) {
            return JSON.stringify({ error: `Issue ${id} not found in store "${scope}"` });
          }
          const found = { scope, filePath };

          let raw;
          try {
            raw = readFileSync(found.filePath, "utf8");
          } catch (e) {
            return JSON.stringify({ error: `Failed to read issue ${id}: ${e.message}` });
          }
          const fmMatch = raw.match(/^---\n([\s\S]*?)\n---/);
          if (!fmMatch) {
            return JSON.stringify({ error: `Issue ${id} has no valid frontmatter` });
          }

          // A closure block lands on an open issue; appending to a closed
          // record is refused unless the call also sets status, so a resolved
          // issue cannot be edited behind an unchanged status.
          if (appendSection !== undefined && changes.status === undefined) {
            const statusLine = (fmMatch[1].match(/^status:[ \t]*(.*)$/m) || [])[1];
            if (statusLine !== undefined && statusLine.trim().replace(/^["']|["']$/g, "") === "resolved") {
              debug(`issue_update: refused append to resolved issue ${id} without a status change`);
              return JSON.stringify({ error: `Issue ${id} is resolved — pass status with append_section to append a section` });
            }
          }

          // Surgical frontmatter update: replace only the lines for the
          // fields in `frontmatterUpdates` (each derived from the mutable
          // schema set) and keep every other frontmatter field byte-identical,
          // so the issue schema is preserved. A field not yet present in the
          // frontmatter is appended.
          const outLines = [];
          const replacedKeys = new Set();
          for (const line of fmMatch[1].split("\n")) {
            const keyMatch = line.match(/^(\w+):/);
            if (keyMatch && Object.prototype.hasOwnProperty.call(frontmatterUpdates, keyMatch[1])) {
              outLines.push(serializeIssueFrontmatterField(keyMatch[1], frontmatterUpdates[keyMatch[1]]));
              replacedKeys.add(keyMatch[1]);
              continue;
            }
            outLines.push(line);
          }
          for (const key of Object.keys(frontmatterUpdates)) {
            if (!replacedKeys.has(key)) {
              outLines.push(serializeIssueFrontmatterField(key, frontmatterUpdates[key]));
            }
          }

          const appendText = appendSection !== undefined
            ? `\n## ${appendSection.heading.trim()}\n\n${appendSection.body.replace(/\s+$/, "")}\n`
            : "";

          let newContent;
          if (appendSection !== undefined) {
            // Byte-preserving path: the bytes after the frontmatter are sliced
            // verbatim instead of normalized, so every pre-existing body byte
            // survives the append and the append is the only change.
            const frontmatterBlock = Object.keys(frontmatterUpdates).length > 0
              ? `---\n${outLines.join("\n")}\n---`
              : fmMatch[0];
            newContent = frontmatterBlock + raw.slice(fmMatch[0].length) + appendText;
          } else {
            const body = raw.slice(fmMatch[0].length).replace(/^\n+/, "");
            newContent = `---\n${outLines.join("\n")}\n---\n\n${body.replace(/\s+$/, "")}\n`;
          }
          if (changes.resolution !== undefined) {
            const resolutionDate = new Date().toISOString().slice(0, 10);
            newContent += `\n## Resolution (${resolutionDate})\n\n${changes.resolution.replace(/\s+$/, "")}\n`;
          }

          try {
            writeFileSync(found.filePath, newContent, "utf8");
            debug(`issue_update: updated ${found.filePath} (status ${frontmatterUpdates.status || "unchanged"})`);
            const response = { message: "Issue updated", id, path: found.filePath };
            if (appendSection !== undefined) {
              response.byte_delta = {
                before: Buffer.byteLength(raw, "utf8"),
                after: Buffer.byteLength(newContent, "utf8"),
                appended: Buffer.byteLength(appendText, "utf8"),
              };
            }
            return JSON.stringify(response);
          } catch (e) {
            debug(`issue_update: write failed — ${e.message}`);
            return JSON.stringify({ error: `Failed to update issue ${id}: ${e.message}` });
          }
        }
      },
      issue_move: {
        description: "Move an issue between stores (project|generic|swarm). Only Habit Builder may move issues. Args: id (number, required), from_scope (required), to_scope (required), reason (optional string), project_name (optional — overrides the project subfolder when to_scope is project). Copies the issue to the target store, updates scope in frontmatter, and deletes from source. If the target store already holds an issue with the same ID, a fresh target-store ID is assigned and the original ID is preserved as moved_from in frontmatter. Returns { message, id, source_id, path } or { error }.",
        args: V2_SCHEMAS.issue_move,
        async execute(args, context) {
          const { id, from_scope, to_scope, reason, project_name } = args;
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();

          // Permission check: only Habit Builder can move issues
          if (agent !== "habit-builder") {
            debug(`issue_move: rejected — called by non-authorized agent "${agent}"`);
            return JSON.stringify({ error: "Only Habit Builder has permission to move issues. Called by: " + (agent || "unknown") });
          }

          // Validate id
          if (!Number.isInteger(id) || id < 1) {
            return JSON.stringify({ error: `id must be a positive integer, got "${id}"` });
          }

          // Validate scopes
          const validScopes = ["project", "generic", "swarm"];
          if (!validScopes.includes(from_scope)) {
            return JSON.stringify({ error: `from_scope must be one of: ${validScopes.join(", ")}, got "${from_scope}"` });
          }
          if (!validScopes.includes(to_scope)) {
            return JSON.stringify({ error: `to_scope must be one of: ${validScopes.join(", ")}, got "${to_scope}"` });
          }

          // Cannot move to the same scope
          if (from_scope === to_scope) {
            return JSON.stringify({ error: `Cannot move issue ${id} from ${from_scope} to ${to_scope} — same scope` });
          }

          // project_name override: sanitized before it becomes a path segment.
          const projectName = sanitizeToken(project_name);
          if (project_name !== undefined && !projectName) {
            return JSON.stringify({ error: "project_name must be a non-empty string without path separators" });
          }

          // Read issue from source store
          const sourceDir = issuesDirForScope(from_scope);
          const sourcePath = join(sourceDir, `issue-${id}.md`);
          if (!existsSync(sourcePath)) {
            return JSON.stringify({ error: `Issue ${id} not found in store "${from_scope}"` });
          }

          let raw;
          try {
            raw = readFileSync(sourcePath, "utf8");
          } catch (e) {
            return JSON.stringify({ error: `Failed to read issue ${id} from ${from_scope}: ${e.message}` });
          }

          // Parse frontmatter to extract issue data
          const fmMatch = raw.match(/^---\n([\s\S]*?)\n---/);
          if (!fmMatch) {
            return JSON.stringify({ error: `Issue ${id} has no valid frontmatter` });
          }

          // Parse the issue to get its data
          const issue = parseIssueFile(raw, `issue-${id}.md`);
          if (!issue) {
            return JSON.stringify({ error: `Failed to parse issue ${id}` });
          }

          // Update scope in frontmatter
          let newContent = raw.replace(
            /^scope:\s*(project|generic|swarm)\s*$/m,
            `scope: ${to_scope}`
          );

          // Write to target store
          const targetDir = issuesDirForScope(to_scope, projectName);
          const targetPath = join(targetDir, `issue-${id}.md`);

          // Collision safety: per-store ID spaces make same-ID
          // collisions the expected case when bubbling low-numbered IDs
          // across stores. Never overwrite an existing target file — reassign
          // a fresh target-store ID and record the source ID as provenance.
          // targetPath === sourcePath only under the legacy single-dir test
          // seam, where the "existing" file is the issue being moved itself.
          let movedId = id;
          if (targetPath !== sourcePath && existsSync(targetPath)) {
            movedId = getNextIssueIdForStore(targetDir);
            newContent = newContent.replace(/^id:\s*\d+\s*$/m, `id: ${movedId}`);
            newContent = newContent.replace(/^# Issue \d+:/m, `# Issue ${movedId}:`);
            newContent = newContent.replace(
              /^(scope:\s*(?:project|generic|swarm)\s*)$/m,
              `$1\nmoved_from: ${from_scope}/issue-${id}`
            );
            debug(`issue_move: ID collision in ${to_scope} — reassigned issue ${id} to ${movedId}`);
          }
          const finalPath = movedId === id ? targetPath : join(targetDir, `issue-${movedId}.md`);

          try {
            // Ensure target directory exists
            mkdirSync(targetDir, { recursive: true });
            writeFileSync(finalPath, newContent, "utf8");
            debug(`issue_move: copied ${sourcePath} to ${finalPath}`);
          } catch (e) {
            return JSON.stringify({ error: `Failed to write issue ${id} to ${to_scope}: ${e.message}` });
          }

          // Delete from source store
          try {
            unlinkSync(sourcePath);
            debug(`issue_move: deleted source ${sourcePath}`);
          } catch (e) {
            // Target written but source not deleted — log warning but don't fail
            debug(`issue_move: WARNING — failed to delete source ${sourcePath}: ${e.message}`);
          }

          return JSON.stringify({
            message: movedId === id
              ? `Issue ${id} moved from ${from_scope} to ${to_scope}`
              : `Issue ${id} moved from ${from_scope} to ${to_scope} — target store already had an issue ${id}, assigned fresh ID ${movedId}`,
            id: movedId,
            source_id: id,
            path: finalPath,
            from_scope,
            to_scope,
            reason: reason || null
          });
        }
      },
      issue_read: {
        description: "Read an issue from the store named by scope (project|generic|swarm). Every agent role may read — the issue stores are read through this gate tool; non-agent callers are refused before any store access. Args: id (number, required), scope (required project|generic|swarm — the store to search), project_name (optional — overrides the project subfolder when scope is project). Reads the issue file from the scope's store and returns the full issue (frontmatter fields plus body sections: Description, Source KD Reference, Recommended Fix, Acceptance Criteria, Resolution). Returns the issue object or { error }.",
        args: V2_SCHEMAS.issue_read,
        async execute(args, context) {
          const { id, scope, project_name } = args;
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();

          // Authorization precedes argument validation and every store access:
          // a non-agent caller learns nothing about the store, not even which
          // ids exist. Every agent role is admitted to read.
          if (!isAgentRole(agent)) {
            const store = scope || "(unspecified)";
            const caller = agent || "unknown";
            gateRecordEvent(
              "ISSUE_READ_REFUSED",
              [["agent", caller], ["store", store]],
              "caller is not an agent role",
              `issue_read_refused|${caller}|${store}`
            );
            return JSON.stringify({
              error: `Only ${ISSUE_CURATOR_LABEL} may read issues. Called by: ${caller} (store: ${store})`
            });
          }

          // id must be a positive integer (guards path traversal into the
          // store dirs, mirroring issue_update).
          if (!Number.isInteger(id) || id < 1) {
            return JSON.stringify({ error: `id must be a positive integer, got "${id}"` });
          }
          // scope is required — the store to search (mirrors issue_update).
          if (!scope || (scope !== "project" && scope !== "generic" && scope !== "swarm")) {
            return JSON.stringify({ error: "scope parameter is required for issue_read" });
          }

          // project_name override: sanitized before it becomes a path segment.
          const projectName = sanitizeToken(project_name);
          if (project_name !== undefined && !projectName) {
            return JSON.stringify({ error: "project_name must be a non-empty string without path separators" });
          }

          const issuesDir = issuesDirForScope(scope, projectName);
          const filePath = join(issuesDir, `issue-${id}.md`);
          if (!existsSync(filePath)) {
            return JSON.stringify({ error: `Issue ${id} not found in store "${scope}"` });
          }

          let raw;
          try {
            raw = readFileSync(filePath, "utf8");
          } catch (e) {
            debug(`issue_read: failed to read ${filePath}: ${e.message}`);
            return JSON.stringify({ error: `Failed to read issue ${id}: ${e.message}` });
          }

          const issue = parseIssueFile(raw, `issue-${id}.md`);
          if (!issue) {
            return JSON.stringify({ error: `Issue ${id} has no valid frontmatter` });
          }

          // Attach the body sections (everything after the frontmatter) so the
          // caller sees the full issue content, not just the frontmatter.
          const fmMatch = raw.match(/^---\n[\s\S]*?\n---/);
          const body = fmMatch ? raw.slice(fmMatch[0].length).replace(/^\n+/, "").trim() : "";
          issue.body = body;
          debug(`issue_read: read ${filePath} for agent="${agent}"`);
          return JSON.stringify(issue, null, 2);
        }
      },
      memory_note: {
        description: "Write a short-term memory note to knowledge/short-term/{session}/{agent}/. Every agent may write into its own namespace for the current session; the note is session-scoped scratch state. At 100 notes per agent per session the oldest note is evicted. Args: topic (string max 100 chars), content (string max 2000 chars), tags (optional, 0-5 strings), scope (optional project|generic|swarm). Returns { message, id } or { error }. Callable as memory_note, or through Code Mode as tools.memory_note.",
        args: V2_SCHEMAS.memory_note,
        async execute(args, context) {
          const agent = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();
          const session = context.sessionID || "";
          const { topic = "", content = "", tags, scope: explicitScope } = args;
          // Scope resolution: explicit → "swarm" default
          const scope = (explicitScope === "project" || explicitScope === "generic" || explicitScope === "swarm")
            ? explicitScope : "swarm";

          if (!agent || !session) {
            return JSON.stringify({ error: "Unable to determine caller agent or session" });
          }

          // Cheap write path — validates only the note schema + cap, with no
          // long-term search or dedup, so agents persist in-flight state
          // without predicting compaction.
          if (typeof topic !== "string" || topic.length > 100) {
            return JSON.stringify({ error: `topic must be a string ≤100 chars, got length ${topic?.length || 0}` });
          }
          if (typeof content !== "string" || content.length > 2000) {
            return JSON.stringify({ error: `content must be a string ≤2000 chars, got length ${content?.length || 0}` });
          }
          if (tags !== undefined) {
            if (!Array.isArray(tags) || tags.length > 5 || tags.some(t => typeof t !== "string")) {
              return JSON.stringify({ error: "tags must be an array with 0-5 string items" });
            }
          }

          // The namespace is derived from caller identity — memory_note takes
          // no agent/session args, so a write can never target another agent's
          // namespace. Sanitization rejects traversal-shaped tokens before the
          // path join (the tool-level write boundary, mirroring memory_write).
          const dir = noteDirFor(session, agent, scope);
          if (!dir) {
            debug(`memory_note: rejected tokens session="${session}" agent="${agent}"`);
            return JSON.stringify({ error: "Invalid session or agent token" });
          }

          evictOldestIfAtCap(session, agent, scope);
          const next = getNextNoteNumber(session, agent, scope);
          const note = {
            id: noteIdFor(session, agent, next),
            agent,
            session,
            created: new Date().toISOString(),
            topic,
            content,
            version: NOTE_VERSION
          };
          if (tags !== undefined) note.tags = tags;

          try {
            mkdirSync(dir, { recursive: true });
            writeFileSync(noteFilePath(session, agent, next, scope), JSON.stringify(note, null, 2), "utf8");
            debug(`memory_note: written ${noteFilePath(session, agent, next, scope)} (scope: ${scope})`);
            return JSON.stringify({ message: "Short-term note written", id: note.id, scope });
          } catch (e) {
            debug(`memory_note: write failed — ${e.message}`);
            return JSON.stringify({ error: `Failed to write short-term note: ${e.message}` });
          }
        }
      },
      memory_note_read: {
        description: "Read short-term memory notes from knowledge/short-term/. Args: id (string ST-...) to read one note; agent and/or session (strings) to read a namespace (Scribe only — the promotion path). Agents may read only their own notes; Scribe may read any agent's notes. Returns the note object, an array of note objects, or { error }.",
        args: V2_SCHEMAS.memory_note_read,
        async execute(args, context) {
          const caller = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();
          const currentSession = context.sessionID || "";
          const { id, agent, session, scope: explicitScope } = args;
          const scope = (explicitScope === "project" || explicitScope === "generic" || explicitScope === "swarm")
            ? explicitScope : "swarm";

          if (id) {
            const parsed = parseNoteId(id);
            if (!parsed) {
              debug(`memory_note_read: invalid id — ${id}`);
              return JSON.stringify({ error: "Invalid note id: " + id });
            }
            // Owner reads own; Scribe reads any (promotion path prerequisite).
            if (caller !== "scribe" && parsed.agent !== caller) {
              debug(`memory_note_read: rejected — ${caller} tried to read ${parsed.agent}'s note`);
              return JSON.stringify({ error: "Permission denied: agents may read only their own short-term notes. Called by: " + (caller || "unknown") });
            }
            const filePath = noteFilePath(parsed.session, parsed.agent, Number(parsed.num), scope);
            if (!filePath || !existsSync(filePath)) {
              return JSON.stringify({ error: "Short-term note not found: " + id });
            }
            try {
              return JSON.stringify(JSON.parse(readFileSync(filePath, "utf8")), null, 2);
            } catch (e) {
              debug(`memory_note_read: malformed note ${filePath}: ${e.message}`);
              return JSON.stringify({ error: "Short-term note not found: " + id });
            }
          }

          // Namespace read — Scribe only.
          if (agent !== undefined || session !== undefined) {
            if (caller !== "scribe") {
              debug(`memory_note_read: rejected — non-Scribe ${caller} requested a namespace read`);
              return JSON.stringify({ error: "Permission denied: only Scribe may read other agents' short-term notes. Called by: " + (caller || "unknown") });
            }
            if (agent === undefined) {
              return JSON.stringify({ error: "Namespace read requires an agent; list a whole session with memory_notes_list" });
            }
            const notes = readNotesFromDisk(session || currentSession, agent, scope);
            return JSON.stringify(notes, null, 2);
          }

          return JSON.stringify({ error: "Specify id or agent to read" });
        }
      },
      memory_notes_list: {
        description: "List short-term memory notes in knowledge/short-term/. Returns a summary array [{ id, agent, created, topic }]. Non-Scribe agents see only their own notes in the current session; Scribe sees any agent's notes — or all agents' notes in a session when no agent is given.",
        args: V2_SCHEMAS.memory_notes_list,
        async execute(args, context) {
          const caller = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();
          const currentSession = context.sessionID || "";
          const { agent, session, scope: explicitScope } = args || {};
          const scope = (explicitScope === "project" || explicitScope === "generic" || explicitScope === "swarm")
            ? explicitScope : "swarm";

          const targetSession = session || currentSession;
          const targetAgent = agent || caller;

          // Owner scope: a non-Scribe may list only its own namespace.
          if (caller !== "scribe" && (targetAgent !== caller || targetSession !== currentSession)) {
            debug(`memory_notes_list: rejected — ${caller} requested ${targetAgent}/${targetSession}`);
            return JSON.stringify({ error: "Permission denied: agents may list only their own short-term notes. Called by: " + (caller || "unknown") });
          }

          const toSummary = note => ({ id: note.id, agent: note.agent, created: note.created, topic: note.topic });

          if (caller === "scribe" && agent === undefined) {
            // Scribe listing a whole session — the promotion path scans every
            // agent namespace under the session tree.
            const safeSession = sanitizeToken(targetSession);
            if (!safeSession) return JSON.stringify({ error: "Invalid session token" });
            const stDir = shortTermDirForScope(scope);
            const sessionRoot = join(stDir, safeSession);
            let entries = [];
            try {
              entries = existsSync(sessionRoot) ? readdirSync(sessionRoot, { withFileTypes: true }) : [];
            } catch (e) {
              debug(`memory_notes_list: failed to read ${sessionRoot}: ${e.message}`);
              return JSON.stringify([]);
            }
            const summaries = [];
            for (const entry of entries) {
              if (!entry.isDirectory()) continue;
              const safeAgent = sanitizeToken(entry.name);
              if (!safeAgent) continue;
              for (const note of readNotesFromDisk(safeSession, safeAgent, scope)) summaries.push(toSummary(note));
            }
            return JSON.stringify(summaries, null, 2);
          }

          const notes = readNotesFromDisk(targetSession, targetAgent, scope);
          return JSON.stringify(notes.map(toSummary), null, 2);
        }
      },
      memory_note_delete: {
        description: "Delete a short-term memory note from knowledge/short-term/. Args: id (string ST-...). The owner may delete own notes; Scribe may delete any agent's notes. Removes note-{NNN}.json permanently — the short-term store is session-scoped scratch state.",
        args: V2_SCHEMAS.memory_note_delete,
        async execute(args, context) {
          const { id, scope: explicitScope } = args;
          const scope = (explicitScope === "project" || explicitScope === "generic" || explicitScope === "swarm")
            ? explicitScope : "swarm";
          const caller = (context.agent || sessionAgentMap.get(context.sessionID) || "").toLowerCase();
          const parsed = parseNoteId(id);
          if (!parsed) {
            debug(`memory_note_delete: invalid id — ${id}`);
            return JSON.stringify({ error: "Invalid note id: " + id });
          }
          // Owner deletes own; Scribe deletes any (promotion path cleanup).
          if (caller !== "scribe" && parsed.agent !== caller) {
            debug(`memory_note_delete: rejected — ${caller} tried to delete ${parsed.agent}'s note`);
            return JSON.stringify({ error: "Permission denied: agents may delete only their own short-term notes. Called by: " + (caller || "unknown") });
          }
          const filePath = noteFilePath(parsed.session, parsed.agent, Number(parsed.num), scope);
          if (!filePath || !existsSync(filePath)) {
            return JSON.stringify({ error: "Short-term note not found: " + id });
          }
          try {
            unlinkSync(filePath);
            debug(`memory_note_delete: deleted ${filePath}`);
            return JSON.stringify({ message: "Short-term note deleted", id });
          } catch (e) {
            debug(`memory_note_delete: delete failed — ${e.message}`);
            return JSON.stringify({ error: `Failed to delete short-term note: ${e.message}` });
          }
        }
      }
    };

    // Promotion helper (copy-then-clear): reads every short-term
    // note for a session, writes each selected note into the long-term store
    // with the session's COMPOSED KD as source_kd, then clears the session's
    // short-term store. The Scribe systemTransform instruction describes the
    // same contract in tool terms; this function is the deterministic
    // implementation exercised by the promotion tests. Clear failure is logged
    // and non-fatal (mirrors KD cleanup) — lifecycle-end cleanup remains
    // the safety net for sessions that never reach EXTRACT.
    function promoteShortTermNotes(sessionID, composedKdPath, options = {}) {
      const select = typeof options.select === "function" ? options.select : () => true;
      const scope = options.scope || "swarm";
      const targetDir = memoryDirForScope(scope);
      const promoted = [];
      const skipped = [];
      const safeSession = sanitizeToken(sessionID);
      if (!safeSession) return { promoted, skipped, cleared: false, error: "Invalid session token" };

      // read-all: every agent namespace under the session tree —
      // scope-aware: reads from the correct store's short-term directory.
      const stDir = shortTermDirForScope(scope);
      const sessionRoot = join(stDir, safeSession);
      const notes = [];
      try {
        const entries = existsSync(sessionRoot) ? readdirSync(sessionRoot, { withFileTypes: true }) : [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const safeAgent = sanitizeToken(entry.name);
          if (!safeAgent) continue;
          for (const note of readNotesFromDisk(safeSession, safeAgent, scope)) notes.push(note);
        }
      } catch (e) {
        debug(`promoteShortTermNotes: failed to read ${sessionRoot}: ${e.message}`);
        return { promoted, skipped, cleared: false };
      }

      // write: each selected note becomes a long-term entry (copy). The
      // long-term schema is stricter than the note schema, so promotion
      // adapts: id is assigned up front (validation requires MEM-\d{3}),
      // tags are padded to the 2-tag minimum with controlled-vocabulary
      // defaults, and content is truncated to the 500-char insight bound.
      // Ensure the target store's memory dir exists (mirrors memory_write) —
      // a promotion into a store that has never received an entry would
      // otherwise fail with ENOENT.
      try { mkdirSync(targetDir, { recursive: true }); } catch (_) {}
      for (const note of notes) {
        if (!select(note)) {
          skipped.push({ id: note.id, reason: "not selected" });
          continue;
        }
        const tags = note.tags && note.tags.length >= 2
          ? note.tags
          : [...(note.tags || []), "context", "lifecycle"];
        const entry = {
          // Per-store ID assignment: scan the scope-resolved target
          // dir, not the swarm store — the swarm sequence diverges from the
          // target's and swarm-max+1 can overwrite an existing target entry.
          id: getNextMemoryIdForStore(targetDir),
          type: "fact",
          source_kd: composedKdPath,
          tags,
          topic: note.topic,
          insight: note.content.length > 500 ? `${note.content.slice(0, 497)}...` : note.content,
          created: note.created,
          session: safeSession,
          version: "1.0.0",
          scope
        };
        const validation = validateMemoryEntry(entry);
        if (!validation.valid) {
          debug(`promoteShortTermNotes: skipping ${note.id} — ${validation.error}`);
          skipped.push({ id: note.id, reason: validation.error });
          continue;
        }
        const duplicate = checkDuplicateMemory(entry);
        if (duplicate && duplicate.id !== entry.id) {
          debug(`promoteShortTermNotes: duplicate for ${note.id} — existing ${duplicate.id}, skipped`);
          skipped.push({ id: note.id, reason: `duplicate of ${duplicate.id}` });
          continue;
        }
        try {
          writeFileSync(join(targetDir, `entry-${entry.id.replace("MEM-", "")}.json`), JSON.stringify(entry, null, 2), "utf8");
          const cache = getCacheForScope(scope);
          cache.entries = null;
          cache.lastLoaded = null;
          promoted.push({ noteId: note.id, entryId: entry.id });
        } catch (e) {
          debug(`promoteShortTermNotes: write failed for ${note.id} — ${e.message}`);
          skipped.push({ id: note.id, reason: `write failed: ${e.message}` });
        }
      }

      // Write-through: rebuild the derived index once after the write
      // loop (only when at least one entry was promoted), not per note.
      if (promoted.length > 0) {
        rebuildMemoryIndex(scope);
      }

      // clear (copy-then-clear, OQ-3): remove the whole session store after
      // the copies land. Failure is non-fatal — cleanup runs at lifecycle end.
      let cleared = true;
      try {
        if (existsSync(sessionRoot)) rmSync(sessionRoot, { recursive: true, force: true });
      } catch (e) {
        cleared = false;
        debug(`promoteShortTermNotes: clear failed for ${sessionRoot} — ${e.message}`);
      }

      return { promoted, skipped, cleared };
    }

    // --- Merged issue scan ---
    // Scans open issues from all stores and tags each with its scope. Used by
    // the systemTransform EVOLVE (habit-builder) and INTENT (overseer) branches
    // so both agents see the full picture across stores. The cap and audience
    // filter are applied by the caller (overseer applies cap+filter; habit-builder
    // shows all).
    function scanOpenIssuesMerged() {
      const allIssues = [];
      for (const scope of ["swarm", "project", "generic"]) {
        const issuesDir = issuesDirForScope(scope);
        try {
          if (!existsSync(issuesDir)) continue;
          const files = readdirSync(issuesDir).filter(f => f.startsWith("issue-") && f.endsWith(".md"));
          for (const file of files) {
            try {
              const raw = readFileSync(join(issuesDir, file), "utf8");
              const issue = parseIssueFile(raw, file);
              if (issue && issue.status === "open") {
                issue.scope = scope;
                allIssues.push(issue);
              }
            } catch (e) {
              debug(`scanOpenIssuesMerged: skipping ${scope}/${file}: ${e.message}`);
            }
          }
        } catch (e) {
          debug(`scanOpenIssuesMerged: failed to read ${scope} issues dir: ${e.message}`);
        }
      }
      // Sort by severity (high→medium→low) then numeric id, matching
      // scanOpenIssues ordering.
      allIssues.sort((a, b) => {
        const bySeverity = issueSeverityRank(a.severity) - issueSeverityRank(b.severity);
        if (bySeverity !== 0) return bySeverity;
        return issueNumericId(a) - issueNumericId(b);
      });
      return allIssues;
    }

    // Workspace-aware scope selection for issue injection. Config dir →
    // swarm + generic only. Project-store issues (e.g. rt-lstm 84/85) are
    // excluded by design — the config dir lives outside any project scope,
    // so project-store issue paths do not resolve. Extension: to inject
    // project-store issues into config-dir sessions, modify this function
    // to include "project" in the returned array (requires user decision).
    // Other project → generic + project only.
    function scopesForInjection() {
      if (isInConfigDir) return ["swarm", "generic"];
      return ["generic", "project"];
    }

    // Workspace-aware merged scan: same read/sort contract as
    // scanOpenIssuesMerged but limited to the scopes returned by
    // scopesForInjection(). Used by the injection callers (EVOLVE and
    // INTENT branches) so each workspace sees only its relevant issues.
    // scanOpenIssuesMerged is preserved unchanged for the high-severity
    // backward-transition safety net.
    function scanOpenIssuesWorkspaceAware() {
      const allIssues = [];
      for (const scope of scopesForInjection()) {
        const issuesDir = issuesDirForScope(scope);
        try {
          if (!existsSync(issuesDir)) continue;
          const files = readdirSync(issuesDir).filter(f => f.startsWith("issue-") && f.endsWith(".md"));
          for (const file of files) {
            try {
              const raw = readFileSync(join(issuesDir, file), "utf8");
              const issue = parseIssueFile(raw, file);
              if (issue && issue.status === "open") {
                issue.scope = scope;
                allIssues.push(issue);
              }
            } catch (e) {
              debug(`scanOpenIssuesWorkspaceAware: skipping ${scope}/${file}: ${e.message}`);
            }
          }
        } catch (e) {
          debug(`scanOpenIssuesWorkspaceAware: failed to read ${scope} issues dir: ${e.message}`);
        }
      }
      allIssues.sort((a, b) => {
        const bySeverity = issueSeverityRank(a.severity) - issueSeverityRank(b.severity);
        if (bySeverity !== 0) return bySeverity;
        return issueNumericId(a) - issueNumericId(b);
      });
      return allIssues;
    }

    // High-severity view over ALL stores: the backward-transition
    // trigger must fire on high-severity open issues from the project and
    // generic stores too, not just swarm. Derives from scanOpenIssuesMerged
    // so read path, failure isolation, and severity/id ordering cannot
    // diverge between the two scans.
    function scanHighSeverityIssues() {
      return scanOpenIssuesMerged().filter(issue => issue.severity === "high");
    }

    // --- Hook: tool.execute.before (store-routing guard) ---
    // Chosen option: classify the target path through the store-directory
    // helpers and refuse before the file tool runs. Alternative: match the
    // store layout strings in the handler; the helpers own seam overrides and
    // project namespaces, so reusing them keeps the guarded set and the store
    // set on one resolution source.
    const STORE_ROUTING = {
      issue: {
        curator: ISSUE_CURATORS[0],
        label: ISSUE_CURATOR_LABEL,
        phase: "EVOLVE",
        route: "issue_*"
      },
      memory: {
        curator: "scribe",
        label: "Scribe",
        phase: "EXTRACT",
        route: "memory_*"
      }
    };

    // Chosen option: strip a namespace prefix and map the legacy patch id to
    // edit. Alternative: match only literal "write"/"edit"; a namespaced
    // variant would escape the guard, so normalizing to the base tool is the
    // safe direction.
    function normalizeStoreGuardTool(tool) {
      let name = tool;
      if (typeof name === "string" && name.includes(".")) {
        const base = name.slice(name.lastIndexOf(".") + 1);
        if (base.length > 0) name = base;
      }
      if (name === "patch") return "edit";
      return name;
    }

    // Chosen option: accept every argument key the file tools publish across
    // hosts. Alternative: read filePath only; a host naming the target under
    // path, file, filename, or target would bypass the guard, and coverage is
    // the deciding property.
    function readStoreGuardTargetPath(args) {
      if (!args || typeof args !== "object") return "";
      for (const key of ["filePath", "path", "file", "filename", "target"]) {
        const value = args[key];
        if (typeof value === "string" && value.trim().length > 0) return value;
      }
      return "";
    }

    // Chosen option: resolve the real path of the target's nearest existing
    // ancestor and of the store root before answering containment.
    // Alternative: lexical comparison alone; a symlink placed outside a store
    // pointing into it carries a foreign lexical path while the write lands on
    // store bytes. Deciding property: containment of the bytes the write
    // actually reaches, so lexical resolution stays the fast path and the
    // real path decides when the lexical forms do not match.
    function realPathOfNearestExisting(targetPath) {
      let current = resolve(targetPath);
      const tail = [];
      for (;;) {
        try {
          const real = realpathSync(current);
          return tail.length === 0 ? real : join(real, ...tail.reverse());
        } catch (_) {
          const parent = dirname(current);
          if (parent === current) return resolve(targetPath);
          tail.push(basename(current));
          current = parent;
        }
      }
    }

    function isWithinStoreDir(filePath, dir) {
      const base = resolve(dir);
      if (filePath === base || filePath.startsWith(base + sep)) return true;
      const realBase = realPathOfNearestExisting(base);
      const realTarget = realPathOfNearestExisting(filePath);
      return realTarget === realBase || realTarget.startsWith(realBase + sep);
    }

    // Chosen option: also treat paths under the config store's projects tree
    // as project-store targets. Alternative: rely on the helper-derived
    // directories only; a namespace created after server init would then
    // escape the guard, and coverage is the deciding property.
    function projectStoreKindForPath(candidatePath, projectsRoot) {
      const rel = relative(projectsRoot, candidatePath);
      if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) {
        const segments = rel.split(sep);
        if (segments.length >= 2 && segments[1] === "issues") return "issue";
        if (segments.length >= 2 && segments[1] === "memory") return "memory";
      }
      return null;
    }

    function storeKindForPath(filePath) {
      for (const scope of ["swarm", "generic", "project"]) {
        if (isWithinStoreDir(filePath, issuesDirForScope(scope))) return "issue";
        if (isWithinStoreDir(filePath, memoryDirForScope(scope))) return "memory";
      }
      const projectsRoot = join(CONFIG_STORE_ROOT, "knowledge", "projects");
      const directKind = projectStoreKindForPath(filePath, projectsRoot);
      if (directKind) return directKind;
      return projectStoreKindForPath(realPathOfNearestExisting(filePath), realPathOfNearestExisting(projectsRoot));
    }

    // Chosen option: resolve relative targets against the config root and the
    // project root before containment. Alternative: classify the raw string;
    // a relative store path would never look contained, and resolve normalizes
    // a lexical parent-directory escape out of the store.
    function resolveStoreGuardTargets(rawPath) {
      if (isAbsolute(rawPath)) return [resolve(rawPath)];
      return [
        resolve(CONFIG_STORE_ROOT, rawPath),
        resolve(PROJECT_STORE_ROOT, rawPath),
        resolve(process.cwd(), rawPath)
      ];
    }

    async function toolExecuteBefore(input, output) {
      const tool = normalizeStoreGuardTool(input?.tool);
      if (tool !== "write" && tool !== "edit") return;
      const args = output?.args ?? input?.args ?? {};
      const rawPath = readStoreGuardTargetPath(args);
      if (!rawPath) return;

      let kind = null;
      for (const candidate of resolveStoreGuardTargets(rawPath)) {
        kind = storeKindForPath(candidate);
        if (kind) break;
      }
      if (!kind) return;

      const routing = STORE_ROUTING[kind];
      const agent = (sessionAgentMap.get(input?.sessionID) || "").toLowerCase();
      if (agent === routing.curator) return;

      throw new Error(
        `Store routing refusal: direct ${tool} of ${rawPath} targets the ${kind} store, which the ${routing.label} curator owns at phase ${routing.phase}. ` +
        `Route the write to the ${kind} record through the gate's ${routing.route} tools at ${routing.phase} instead of editing store bytes directly.`
      );
    }

    // --- Hook: chat.params ---
    // Track which agent is running in each session for memory_search routing.
    async function chatParams(input, output) {
      const { sessionID, agent } = input;
      if (agent) {
        sessionAgentMap.set(sessionID, agent.toLowerCase());
      }
    }

    // --- Hook: tool.definition ---
    // Re-assert the memory/issue tool descriptions on every LLM call. The
    // description lives in exactly one source home — the tool-map entry the
    // registration reads — so this pass re-states that same string and can
    // no longer drift from what was registered; a second literal copy had
    // already forked (memory_write and issue_move disagreed with the map).
    async function toolDefinition(input, output) {
      const { toolID } = input;

      const home = pluginTools[toolID];
      if (home && typeof home.description === "string") {
        output.description = home.description;
        debug(`toolDefinition: re-asserted description for ${toolID} from the tool map`);
      }

      // Declare the optional project_name parameter in the exposed schema for
      // the tools that accept it. Without this, schema validation strips
      // project_name before the handler resolves the project subfolder.
      if (toolID === "memory_write" || toolID === "issue_move" || toolID === "issue_read" || toolID === "issue_write" || toolID === "issue_update") {
        output.parameters = output.parameters || {};
        output.parameters.properties = output.parameters.properties || {};
        output.parameters.properties.project_name = {
          type: "string",
          description: "Project subfolder name when scope/to_scope is project — overrides the workspace basename"
        };
        debug(`toolDefinition: declared project_name for ${toolID}`);
      }
    }

    // --- Hook: experimental.chat.system.transform ---
    // Dynamic memory hint injection using the Library Model (hint + pull).
    // Derives search tags from agent type, searches memory, and appends
    // compact hint lines when relevant entries exist.
    // Mechanical agent types (committer) get zero hint overhead.
    async function systemTransform(input, output) {
      const sessionID = input.sessionID;
      const agent = sessionAgentMap.get(sessionID) || input.agent?.toLowerCase();

      // All agents hold the memory_search grant, but a grant is not a
      // registration: the V2 adapter records whether this process actually
      // added the tool. A recorded failure withholds the claim; an absent
      // record (the V1 server() path registers nothing) keeps the hint.
      const memorySearchOutcome = _registrationOutcomes.get("memory_search");
      if (memorySearchOutcome === undefined || memorySearchOutcome.startsWith("registered")) {
        output.system.push(
          `[Knowledge Gate] You have access to the memory_search tool. ` +
          `Call it with tags (array), topic (string), or limit (integer) to query ` +
          `prior session insights from knowledge/memory/. Results are store-tagged ` +
          `(store: project|generic|swarm) and may come from any store.`
        );
        debug(`systemTransform: memory_search tool hint injected for session="${sessionID}" agent="${agent || "unknown"}"`);
      } else {
        debug(`systemTransform: memory_search tool hint suppressed for session="${sessionID}" agent="${agent || "unknown"}" — registration ${memorySearchOutcome}`);
      }

      // Short-term resume hint — the mechanical compaction-amnesia mitigation.
      // Regenerated on every LLM call, so a post-compaction model can
      // not forget the re-read instruction: any agent with ≥1 note in the
      // current session is told to read them back. Zero notes → no hint.
      const resumeNoteCount = agent ? readNotesFromDisk(sessionID, agent).length : 0;
      if (resumeNoteCount > 0) {
        output.system.push(
          `[Knowledge Gate] You have ${resumeNoteCount} short-term memory note(s) for this session. ` +
          `Read them with memory_note_read to resume in-flight state.`
        );
        debug(`systemTransform: resume hint injected for ${agent} (${resumeNoteCount} note(s))`);
      }

      // Dynamic memory hint: derive from agent context and append if relevant
      // At systemTransform time, mode/scope are not available (they come at dispatch),
      // so we use agent-type-only tags per PF-001
      const hintContext = { mode: "", agentType: agent, phase: "", scope: "" };
      const { hints } = deriveSearchHints(hintContext);
      for (const hint of hints) {
        output.system.push(`[Knowledge Gate] ${hint}`);
      }

      // Scribe additionally gets write instructions via memory_write tool
      if (agent === "scribe") {
        output.system.push(
          `[Knowledge Gate] After composing a COMPOSED KD, write distilled insights ` +
          `via the memory_write tool. Pass the scope argument explicitly ` +
          `(project|generic|swarm) on every call — classify each entry yourself using ` +
          `the three-question heuristic; the tool does not infer it. ` +
          `The tool validates schema, checks tags against ` +
          `controlled vocabulary, deduplicates, auto-assigns sequential ID, and writes to disk.`
        );
        // Promotion step: Scribe is only dispatched at EXTRACT, so this
        // agent-gated instruction is effectively phase-gated. Copy-then-clear
        // (OQ-3): long-term copies land BEFORE the short-term notes are deleted.
        output.system.push(
          `[Knowledge Gate] At EXTRACT, promote important short-term notes to long-term ` +
          `before composing the COMPOSED KD: list the session's notes with memory_notes_list, ` +
          `read each with memory_note_read (any agent), then write the important ones via ` +
          `memory_write with source_kd = the session's COMPOSED KD path and tags from the ` +
          `controlled vocabulary (duplicate notes are skipped by dedup). After the copies ` +
          `land, clear the session's short-term notes with memory_note_delete.`
        );
      }

      // During EVOLVE phase, inject issue tracking instructions for habit-builder:
      // creation (step 5 "Track Issues") and closing (step 6 "Close Issues").
      if (agent === "habit-builder") {
        output.system.push(
          `[Knowledge Gate] When process friction requires tracking, create issue files via ` +
          `the issue_write tool with scope: project|generic|swarm — pick the store matching ` +
          `the source KD frontmatter. The tool validates schema, auto-assigns per-store numeric IDs, and writes ` +
          `{store}/knowledge/issues/issue-{N}.md with scope persisted in frontmatter.`
        );

        // Surface open issues from workspace-relevant stores so the habit-builder
        // can close ones whose fix is already demonstrated in lifecycle KDs.
        // Workspace-aware: config dir sees swarm+generic; other project sees
        // generic+project. Each line carries its scope so the close targets the
        // correct store via issue_update.
        const mergedIssues = scanOpenIssuesWorkspaceAware();
        if (mergedIssues.length > 0) {
          const issueSummary = mergedIssues.map(formatInjectedIssueLine).join("\n");
          output.system.push(
            `[Knowledge Gate] Open issues detected:\n${issueSummary}\n` +
            `Apply the Close Issues step (agents/habit-builder.md step 6): for each open issue ` +
            `whose Recommended Fix is verified addressed in lifecycle KDs (impl/review/composed) ` +
            `— no heavy investigation needed — use issue_update to flip status to resolved ` +
            `and append a ## Resolution (YYYY-MM-DD) section referencing the closing evidence. ` +
            `Closing without evidence is prohibited; keep the issue schema intact.`
          );
          debug(`EVOLVE: surfaced ${mergedIssues.length} open issues to habit-builder`);
        }
      }

      // On every Overseer systemTransform, scan for open issues from
      // workspace-relevant stores and surface them. The snapshot stays
      // visible across the whole lifecycle so prior findings are never lost
      // mid-lifecycle; the Triage-Notes directive is phase-scoped because the
      // intent KD is writable only at INTENT. An unreadable phase suppresses
      // the directive while preserving the snapshot. Workspace-aware: config
      // dir sees swarm+generic; other project sees generic+project.
      // The injected set is bounded (KNOWLEDGE_GATE_MAX_OPEN_ISSUES cap,
      // default 10) and optionally routed (KNOWLEDGE_GATE_ISSUE_AUDIENCE filter);
      // the filter runs BEFORE the cap so the cap measures the audience-matched set.
      // When the cap truncates the set, one notice line follows the issue lines
      // naming the residual count — silent truncation would hide open issues.
      // The notice is never shaped like an issue line, so the marker count keeps
      // equalling the injected issue lines and line-shape filters stay exact.
      // The habit-builder EVOLVE branch above stays unfiltered and uncapped.
      if (agent === "overseer") {
        const scanned = scanOpenIssuesWorkspaceAware();
        const filtered = filterByAudience(scanned, process.env.KNOWLEDGE_GATE_ISSUE_AUDIENCE);
        const capped = applyCap(filtered, envOpenIssueCap());
        const injected = capped.length;
        const phase = readLifecyclePhase(sessionID);
        debug(`systemTransform: Overseer issue scan — scanned=${scanned.length} filtered=${filtered.length} capped=${capped.length} injected=${injected} phase=${phase ?? "unknown"}`);
        if (injected > 0) {
          const issueSummary = capped.map(formatInjectedIssueLine).join("\n");
          // The machine-checkable marker line starts the injected block.
          // {count} equals the number of lines actually injected (post
          // audience-filter/cap) so an INTENT KD transcription can be verified
          // against the issue registry.
          const directive = phase === INTENT_PHASE
            ? `\nInclude these in the Triage Notes section of your intent KD. ` +
              `Reference the issue IDs and recommend which ones to address in this session.`
            : "";
          // Residual count of issues the cap dropped; emitted only when the
          // cap actually truncated. The notice deliberately avoids the
          // "- [scope/id]" line shape so snapshot line filters stay exact.
          const notice = capped.length < filtered.length
            ? `\n(${filtered.length - capped.length} more open issues beyond cap — ` +
              `KNOWLEDGE_GATE_MAX_OPEN_ISSUES lifts it; stores under knowledge/)`
            : "";
          output.system.push(
            `[Knowledge Gate] Open issues from all stores detected:\n` +
            `<!-- issues-snapshot v1: ${injected} open, stable order -->\n${issueSummary}` +
            notice +
            directive
          );
          debug(`issue snapshot: surfaced ${injected} open issues to Overseer (directive ${directive ? "included" : "suppressed"})`);
        }
      }
    }

    return {
      "chat.params": chatParams,
      "tool.execute.before": toolExecuteBefore,
      "tool.definition": toolDefinition,
      "experimental.chat.system.transform": systemTransform,
      // Registered custom tools — exposed to the agent's callable tool list
      tool: pluginTools,
      // Test-accessible internals
      searchMemory,
      scanHighSeverityIssues,
      scanOpenIssues,
      scanOpenIssuesMerged,
      scanOpenIssuesWorkspaceAware,
      scopesForInjection,
      parseIssueFile,
      getNextIssueIdForStore,
      getNextMemoryIdForStore,
      validateMemoryEntry,
      validateIssue,
      formatMemoryEntry,
      deriveSearchHints,
      generateHintLines,
      checkDuplicateMemory,
      promoteShortTermNotes,
      // Store resolution internals: store roots retained for
      // backward compat; the three store roots + per-store helpers exposed for
      // dual-store tests (M6).
      MEMORY_DIR,
      ISSUES_DIR,
      CONFIG_STORE_ROOT,
      PROJECT_STORE_ROOT,
      GENERIC_STORE_ROOT,
      storeDirFor,
      storeRootForScope,
      // Per-store memory/issue internals: exposed for M3 tests
      memoryDirForScope,
      issuesDirForScope,
      shortTermDirForScope,
      perStoreCaches,
      getCacheForScope,
      memoryIndexPathForScope,
      resolveMemoryScope,
      // Issue move tool: exposed for testing
      issueMove: pluginTools.issue_move.execute,
      // Log-collapse counter reset: test seam so collapse tests start from
      // a zero count regardless of prior tool calls in the same process.
      resetLogCollapse,
      // Always-on record keys: test seam so a dedupe assertion is not
      // satisfied or silenced by another case's identical refusal.
      resetGateRecordKeys,
      // Enablement introspection: structured state, load-signal trigger,
      // status-file path, writability probe, and the dropped-write counter
      // so the standing suite reads behavior off the public surface.
      getEnablementState,
      emitLoadSignal,
      getStatusFile,
      probeLogDirWritable,
      getDroppedLogCount,
      resetDroppedLogCount,
      // Registration introspection: the V2 adapter's per-tool outcome
      // ("registered" | "failed:<message>") is module-scope, so reading it
      // here observes the same record the advertisement reads.
      getRegistrationOutcomes,
      resetRegistrationOutcomes
    };
  }

  // --- V2 entrypoint (OpenCode V2 requires id + setup/effect) ---
  // Reuses the V1 server() closure above so memory/issue logic stays single-source.
  async function knowledgeGateSetup(ctx) {
    const v1 = await knowledgeGateServer(
      { directory: ctx?.location?.directory },
      ctx?.options
    );
    const agentBySession = new Map();
    // The harness version rides the shape probe records: cohort comparisons
    // across binary updates need the version stamped on each line.
    let harnessVersion = "unknown";
    try { harnessVersion = ctx?.app?.version || "unknown"; } catch {}
    const pushSystem = (event, text) => {
      if (!event?.system || typeof text !== "string" || !text) return;
      try {
        const first = event.system[0];
        if (first && typeof first === "object" && "type" in first) {
          event.system.push({ type: "text", text });
        } else {
          event.system.push(text);
        }
      } catch {
        try { event.system.push(text); } catch {}
      }
    };
    const handleContext = async (event) => {
      const sessionID = event?.sessionID;
      const agent = event?.agent;
      if (sessionID && agent) agentBySession.set(sessionID, String(agent).toLowerCase());
      try { await v1["chat.params"]?.({ sessionID, agent }, {}); } catch {}
      try {
        const out = { system: [] };
        await v1["experimental.chat.system.transform"]?.({ sessionID, agent }, out);
        for (const line of out.system || []) pushSystem(event, line);
      } catch {}
      // Per-request shape probe: record what the model actually sees for the
      // gate tools — visible id plus input propCount/requiredCount — once per
      // distinct shape per session. The record is always-on rather than
      // debug-gated: discriminator data for call-surface cohorts must survive
      // the default-off debug posture, and the per-(session, shape) dedupe
      // key is what bounds log volume under sustained traffic.
      try {
        const probeTools = event?.tools;
        if (probeTools) {
          const shapes = [];
          for (const toolID of Object.keys(probeTools)) {
            if (!/^(memory_|issue_)/.test(toolID)) continue;
            const entry = probeTools[toolID] || {};
            const propCount = entry.input && entry.input.properties ? Object.keys(entry.input.properties).length : 0;
            const requiredCount = Array.isArray(entry.input?.required) ? entry.input.required.length : 0;
            shapes.push(`${toolID}:props=${propCount},req=${requiredCount}`);
          }
          if (shapes.length) {
            const signature = shapes.join(";");
            gateRecordEvent(
              "TOOL_SHAPE",
              [
                ["session", `"${sessionID}"`],
                ["agent", `"${agent || "unknown"}"`],
                ["version", `"${harnessVersion}"`],
                ["tools", signature],
              ],
              undefined,
              `tool-shape:${sessionID}|${signature}`
            );
          }
        }
      } catch {}
      try {
        const tools = event?.tools;
        if (tools) {
          for (const toolID of Object.keys(tools)) {
            if (!/^(memory_|issue_)/.test(toolID)) continue;
            const current = tools[toolID] || {};
            const output = { description: current.description, parameters: current.input };
            await v1["tool.definition"]?.({ toolID }, output);
            if (output.description && output.description !== current.description) {
              tools[toolID] = { ...current, description: output.description };
            }
          }
        }
      } catch {}
    };
    await ctx.session.hook("context", handleContext);
    try { await ctx.session.hook("compaction", handleContext); } catch {}
    try { await ctx.session.hook("generate", handleContext); } catch {}
    // Chosen option: register the store-routing guard on the V2 execute.before
    // tool hook when the host supplies one. Alternative: call ctx.tool.hook
    // unconditionally; older host mocks omit it, and setup must still load
    // where the hook is unavailable rather than fail plugin initialization.
    if (typeof ctx?.tool?.hook === "function") {
      await ctx.tool.hook("execute.before", async (event) => {
        const args = event?.input ?? event?.args;
        const v1Out = { args };
        await v1["tool.execute.before"]?.(
          { tool: event?.tool, sessionID: event?.sessionID, callID: event?.callID },
          v1Out
        );
        if (event && "input" in event) event.input = v1Out.args;
        if (event && "args" in event) event.args = v1Out.args;
      });
    }
    // Custom memory/issue tools: each V1 map entry's `args` points at its
    // V2_SCHEMAS JSON Schema entry — the single source of truth — so the
    // registration exposes that typed schema as the model-facing input, and
    // only an entry without typed args falls back to a permissive shape.
    // The V1 execute functions validate internally; execute is wrapped to
    // return V2 { content }. `codemode:false` declares the call surface
    // explicitly instead of inheriting a host default that differs across
    // process cohorts: the prose and hints teach bare-name direct calls, so
    // the tools must sit on the direct wire for that contract to hold.
    await ctx.tool.transform((editor) => {
      const defs = v1.tool || {};
      for (const [name, t] of Object.entries(defs)) {
        try {
          editor.add({
            name,
            description: t?.description || name,
            input: t.args && typeof t.args === "object" ? t.args : { type: "object", properties: {}, additionalProperties: true },
            options: { codemode: false },
            execute: async (input, toolCtx) => {
              const sessionID = toolCtx?.sessionID;
              const agent = toolCtx?.agent
                || (sessionID && agentBySession.get(sessionID))
                || undefined;
              const raw = await t.execute(input || {}, { ...toolCtx, sessionID, agent });
              const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
              return { content: text };
            },
          });
          _registrationOutcomes.set(name, "registered");
        } catch (e) {
          const reason = e && e.message ? e.message : String(e);
          _registrationOutcomes.set(name, `failed:${reason}`);
          debug(`tool registration failed for "${name}": ${reason}`);
        }
      }
    });
  }

  export default {
    id: "knowledge-gate",
    setup: knowledgeGateSetup,
    server: knowledgeGateServer,
  };

