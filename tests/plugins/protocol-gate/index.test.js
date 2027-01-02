import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import pluginModule from "../../../plugins/protocol-gate/index.js";
import delegationPlugin from "../../../plugins/delegation-gate/index.js";
import { FRESH_MARGIN_MS, stampFresh } from "./walk-unification-fixture.js";

// Consolidated protocol-gate suite: 78 → 70 tests. Parallel
// one-off accepts (VERIFY dual-KD, cleanup write+edit, generation-0/n,
// milestone report-survivor, force-advance paths, tool.definition phases,
// system.transform phases, dual-KD+generation, milestone-ID parsers,
// milestone reopen+immutability, skill-driven advancement checks) are merged into
// parameterized tests; the duplicated "saves state after advancement" test was
// removed as covered by the state-persistence cases. The GENERATION-fallback
// test relocated here from the delegation-gate suite — it reads the
// delegation-gate fallback through this suite's temp PROTOCOL_GATE_STATE_DIR.
// Anchored-fence tests added: glued heading+fence,
// well-formed whitespace-gap fixture, fail-closed for foreign content between
// heading and YAML block. One session-scoped describe with a single
// setUp/tearDown: knowledge and state dirs are real temp dirs, recreated
// before each test, so no test touches the real knowledge/ or
// plugins/protocol-gate/.state. Session IDs are unique per test
// (sid()) and the dirs are wiped between tests, so fixtures never collide.
describe("Protocol-Gate Plugin", () => {
  let tempRoot;
  let knowledgeDir;
  let stateDir;
  let delegationLogDir;
  let priorDelegationLogDir;
  let priorDelegationDebug;
  // Log isolation: protocol-gate debug writes go to a per-run temp dir via
  // the PROTOCOL_GATE_LOG_DIR seam — never the real log file on disk.
  let protocolLogDir;
  let priorProtocolLogDir;
  let priorProtocolDebug;
  let logPath;
  const usedSids = new Set();
  let hooks;

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "pg-test-"));
    knowledgeDir = join(tempRoot, "knowledge");
    stateDir = join(tempRoot, "state");
    process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = knowledgeDir;
    process.env.PROTOCOL_GATE_STATE_DIR = stateDir;
    // Bind the module-level log cache to the temp dir BEFORE the first
    // server() call so debug writes never append to the real
    // protocol-gate.log on disk — even when PROTOCOL_GATE_DEBUG is set
    // in the environment. The flag is asserted here so every server() call
    // deterministically exercises the debug path and proves the redirect.
    priorProtocolLogDir = process.env.PROTOCOL_GATE_LOG_DIR;
    priorProtocolDebug = process.env.PROTOCOL_GATE_DEBUG;
    protocolLogDir = mkdtempSync(join(tmpdir(), "pg-log-"));
    process.env.PROTOCOL_GATE_LOG_DIR = protocolLogDir;
    process.env.PROTOCOL_GATE_DEBUG = "1";
    logPath = join(protocolLogDir, "protocol-gate.log");
    // Log isolation: the relocated cross-plugin test invokes the
    // delegation-gate server() + hooks, whose debug writes would append to the
    // real delegation-gate log file whenever DELEGATION_GATE_DEBUG is
    // set (.env sets it). Point DELEGATION_GATE_LOG_DIR at a per-run temp dir
    // BEFORE the first delegationPlugin.server() call so the delegation-gate
    // module cache binds to the temp path — the same seam the delegation-gate
    // suite uses. The debug flag is asserted here so the redirect is
    // proven deterministically, not only when the flag happens to be absent.
    priorDelegationLogDir = process.env.DELEGATION_GATE_LOG_DIR;
    priorDelegationDebug = process.env.DELEGATION_GATE_DEBUG;
    delegationLogDir = mkdtempSync(join(tmpdir(), "pg-dg-log-"));
    process.env.DELEGATION_GATE_LOG_DIR = delegationLogDir;
    process.env.DELEGATION_GATE_DEBUG = "1";
  });

  afterAll(() => {
    delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    delete process.env.PROTOCOL_GATE_STATE_DIR;
    if (priorProtocolLogDir === undefined) delete process.env.PROTOCOL_GATE_LOG_DIR;
    else process.env.PROTOCOL_GATE_LOG_DIR = priorProtocolLogDir;
    if (priorProtocolDebug === undefined) delete process.env.PROTOCOL_GATE_DEBUG;
    else process.env.PROTOCOL_GATE_DEBUG = priorProtocolDebug;
    if (priorDelegationLogDir === undefined) delete process.env.DELEGATION_GATE_LOG_DIR;
    else process.env.DELEGATION_GATE_LOG_DIR = priorDelegationLogDir;
    if (priorDelegationDebug === undefined) delete process.env.DELEGATION_GATE_DEBUG;
    else process.env.DELEGATION_GATE_DEBUG = priorDelegationDebug;
    rmSync(delegationLogDir, { recursive: true, force: true });
    rmSync(protocolLogDir, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function sid(name) {
    usedSids.add(name);
    return name;
  }

  // An impl KD written without frontmatter is not completion evidence — the
  // liveness allowlist admits only a declared, allowlisted `status` — so the
  // default fixture for an `impl-` file carries a live frontmatter block. A
  // test that exercises the non-evidence case passes explicit raw content.
  function liveImplKD(status = "draft") {
    return `---
title: "IMPL: test"
version: 1.0.0
status: ${status}
type: impl
session_id: "ses_test"
author: Artisan
---

# IMPL: test

- [x] plan step delivered
`;
  }

  // A generic complete artifact: a parseable frontmatter block with an
  // allowlisted status plus a body carrying a heading. The advance floor reads
  // the body beyond the frontmatter, so a fixture that is meant to advance a
  // phase writes one of these rather than a bare string.
  function genericKD(body = "- test evidence") {
    return `---
title: "KD: test"
version: 1.0.0
status: draft
type: document
author: test
session_id: "ses_test"
superseded_by: null
---

# KD: test

${body}
`;
  }

  function createKD(filename, content) {
    const body = content ?? (/^impl-/i.test(filename) ? liveImplKD() : genericKD());
    try { mkdirSync(knowledgeDir, { recursive: true }); } catch (_) {}
    writeFileSync(join(knowledgeDir, filename), body);
  }

  // Same bytes as createKD, then stamped forward of the anchor the gate will
  // compare against. The freshness gates read `mtimeMs >= anchor` where the
  // anchor is an integer millisecond value; the filesystem's mtime grid is
  // coarser, so a write issued after the anchor can be stored before it and no
  // comparison can recover the ordering. This constructor is the common route
  // for a write that must advance a gate; an ordering-constrained site sets its
  // mtime with an explicit forward utimesSync, which is the spacing it needs.
  function createFreshKD(filename, content) {
    createKD(filename, content);
    stampFresh(join(knowledgeDir, filename));
  }

  // Builds the milestone registry fixture body: the machine-readable
  // `## Milestone States` YAML block (the state SSOT) plus a human-readable
  // details table — the shape the Pathfinder produces at DECOMPOSE.
  function registryContent(rows) {
    const yaml = rows.map(([id, state]) => `  ${id}: ${state}`).join("\n");
    const table = rows.map(([id, state]) => `| ${id} | desc | ${state} |`).join("\n");
    return `---
title: "MILESTONE REGISTRY: test"
version: 1.0.0
status: approved
type: milestones
author: Pathfinder
superseded_by: null
---

## Milestone States

\`\`\`yaml
milestones:
${yaml}
\`\`\`

## Milestone Details

| Milestone ID | Description | State |
| ------------ | ----------- | ----- |
${table}
`;
  }

  function createRegistry(s, rows) {
    createKD(`milestones-feature-${s}.md`, registryContent(rows));
  }

  // A registry write a test expects to advance a gate — the SWARM
  // registry-mtime anchor and the DECOMPOSE dual-KD gate both read it — so it
  // takes the same forward stamp through createFreshKD.
  function createFreshRegistry(s, rows) {
    createFreshKD(`milestones-feature-${s}.md`, registryContent(rows));
  }

  // Builds a REVIEW KD with the machine-readable verdict frontmatter field the
  // VERIFY gate reads. `reopenTarget` is the frontmatter `reopen_target` value
  // the FAIL-reopen rule consumes (a list of milestone row ids, or a scalar
  // string) — the only source of reopen targets, so a FAIL fixture that must
  // reopen rows carries it and a fail-closed fixture omits it. `findings` is
  // free-form review prose: milestone-shaped tokens in it are provenance the
  // gate never scans, which the reopen fixtures rely on.
  function reviewKD(verdict, findings = "", extraBody = "", reopenTarget) {
    const body = verdict === "FAIL" && findings
      ? `### F001: defect\n\n- **Milestone citation**: ${findings}\n- **Status**: FAIL\n`
      : findings;
    const target = reopenTarget === undefined
      ? ""
      : `reopen_target: ${Array.isArray(reopenTarget) ? `[${reopenTarget.join(", ")}]` : reopenTarget}\n`;
    return `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: ${verdict}
${target}---

# REVIEW: test

## Verdict

${verdict}

## Review Findings

${body}
${extraBody}`;
  }

  function removeKD(filename) {
    try { rmSync(join(knowledgeDir, filename)); } catch (_) {}
  }

  // Builds a PREFLIGHT KD carrying the machine-readable verdict frontmatter
  // field the PREFLIGHT gate reads. Fixtures that must advance the phase
  // carry PASS; an escalation fixture carries ESCALATION. Content beyond the
  // frontmatter and Verification section is irrelevant to the gate.
  function preflightKD(verdict) {
    return `---
title: "PREFLIGHT: test"
version: 1.0.0
status: draft
type: preflight
session_id: "ses_test"
author: Committer
superseded_by: null
preflight_verdict: ${verdict}
---

# PREFLIGHT: test

## Verification

- [x] Branch is clean and ready for development
`;
  }

  // Builds a CLEANUP KD carrying the identity fields the CLEANUP advancement
  // verdict reads: type cleanup, the session that owns the lifecycle, and a
  // parseable frontmatter block.
  function cleanupKD(s) {
    return `---
title: "CLEANUP: test"
version: 1.0.0
status: draft
type: cleanup
session_id: "${s}"
author: Committer
superseded_by: null
---

# CLEANUP: test

## What Was Committed

- test
`;
  }

  function statePath(s) {
    return join(stateDir, `.protocol-state-${s}.json`);
  }

  async function initOverseer(s) {
    await hooks["chat.params"]({ sessionID: s, agent: "overseer" }, {});
  }

  // skill disk-check driver — skill is allowlisted in every phase with no
  // handler side effects, so its calls purely re-evaluate lifecycle state
  // against KD evidence on disk.
  async function tick(s, callID) {
    await hooks["tool.execute.before"](
      { tool: "skill", sessionID: s, callID },
      { args: {} }
    );
  }

  beforeEach(async () => {
    // Reset the temp dirs so each test starts from empty state — the
    // destructive wipe of the REAL .state dir is gone; only our temp dirs reset.
    rmSync(knowledgeDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    mkdirSync(knowledgeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    // Re-assert the suite seams after any test that temporarily overrides
    // them — getLogFile() re-resolves the cached path when the env dir differs.
    process.env.PROTOCOL_GATE_LOG_DIR = protocolLogDir;
    if (!process.env.PROTOCOL_GATE_DEBUG) process.env.PROTOCOL_GATE_DEBUG = "1";
    hooks = await pluginModule.server({}, {});
  });

  afterEach(() => {
    // Temp dirs are recreated in beforeEach, so no per-session fixture sweep is
    // needed; the .active-session pointer lives in the temp state dir.
    usedSids.clear();
  });

  // Drives a full 12-phase lifecycle in one session via skill disk checks.
  // KDs are created with the -gen{gen} suffix (legacy naming when gen === 0).
  // When fromIntent is true the session is already at INTENT (e.g. after a
  // /phase recovery) and the opening check is skipped.
  async function runLifecycle(s, gen, fromIntent = false) {
    const suffix = gen === 0 ? `-${s}.md` : `-${s}-gen${gen}.md`;
    if (!fromIntent) {
      // Fresh sessions initialize at INTENT via chat.params reconcile.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    }
    createKD(`intent-a${suffix}`);
    await tick(s, "c2");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
    createKD(`preflight-a${suffix}`, preflightKD("PASS"));
    await tick(s, "c3"); // PREFLIGHT skip consumed
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
    await tick(s, "c4");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
    createKD(`exploration-a${suffix}`);
    await tick(s, "c5");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INVESTIGATE);
    createKD(`analysis-a${suffix}`);
    await tick(s, "c6");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
    createKD(`spec-a${suffix}`);
    await tick(s, "c7");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);
    createFreshKD(`plan-a${suffix}`);
    createFreshKD(`milestones-a${suffix}`, registryContent([["M1", "checked-off"]]));
    await tick(s, "c8");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
    // SWARM→VERIFY advances on the registry all-checked-off gate — the
    // milestone-scoped impl KD is the disk evidence for the checked-off row.
    createKD(`impl-M1-a${suffix}`);
    await tick(s, "c9");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
    // VERIFY→EXTRACT advances on a single fresh PASS review KD (the merged
    // review+audit surface; legacy audit- KDs are inert), so create it before c10.
    createKD(`review-a${suffix}`, reviewKD("PASS"));
    await tick(s, "c10");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXTRACT);
    createKD(`composed-a${suffix}`);
    await tick(s, "c11");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EVOLVE);
    createKD(`process-a${suffix}`);
    await tick(s, "c12");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.CLEANUP);
    createKD(`cleanup-a${suffix}`, cleanupKD(s));
    await tick(s, "c13");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.REPORT);
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c14" },
      { args: { filePath: `knowledge/report-a${suffix}`, content: "report" } }
    );
    expect(hooks.sessionPhaseMap.has(s)).toBe(false);
  }

  it("exports a PluginModule with server() returning the expected hooks", async () => {
    expect(pluginModule.id).toBe("protocol-gate");
    expect(typeof pluginModule.server).toBe("function");
    for (const hook of ["chat.params", "chat.message", "permission.ask", "tool.execute.before", "command.execute.before", "tool.definition", "experimental.chat.system.transform"]) {
      expect(typeof hooks[hook]).toBe("function");
    }
  });

  // The pins that hold the fresh-stamp constructors honest. A plain write can
  // never land FRESH_MARGIN_MS in the future, so this assertion fails
  // deterministically at every tick phase when the write goes through the plain
  // constructor — it is not a flake detector, it is the invariant the fixture
  // layer now guarantees.
  it("createFreshKD stamps the write ahead of an anchor captured before it", () => {
    const anchor = Date.now();
    createFreshKD("intent-pin-stamp.md");
    const mtime = statSync(join(knowledgeDir, "intent-pin-stamp.md")).mtimeMs;
    expect(mtime).toBeGreaterThanOrEqual(anchor + FRESH_MARGIN_MS - 1);
  });

  it("createFreshRegistry stamps the registry write ahead of an anchor captured before it", () => {
    const anchor = Date.now();
    createFreshRegistry("pin-stamp", [["M1", "pending"]]);
    const mtime = statSync(join(knowledgeDir, "milestones-feature-pin-stamp.md")).mtimeMs;
    expect(mtime).toBeGreaterThanOrEqual(anchor + FRESH_MARGIN_MS - 1);
  });

  it("tracks overseer sessions at INTENT and ignores non-overseer sessions", async () => {
    const overseer = sid("init-1");
    const artisan = sid("init-2");
    await initOverseer(overseer);
    await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});

    expect(hooks.sessionPhaseMap.get(overseer)).toBe(hooks.STATES.INTENT);
    expect(hooks.overseerSessions.has(overseer)).toBe(true);
    expect(hooks.sessionPhaseMap.has(artisan)).toBe(false);
    expect(hooks.overseerSessions.has(artisan)).toBe(false);
  });

  it("fresh sessions start at INTENT; unlisted tools stay blocked", async () => {
    const s = sid("kw-1");
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // The allowlist denies anything not listed for the phase — here with a
    // name that matches no known tool at all.
    await expect(
      hooks["tool.execute.before"](
        { tool: "frobnicate", sessionID: s, callID: "c1" },
        { args: {} }
      )
    ).rejects.toThrow("Available tools");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    await tick(s, "c2");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
  });

  it("skill disk checks drive INTENT advancement only once an intent KD appears on disk", async () => {
    const s = sid("adv-1");
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // Disk check with no intent KD on disk keeps INTENT.
    await tick(s, "c2");
    expect(hooks.sessionPhaseMap.get(s)).toBeLessThanOrEqual(hooks.STATES.INTENT);

    // With an intent KD on disk the check advances INTENT → PREFLIGHT.
    hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);
    createKD(`intent-a-${s}.md`);
    await tick(s, "c3");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("fresh-instance restart at INTENT stays INTENT on skill re-issue, allows the intent KD write, then advances to PREFLIGHT", async () => {
    const s = sid("n3-restart");
    // Simulated restart: state file restored at INTENT with no
    // intent KD on disk.
    writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.INTENT, generation: 0, sid: s, timestamp: Date.now() }));
    hooks = await pluginModule.server({}, {});
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // A skill re-issue (non-creating disk-check call) with no intent
    // KD on disk keeps INTENT.
    await tick(s, "c1");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // The intent KD write succeeds — permitted by the INTENT allowlist. The hook
    // validates before the runtime creates the file; createKD materializes it
    // (mirrors the runLifecycle createKD + todo pattern).
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c2" },
      { args: { filePath: `knowledge/intent-a-${s}.md`, content: "intent" } }
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    createKD(`intent-a-${s}.md`);

    // The next disk check sees the intent KD on disk and advances
    // INTENT → PREFLIGHT.
    await tick(s, "c3");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("fresh sessions start at INTENT with INTENT rules — no bootstrap gate", async () => {
    const s = sid("boot-fallback");
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // skill is allowed: INTENT rules apply from the first message.
    const skillPerm = {};
    await hooks["permission.ask"]({ sessionID: s, type: "skill" }, skillPerm);
    expect(skillPerm.status).not.toBe("deny");
    await hooks["tool.execute.before"](
      { tool: "skill", sessionID: s, callID: "c0" },
      { args: { name: "kd-system" } }
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // Non-intent writes stay blocked; intent-KD writes work immediately.
    await expect(
      hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "c2" },
        { args: { filePath: "src/todo.js", content: "x" } }
      )
    ).rejects.toThrow("Wrong phase");
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c4" },
      { args: { filePath: `knowledge/intent-a-${s}.md`, content: "intent" } }
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // Materialize the KD; the next disk check advances INTENT → PREFLIGHT.
    createKD(`intent-a-${s}.md`);
    await tick(s, "c5");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("extractToolPath reads V1/V2/custom path arg shapes and fails closed on none", async () => {
    const s = sid("pathextract");
    await initOverseer(s);
    expect(hooks.extractToolPath({ filePath: "knowledge/intent-a.md" })).toBe("knowledge/intent-a.md");
    expect(hooks.extractToolPath({ path: "knowledge/intent-a.md" })).toBe("knowledge/intent-a.md");
    expect(hooks.extractToolPath({ file: "knowledge/intent-a.md" })).toBe("knowledge/intent-a.md");
    expect(hooks.extractToolPath({ filename: "knowledge/intent-a.md" })).toBe("knowledge/intent-a.md");
    expect(hooks.extractToolPath({ target: "knowledge/intent-a.md" })).toBe("knowledge/intent-a.md");
    // filePath wins over alternates when several are present.
    expect(hooks.extractToolPath({ path: "other.md", filePath: "knowledge/intent-a.md" })).toBe("knowledge/intent-a.md");
    expect(hooks.extractToolPath({})).toBe("");
    expect(hooks.extractToolPath(null)).toBe("");
    expect(hooks.extractToolPath("knowledge/intent-a.md")).toBe("");
    expect(hooks.extractToolPath({ content: "knowledge/intent-a.md" })).toBe("");
  });

  it("canonicalToolName strips runtime namespaces and fails closed on empty", async () => {
    const s = sid("canon");
    await initOverseer(s);
    expect(hooks.canonicalToolName("default.write")).toBe("write");
    expect(hooks.canonicalToolName("write")).toBe("write");
    expect(hooks.canonicalToolName("default.skill")).toBe("skill");
    expect(hooks.canonicalToolName("a.b.c")).toBe("c");
    expect(hooks.canonicalToolName("write")).toBe("write");
    expect(hooks.canonicalToolName("")).toBe("");
    expect(hooks.canonicalToolName(null)).toBe(null);
    expect(hooks.canonicalToolName(undefined)).toBe(undefined);
  });

  it("knowledge-dir resolution: env seam > learned session dir > init root > cwd", async () => {
    const s = sid("kdir-resolve");
    await initOverseer(s);
    const keepEnv = process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    const keepShared = process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
    delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
    try {
      // beforeEach server({}) captured no directory → cwd fallback.
      expect(hooks.getKnowledgeDir(s)).toBe(join(process.cwd(), "knowledge"));
      // Learned session dir wins over init root and cwd. The learning seam
      // recognizes POSIX-absolute paths, so the precedence fixture uses a
      // leading-slash path on every platform (no filesystem access here).
      const learned = `/tmp/pg-learned-${s}`;
      hooks.learnKnowledgeDirFromArgs(s, { filePath: `${learned}/knowledge/intent-x.md` });
      expect(hooks.getKnowledgeDir(s)).toBe(`${learned}/knowledge`);
      // Other sessions are unaffected (no cross-contamination).
      expect(hooks.getKnowledgeDir("other-session")).toBe(join(process.cwd(), "knowledge"));
      // Relative paths never teach.
      hooks.learnKnowledgeDirFromArgs("sess-n", { filePath: "knowledge/intent-x.md" });
      expect(hooks.getKnowledgeDir("sess-n")).toBe(join(process.cwd(), "knowledge"));
      // Content fields never teach (only dedicated path keys do).
      hooks.learnKnowledgeDirFromArgs("sess-c", { content: "see /tmp/x/knowledge/intent.md" });
      expect(hooks.getKnowledgeDir("sess-c")).toBe(join(process.cwd(), "knowledge"));
      // Env seam beats everything when restored.
      process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = keepEnv;
      expect(hooks.getKnowledgeDir(s)).toBe(resolve(keepEnv));
    } finally {
      if (keepEnv === undefined) delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
      else process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = keepEnv;
      if (keepShared === undefined) delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
      else process.env.KNOWLEDGE_GATE_PROJECT_ROOT = keepShared;
    }
  });

  it("server() input.directory becomes the knowledge base for sessions without learned dirs", async () => {
    const keepEnv = process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    const keepShared = process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
    delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
    try {
      const proj = mkdtempSync(join(tmpdir(), "pg-proj-"));
      hooks = await pluginModule.server({ directory: proj }, {});
      const s = sid("kdir-init");
      await initOverseer(s);
      expect(hooks.getKnowledgeDir(s)).toBe(join(proj, "knowledge"));
    } finally {
      if (keepEnv === undefined) delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
      else process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = keepEnv;
      if (keepShared === undefined) delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
      else process.env.KNOWLEDGE_GATE_PROJECT_ROOT = keepShared;
    }
  });

  it("intent KD outside the server cwd advances via learned dir (stuck-trace replay)", async () => {
    const keepEnv = process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    const keepShared = process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
    delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
    try {
      const s = sid("kdir-e2e");
      // Separate workspace: invisible from process.cwd(). Built under a
      // leading-slash /tmp path so the learning seam recognizes the write's
      // absolute filePath on win32 as well (Node resolves drive-relative /tmp
      // there); on POSIX this is the same root tmpdir() returns. The name is
      // session- and process-scoped, and cleared first, so no stale KD from
      // an earlier run can pre-satisfy the disk check.
      const proj = join("/tmp", `pg-ws-${s}-${process.pid}`);
      rmSync(proj, { recursive: true, force: true });
      mkdirSync(join(proj, "knowledge"), { recursive: true });
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      const abs = join(proj, "knowledge", `intent-a-${s}.md`);
      // Before-hook runs before the file lands: no advance, but the absolute
      // path teaches this session's knowledge dir.
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "c1" },
        { args: { filePath: abs, content: genericKD("# INTENT: test\n\n- evidence\n") } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      // Runtime creates the file; the next disk check reads the learned dir.
      writeFileSync(abs, genericKD("# INTENT: test\n\n- evidence\n"));
      await hooks["tool.execute.before"](
        { tool: "skill", sessionID: s, callID: "c2" },
        { args: {} }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
    } finally {
      if (keepEnv === undefined) delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
      else process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = keepEnv;
      if (keepShared === undefined) delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
      else process.env.KNOWLEDGE_GATE_PROJECT_ROOT = keepShared;
    }
  });


  it("overseer intent-KD write advances on execute.after with no subsequent tool call (write→stop no longer stalls)", async () => {
    const s = sid("writestop");
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // Before-hook runs before the file lands: no advancement possible yet.
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/intent-a-${s}.md`, content: "intent" } }
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // Runtime creates the file; no further before-hook call happens (the
    // trace shape: write → verify-read outside the gate → stop).
    createKD(`intent-a-${s}.md`);
    await hooks["tool.execute.after"](
      { tool: "write", sessionID: s, callID: "c1" },
      {}
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("execute.after advances on edit too, exactly once (edits never drive before-hook checks)", async () => {
    const s = sid("no-double");
    await initOverseer(s);
    createKD(`intent-a-${s}.md`);
    // Edit runs no disk check in the before-hook by design (corrections
    // must not move the phase on their own).
    await hooks["tool.execute.before"](
      { tool: "edit", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/intent-a-${s}.md`, content: "intent" } }
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    // After-hook re-evaluation sees the existing KD and advances once.
    await hooks["tool.execute.after"](
      { tool: "edit", sessionID: s, callID: "c1" },
      {}
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
    // A repeated after-hook finds no preflight KD: stays put, no double.
    await hooks["tool.execute.after"](
      { tool: "edit", sessionID: s, callID: "c1" },
      {}
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("restart catch-up — restored at PREFLIGHT with preflight + exploration KDs advances exactly one phase per disk-check call", async () => {
    const s = sid("ac019-restart");
    // Pre-restart artifacts: state at PREFLIGHT plus the KDs the gate will
    // catch up over — written BEFORE the simulated restart so they read as
    // pre-existing disk evidence.
    writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.PREFLIGHT, generation: 0, sid: s, timestamp: Date.now() }));
    createKD(`preflight-a-${s}.md`, preflightKD("PASS"));
    createKD(`exploration-a-${s}.md`);
    // Simulated restart: fresh plugin instance restores the state file.
    hooks = await pluginModule.server({}, {});
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);

    // Call 1: disk-evidence catch-up — exactly one hop (PREFLIGHT → EXPLORE),
    // never a multi-phase skip (one-phase-per-call policy).
    await tick(s, "c1");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

    // Call 2: exactly one more hop (EXPLORE → INVESTIGATE).
    await tick(s, "c2");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INVESTIGATE);
  });

  it("restart catch-up — restored at INTENT with only the intent KD advances to PREFLIGHT then stops (no PREFLIGHT KD, skip flag consumed)", async () => {
    const s = sid("ac020-intent");
    writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.INTENT, generation: 0, sid: s, timestamp: Date.now() }));
    createKD(`intent-a-${s}.md`);
    hooks = await pluginModule.server({}, {});
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // Call 1: the pre-existing intent KD drives INTENT → PREFLIGHT (one hop).
    await tick(s, "c1");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);

    // Call 2: no PREFLIGHT KD on disk — the phase does NOT advance; the
    // entering-PREFLIGHT skip flag is consumed by this call either way.
    await tick(s, "c2");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("a gen-0 KD present at a gen-1 restart does not advance the phase", async () => {
    const s = sid("ac021-gen0");
    // Restart at INTENT in generation 1; only a gen-0 (legacy-named) intent KD
    // exists — stale prior-lifecycle evidence must not drive advancement.
    writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.INTENT, generation: 1, sid: s, timestamp: Date.now() }));
    createKD(`intent-stale-${s}.md`); // gen-0 naming — no -gen1 suffix
    hooks = await pluginModule.server({}, {});
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // A disk-check call sees no gen-1 KD → no advancement.
    await tick(s, "c1");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    // A current-generation gen-1 KD advances as usual — the gate is scoped,
    // not stuck.
    createKD(`intent-fresh-${s}-gen1.md`);
    await tick(s, "c2");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("RESTART_CATCH_UP logged for catch-up advancement after a simulated restart (PROTOCOL_GATE_DEBUG=1)", async () => {
    try { rmSync(logPath); } catch (_) {}
    process.env.PROTOCOL_GATE_DEBUG = "1";
    try {
      const s = sid("ac016-catchup");
      writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.PREFLIGHT, generation: 0, sid: s, timestamp: Date.now() }));
      createKD(`preflight-a-${s}.md`, preflightKD("PASS"));
      createKD(`exploration-a-${s}.md`);
      // Deterministic "pre-existing" fixture: backdate both KDs so their mtime
      // provably predates the restore timestamp recorded at reconcile.
      // Without this, KD creation and reconcile can land in the same
      // millisecond — statSync().mtimeMs (float) can then be >= the truncated
      // integer Date.now() captured as restoredAt, and the evidenceMtime <
      // restoredAt comparison skips the RESTART_CATCH_UP diagnostic (flake).
      const aged = new Date(Date.now() - 10000);
      utimesSync(join(knowledgeDir, `preflight-a-${s}.md`), aged, aged);
      utimesSync(join(knowledgeDir, `exploration-a-${s}.md`), aged, aged);
      hooks = await pluginModule.server({}, {});
      await initOverseer(s);

      await tick(s, "c1"); // catch-up hop PREFLIGHT → EXPLORE on pre-existing KD
      const log = readFileSync(logPath, "utf8");
      expect(log).toContain("RESTART_CATCH_UP: PREFLIGHT → EXPLORE on pre-existing KD (restore ");
      expect(log).toContain(", KD mtime ");
    } finally {
      delete process.env.PROTOCOL_GATE_DEBUG;
      try { rmSync(logPath); } catch (_) {}
    }
  });

  it("no RESTART_CATCH_UP line for mid-session advancement (evidence KD written after phase entry, no restart)", async () => {
    try { rmSync(logPath); } catch (_) {}
    process.env.PROTOCOL_GATE_DEBUG = "1";
    try {
      const s = sid("ac017-mid");
      // Fresh init — no state file at startup, so no restore timestamp is
      // recorded: the diagnostic is skipped for every mid-session hop.
      await initOverseer(s);
      await tick(s, "c1"); // fresh INTENT session: plain disk check
      createKD(`intent-a-${s}.md`);
      await tick(s, "c2"); // INTENT → PREFLIGHT (mid-session advancement)

      const log = readFileSync(logPath, "utf8");
      expect(log).not.toContain("RESTART_CATCH_UP");
      expect(log).toContain("Disk advancement: INTENT → PREFLIGHT");
    } finally {
      delete process.env.PROTOCOL_GATE_DEBUG;
      try { rmSync(logPath); } catch (_) {}
    }
  });

  it("captures the session ID from an intent KD filename on write; without it no disk advancement happens", async () => {
    const s = sid("sess-1");
    await initOverseer(s);
    await tick(s, "c1");
    hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);

    // Write an intent KD whose filename carries the session ID
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c2" },
      { args: { filePath: `knowledge/intent-feature-${s}.md` } }
    );
    expect(hooks.sessionPhaseMap.get(`${s}:sid`)).toBe(s);

    // A session with no captured ID cannot advance via disk check
    const bare = sid("sess-2");
    await initOverseer(bare);
    hooks.sessionPhaseMap.set(bare, hooks.STATES.INTENT);
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: bare, callID: "c3" },
      { args: { filePath: "knowledge/intent-foo.md" } }
    );
    expect(hooks.sessionPhaseMap.get(bare)).toBe(hooks.STATES.INTENT);
  });

  it("restricts INTENT-phase writes to knowledge/intent-*.md and reads to intent KDs", async () => {
    const s = sid("io-1");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);

    await expect(
      hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "c1" },
        { args: { filePath: "knowledge/intent-ok.md" } }
      )
    ).resolves.toBeUndefined();

    await expect(
      hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "c2" },
        { args: { filePath: "knowledge/spec-foo.md" } }
      )
    ).rejects.toThrow("Write to knowledge/intent-*.md");

    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c3" },
        { args: { filePath: "knowledge/intent-ok.md" } }
      )
    ).resolves.toBeUndefined();

    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c4" },
        { args: { filePath: "src/main.js" } }
      )
    ).rejects.toThrow("Read from knowledge/intent-*.md only");
  });

  it("INTENT-phase read allows intent KDs, blocks skill files and delegation-gate template JSON", async () => {
    const s = sid("ac003");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);

    // Skills are auto-injected via the skill tool — a skill-file read is BLOCKED
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c1" },
        { args: { filePath: "skills/template-intent/SKILL.md" } }
      )
    ).rejects.toThrow("Read from knowledge/intent-*.md only");

    // Current session intent KD resolves
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c2" },
        { args: { filePath: `knowledge/intent-feature-${s}.md` } }
      )
    ).resolves.toBeUndefined();

    // Delegation template JSON is auto-injected by delegation-gate, never read
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c3" },
        { args: { filePath: "plugins/delegation-gate/templates/investigate.json" } }
      )
    ).rejects.toThrow("Read from knowledge/intent-*.md only");
  });

  it("REPORT-phase read allows report KDs, blocks other knowledge KDs, skill files and delegation-gate template JSON", async () => {
    const s = sid("ac004");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);

    // Skills are auto-injected via the skill tool — a skill-file read is BLOCKED
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c1" },
        { args: { filePath: "skills/template-report/SKILL.md" } }
      )
    ).rejects.toThrow("Read from knowledge/report-*.md only");

    // A report KD resolves (read back to point at it in the report)
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c2" },
        { args: { filePath: "knowledge/report-compose.md" } }
      )
    ).resolves.toBeUndefined();

    // Another KD family stays out of reach: the report points at artifacts, it
    // does not synthesise them.
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c4" },
        { args: { filePath: "knowledge/impl-M1-narrow-scope.md" } }
      )
    ).rejects.toThrow("Read from knowledge/report-*.md only");

    // Delegation template JSON is auto-injected by delegation-gate, never read
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c3" },
        { args: { filePath: "plugins/delegation-gate/templates/investigate.json" } }
      )
    ).rejects.toThrow("Read from knowledge/report-*.md only");
  });

  // The read handler's reach, driven directly: the phase layer advertises
  // `read` in five phases and in no other, so a refusal in the remaining seven
  // happens at admission and never reaches the handler. Each admitted phase
  // admits the class it advertises and refuses a KD outside it. Host-level
  // precedence between the phase gate and the agent's permission block is not
  // claimed here.
  describe("read handler — advertised phase reach", () => {
    const ADMITTED = [
      ["INTENT", "knowledge/intent-a.md"],
      ["REPORT", "knowledge/report-a.md"],
      ["DECOMPOSE", "knowledge/milestones-a.md"],
      ["SWARM", "knowledge/milestones-b.md"],
      ["VERIFY", "knowledge/milestones-c.md"],
    ];
    const OUTSIDE_CLASS = {
      INTENT: "knowledge/report-a.md",
      REPORT: "knowledge/impl-M1-a.md",
      DECOMPOSE: "knowledge/plan-a.md",
      SWARM: "knowledge/impl-M1-a.md",
      VERIFY: "knowledge/spec-a.md",
    };
    const NO_READ_PHASES = ["PREFLIGHT", "EXPLORE", "INVESTIGATE", "ALIGN", "EXTRACT", "EVOLVE", "CLEANUP"];

    it.each(ADMITTED)("admits %s a KD of the class the phase advertises", async (phase, filePath) => {
      const s = sid(`read-admit-${phase.toLowerCase()}`);
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES[phase]);
      await expect(
        hooks["tool.execute.before"]({ tool: "read", sessionID: s, callID: "r1" }, { args: { filePath } })
      ).resolves.toBeUndefined();
    });

    it.each(ADMITTED)("refuses %s a KD outside the class it advertises", async (phase) => {
      const s = sid(`read-refuse-class-${phase.toLowerCase()}`);
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES[phase]);
      await expect(
        hooks["tool.execute.before"](
          { tool: "read", sessionID: s, callID: "r2" },
          { args: { filePath: OUTSIDE_CLASS[phase] } }
        )
      ).rejects.toThrow(/BLOCKED: Wrong phase/);
    });

    it.each(NO_READ_PHASES)("refuses read in %s, which advertises no read", async (phase) => {
      const s = sid(`read-refuse-phase-${phase.toLowerCase()}`);
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES[phase]);
      await expect(
        hooks["tool.execute.before"](
          { tool: "read", sessionID: s, callID: "r3" },
          { args: { filePath: "knowledge/milestones-a.md" } }
        )
      ).rejects.toThrow(`Tool "read" is not available in ${phase}`);
    });
  });

  it("normalizes backslash and absolute Windows paths to project-relative knowledge/ paths", async () => {
    const s = sid("win-1");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);

    // Backslash path, forward-slash path, and absolute Windows path all pass
    // INTENT write validation (phase stays INTENT — no session ID captured)
    for (const filePath of [
      `knowledge\\intent-foo.md`,
      "knowledge/intent-foo.md",
      "C:\\Users\\foo\\project\\knowledge\\intent-1.md",
    ]) {
      await expect(
        hooks["tool.execute.before"](
          { tool: "write", sessionID: s, callID: "c1" },
          { args: { filePath } }
        )
      ).resolves.toBeUndefined();
    }
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
  });

  it("honors backward transitions with BACKWARD: true and rejects wrong-agent dispatches (WRONG_AGENT)", async () => {
    const s = sid("bt-1");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.EVOLVE);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // Scribe from EVOLVE → EXTRACT (backward transition)
    await hooks["tool.execute.before"](
      { tool: "task", sessionID: s, callID: "c1" },
      { args: { prompt: "AGENT: scribe\nBACKWARD: true\nMODE: extract" } }
    );
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXTRACT);

    // Wrong-agent dispatch from EXPLORE without BACKWARD flag throws
    const s2 = sid("bt-2");
    await initOverseer(s2);
    hooks.sessionPhaseMap.set(s2, hooks.STATES.EXPLORE);
    hooks.sessionPhaseMap.set(`${s2}:sid`, s2);
    await expect(
      hooks["tool.execute.before"](
        { tool: "task", sessionID: s2, callID: "c1" },
        { args: { subagent_type: "artisan" } }
      )
    ).rejects.toThrow();
  });

  it("records in-flight dispatches for matching agents and regresses for mismatched agents", async () => {
    // Matching agent (explorer in EXPLORE): no consistency regression
    const s1 = sid("disp-1");
    await initOverseer(s1);
    hooks.sessionPhaseMap.set(s1, hooks.STATES.EXPLORE);
    hooks.sessionPhaseMap.set(`${s1}:sid`, s1);
    await hooks["tool.execute.before"](
      { tool: "task", sessionID: s1, callID: "c1" },
      { args: { subagent_type: "explorer", prompt: "AGENT: explorer\nExplore codebase" } }
    );
    expect(hooks.sessionPhaseMap.get(s1)).toBe(hooks.STATES.EXPLORE);
    expect(hooks.inFlightDispatches.get(s1)).toEqual(["exploration"]);

    // Mismatched agent (explorer in INVESTIGATE): consistency check regresses
    // to the phase matching the last KD on disk
    const s2 = sid("disp-2");
    await initOverseer(s2);
    hooks.sessionPhaseMap.set(s2, hooks.STATES.INVESTIGATE);
    hooks.sessionPhaseMap.set(`${s2}:sid`, s2);
    createKD(`exploration-explore-${s2}.md`);
    await hooks["tool.execute.before"](
      { tool: "task", sessionID: s2, callID: "c1" },
      { args: { subagent_type: "explorer", prompt: "AGENT: explorer" } }
    );
    expect(hooks.sessionPhaseMap.get(s2)).toBe(hooks.STATES.EXPLORE);
  });

  it("generation increments monotonically across lifecycle ends", async () => {
    const s = sid("gen-r001");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // First lifecycle end via the edit handler
    await hooks["tool.execute.before"](
      { tool: "edit", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/report-first-${s}.md` } }
    );
    expect(hooks.getCurrentGeneration(s)).toBe(1);
    expect(hooks.sessionPhaseMap.get(s)).toBeUndefined();
    expect(JSON.parse(readFileSync(statePath(s), "utf8")).generation).toBe(1);

    // Second lifecycle end via the write handler
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c2" },
      { args: { filePath: `knowledge/report-second-${s}.md`, content: "report" } }
    );
    expect(hooks.getCurrentGeneration(s)).toBe(2);
    expect(hooks.sessionPhaseMap.get(s)).toBeUndefined();
    expect(JSON.parse(readFileSync(statePath(s), "utf8")).generation).toBe(2);
  });

  it("stale prior-generation and gen-less KDs cannot advance a gen-2 lifecycle", async () => {
    const s = sid("gen-r002");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    hooks.sessionPhaseMap.set(`${s}:gen`, 2);

    // Only stale gen-1 or gen-less KDs on disk → no advancement
    createKD(`intent-stale-${s}-gen1.md`);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
    createKD(`intent-genless-${s}.md`);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // A current-generation gen-2 KD advances
    createKD(`intent-fresh-${s}-gen2.md`);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
  });

  it("legacy state files without generation fall back to generation 0 with session-ID matching", async () => {
    const s = sid("gen-r003");
    writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.INTENT, timestamp: Date.now() }));
    await initOverseer(s);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    expect(hooks.getCurrentGeneration(s)).toBe(0);

    createKD(`intent-legacy-${s}.md`);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
  });

  it("REPORT write deletes only the ending generation's KDs (generation-aware) and retains other generations + other sessions", async () => {
    const s = sid("reset-r004");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    hooks.sessionPhaseMap.set(`${s}:gen`, 2);

    createKD(`intent-old-${s}.md`);
    createKD(`intent-stale-${s}-gen1.md`);
    createKD(`intent-fresh-${s}-gen2.md`);
    createKD(`report-final-${s}-gen2.md`);
    createKD("intent-other-other-session.md"); // different session — must survive

    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/report-final-${s}-gen2.md`, content: "report" } }
    );

    // Ending generation is 2: only gen2 KDs are deleted. Legacy and
    // gen1 files belong to prior lifecycles — generation-scoped reads already
    // ignore them, and deleting them would wipe a reused
    // session's history.
    expect(existsSync(join(knowledgeDir, `intent-old-${s}.md`))).toBe(true);
    expect(existsSync(join(knowledgeDir, `intent-stale-${s}-gen1.md`))).toBe(true);
    expect(existsSync(join(knowledgeDir, `intent-fresh-${s}-gen2.md`))).toBe(false);
    expect(existsSync(join(knowledgeDir, `report-final-${s}-gen2.md`))).toBe(false);
    expect(existsSync(join(knowledgeDir, "intent-other-other-session.md"))).toBe(true);
    removeKD("intent-other-other-session.md");
  });

  it("report-survivor — the triggering report written AFTER the lifecycle-end hook survives while sibling ending-generation KDs are deleted", async () => {
    const s = sid("survivor-r011");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    hooks.sessionPhaseMap.set(`${s}:gen`, 2);

    // Sibling ending-generation KDs (a PROCESS KD carrying preserved memory
    // payloads is the motivating case) plus a PRE-EXISTING report file —
    // the same sequence as the generation-aware deletion test.
    createKD(`intent-fresh-${s}-gen2.md`);
    createKD(`process-payload-${s}-gen2.md`);
    createKD(`report-final-${s}-gen2.md`);
    createKD(`intent-stale-${s}-gen1.md`); // prior generation — must survive
    createKD("intent-other-other-session.md"); // other session — must survive

    // The hook runs BEFORE the runtime write (tool.execute.before): cleanup
    // deletes every ending-generation KD, including the pre-existing report.
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/report-final-${s}-gen2.md`, content: "report" } }
    );
    expect(hooks.sessionPhaseMap.has(s)).toBe(false);
    expect(hooks.getCurrentGeneration(s)).toBe(3);
    expect(existsSync(join(knowledgeDir, `report-final-${s}-gen2.md`))).toBe(false);

    // Simulate the post-hook runtime write — the report file lands AFTER
    // cleanup, so it survives. This is the incidental hook-ordering behavior
    // the test locks in; the related issue documents why it is not a durability
    // guarantee for non-report KDs.
    createKD(`report-final-${s}-gen2.md`, "report");
    expect(existsSync(join(knowledgeDir, `report-final-${s}-gen2.md`))).toBe(true);
    expect(existsSync(join(knowledgeDir, `intent-fresh-${s}-gen2.md`))).toBe(false);
    expect(existsSync(join(knowledgeDir, `process-payload-${s}-gen2.md`))).toBe(false);
    expect(existsSync(join(knowledgeDir, `intent-stale-${s}-gen1.md`))).toBe(true);
    expect(existsSync(join(knowledgeDir, "intent-other-other-session.md"))).toBe(true);
    removeKD("intent-other-other-session.md");
  });

  it("cleanupLifecycleKDs removes only the ending generation's variants", () => {
    const cases = [
      { generation: 0, removed: 2, survivors: ["spec-c-{s}-gen1.md", "spec-d-{s}-gen2.md"] },
      { generation: 2, removed: 1, survivors: ["intent-a-{s}.md", "intent-b-{s}-gen0.md", "spec-c-{s}-gen1.md"] },
    ];
    for (const c of cases) {
      const s = sid(`ac101-${c.generation}`);
      createKD(`intent-a-${s}.md`);
      createKD(`intent-b-${s}-gen0.md`);
      createKD(`spec-c-${s}-gen1.md`);
      createKD(`spec-d-${s}-gen2.md`);

      const removed = hooks.cleanupLifecycleKDs(s, c.generation);

      expect(removed).toBe(c.removed);
      for (const f of ["intent-a-{s}.md", "intent-b-{s}-gen0.md", "spec-c-{s}-gen1.md", "spec-d-{s}-gen2.md"]) {
        const file = f.replace("{s}", s);
        expect(existsSync(join(knowledgeDir, file))).toBe(c.survivors.includes(f));
      }
    }
  });

  it("cleanupLifecycleKDs also removes the session's short-term store; long-term memory untouched", () => {
    const s = sid("cleanup-short-term");
    const shortTermDir = join(knowledgeDir, "short-term", s, "artisan");
    mkdirSync(shortTermDir, { recursive: true });
    writeFileSync(join(shortTermDir, "note-001.json"), "{}");
    createKD(`intent-cleanup-${s}.md`);
    createKD(`intent-cleanup-${s}-gen2.md`);

    const removed = hooks.cleanupLifecycleKDs(s, 2);
    expect(removed).toBe(1); // only the ending-generation KD
    expect(existsSync(join(knowledgeDir, `intent-cleanup-${s}.md`))).toBe(true);
    expect(existsSync(join(knowledgeDir, `intent-cleanup-${s}-gen2.md`))).toBe(false);
    // The session short-term store is gone; long-term memory/
    // (never created here) is untouched by the cleanup.
    expect(existsSync(join(knowledgeDir, "short-term", s))).toBe(false);
    expect(existsSync(join(knowledgeDir, "memory"))).toBe(false);
  });

  it("cleanupLifecycleKDs clears the session's generic and project-scoped scratch stores too", () => {
    const s = sid("cleanup-multi-store-short-term");
    const genericDir = join(knowledgeDir, "generic", "short-term", s, "scribe");
    const projectDir = join(knowledgeDir, "projects", "myapp", "short-term", s, "artisan");
    mkdirSync(genericDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(genericDir, "note-001.json"), "{}");
    writeFileSync(join(projectDir, "note-001.json"), "{}");
    // A different project's session namespace must survive
    const otherProjectDir = join(knowledgeDir, "projects", "myapp", "short-term", "ses-other", "artisan");
    mkdirSync(otherProjectDir, { recursive: true });
    writeFileSync(join(otherProjectDir, "note-001.json"), "{}");

    hooks.cleanupLifecycleKDs(s, 0);

    expect(existsSync(join(knowledgeDir, "generic", "short-term", s))).toBe(false);
    expect(existsSync(join(knowledgeDir, "projects", "myapp", "short-term", s))).toBe(false);
    expect(existsSync(otherProjectDir)).toBe(true);
  });

  it("a stray REPORT write or edit with ending generation 1 deletes only gen1 KDs — gen2 KDs survive byte-identical", async () => {
    for (const tool of ["write", "edit"]) {
      const s = sid(`ac103-${tool}`);
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, 1);

      // Reused session: gen1 belongs to the ENDING lifecycle, gen2 to the next.
      // A stray/duplicate REPORT write must not wipe the newer lifecycle.
      const gen2Content = "gen2 payload — must survive byte-identical";
      createKD(`intent-a-${s}-gen1.md`, "gen1 content");
      createKD(`spec-b-${s}-gen1.md`, "gen1 spec");
      createKD(`intent-a-${s}-gen2.md`, gen2Content);

      await hooks["tool.execute.before"](
        { tool, sessionID: s, callID: "c1" },
        { args: { filePath: `knowledge/report-final-${s}-gen1.md`, content: "report" } }
      );

      expect(existsSync(join(knowledgeDir, `intent-a-${s}-gen1.md`))).toBe(false);
      expect(existsSync(join(knowledgeDir, `spec-b-${s}-gen1.md`))).toBe(false);
      expect(readFileSync(join(knowledgeDir, `intent-a-${s}-gen2.md`), "utf8")).toBe(gen2Content);
      // Allocated, not incremented: gen2 is still on disk and an unfinished
      // lifecycle holds it, so the next lifecycle takes 3 rather than reusing a
      // label that already names evidence. `currentGen + 1` here would hand the
      // next lifecycle gen2 and merge the two lifecycles' evidence.
      expect(hooks.getCurrentGeneration(s)).toBe(3);
    }
  });

  it("a cleanup that throws does not block the REPORT phase reset to INTENT", async () => {
    // A malformed session ID makes cleanupLifecycleKDs throw while building
    // its filename pattern — the call site's try/catch must still reset the
    // phase. The session must be an overseer session for the
    // REPORT reset to fire, so initOverseer runs with the same malformed ID.
    await initOverseer("bad(");
    hooks.sessionPhaseMap.set("bad(", hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set("bad(:sid", "bad(");

    await hooks["tool.execute.before"](
      { tool: "write", sessionID: "bad(", callID: "c1" },
      { args: { filePath: `knowledge/report-ec008-bad.md`, content: "report" } }
    );

    expect(hooks.sessionPhaseMap.get("bad(")).toBeUndefined();
    expect(hooks.getCurrentGeneration("bad(")).toBe(1);
    try { rmSync(statePath("bad(")); } catch (_) {}
  });

  it("cleanupLifecycleKDs on a missing knowledge dir returns 0 without throwing", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "protocol-gate-ec005-"));
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpRoot);
      expect(hooks.cleanupLifecycleKDs("ghost-session", 0)).toBe(0);
      expect(hooks.cleanupLifecycleKDs("ghost-session", 2)).toBe(0);
    } finally {
      process.chdir(prevCwd);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Lifecycle-end scratch cleanup reaches a workspace directory, so every case
  // here builds its own workspace: a temp root carrying both the `knowledge/`
  // dir and the `.swarm/tmp/` scratch surface, with the knowledge-dir seam
  // pointed at the former for the duration of the test. The cleanup resolves the
  // workspace as the knowledge dir's parent, so owning both keeps the real
  // workspace out of reach.
  describe("lifecycle-end scratch cleanup", () => {
    function scratchWorkspace(name) {
      const root = mkdtempSync(join(tmpdir(), `pg-scratch-${name}-`));
      return { root, scratchDir: join(root, ".swarm", "tmp") };
    }

    async function inWorkspace(ws, fn) {
      const keepKnowledge = process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
      const keepShared = process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
      process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = join(ws.root, "knowledge");
      delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
      try {
        await fn();
      } finally {
        if (keepKnowledge === undefined) delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
        else process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = keepKnowledge;
        if (keepShared === undefined) delete process.env.KNOWLEDGE_GATE_PROJECT_ROOT;
        else process.env.KNOWLEDGE_GATE_PROJECT_ROOT = keepShared;
        rmSync(ws.root, { recursive: true, force: true });
      }
    }

    it("removes every child of the workspace scratch directory and keeps the directory itself", async () => {
      const ws = scratchWorkspace("children");
      mkdirSync(join(ws.scratchDir, "nested", "deeper"), { recursive: true });
      writeFileSync(join(ws.scratchDir, "audit.json"), "{}");
      writeFileSync(join(ws.scratchDir, "report.txt"), "scratch");
      writeFileSync(join(ws.scratchDir, "nested", "deeper", "note.json"), "{}");

      await inWorkspace(ws, () => {
        const removed = hooks.cleanupScratchDir(sid("scratch-children"));

        expect(removed).toBe(3);
        expect(readdirSync(ws.scratchDir)).toEqual([]);
        expect(statSync(ws.scratchDir).isDirectory()).toBe(true);
      });
    });

    it("leaves sibling files and other project directories untouched", async () => {
      const ws = scratchWorkspace("siblings");
      mkdirSync(ws.scratchDir, { recursive: true });
      mkdirSync(join(ws.root, "src"), { recursive: true });
      mkdirSync(join(ws.root, "knowledge"), { recursive: true });
      writeFileSync(join(ws.scratchDir, "scratch.json"), "{}");
      writeFileSync(join(ws.root, "README.md"), "workspace root file");
      writeFileSync(join(ws.root, ".swarm", "state.json"), "sibling of the scratch directory");
      writeFileSync(join(ws.root, "src", "app.js"), "// source");
      writeFileSync(join(ws.root, "knowledge", "intent-a.md"), "kd");

      await inWorkspace(ws, () => {
        hooks.cleanupScratchDir(sid("scratch-siblings"));

        expect(readdirSync(ws.scratchDir)).toEqual([]);
        expect(existsSync(join(ws.root, "README.md"))).toBe(true);
        expect(existsSync(join(ws.root, ".swarm", "state.json"))).toBe(true);
        expect(existsSync(join(ws.root, "src", "app.js"))).toBe(true);
        expect(existsSync(join(ws.root, "knowledge", "intent-a.md"))).toBe(true);
      });
    });

    it("is a silent no-op on a missing scratch directory", async () => {
      const ws = scratchWorkspace("missing");

      await inWorkspace(ws, () => {
        expect(hooks.cleanupScratchDir(sid("scratch-missing"))).toBe(0);
        // Nothing to clean is not a reason to create the scratch surface.
        expect(existsSync(ws.scratchDir)).toBe(false);
      });
    });

    it("clears the workspace scratch directory at lifecycle end on a REPORT write and a REPORT edit", async () => {
      for (const tool of ["write", "edit"]) {
        const ws = scratchWorkspace(`report-${tool}`);
        mkdirSync(ws.scratchDir, { recursive: true });
        writeFileSync(join(ws.scratchDir, "audit-leftover.json"), "{}");
        const s = sid(`scratch-report-${tool}`);
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        hooks.sessionPhaseMap.set(`${s}:gen`, 0);

        await inWorkspace(ws, async () => {
          await hooks["tool.execute.before"](
            { tool, sessionID: s, callID: "c1" },
            { args: { filePath: `knowledge/report-final-${s}.md`, content: "report" } }
          );

          expect(readdirSync(ws.scratchDir)).toEqual([]);
          expect(existsSync(ws.scratchDir)).toBe(true);
        });
      }
    });
  });

  it("preCleanupHook archives correction sections from ending-generation KDs before cleanup", () => {
    const s = sid("precleanup-archive");
    const specContent = `---
title: "SPEC: test"
version: 1.0.0
status: draft
type: spec
session_id: "${s}"
author: Spec Weaver
superseded_by: null
---

# SPEC: test

## Issue-75 Correction

The corrected wording is accurate.

## Amendment

An additional amendment here.
`;
    createKD(`spec-corrections-${s}.md`, specContent);
    // A KD with no correction section must not be archived
    createKD(`intent-plain-${s}.md`, "# INTENT: plain\n\nNo corrections here.");

    const archived = hooks.preCleanupHook(s, 0);

    expect(archived).toBe(2);
    const archivePath = join(knowledgeDir, "issues", `corrections-${s}-gen0.md`);
    expect(existsSync(archivePath)).toBe(true);
    const archive = readFileSync(archivePath, "utf8");
    expect(archive).toContain("## Source: spec-corrections-");
    expect(archive).toContain("## Issue-75 Correction");
    expect(archive).toContain("The corrected wording is accurate.");
    expect(archive).toContain("## Amendment");
    expect(archive).toContain("An additional amendment here.");
    expect(archive).not.toContain("intent-plain-");
  });

  it("preCleanupHook archives only the ending generation's KDs", () => {
    const s = sid("precleanup-gen");
    createKD(`spec-a-${s}-gen1.md`, "## Correction\n\nGen1 correction.");
    createKD(`spec-b-${s}-gen2.md`, "## Correction\n\nGen2 correction.");

    const archived = hooks.preCleanupHook(s, 1);

    expect(archived).toBe(1);
    const archivePath = join(knowledgeDir, "issues", `corrections-${s}-gen1.md`);
    expect(existsSync(archivePath)).toBe(true);
    const archive = readFileSync(archivePath, "utf8");
    expect(archive).toContain("spec-a-");
    expect(archive).toContain("Gen1 correction.");
    expect(archive).not.toContain("spec-b-");
    expect(archive).not.toContain("Gen2 correction.");
  });

  it("preCleanupHook returns 0 when no ending-generation KDs carry corrections", () => {
    const s = sid("precleanup-none");
    createKD(`spec-plain-${s}.md`, "# SPEC: plain\n\nNo corrections.");
    createKD(`spec-other-${s}-gen1.md`, "## Correction\n\nOther generation.");

    const archived = hooks.preCleanupHook(s, 0);

    expect(archived).toBe(0);
    expect(existsSync(join(knowledgeDir, "issues", `corrections-${s}-gen0.md`))).toBe(false);
  });

  it("preCleanupHook on a missing knowledge dir returns 0 without throwing", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "protocol-gate-precleanup-"));
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpRoot);
      expect(hooks.preCleanupHook("ghost-session", 0)).toBe(0);
    } finally {
      process.chdir(prevCwd);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("REPORT write archives corrections before cleanupLifecycleKDs deletes the KDs", async () => {
    const s = sid("precleanup-report-write");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    hooks.sessionPhaseMap.set(`${s}:gen`, 0);
    const specContent = "## Issue-75 Correction\n\nPreserved correction text.";
    createKD(`spec-corr-${s}.md`, specContent);

    await hooks["tool.execute.before"](
      { tool: "write", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/report-final-${s}.md`, content: "report" } }
    );

    // The ending-generation KD is deleted by cleanup...
    expect(existsSync(join(knowledgeDir, `spec-corr-${s}.md`))).toBe(false);
    // ...but its correction section survives in the archive.
    const archivePath = join(knowledgeDir, "issues", `corrections-${s}-gen0.md`);
    expect(existsSync(archivePath)).toBe(true);
    expect(readFileSync(archivePath, "utf8")).toContain("Preserved correction text.");
  });

  it("REPORT edit archives corrections before cleanupLifecycleKDs deletes the KDs", async () => {
    const s = sid("precleanup-report-edit");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    hooks.sessionPhaseMap.set(`${s}:gen`, 0);
    createKD(`spec-corr-${s}.md`, "## Amendment\n\nPreserved amendment.");

    await hooks["tool.execute.before"](
      { tool: "edit", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/report-final-${s}.md` } }
    );

    expect(existsSync(join(knowledgeDir, `spec-corr-${s}.md`))).toBe(false);
    const archivePath = join(knowledgeDir, "issues", `corrections-${s}-gen0.md`);
    expect(existsSync(archivePath)).toBe(true);
    expect(readFileSync(archivePath, "utf8")).toContain("Preserved amendment.");
  });

  it("extractCorrectionSections captures header and body until the next heading", () => {
    const content = `# KD

## Issue-75 Correction

First line.
Second line.

## Next Section

Not a correction.

## Amendment

Amendment body.
`;
    const sections = hooks.extractCorrectionSections(content);
    expect(sections).toHaveLength(2);
    expect(sections[0].header).toBe("## Issue-75 Correction");
    expect(sections[0].body.join("\n")).toContain("First line.");
    expect(sections[0].body.join("\n")).toContain("Second line.");
    expect(sections[1].header).toBe("## Amendment");
    expect(sections[1].body.join("\n")).toContain("Amendment body.");
  });

  it("after REPORT the phase entry is deleted so a manual state edit is honored on the next message", async () => {
    const s = sid("reset-r005");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    await hooks["tool.execute.before"](
      { tool: "edit", sessionID: s, callID: "c1" },
      { args: { filePath: `knowledge/report-recovery-${s}.md` } }
    );
    expect(hooks.sessionPhaseMap.has(s)).toBe(false);
    expect(hooks.getCurrentGeneration(s)).toBe(1);

    // Manual recovery: user edits the state file to force a phase
    writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.INTENT, generation: 1, sid: s, timestamp: Date.now() }));
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    expect(hooks.sessionPhaseMap.get(`${s}:sid`)).toBe(s);
  });

  it("/phase sets and persists a named or numeric phase; invalid values are rejected", async () => {
    const s = sid("phase-r006");
    await initOverseer(s);
    const output = { parts: [] };
    await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, output);

    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    expect(output.parts[0].text).toContain("Phase set to INTENT (1) for session");
    expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.INTENT);

    for (const bad of ["99", "INVALID"]) {
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: bad }, out);
      expect(out.parts[0].text).toContain("invalid phase");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    }
  });

  describe("/phase command ownership and V2 adapter", () => {
    // The plugin owns the phase command: its execute runs the state machine
    // and persists phase plus marker. A file-based command of the same name
    // only submits prompt text and can never persist, so it must not exist.
    it("no file-based phase command competes with the plugin command", async () => {
      expect(existsSync(join(process.cwd(), "commands", "phase.md"))).toBe(false);
    });

    it("argsFromPrompt accepts bare args and prefixed invocations", async () => {
      expect(hooks.argsFromPrompt({ prompt: { text: "1" } }, "phase")).toBe("1");
      expect(hooks.argsFromPrompt({ prompt: { text: "/phase EXPLORE" } }, "phase")).toBe("EXPLORE");
      expect(hooks.argsFromPrompt({ prompt: { text: "{3,4,5}" } }, "phase")).toBe("{3,4,5}");
      expect(hooks.argsFromPrompt({}, "phase")).toBe("");
    });

    it("setup() registers a phase command whose execute persists phase and marker", async () => {
      const added = [];
      const synthetics = [];
      const mockCtx = {
        location: {},
        options: {},
        tool: { hook: async () => {}, transform: async () => {} },
        permission: { hook: async () => {} },
        session: { hook: async () => {}, synthetic: async (msg) => { synthetics.push(msg); } },
        command: { transform: async (cb) => cb({ add: (def) => added.push(def) }) },
      };
      await pluginModule.setup(mockCtx);
      const phaseCmd = added.find((d) => d.name === "phase");
      expect(phaseCmd).toBeDefined();
      const s = sid("v2-phase-1");
      await phaseCmd.execute({ sessionID: s, prompt: { text: "1" }, delivery: "steer" });
      const persisted = JSON.parse(readFileSync(statePath(s), "utf8"));
      expect(persisted.phase).toBe(hooks.STATES.INTENT);
      expect(persisted.overrideUntil.phase).toBe(hooks.STATES.INTENT);
      expect(typeof persisted.overrideUntil.since).toBe("number");
      expect(synthetics.length).toBe(1);
      expect(synthetics[0].sessionID).toBe(s);
      const s2 = sid("v2-phase-2");
      await phaseCmd.execute({ sessionID: s2, prompt: { text: "/phase EXPLORE" }, delivery: "steer" });
      expect(JSON.parse(readFileSync(statePath(s2), "utf8")).phase).toBe(hooks.STATES.EXPLORE);
    });

    // The V2 adapter is the only surface the host reaches, so a registration
    // assertion there is the strongest wiring claim the repository can make.
    // What this proves: setup() registers an execute.after hook on the v2 path,
    // and the registered callback reaches the after-write handler — the captured
    // handler advances the phase off an intent KD that exists on disk, which a
    // callback that merely resolved could not do.
    // What it cannot prove: that the host invokes the hook at all, that the host
    // spells the event fields as this adapter reads them, or that a real host
    // write ever reaches settlement. Those are host-side facts; wiring is not
    // invocation, and no record may claim otherwise.
    it("execute.after registration reaches the after-write handler", async () => {
      const registrations = [];
      const added = [];
      const mockCtx = {
        location: {},
        options: {},
        tool: {
          hook: async (name, handler) => { registrations.push({ name, handler }); },
          transform: async () => {},
        },
        permission: { hook: async () => {} },
        session: { hook: async () => {}, synthetic: async () => {} },
        command: { transform: async (cb) => cb({ add: (def) => added.push(def) }) },
      };
      await pluginModule.setup(mockCtx);

      const afterHook = registrations.find((r) => r.name === "execute.after");
      expect(afterHook, "the v2 path registered no execute.after hook").toBeDefined();
      expect(typeof afterHook.handler).toBe("function");

      const s = sid("v2-after-registration");
      const phaseCmd = added.find((d) => d.name === "phase");
      expect(phaseCmd).toBeDefined();
      await phaseCmd.execute({ sessionID: s, prompt: { text: "1" }, delivery: "steer" });
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.INTENT);

      // The intent KD is on disk before the hook runs, so the handler has
      // evidence to advance on and the assertion reads a real branch. Its mtime
      // is stamped past the override anchor the phase command just recorded, so
      // the freshness check cannot depend on the filesystem's mtime resolution.
      const intentPath = join(knowledgeDir, `intent-config-audit-${s}.md`);
      createKD(`intent-config-audit-${s}.md`, genericKD("# INTENT: test\n\n- evidence\n"));
      utimesSync(intentPath, new Date(), new Date(Date.now() + 5000));
      await afterHook.handler({
        tool: "write",
        sessionID: s,
        callID: "c-v2-after",
        input: { filePath: `knowledge/intent-config-audit-${s}.md` },
      });

      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.PREFLIGHT);
    });

    it("/phase override persists to disk and survives a restart", async () => {
      const s = sid("ac008");
      await initOverseer(s);
      const output = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "SWARM" }, output);

      // The hook is the single user-facing override: validates, sets, persists.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(output.parts[0].text).toContain("Phase set to SWARM (7) for session");
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.SWARM);

      // Simulated restart with the same session ID → the override is restored.
      hooks = await pluginModule.server({}, {});
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
    });

    it("/phase jumps any distance — INTENT(1)→SWARM(7) and →REPORT(12) succeed with no +3 cap", async () => {
      const s = sid("ac009");
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      // INTENT (1) directly to SWARM (7) — a +6 jump.
      const out7 = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "SWARM" }, out7);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(out7.parts[0].text).toContain("Phase set to SWARM (7) for session");

      // And a direct jump to REPORT (12) from SWARM (7).
      const out12 = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "12" }, out12);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.REPORT);
      expect(out12.parts[0].text).toContain("Phase set to REPORT (12) for session");
    });

    it("no .override- fallback remains in plugin source", async () => {
      const pluginSrc = readFileSync(join(process.cwd(), "plugins", "protocol-gate", "index.js"), "utf8");
      expect(pluginSrc).not.toContain(".override-");
      expect(pluginSrc).not.toContain("OVERRIDE_TTL_MS");
    });
  });

  describe("file-backed phase state SSOT", () => {
    it("the state file is re-read on every overseer message — manual mid-session edits are honored", async () => {
      // Fresh plugin instance with a phase-7 state file → first message reads 7.
      const s = sid("ac001");
      writeFileSync(statePath(s), JSON.stringify({ phase: 7, generation: 0, sid: s, timestamp: Date.now() }));
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(7);

      // Manual edit to phase 3 mid-session → next overseer message honors it.
      writeFileSync(statePath(s), JSON.stringify({ phase: 3, generation: 0, sid: s, timestamp: Date.now() }));
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(3);
    });

    it("every phase transition persists the phase to the state file (forward, backward, override, reset)", async () => {
      const s = sid("ac002");
      await initOverseer(s);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.INTENT);

      // Forward: 1 → 12 (INTENT → REPORT), assert the file after each.
      for (let phase = 1; phase <= 12; phase++) {
        hooks.sessionPhaseMap.set(s, phase);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        expect(hooks.saveState(s)).toBe(true);
        expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(phase);
      }

      // Backward: 12 → SWARM (7)
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      expect(hooks.saveState(s)).toBe(true);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.SWARM);

      // Override via the /phase hook: 7 → EXPLORE (3)
      const output = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "EXPLORE" }, output);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.EXPLORE);

      // Reset: REPORT write → phase entry deleted, file carries INTENT + gen.
      hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "r1" },
        { args: { filePath: `knowledge/report-ac002-${s}.md`, content: "report" } }
      );
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.INTENT);
    });

    it("same-session restart restores the phase without clobbering the file", async () => {
      const s = sid("ac003");
      writeFileSync(statePath(s), JSON.stringify({ phase: 5, generation: 0, sid: s, timestamp: Date.now() }));
      // Simulated restart: fresh plugin instance with an empty in-memory map.
      hooks = await pluginModule.server({}, {});
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(5);
      // The file was NOT re-initialized and NOT clobbered.
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(5);
    });

    it("a fresh session never adopts the pointed-to lifecycle — a pointer at SWARM still initializes INTENT", async () => {
      const s = sid("ac004-a");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, 0);
      expect(hooks.saveState(s)).toBe(true);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.SWARM);
      // The active-session pointer now references session A at SWARM.
      expect(hooks.readActiveSession().sessionID).toBe(s);

      // Fresh session ID with a valid active-session pointer at a KD-producing
      // phase (≥ PREFLIGHT): the pointer is inert. The new session
      // initializes INTENT with its own sid, never SWARM.
      const fresh = sid("ac004-b");
      await initOverseer(fresh);
      expect(hooks.sessionPhaseMap.get(fresh)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${fresh}:sid`)).toBe(fresh);
      expect(JSON.parse(readFileSync(statePath(fresh), "utf8")).phase).toBe(hooks.STATES.INTENT);
      // The pointer moves to the fresh session (an active-lifecycle marker).
      expect(hooks.readActiveSession().sessionID).toBe(fresh);

      // Fresh session ID with no pointer and no file → INTENT,
      // writes a state file, and updates the pointer on fresh init.
      try { rmSync(join(stateDir, ".active-session.json")); } catch (_) {}
      const bare = sid("ac004-c");
      await initOverseer(bare);
      expect(hooks.sessionPhaseMap.get(bare)).toBe(hooks.STATES.INTENT);
      expect(JSON.parse(readFileSync(statePath(bare), "utf8")).phase).toBe(hooks.STATES.INTENT);
      expect(hooks.readActiveSession().sessionID).toBe(bare);
    });

    it("a fresh session never adopts ANY pointed-to phase — INTENT or a KD-producing phase (≥ PREFLIGHT); fresh sessions start at INTENT", async () => {
      // A prior process stalled at INTENT: its state file was persisted at
      // phase 1 with no intent KD on disk (INTENT→PREFLIGHT only advances
      // once the KD is written, so an INTENT pointer is always stale).
      const stalled = sid("adopt-intent");
      await initOverseer(stalled);
      hooks.sessionPhaseMap.set(stalled, hooks.STATES.INTENT);
      hooks.sessionPhaseMap.set(`${stalled}:sid`, stalled);
      hooks.sessionPhaseMap.set(`${stalled}:gen`, 2);
      expect(hooks.saveState(stalled)).toBe(true);
      expect(hooks.readActiveSession().sessionID).toBe(stalled);

      // Fresh session must NOT inherit the stale INTENT phase file state as
      // anything but a fresh start — it starts at INTENT with its own sid
      // regardless of what the pointer references.
      const fresh = sid("adopt-fresh");
      await initOverseer(fresh);
      expect(hooks.sessionPhaseMap.get(fresh)).toBe(hooks.STATES.INTENT);
      expect(JSON.parse(readFileSync(statePath(fresh), "utf8")).phase).toBe(hooks.STATES.INTENT);

      // The FIRST disk check is a plain no-op round-trip (no KDs on disk).
      await tick(fresh, "c1");
      expect(hooks.sessionPhaseMap.get(fresh)).toBe(hooks.STATES.INTENT);

      // A pointer at a KD-producing phase (≥ PREFLIGHT) is ALSO not adopted —
      // the restart-continuation behavior was removed entirely.
      hooks.sessionPhaseMap.set(stalled, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${stalled}:sid`, stalled);
      expect(hooks.saveState(stalled)).toBe(true);
      const fresh7 = sid("adopt-fresh7");
      await initOverseer(fresh7);
      expect(hooks.sessionPhaseMap.get(fresh7)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${fresh7}:sid`)).toBe(fresh7);
      expect(hooks.readActiveSession().sessionID).toBe(fresh7);
    });

    it("a fresh session never advances or regresses off another session's KDs — the pointer is inert and the lookup set is single-session", async () => {
      // Session A reached ALIGN with its full KD chain on disk (intent → spec).
      const a = sid("f5-adopt-a");
      await initOverseer(a);
      hooks.sessionPhaseMap.set(a, hooks.STATES.ALIGN);
      hooks.sessionPhaseMap.set(`${a}:sid`, a);
      hooks.sessionPhaseMap.set(`${a}:gen`, 0);
      expect(hooks.saveState(a)).toBe(true);
      expect(hooks.readActiveSession().sessionID).toBe(a);
      createKD(`intent-f5-${a}.md`);
      createKD(`preflight-f5-${a}.md`);
      createKD(`exploration-f5-${a}.md`);
      createKD(`analysis-f5-${a}.md`);
      createKD(`spec-f5-${a}.md`);

      // Session B is fresh — the pointer is inert: B starts at
      // INTENT with its own sid, and its lookup set is [B] only.
      const b = sid("f5-adopt-b");
      await initOverseer(b);
      expect(hooks.sessionPhaseMap.get(b)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${b}:sid`)).toBe(b);
      expect(hooks.getKDLookupSIDs(hooks.sessionPhaseMap, b)).toEqual([b]);
      expect(hooks.readActiveSession().sessionID).toBe(b);

      // B has zero KDs of its own — A's KDs (named under A) must not advance
      // B's phase. checkDiskAdvancement reads only B's lookup set.
      await tick(b, "c1");
      expect(hooks.sessionPhaseMap.get(b)).toBe(hooks.STATES.INTENT);
      expect(hooks.checkDiskAdvancement(b, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      // B at ALIGN (user /phase) with no KDs of its own: the consistency check
      // walks backward and finds no earlier-phase KD under B — no regression.
      hooks.sessionPhaseMap.set(b, hooks.STATES.ALIGN);
      const didRegress = hooks.checkPhaseStateConsistency(
        b, hooks.STATES.ALIGN, hooks.sessionPhaseMap,
        hooks.saveState, hooks.diskCheckFailures, hooks.phaseRedispatchCount, hooks.swarmDispatchCount,
        hooks.inFlightDispatches, hooks.freshAdvancement
      );
      expect(didRegress).toBe(false);
      expect(hooks.sessionPhaseMap.get(b)).toBe(hooks.STATES.ALIGN);

      // A real disk-check tool call does NOT advance B — A's spec KD is never
      // found via B's single-session lookup.
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: b, callID: "g1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(b)).toBe(hooks.STATES.ALIGN);
    });

    it("a fresh session at SWARM reads only its OWN registry and impl-KD evidence — a prior lifecycle's files never count", async () => {
      // Session A stalled at SWARM with a completed milestone: registry row M1
      // checked-off and its impl KD on disk, all named under A.
      const a = sid("f5-swarm-a");
      await initOverseer(a);
      hooks.sessionPhaseMap.set(a, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${a}:sid`, a);
      hooks.sessionPhaseMap.set(`${a}:gen`, 0);
      expect(hooks.saveState(a)).toBe(true);
      createKD(`plan-f5-${a}.md`);
      createRegistry(a, [["M1", "checked-off"]]);
      createKD(`impl-M1-f5-${a}.md`);

      // Session B is fresh — no adoption. B starts at INTENT
      // with its own sid; A's registry/impl KDs never enter B's lookup set.
      const b = sid("f5-swarm-b");
      await initOverseer(b);
      expect(hooks.sessionPhaseMap.get(b)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${b}:sid`)).toBe(b);

      // Place B at SWARM (user /phase): the all-checked-off gate sees no
      // registry under B → fails closed, no advancement off A's files.
      hooks.sessionPhaseMap.set(b, hooks.STATES.SWARM);
      expect(hooks.readMilestoneState(b, hooks.sessionPhaseMap, "M1")).toBeNull();
      expect(hooks.findMilestoneImplKD(b, hooks.sessionPhaseMap, "M1")).toBeNull();
      expect(hooks.checkDiskAdvancement(b, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      // B's own registry + impl KD (named under B) satisfy the gate normally.
      createRegistry(b, [["M1", "checked-off"]]);
      createKD(`impl-M1-f5-${b}.md`);
      expect(hooks.readMilestoneState(b, hooks.sessionPhaseMap, "M1")).toBe("checked-off");
      expect(hooks.findMilestoneImplKD(b, hooks.sessionPhaseMap, "M1")).toBe(`impl-M1-f5-${b}.md`);
      expect(hooks.checkMilestoneCheckedOff(b, hooks.sessionPhaseMap, "M1").checkedOff).toBe(true);
      expect(hooks.checkDiskAdvancement(b, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
    });

    it("control — a fresh session matches only its own KDs; a session at DECOMPOSE needs its OWN plan + milestones", async () => {
      // Prior-session KDs on disk (named under A) with no pointer: a fresh
      // session C must NOT see them — zero cross-session leakage.
      const a = sid("f5-ctrl-a");
      createKD(`intent-f5-${a}.md`);
      createKD(`spec-f5-${a}.md`);
      try { rmSync(join(stateDir, ".active-session.json")); } catch (_) {}
      const c = sid("f5-ctrl-c");
      await initOverseer(c);
      expect(hooks.sessionPhaseMap.get(c)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${c}:sid`)).toBe(c);
      await tick(c, "c1");
      expect(hooks.sessionPhaseMap.get(c)).toBe(hooks.STATES.INTENT);
      expect(hooks.checkDiskAdvancement(c, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
      createKD(`intent-own-${c}.md`);
      expect(hooks.checkDiskAdvancement(c, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);

      // A stalled at DECOMPOSE with plan under A but no milestones. Session B
      // is fresh — it never adopts A's DECOMPOSE phase. When B is placed at
      // DECOMPOSE (user /phase), the dual-KD gate requires B's OWN plan +
      // milestones: A's plan under A never counts.
      const a2 = sid("f5-decomp-a");
      await initOverseer(a2);
      hooks.sessionPhaseMap.set(a2, hooks.STATES.DECOMPOSE);
      hooks.sessionPhaseMap.set(`${a2}:sid`, a2);
      hooks.sessionPhaseMap.set(`${a2}:gen`, 0);
      expect(hooks.saveState(a2)).toBe(true);
      createKD(`plan-f5-${a2}.md`);

      const b = sid("f5-decomp-b");
      await initOverseer(b);
      expect(hooks.sessionPhaseMap.get(b)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${b}:sid`)).toBe(b);

      hooks.sessionPhaseMap.set(b, hooks.STATES.DECOMPOSE);
      // A's plan alone (named under A) does not satisfy B's dual-KD gate.
      expect(hooks.checkDiskAdvancement(b, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      createFreshKD(`plan-f5-${b}.md`);
      createFreshRegistry(b, [["M1", "checked-off"]]);
      expect(hooks.checkDiskAdvancement(b, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
      // The registry located for B's lifecycle is B's own file.
      expect(hooks.readMilestoneRegistry(b, hooks.sessionPhaseMap).path).toBe(join(knowledgeDir, `milestones-feature-${b}.md`));
    });

    it("forced write failure — saveState returns false and logs to log file; no silent divergence", async () => {
      const s = sid("ac005");
      await initOverseer(s);
      // Preserve the last good file content, then make the target path unwritable
      // (a directory collides with the rename) so the write is guaranteed to fail
      // regardless of process privileges.
      const original = readFileSync(statePath(s), "utf8");
      hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);
      rmSync(statePath(s));
      mkdirSync(statePath(s));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.saveState(s)).toBe(false);
        expect(readFileSync(logPath, "utf8")).toContain("saveState error");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
        // Restore the original file so cleanup and subsequent tests see a file.
        rmSync(statePath(s), { recursive: true, force: true });
        writeFileSync(statePath(s), original);
      }

      // The disk still holds the pre-transition phase — the failed transition
      // never silently diverged the file from the in-memory intent.
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).phase).toBe(hooks.STATES.INTENT);
    });

    it("corrupt state file — backup + log + fresh init; next valid transition writes valid JSON", async () => {
      const s = sid("ac006");
      writeFileSync(statePath(s), "{not json");
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await initOverseer(s);
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
        // The original corrupt content is preserved via a backup rename.
        const backups = readdirSync(stateDir).filter(f => f.includes(s) && f.includes("corrupt"));
        expect(backups.length).toBe(1);
        expect(readFileSync(join(stateDir, backups[0]), "utf8")).toBe("{not json");
        expect(readFileSync(logPath, "utf8")).toContain("corrupt state file backed up");

        // The next valid transition overwrites the original path with valid JSON.
        await tick(s, "c1");
        const saved = JSON.parse(readFileSync(statePath(s), "utf8"));
        expect(saved.phase).toBe(hooks.STATES.INTENT);
        expect(saved.sid).toBe(s);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("session IDs with separators or traversal are rejected for file paths", async () => {
      for (const evil of ["../evil", "a/b", "a\\b", "/absolute", "..", ".", ""]) {
        expect(hooks.sanitizeSessionID(evil)).toBeNull();
      }
      expect(hooks.sanitizeSessionID("ses_123")).toBe("ses_123");
      expect(hooks.getStatePath("../evil")).toBeNull();

      // saveState fails visibly for an unsafe ID and never writes outside .state.
      const outside = join(stateDir, "..", ".protocol-state-evil.json");
      expect(existsSync(outside)).toBe(false);
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.saveState("../evil")).toBe(false);
        expect(readFileSync(logPath, "utf8")).toContain("unsafe session ID");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      expect(existsSync(outside)).toBe(false);
    });

    it("a stale :sid in the state file is healed to the current session and persisted without the stale sid", async () => {
      // Legacy adoption-chain artifact: a state file whose sid points at a
      // different (finished) session. The current session must never read or
      // advance off that prior lifecycle's KDs.
      const s = sid("r002-heal");
      writeFileSync(statePath(s), JSON.stringify({ phase: 5, generation: 0, sid: "old-session", timestamp: Date.now() }));
      await initOverseer(s);

      // Phase restores from the valid own file, but the sid is healed to s.
      expect(hooks.sessionPhaseMap.get(s)).toBe(5);
      expect(hooks.sessionPhaseMap.get(`${s}:sid`)).toBe(s);
      // The heal is persisted — the stale sid is gone from the file.
      const persisted = JSON.parse(readFileSync(statePath(s), "utf8"));
      expect(persisted.sid).toBe(s);
      expect(persisted.phase).toBe(5);
      // The lookup set is single-session: the old sid can never leak in.
      expect(hooks.getKDLookupSIDs(hooks.sessionPhaseMap, s)).toEqual([s]);
    });

    it("the active-session pointer is deleted at lifecycle end and saveState never re-creates it for a finished session", async () => {
      const s = sid("r003-pointer");
      await initOverseer(s);
      // Session is active mid-lifecycle — the pointer exists as an audit marker.
      expect(hooks.readActiveSession().sessionID).toBe(s);

      // Drive to REPORT and write the report KD → lifecycle end.
      hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, 0);
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "r1" },
        { args: { filePath: `knowledge/report-r003-${s}.md`, content: "report" } }
      );

      // Phase entry gone; state file carries INTENT + the incremented
      // generation; the pointer is DELETED and was not re-created by saveState.
      expect(hooks.sessionPhaseMap.has(s)).toBe(false);
      expect(existsSync(join(stateDir, ".active-session.json"))).toBe(false);
      expect(hooks.readActiveSession()).toBeNull();
      const afterReset = JSON.parse(readFileSync(statePath(s), "utf8"));
      expect(afterReset.phase).toBe(hooks.STATES.INTENT);
      expect(afterReset.generation).toBe(1);
      expect(afterReset.sid).toBeUndefined();

      // A fresh session with no own file still gets its own pointer (active
      // lifecycle audit marker) — fresh init, not adoption.
      const fresh = sid("r003-fresh");
      await initOverseer(fresh);
      expect(hooks.readActiveSession().sessionID).toBe(fresh);
      expect(hooks.sessionPhaseMap.get(fresh)).toBe(hooks.STATES.INTENT);

      // The finished session's restart restores INTENT from its
      // reset file WITHOUT re-creating a pointer (the heal path only
      // persists on a stale sid; INTENT + no sid writes nothing).
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${s}:sid`)).toBe(s);
      expect(hooks.readActiveSession().sessionID).toBe(fresh);
    });

    it("a legacy phase-0 state file maps to INTENT with the persisted generation", async () => {
      const s = sid("p005-phase0");
      // Old completed-lifecycle marker: phase 0, generation 3, no sid.
      writeFileSync(statePath(s), JSON.stringify({ phase: 0, generation: 3, timestamp: Date.now() }));
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${s}:sid`)).toBe(s);
      expect(hooks.getCurrentGeneration(s)).toBe(3);
      // The file is not clobbered — the generation counter survives restarts.
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).generation).toBe(3);
    });
  });

  it("a second lifecycle stays at INTENT — stale prior-lifecycle KDs never advance it prematurely", async () => {
    const s = sid("wf-r008");
    await initOverseer(s);
    await runLifecycle(s, 0);
    expect(hooks.getCurrentGeneration(s)).toBe(1);

    // Stale prior-lifecycle KDs appear on disk (e.g. a race after cleanup)
    createKD(`intent-stale-legacy-${s}.md`);
    createKD(`intent-stale-gen0-${s}-gen0.md`);
    createKD(`preflight-stale-${s}-gen0.md`);

    await initOverseer(s);
    await tick(s, "s1");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // A valid gen-1 intent KD advances the second lifecycle normally
    createKD(`intent-second-${s}-gen1.md`);
    await tick(s, "s2");
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
  });

  it("three lifecycle restarts — generation matches the cycle number and no stale KDs remain", async () => {
    const s = sid("gen-r009");
    await initOverseer(s);
    for (let cycle = 1; cycle <= 3; cycle++) {
      await runLifecycle(s, cycle - 1);
      expect(hooks.getCurrentGeneration(s)).toBe(cycle);
      const leftover = readdirSync(knowledgeDir).filter(f => f.includes(`-${s}`));
      expect(leftover).toHaveLength(0);
      await initOverseer(s);
      expect(hooks.getCurrentGeneration(s)).toBe(cycle);
    }
  });

  it("recovery from a stuck PREFLIGHT via /phase INTENT — lifecycle completes to REPORT", async () => {
    const s = sid("rec-r010");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    const output = { parts: [] };
    await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, output);
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

    await expect(
      hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "r1" },
        { args: { filePath: `knowledge/intent-rec-${s}.md`, content: "## Raw Request\nfix phase\n## Triage Notes\nnone\n## Next Steps\nimplement\n## Process Friction\nnone" } }
      )
    ).resolves.toBeUndefined();
    createKD(`intent-rec-${s}.md`);

    await runLifecycle(s, 0, true);
    expect(hooks.getCurrentGeneration(s)).toBe(1);
  });

  // Review-only VERIFY surface: a single fresh PASS review KD
  // advances VERIFY→EXTRACT — the audit is a section of the review KD, not a
  // separate KD. Legacy audit- KDs are inert (never verdict KDs, never gate
  // evidence). A single KD must hold VERIFY without consistency-regressing to
  // SWARM (the regression-side ORs in checkPhaseStateConsistency are
  // preserved), or the unbounded VERIFY⇄SWARM loop returns.
  it("VERIFY advances to EXTRACT on a single fresh review KD; legacy audit- KDs are inert", async () => {
    const s = sid("verify-review-only");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    let callID = 0;
    const hookGlob = () => hooks["tool.execute.before"](
      { tool: "glob", sessionID: s, callID: `c${++callID}` },
      { args: { pattern: "knowledge/*.md" } }
    );
    const gate = () => hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount);

    // audit- alone: inert — not a verdict KD, so no advancement and no
    // consistency regression to SWARM across repeated hook invocations.
    createKD(`audit-only-${s}.md`);
    expect(gate()).toBe(false);
    await hookGlob();
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
    await hookGlob();
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);

    // A single fresh review KD advances (merged review+audit surface).
    createKD(`review-pass-${s}.md`, reviewKD("PASS"));
    expect(gate()).toBe(true);
    try { rmSync(logPath); } catch (_) {}
    process.env.PROTOCOL_GATE_DEBUG = "1";
    try {
      await hookGlob();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXTRACT);
      expect(readFileSync(logPath, "utf8")).toContain("Disk check VERIFY: review=true → true");
    } finally {
      delete process.env.PROTOCOL_GATE_DEBUG;
      try { rmSync(logPath); } catch (_) {}
    }

    // Generation scoping: a prior-gen review is inert (only current-gen
    // matches); a current-gen review advances regardless of any audit KD.
    const s2 = sid("verify-review-gen");
    await initOverseer(s2);
    hooks.sessionPhaseMap.set(s2, hooks.STATES.VERIFY);
    hooks.sessionPhaseMap.set(`${s2}:sid`, s2);
    hooks.sessionPhaseMap.set(`${s2}:gen`, 2);
    createKD(`review-stale-${s2}-gen1.md`, reviewKD("PASS"));
    expect(hooks.checkDiskAdvancement(s2, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
    createKD(`review-cur-${s2}-gen2.md`, reviewKD("PASS"));
    expect(hooks.checkDiskAdvancement(s2, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
  });

  it("DECOMPOSE advances only when BOTH current-generation plan- and a parseable milestones- KD exist (dual-KD gate)", async () => {
    const s = sid("decomp-dual");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // plan- alone: no advancement (registry missing at DECOMPOSE)
    createKD(`plan-only-${s}.md`);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // milestones- alone: no advancement (plan is the primary DECOMPOSE artifact)
    removeKD(`plan-only-${s}.md`);
    createFreshRegistry(s, [["M1", "pending"]]);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // both plan- + milestones-: advancement
    createFreshKD(`plan-both-${s}.md`);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);

    // Generation scoping: a current-gen plan with a stale prior-gen registry is
    // still blocked (only the plan matches) until a current-gen registry lands.
    removeKD(`plan-both-${s}.md`);
    removeKD(`milestones-feature-${s}.md`);
    hooks.sessionPhaseMap.set(`${s}:gen`, 2);
    createFreshKD(`plan-cur-${s}-gen2.md`);
    createKD(`milestones-stale-${s}-gen1.md`, registryContent([["M1", "pending"]]));
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
    createFreshKD(`milestones-cur-${s}-gen2.md`, registryContent([["M1", "pending"]]));
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
  });

  it("DECOMPOSE fails closed on an unparsable or duplicated milestone registry", async () => {
    // Plan + milestones KD lacking a valid `## Milestone States` YAML block:
    // the registry does not parse, so the gate stays closed.
    const s = sid("decomp-unparsable");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    createKD(`plan-${s}.md`);
    createKD(`milestones-${s}.md`, "# no milestone states block");
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // Plan + two milestones KDs matching the same session/generation: the
    // registry is ambiguous, so the gate stays closed.
    const dup = sid("decomp-duplicate");
    await initOverseer(dup);
    hooks.sessionPhaseMap.set(dup, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${dup}:sid`, dup);
    createKD(`plan-${dup}.md`);
    createRegistry(dup, [["M1", "pending"]]);
    createKD(`milestones-second-${dup}.md`, registryContent([["M1", "pending"]]));
    expect(hooks.checkDiskAdvancement(dup, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // Plan + a valid milestones KD: advancement (existing behavior preserved).
    const ok = sid("decomp-valid");
    await initOverseer(ok);
    hooks.sessionPhaseMap.set(ok, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${ok}:sid`, ok);
    createFreshKD(`plan-${ok}.md`);
    createFreshRegistry(ok, [["M1", "pending"]]);
    expect(hooks.checkDiskAdvancement(ok, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
  });

  it("DECOMPOSE freshness: a pre-entry plan+registry pair stays put; an at-or-after-entry pair advances", async () => {
    const s = sid("decomp-fresh");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    // The DECOMPOSE phase-entry anchor. Evidence predating the phase's own
    // start is stale — the gate must not advance on artifacts the phase did
    // not produce.
    const enteredAt = Date.now();
    hooks.sessionPhaseMap.set(`${s}:phaseEnteredAt`, enteredAt);
    const planPath = join(knowledgeDir, `plan-${s}.md`);
    const registryPath = join(knowledgeDir, `milestones-feature-${s}.md`);
    createKD(`plan-${s}.md`);
    createRegistry(s, [["M1", "pending"]]);

    const before = new Date(enteredAt - 60000);
    utimesSync(planPath, before, before);
    utimesSync(registryPath, before, before);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // A fresh plan with a still-stale registry does not advance — each
    // artifact's own mtime is compared against the anchor.
    const after = new Date(enteredAt + 60000);
    utimesSync(planPath, after, after);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

    // Both artifacts at or after entry — the phase's own evidence advances it.
    utimesSync(registryPath, after, after);
    expect(hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
  });

  it("persisted state carries phaseEnteredAt set on phase entry, distinct from the per-save timestamp", async () => {
    const s = sid("phase-entered-at");
    await initOverseer(s);
    // Fresh init establishes the INTENT phase entry and persists the anchor.
    const first = JSON.parse(readFileSync(statePath(s), "utf8"));
    expect(typeof first.phaseEnteredAt).toBe("number");

    // A later save refreshes `timestamp` while the phase-entry anchor is the
    // current phase's start, not the last persistence — the two stay distinct.
    hooks.sessionPhaseMap.set(`${s}:phaseEnteredAt`, 1000);
    expect(hooks.saveState(s)).toBe(true);
    const second = JSON.parse(readFileSync(statePath(s), "utf8"));
    expect(second.phaseEnteredAt).toBe(1000);
    expect(second.timestamp).not.toBe(1000);

    // The anchor survives a mid-session restart (restored from state).
    hooks = await pluginModule.server({}, {});
    await initOverseer(s);
    expect(hooks.sessionPhaseMap.get(`${s}:phaseEnteredAt`)).toBe(1000);
  });

  it("SWARM phase reads are restricted to milestone registry KDs (dispatcher visibility)", async () => {
    const s = sid("swarm-read-1");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // milestones- KDs are readable — the Overseer can see milestone state to
    // drive per-milestone artisan dispatches.
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c2" },
        { args: { filePath: `knowledge/milestones-feature-${s}.md` } }
      )
    ).resolves.toBeUndefined();

    // Plan KDs (relative and absolute), other KDs, and non-KD files stay
    // blocked during SWARM
    for (const bad of [
      `knowledge/plan-feature-${s}.md`,
      `/home/user/project/knowledge/plan-feature-${s}.md`,
      `knowledge/impl-feature-${s}.md`,
      `knowledge/spec-feature-${s}.md`,
      `knowledge/review-feature-${s}.md`,
      "src/main.js",
      "opencode.json",
    ]) {
      await expect(
        hooks["tool.execute.before"](
          { tool: "read", sessionID: s, callID: "c4" },
          { args: { filePath: bad } }
        )
      ).rejects.toThrow("Read from knowledge/milestones-*.md");
    }
  });

  it("VERIFY phase reads are restricted to milestone registry KDs (FAIL-verdict regression visibility)", async () => {
    const s = sid("verify-read-1");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // milestones- KDs are readable — after a FAIL verdict regresses
    // VERIFY→SWARM, the Overseer reads the registry to see which rows the
    // findings reopened before re-dispatching the same artisans.
    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c2" },
        { args: { filePath: `knowledge/milestones-feature-${s}.md` } }
      )
    ).resolves.toBeUndefined();

    // Plan KDs (relative and absolute), other KDs, and non-KD files stay
    // blocked during VERIFY — only milestone registry reads are permitted.
    for (const bad of [
      `knowledge/plan-feature-${s}.md`,
      `/home/user/project/knowledge/plan-feature-${s}.md`,
      `knowledge/impl-feature-${s}.md`,
      `knowledge/spec-feature-${s}.md`,
      `knowledge/review-feature-${s}.md`,
      "src/main.js",
      "opencode.json",
    ]) {
      await expect(
        hooks["tool.execute.before"](
          { tool: "read", sessionID: s, callID: "c4" },
          { args: { filePath: bad } }
        )
      ).rejects.toThrow("Read from knowledge/milestones-*.md");
    }
  });

  it("DECOMPOSE reads a milestone registry KD and advances to SWARM when both plan- and milestones- KDs exist", async () => {
    const s = sid("decomp-read-advance");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // Both plan- and milestones- KDs on disk — the dual-KD gate is satisfied,
    // so the Overseer's read of the registry succeeds and the phase advances.
    createFreshKD(`plan-feature-${s}.md`);
    createFreshRegistry(s, [["M1", "pending"]]);

    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c1" },
        { args: { filePath: `knowledge/milestones-feature-${s}.md` } }
      )
    ).resolves.toBeUndefined();

    // The read is a DISK_CHECK_TOOLS call — with both KDs present the
    // DECOMPOSE → SWARM advance fires on the same call.
    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
  });

  it("DECOMPOSE does not advance to SWARM when a milestone registry read finds only the plan KD (dual-KD gate)", async () => {
    const s = sid("decomp-read-blocked");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // Only the plan KD — no milestone registry. The read is allowed by the
    // allowlist but the dual-KD gate prevents advancement, so the phase stays
    // DECOMPOSE and the read does not advance.
    createKD(`plan-feature-${s}.md`);

    await expect(
      hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c1" },
        { args: { filePath: `knowledge/milestones-feature-${s}.md` } }
      )
    ).resolves.toBeUndefined();

    expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);
  });

  it("DECOMPOSE blocks reads of non-milestone KDs (restriction scoped to milestone KDs only)", async () => {
    const s = sid("decomp-read-nonmilestone");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    // Plan KDs (relative and absolute), other KDs, and non-KD files stay
    // blocked during DECOMPOSE — only milestone registry reads are permitted.
    for (const bad of [
      `knowledge/plan-feature-${s}.md`,
      `/home/user/project/knowledge/plan-feature-${s}.md`,
      `knowledge/impl-feature-${s}.md`,
      `knowledge/spec-feature-${s}.md`,
      `knowledge/review-feature-${s}.md`,
      "src/main.js",
      "opencode.json",
    ]) {
      await expect(
        hooks["tool.execute.before"](
          { tool: "read", sessionID: s, callID: "c4" },
          { args: { filePath: bad } }
        )
      ).rejects.toThrow("Read from knowledge/milestones-*.md");
    }
  });

  describe("per-milestone dispatch — registry state wiring", () => {
    it("transitions the dispatched milestone pending → assigned → in-progress in the registry YAML block", async () => {
      const s = sid("m3-reg-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"], ["M2", "pending"]]);

      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "c1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M2\nMODE: swarm" } }
      );

      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      // The machine-readable YAML block is the state SSOT — it is updated...
      expect(content).toContain("  M2: in-progress");
      expect(content).toContain("  M1: pending");
      // ...while the human-readable details table stays untouched.
      expect(content).toContain("| M2 | desc | pending |");
    });

    it("advances the completed milestone in-progress → checked-off in the registry YAML block", async () => {
      const s = sid("m4-reg-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M4", "in-progress"], ["M5", "pending"]]);

      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M4", ["checked-off"]);
      expect(result.ok).toBe(true);
      expect(result.changed).toBe(true);
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M4: checked-off");
      expect(content).toContain("  M5: pending");
      // human-readable details table stays untouched
      expect(content).toContain("| M4 | desc | in-progress |");
    });

    it("rejects checked-off from pending — only in-progress milestones can complete", async () => {
      const s = sid("m4-reg-2");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M4", "pending"]]);

      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M4", ["checked-off"]);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("invalid-transition");
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M4: pending");
    });

    it("leaves an already checked-off row untouched (idempotent)", async () => {
      const s = sid("m4-reg-3");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M4", "checked-off"]]);

      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M4", ["checked-off"]);
      expect(result.ok).toBe(true);
      expect(result.changed).toBe(false);
    });

    it("milestone ID parsing helpers cover impl-KD filenames and prompt field variants", async () => {
      // extractMilestoneIdFromImplKD parses the milestone-scoped impl KD naming contract
      expect(hooks.extractMilestoneIdFromImplKD("impl-M4-milestone-tracking-ses_x-gen0.md")).toBe("M4");
      expect(hooks.extractMilestoneIdFromImplKD("impl-m3-foo-ses_x-gen0.md")).toBe("m3");
      // legacy unscoped impl KD — no milestone contract token
      expect(hooks.extractMilestoneIdFromImplKD("impl-fix-auth-flow-ses_123-gen2.md")).toBe("fix");
      expect(hooks.extractMilestoneIdFromImplKD("milestones-feature-ses_x.md")).toBeNull();
      expect(hooks.extractMilestoneIdFromImplKD(null)).toBeNull();

      // extractMilestoneIdFromPrompt parses field variants and returns null when absent
      expect(hooks.extractMilestoneIdFromPrompt("AGENT: artisan\nMILESTONE ID: M3\nMODE: swarm")).toBe("M3");
      expect(hooks.extractMilestoneIdFromPrompt("MILESTONE_ID: M3\nMODE: swarm")).toBe("M3");
      expect(hooks.extractMilestoneIdFromPrompt("**MILESTONE ID:** **M3**")).toBe("M3");
      expect(hooks.extractMilestoneIdFromPrompt("AGENT: artisan\nMODE: swarm")).toBeNull();
      expect(hooks.extractMilestoneIdFromPrompt(null)).toBeNull();
    });

    it("extracts a hyphenated milestone ID when the known ID prefix-matches the impl KD name portion", async () => {
      // Known ID `M-core` prefix-matches `impl-M-core-...` → returns the filename token
      expect(hooks.extractMilestoneIdFromImplKD("impl-M-core-feature-ses_x-gen0.md", "M-core")).toBe("M-core");
      // Case-insensitive known ID still matches and returns the filename's own casing
      expect(hooks.extractMilestoneIdFromImplKD("impl-M-core-feature-ses_x-gen0.md", "m-core")).toBe("M-core");
    });

    it("returns null when the known milestone ID does not prefix-match the impl KD name portion", async () => {
      // Known ID `M5` does not prefix-match `impl-M-core-...` → null
      expect(hooks.extractMilestoneIdFromImplKD("impl-M-core-feature-ses_x-gen0.md", "M5")).toBeNull();
      // A known ID that is a strict prefix of the name portion but not followed by `-` does not match
      expect(hooks.extractMilestoneIdFromImplKD("impl-Mcore-feature-ses_x-gen0.md", "M")).toBeNull();
    });

    it("findMilestoneImplKD locates the milestone-scoped impl KD on disk (filename-generation evidence, session match mandatory)", async () => {
      const s = sid("m4-find-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`impl-M4-feature-${s}.md`);
      expect(hooks.findMilestoneImplKD(s, hooks.sessionPhaseMap, "M4")).toBe(`impl-M4-feature-${s}.md`);
      expect(hooks.findMilestoneImplKD(s, hooks.sessionPhaseMap, "M5")).toBeNull();

      // Deliberate contract update (pinned generation): the FILENAME's embedded
      // generation is the evidence, so a legacy generation-0 file no longer
      // counts once the lifecycle persists generation 2 — the lookup refuses
      // and the row stays open. Skewed evidence declines with a
      // GEN_MISMATCH_SKIP on the reconcile path; recovery is diagnose →
      // scoped-remove → redispatch with current-generation evidence.
      hooks.sessionPhaseMap.set(`${s}:gen`, 2);
      expect(hooks.findMilestoneImplKD(s, hooks.sessionPhaseMap, "M4")).toBeNull();

      // Paired positive: evidence at the persisted generation promotes.
      removeKD(`impl-M4-feature-${s}.md`);
      createKD(`impl-M4-next-${s}-gen2.md`);
      expect(hooks.findMilestoneImplKD(s, hooks.sessionPhaseMap, "M4")).toBe(`impl-M4-next-${s}-gen2.md`);

      // The session-id match stays mandatory: another session's impl KD for
      // the same milestone id is never evidence.
      const other = sid("m4-find-other");
      createKD(`impl-M4-cross-${other}-gen2.md`);
      expect(hooks.findMilestoneImplKD(s, hooks.sessionPhaseMap, "M4")).toBe(`impl-M4-next-${s}-gen2.md`);

      // A filename whose embedded generation differs from the persisted one
      // no longer satisfies the lookup — the observed gen1/gen2 skew refuses
      // instead of promoting.
      removeKD(`impl-M4-next-${s}-gen2.md`);
      createKD(`impl-M4-skewed-${s}-gen1.md`);
      expect(hooks.findMilestoneImplKD(s, hooks.sessionPhaseMap, "M4")).toBeNull();
    });

    it("checkMilestoneCheckedOff cross-checks the registry row against its impl KD on disk", async () => {
      const s = sid("m4-xchk-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      // checked-off row WITHOUT its impl KD → treated as not checked off (all-checked-off gate semantics)
      createRegistry(s, [["M4", "checked-off"]]);
      const missing = hooks.checkMilestoneCheckedOff(s, hooks.sessionPhaseMap, "M4");
      expect(missing.checkedOff).toBe(false);
      expect(missing.implKDOnDisk).toBe(false);
      expect(missing.state).toBe("checked-off");

      // checked-off row WITH its impl KD → genuinely checked off
      createKD(`impl-M4-feature-${s}.md`);
      const present = hooks.checkMilestoneCheckedOff(s, hooks.sessionPhaseMap, "M4");
      expect(present.checkedOff).toBe(true);
      expect(present.implKDOnDisk).toBe(true);
      expect(present.implKD).toBe(`impl-M4-feature-${s}.md`);

      // in-progress row → not checked off even with an impl KD on disk
      createRegistry(s, [["M4", "in-progress"]]);
      const inProgress = hooks.checkMilestoneCheckedOff(s, hooks.sessionPhaseMap, "M4");
      expect(inProgress.checkedOff).toBe(false);
    });

    it("settles a milestone to evidence-landed when the artisan writes its milestone-scoped impl KD", async () => {
      const overseer = sid("m4-auto-1");
      await initOverseer(overseer);
      hooks.sessionPhaseMap.set(overseer, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);
      createRegistry(overseer, [["M4", "in-progress"]]);

      const artisan = sid("m4-auto-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/impl-M4-feature-${overseer}.md`, content: liveImplKD() } }
      );

      const content = readFileSync(join(knowledgeDir, `milestones-feature-${overseer}.md`), "utf8");
      expect(content).toContain("  M4: evidence-landed");
    });

    it("settles a hyphenated milestone row when the impl KD carries the hyphenated ID", async () => {
      // A registry row `M-core` (in-progress) settles to `evidence-landed`
      // when `impl-M-core-feature-<session>-gen0.md` lands — the legacy first-token
      // extractor would yield `M`, so the row resolution must use the registry SSOT.
      const overseer = sid("mcore-auto-1");
      await initOverseer(overseer);
      hooks.sessionPhaseMap.set(overseer, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);
      createRegistry(overseer, [["M-core", "in-progress"]]);

      const artisan = sid("mcore-auto-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/impl-M-core-feature-${overseer}-gen0.md`, content: liveImplKD() } }
      );

      const content = readFileSync(join(knowledgeDir, `milestones-feature-${overseer}.md`), "utf8");
      expect(content).toContain("  M-core: evidence-landed");
    });

    it("does not settle when the impl KD uses the legacy unscoped naming", async () => {
      const overseer = sid("m4-auto-2");
      await initOverseer(overseer);
      hooks.sessionPhaseMap.set(overseer, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);
      createRegistry(overseer, [["M4", "in-progress"]]);

      const artisan = sid("m4-auto-art2");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/impl-feature-${overseer}.md`, content: liveImplKD() } }
      );

      const content = readFileSync(join(knowledgeDir, `milestones-feature-${overseer}.md`), "utf8");
      expect(content).toContain("  M4: in-progress");
    });

    it("settles from the impl KD filename even when the parent session is not in-memory SWARM", async () => {
      // The settle guard is the registry's in-progress row + the impl KD on
      // disk — NOT the parent session's in-memory phase. After a restart
      // the map may not reflect SWARM, yet the row must still settle.
      const overseer = sid("m4-auto-3");
      await initOverseer(overseer);
      hooks.sessionPhaseMap.set(overseer, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);
      createRegistry(overseer, [["M4", "in-progress"]]);

      const artisan = sid("m4-auto-art3");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/impl-M4-feature-${overseer}.md`, content: liveImplKD() } }
      );

      const content = readFileSync(join(knowledgeDir, `milestones-feature-${overseer}.md`), "utf8");
      expect(content).toContain("  M4: evidence-landed");
    });

    it("leaves the registry untouched when the dispatch carries no MILESTONE ID", async () => {
      const s = sid("m3-reg-2");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"], ["M2", "pending"]]);

      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "c1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMODE: swarm" } }
      );

      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M2: pending");
      expect(hooks.swarmDispatchCount.get(s)).toBe(1);
    });

    it("updateMilestoneRegistry skips without throwing when no registry file exists", async () => {
      const s = sid("m3-reg-3");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M3", ["assigned", "in-progress"]);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("no-registry");
    });
  });

  describe("persistent milestone tracking", () => {
    it("system.transform injects phase-appropriate guidance — SWARM milestone registry and INTENT generation-scoped naming", async () => {
      // SWARM: the live milestone list is surfaced to the Overseer
      const s = sid("m3-vis-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"], ["M2", "checked-off"]]);

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      const system = output.system.join("\n");
      expect(system).toContain("Milestone registry (live state SSOT)");
      expect(system).toContain("M1=in-progress");
      expect(system).toContain("M2=checked-off");
      expect(system).toContain('MILESTONE ID: <id>');

      // Non-SWARM phases do not receive the milestone list
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      const output2 = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output2);
      expect(output2.system.join("\n")).not.toContain("Milestone registry");

      // INTENT: phase guidance carries the generation-scoped KD naming
      const s2 = sid("sys-1");
      await initOverseer(s2);
      hooks.sessionPhaseMap.set(s2, hooks.STATES.INTENT);
      hooks.sessionPhaseMap.set(`${s2}:sid`, s2);
      hooks.sessionPhaseMap.set(`${s2}:gen`, 2);
      const output3 = { system: ["base"] };
      await hooks["experimental.chat.system.transform"]({ sessionID: s2 }, output3);
      expect(output3.system[1]).toContain(`knowledge/intent-{name}-${s2}-gen2.md`);
      expect(output3.system).toHaveLength(2); // appended, existing entries untouched
    });

    it("systemTransform prefers input.sessionID over lastSeenSession when a subagent tool call overwrites it", async () => {
      // Regression for the session-ID injection race: a subagent tool call
      // between the Overseer's chat.params and its systemTransform overwrites
      // lastSeenSession. systemTransform must read input.sessionID directly so
      // the Overseer still receives its own session ID in INTENT phase.
      const overseer = sid("m4-race-ov");
      const subagent = sid("m4-race-sub");
      await initOverseer(overseer);
      hooks.sessionPhaseMap.set(overseer, hooks.STATES.INTENT);
      hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);
      hooks.sessionPhaseMap.set(`${overseer}:gen`, 1);

      // A subagent tool call fires between the Overseer's chat.params and its
      // systemTransform, clobbering lastSeenSession with the subagent's ID.
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: subagent, callID: "c1" },
        { args: { filePath: `knowledge/impl-M1-feature-${subagent}.md`, content: liveImplKD() } }
      );
      expect(hooks.lastSeenSession).toBe(subagent);

      // The Overseer's systemTransform still injects its own session ID.
      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({ sessionID: overseer }, output);
      const system = output.system.join("\n");
      expect(system).toContain(`Your session ID is: ${overseer}`);
      expect(system).toContain(`knowledge/intent-{name}-${overseer}-gen1.md`);
      expect(system).not.toContain(subagent);
    });

    it("settles a milestone after restart — parent session and generation derived from the impl KD filename + on-disk state", async () => {
      // Simulate a restart: the fresh plugin instance has an EMPTY
      // overseerSessions set. Only the persisted .state file and the registry
      // on disk remain — autoCheckOffMilestone must derive the parent session
      // and generation from the impl KD filename + on-disk state.
      for (const gen of [0, 3]) {
        const s = sid(`m3-restart-${gen}`);
        // Registry and impl KD carry the generation suffix for gen > 0; the
        // state file (the SSOT) records the lifecycle generation.
        const suffix = gen === 0 ? "" : `-gen${gen}`;
        createKD(`milestones-feature-${s}${suffix}.md`, registryContent([["M1", "in-progress"]]));
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(statePath(s), JSON.stringify({ phase: 7, generation: gen, sid: s }));
        expect(hooks.overseerSessions.size).toBe(0);

        const artisan = sid(`m3-restart-art-${gen}`);
        await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: artisan, callID: "c1" },
          { args: { filePath: `knowledge/impl-M1-restart-${s}${suffix}.md`, content: liveImplKD() } }
        );

        const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}${suffix}.md`), "utf8");
        expect(content).toContain("  M1: evidence-landed");
      }
    });

    it("reconstructs every row state from disk after restart — no in-memory data required", async () => {
      const s = sid("m3-recon-1");
      // m1 in-progress WITHOUT its impl KD, m2 checked-off with its impl KD on
      // disk. The in-memory map is EMPTY. A stuck row without evidence stays
      // blocked — the gate fails on M1 alone.
      createRegistry(s, [["M1", "in-progress"], ["M2", "checked-off"]]);
      createKD(`impl-M2-recon-${s}.md`);

      const gate = hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap);
      expect(gate.total).toBe(2);
      expect(gate.checkedOff).toBe(1);
      expect(gate.ok).toBe(false);
      expect(gate.rows).toEqual([
        { id: "M1", state: "in-progress", checkedOff: false },
        { id: "M2", state: "checked-off", checkedOff: true }
      ]);

      // Once M1's impl KD lands, the gate reads the evidence from disk and
      // opens — evaluation never rewrites the registry, so the row keeps its
      // state until a write hook settles it. Purity of the scan is asserted
      // here: the registry bytes carry the restart-restored states.
      createKD(`impl-M1-recon-${s}.md`);
      const gate2 = hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap);
      expect(gate2.ok).toBe(true);
      expect(gate2.checkedOff).toBe(2);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: in-progress");
    });

    it("atomic registry write leaves no tmp residue and the YAML stays valid", async () => {
      const s = sid("m3-atomic-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"], ["M2", "pending"]]);

      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M1", ["assigned", "in-progress"]);
      expect(result.ok).toBe(true);
      expect(result.changed).toBe(true);

      // Atomic write: no tmp files left behind — a crash mid-write can never
      // expose a torn registry file at the target path.
      const files = readdirSync(knowledgeDir).filter(f => f.includes(".tmp-"));
      expect(files).toEqual([]);
      // Registry still parses into valid rows after the write.
      const registry = hooks.readMilestoneRegistry(s, hooks.sessionPhaseMap);
      expect(registry.rows).toEqual([
        { id: "M1", state: "in-progress" },
        { id: "M2", state: "pending" }
      ]);
      // Human-readable table preserved.
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("| M1 | desc | pending |");
    });

    it("a SWARM re-dispatch of a checked-off milestone leaves the row checked-off (no reopen)", async () => {
      const s = sid("m3-noreopen-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-reopen-${s}.md`);

      // All rows checked-off with impl KDs → the gate would allow SWARM→VERIFY.
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);

      // Overseer re-dispatches M1 (checkpoint recovery) — the row stays
      // checked-off and the all-checked-off gate advances SWARM→VERIFY on the
      // same task call, so the artisan dispatch is rejected as WRONG_AGENT
      // (expected inspector). The milestone IS done; a redo is a deliberate
      // user decision routed through the /phase SWARM backward override.
      await expect(
        hooks["tool.execute.before"](
          { tool: "task", sessionID: s, callID: "c1" },
          { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
        )
      ).rejects.toThrow("WRONG AGENT");
      let content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: checked-off");

      // The impl-KD write for an already-checked-off row is idempotent — the
      // row stays checked-off and the completion evidence stays immutable.
      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M1", ["checked-off"]);
      expect(result.ok).toBe(true);
      expect(result.changed).toBe(false);
      content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: checked-off");

      // The gate advanced — the milestone IS done; the re-dispatch is a
      // checkpoint-recovery no-op, not a redo.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
    });

    it("a SWARM re-dispatch of a checked-off milestone emits no REOPEN diagnostic — reopen fires only on the FAIL-review citation path", async () => {
      const s = sid("m3-noreopen-diag");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-reopen-${s}.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await expect(
          hooks["tool.execute.before"](
            { tool: "task", sessionID: s, callID: "c1" },
            { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
          )
        ).rejects.toThrow("WRONG AGENT");
        const log = readFileSync(logPath, "utf8");
        expect(log).not.toContain("REOPEN:");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: checked-off");
    });
  });

  // Carrier admission: the Code Mode `execute` tool is a transport the gate
  // passes through in every phase — the phase decision lands on the inner tool
  // the carrier reaches. A phase-legal inner call resolves with no "Wrong
  // phase" refusal; a phase-forbidden inner call is refused naming that tool.
  describe("carrier admission (Code Mode execute)", () => {
    it("admits the execute carrier in INTENT — before-hook passes, permission.ask does not deny", async () => {
      const s = sid("carrier-intent");
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      await expect(
        hooks["tool.execute.before"](
          { tool: "execute", sessionID: s, callID: "c1" },
          { args: { code: "return 1" } }
        )
      ).resolves.toBeUndefined();

      const perm = {};
      await hooks["permission.ask"]({ sessionID: s, type: "execute" }, perm);
      expect(perm.status).not.toBe("deny");
    });

    it("admits an inner memory_search call in INTENT with no Wrong-phase refusal", async () => {
      const s = sid("carrier-memsearch");
      await initOverseer(s);

      await expect(
        hooks["tool.execute.before"](
          { tool: "memory_search", sessionID: s, callID: "c1" },
          { args: { tags: ["roadmap"] } }
        )
      ).resolves.toBeUndefined();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      const perm = {};
      await hooks["permission.ask"]({ sessionID: s, type: "memory_search" }, perm);
      expect(perm.status).not.toBe("deny");
    });

    it("refuses a phase-forbidden inner read call in EXPLORE, naming read and the phase allowlist", async () => {
      const s = sid("carrier-explore-read");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.EXPLORE);

      let caught;
      try {
        await hooks["tool.execute.before"](
          { tool: "read", sessionID: s, callID: "c1" },
          { args: { filePath: "AGENTS.md" } }
        );
      } catch (e) {
        caught = e;
      }
      expect(caught, "a phase-forbidden inner tool must be refused").toBeTruthy();
      expect(caught.message).toContain("read");
      expect(caught.message).toContain("Available tools in EXPLORE");

      const perm = {};
      await hooks["permission.ask"]({ sessionID: s, type: "read" }, perm);
      expect(perm.status).toBe("deny");
    });

    it("carries no blocked-tool prefix on the execute tool definition", async () => {
      const s = sid("carrier-def");
      await initOverseer(s);
      const out = { description: "Code Mode carrier", parameters: {} };
      await hooks["tool.definition"]({ toolID: "execute" }, out);
      expect(out.description).not.toContain("⛔");
      expect(out.description).toContain("Code Mode carrier");
    });

    it("fails closed on an unknown tool id — refusal names the id and the phase allowlist", async () => {
      const s = sid("carrier-failclosed");
      await initOverseer(s);

      let caught;
      try {
        await hooks["tool.execute.before"](
          { tool: "frobnicate", sessionID: s, callID: "c1" },
          { args: {} }
        );
      } catch (e) {
        caught = e;
      }
      expect(caught, "an unknown tool id must fail closed").toBeTruthy();
      expect(caught.message).toContain("frobnicate");
      expect(caught.message).toContain("Available tools in INTENT");
    });
  });

  // INTENT edit boundary (swarm/57): the session leaves INTENT deterministically
  // on the first successful write of its intent KD (presence-based, not
  // turn-timed). A later write/edit of an intent-*.md file outside INTENT has
  // crossed the boundary and must be refused loudly — naming the current phase
  // and the /phase INTENT recovery — never reported through the generic
  // unlisted-tool refusal alone.
  describe("INTENT edit boundary (swarm/57)", () => {
    it("refuses a PREFLIGHT edit of the intent KD with a boundary-specific message naming the phase and /phase INTENT", async () => {
      const s = sid("intent-boundary");
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      // The first successful write of the session's intent KD is the
      // deterministic boundary: it advances INTENT → PREFLIGHT.
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "c1" },
        { args: { filePath: `knowledge/intent-a-${s}.md`, content: "intent" } }
      );
      createKD(`intent-a-${s}.md`);
      await hooks["tool.execute.after"]({ tool: "write", sessionID: s, callID: "c1" }, {});
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);

      // An in-session amendment attempt of the intent KD now crosses the
      // closed boundary.
      let caught;
      try {
        await hooks["tool.execute.before"](
          { tool: "edit", sessionID: s, callID: "c2" },
          { args: { filePath: `knowledge/intent-a-${s}.md`, content: "amended" } }
        );
      } catch (e) {
        caught = e;
      }
      expect(caught, "an intent-KD edit outside INTENT must be refused").toBeTruthy();
      expect(caught.message).toContain("INTENT BOUNDARY CLOSED");
      expect(caught.message).toContain("PREFLIGHT");
      expect(caught.message).toContain("/phase INTENT");
      // A split amendment strands content: the refusal names where it belongs
      // instead of leaving the caller to guess.
      expect(caught.message).toContain("INTENT amendment");
      expect(caught.message).toContain("Correction");
      // Distinct from the generic unlisted-tool refusal text.
      expect(caught.message).not.toContain("Available tools in PREFLIGHT");
      // The presence-based advance itself is unchanged.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
    });

    it("keeps the INTENT window open — an intent-KD write inside INTENT resolves and does not advance in the before-hook", async () => {
      const s = sid("intent-boundary-open");
      await initOverseer(s);
      await expect(
        hooks["tool.execute.before"](
          { tool: "write", sessionID: s, callID: "c1" },
          { args: { filePath: `knowledge/intent-a-${s}.md`, content: "intent" } }
        )
      ).resolves.toBeUndefined();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    });

    it("leaves a non-intent target outside INTENT on the generic admission path", async () => {
      const s = sid("intent-boundary-other");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      let caught;
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: s, callID: "c1" },
          { args: { filePath: "knowledge/report-foo.md", content: "x" } }
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeTruthy();
      expect(caught.message).toContain("Available tools in PREFLIGHT");
      expect(caught.message).not.toContain("INTENT BOUNDARY CLOSED");
    });
  });

  it("tool.definition respects the phase allowlist — read restricted during SWARM, non-allowlisted tools blocked elsewhere, task always passes", async () => {
    // SWARM: read is allowlisted and carries the milestone-registry restriction
    const s = sid("swarm-def-1");
    await initOverseer(s);
    hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);

    const readOut = { description: "Test read", parameters: {} };
    await hooks["tool.definition"]({ toolID: "read" }, readOut);
    expect(readOut.description).not.toContain("⛔");
    expect(readOut.description).toContain("SWARM phase restriction: ONLY milestone registry KDs");

    // VERIFY: read is allowlisted and carries the milestone-registry restriction
    const s3 = sid("verify-def-1");
    await initOverseer(s3);
    hooks.sessionPhaseMap.set(s3, hooks.STATES.VERIFY);
    hooks.sessionPhaseMap.set(`${s3}:sid`, s3);

    const verifyReadOut = { description: "Test read", parameters: {} };
    await hooks["tool.definition"]({ toolID: "read" }, verifyReadOut);
    expect(verifyReadOut.description).not.toContain("⛔");
    expect(verifyReadOut.description).toContain("VERIFY phase restriction: ONLY milestone registry KDs");

    // A tool still outside the SWARM allowlist keeps the blocking notice
    const editOut = { description: "Test edit", parameters: {} };
    await hooks["tool.definition"]({ toolID: "edit" }, editOut);
    expect(editOut.description).toContain("⛔");

    // INTENT: glob/grep get the ⛔ prefix; edit is allowlisted and
    // carries a scoped restriction instead; task always passes.
    const s2 = sid("def-1");
    await initOverseer(s2);
    hooks.sessionPhaseMap.set(s2, hooks.STATES.INTENT);
    for (const tool of ["glob", "grep"]) {
      const output = { description: `Test ${tool}`, parameters: {} };
      await hooks["tool.definition"]({ toolID: tool }, output);
      expect(output.description).toContain("⛔");
    }
    const intentEditOut = { description: "Test edit", parameters: {} };
    await hooks["tool.definition"]({ toolID: "edit" }, intentEditOut);
    expect(intentEditOut.description).not.toContain("⛔");
    expect(intentEditOut.description).toContain("INTENT phase restriction: ONLY knowledge/intent-*.md");
    const taskOut = { description: "Test task", parameters: {} };
    await hooks["tool.definition"]({ toolID: "task" }, taskOut);
    expect(taskOut.description).not.toContain("⛔");
  });

  it("enforces checkpoint-KD ownership: artisan blocked, committer allowed", async () => {
    const overseer = sid("ck-ses");
    await initOverseer(overseer);
    hooks.sessionPhaseMap.set(overseer, hooks.STATES.SWARM);
    hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);

    const artisan = sid("ck-art");
    await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
    await expect(
      hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/checkpoint-test-${overseer}.md`, content: "# Checkpoint" } }
      )
    ).rejects.toThrow("CHECKPOINT VIOLATION");

    const committer = sid("ck-com");
    await hooks["chat.params"]({ sessionID: committer, agent: "committer" }, {});
    await expect(
      hooks["tool.execute.before"](
        { tool: "write", sessionID: committer, callID: "c2" },
        { args: { filePath: `knowledge/checkpoint-test-${overseer}.md`, content: "# Checkpoint" } }
      )
    ).resolves.toBeUndefined();
  });

  it("debug logs capture generation increment, stale-KD cleanup, and generation-scoped disk checks", async () => {
    try { rmSync(logPath); } catch (_) {}
    process.env.PROTOCOL_GATE_DEBUG = "1";
    try {
      const s = sid("dbg-r007");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      createKD(`intent-stale-${s}.md`);
      await hooks["tool.execute.before"](
        { tool: "edit", sessionID: s, callID: "c1" },
        { args: { filePath: `knowledge/report-debug-${s}.md` } }
      );
      expect(hooks.getCurrentGeneration(s)).toBe(1);

      const output = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, output);

      hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, 2);
      createKD(`intent-stale2-${s}-gen1.md`);
      createKD(`intent-match-${s}-gen2.md`);
      hooks.checkDiskAdvancement(s, hooks.STATES.INTENT, hooks.sessionPhaseMap, hooks.swarmDispatchCount);

      const log = readFileSync(logPath, "utf8");
      expect(log).toContain("Generation 0 → 1");
      expect(log).toContain("Cleanup of 1 stale KDs");
      expect(log).toContain("Phase override: INTENT (1)");
      expect(log).toContain("generation mismatch (file=1, current=2)");
      expect(log).toContain("Disk check INTENT:");
    } finally {
      delete process.env.PROTOCOL_GATE_DEBUG;
      try { rmSync(logPath); } catch (_) {}
    }
  });

  describe("registry-based SWARM→VERIFY gate", () => {
    it("advances SWARM→VERIFY only when ALL registry milestones are checked-off with impl KDs on disk", async () => {
      const s = sid("m5-all-off");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"]]);

      // No impl KDs on disk → blocked (registry alone is not evidence)
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      // Only one of two milestones has its impl KD → still blocked
      createKD(`impl-M1-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      // Both impl KDs on disk → all milestones genuinely checked-off → advance
      createKD(`impl-M2-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
    });

    it("blocks rows without impl-KD evidence; evidence-backed stuck rows reconcile at gate evaluation", async () => {
      const s = sid("m5-pending");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);

      // M2 is stuck in-progress WITHOUT its impl KD → no evidence, no
      // promotion — the gate stays blocked.
      createKD(`impl-M1-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M2: in-progress");

      // M3 pending without evidence → still blocked.
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"], ["M3", "pending"]]);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      // Evidence lands for both stuck rows → the next evaluation reports the
      // evidence and the gate opens without manual repair. Evaluation is pure:
      // the rows keep their states (the write hook and verdict own writes).
      createKD(`impl-M2-feature-${s}.md`);
      createKD(`impl-M3-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M2: in-progress");
      expect(content).toContain("  M3: pending");
    });

    it("missing, empty, and unparsable registries fail closed with a log, never advance", async () => {
      const s = sid("m5-missing");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        // Missing registry → REGISTRY_MISSING
        expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

        // Empty registry (no milestone rows) → REGISTRY_EMPTY
        const empty = sid("m5-empty");
        await initOverseer(empty);
        hooks.sessionPhaseMap.set(empty, hooks.STATES.SWARM);
        hooks.sessionPhaseMap.set(`${empty}:sid`, empty);
        createKD(`milestones-empty-${empty}.md`, registryContent([]));
        expect(hooks.checkDiskAdvancement(empty, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

        // Unparsable registry (no Milestone States YAML block) → REGISTRY_MISSING
        const unparsable = sid("m5-unparsable");
        await initOverseer(unparsable);
        hooks.sessionPhaseMap.set(unparsable, hooks.STATES.SWARM);
        hooks.sessionPhaseMap.set(`${unparsable}:sid`, unparsable);
        createKD(`milestones-garbage-${unparsable}.md`, "# no milestone states block");
        expect(hooks.checkDiskAdvancement(unparsable, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("REGISTRY_MISSING");
        expect(log).toContain("REGISTRY_EMPTY");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("force-advance paths during SWARM mark the stuck milestone failed, stay in SWARM, and log SAFETY_STUCK", async () => {
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        // Path 1: 15 failed disk checks fire the force-advance safety.
        const s = sid("m5-safety-15");
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        // M1 genuinely checked-off (registry row + impl KD); M2 in-progress blocks the gate
        createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);
        createKD(`impl-M1-feature-${s}.md`);

        for (let i = 0; i < 14; i++) {
          await hooks["tool.execute.before"]({ tool: "glob", sessionID: s, callID: `g${i}` }, { args: { pattern: "knowledge/*.md" } });
          expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        }
        await hooks["tool.execute.before"]({ tool: "glob", sessionID: s, callID: "g15" }, { args: { pattern: "knowledge/*.md" } });

        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        let content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(content).toContain("  M1: checked-off");
        expect(content).toContain("  M2: failed");
        expect(readFileSync(logPath, "utf8")).toContain("SAFETY_STUCK");

        // Path 2: a pendingVerification session seeded one call short of the
        // threshold fires the same safety on its next tool call.
        const s2 = sid("m5-safety-pv");
        await initOverseer(s2);
        hooks.sessionPhaseMap.set(s2, hooks.STATES.SWARM);
        hooks.sessionPhaseMap.set(`${s2}:sid`, s2);
        createRegistry(s2, [["M1", "in-progress"]]);
        hooks.pendingVerification.set(s2, { expectedPrefixes: ["impl"], toolType: "write", timestamp: Date.now(), toolCalls: 0 });
        hooks.pendingVerificationToolCount.set(s2, 14);

        await hooks["tool.execute.before"]({ tool: "glob", sessionID: s2, callID: "pv1" }, { args: { pattern: "knowledge/*.md" } });

        expect(hooks.sessionPhaseMap.get(s2)).toBe(hooks.STATES.SWARM);
        content = readFileSync(join(knowledgeDir, `milestones-feature-${s2}.md`), "utf8");
        expect(content).toContain("  M1: failed");
        expect(readFileSync(logPath, "utf8")).toContain("SAFETY_STUCK");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("a fresh milestone never trips the cap even when another milestone in the same session has consumed 5+ redispatches (false-positive regression guard)", async () => {
      const s = sid("f1-ac001");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"], ["M2", "in-progress"]]);
      // M1 has genuinely burned its 5-redispatch budget; M2 has zero prior attempts.
      hooks.phaseRedispatchCount.set(`${s}:M1`, 5);

      // M2's first dispatch must be allowed — a missing key reads 0 and can
      // never satisfy `>= 5`. Before the fix this tripped SAFETY_STUCK because
      // the cap read the lifecycle-global phase key.
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "f1-ac001-1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M2\nMODE: swarm" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      // M2's own counter starts fresh and increments; M1's budget is untouched.
      expect(hooks.phaseRedispatchCount.get(`${s}:M2`)).toBe(1);
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(5);
    });

    it("after exactly 5 attempts on the SAME milestone, the 6th dispatch throws SAFETY_STUCK", async () => {
      const s = sid("f1-ac003");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      for (let i = 1; i <= 5; i++) {
        await hooks["tool.execute.before"](
          { tool: "task", sessionID: s, callID: `f1-ac003-${i}` },
          { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
        );
      }
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(5);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await expect(
          hooks["tool.execute.before"](
            { tool: "task", sessionID: s, callID: "f1-ac003-6" },
            { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
          )
        ).rejects.toThrow("SAFETY_STUCK");
        // Stays in SWARM — the cap marks the milestone failed, no auto-advance.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(content).toContain("  M1: failed");
        expect(readFileSync(logPath, "utf8")).toContain("SAFETY_STUCK");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("when the cap fires for A, only A's row fails and a fresh milestone B dispatches normally", async () => {
      const s = sid("f1-ac006");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"], ["M2", "in-progress"]]);
      hooks.phaseRedispatchCount.set(`${s}:M1`, 5);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await expect(
          hooks["tool.execute.before"](
            { tool: "task", sessionID: s, callID: "f1-ac006-1" },
            { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
          )
        ).rejects.toThrow("SAFETY_STUCK");

        // Only the offending milestone's row is marked failed; other
        // in-progress rows stay in-progress.
        const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(content).toContain("  M1: failed");
        expect(content).toContain("  M2: in-progress");
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }

      // Milestone B is unaffected by A's exhausted budget — no throw.
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "f1-ac006-2" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M2\nMODE: swarm" } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M2`)).toBe(1);
    });

    it("M3 and m3 increment the same normalized key; 5 mixed-case attempts trip the cap", async () => {
      const s = sid("f1-ac002");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M3", "in-progress"]]);

      // 2 upper-case + 3 lower-case dispatches — one shared, case-normalized key
      const attempts = [
        ["M3", "f1-ac002-1"],
        ["M3", "f1-ac002-2"],
        ["m3", "f1-ac002-3"],
        ["m3", "f1-ac002-4"],
        ["m3", "f1-ac002-5"]
      ];
      for (const [id, callID] of attempts) {
        await hooks["tool.execute.before"](
          { tool: "task", sessionID: s, callID },
          { args: { subagent_type: "artisan", prompt: `AGENT: artisan\nMILESTONE ID: ${id}\nMODE: swarm` } }
        );
      }
      // The key is case-normalized to uppercase — m3 maps onto M3.
      expect(hooks.phaseRedispatchCount.get(`${s}:M3`)).toBe(5);
      expect(hooks.phaseRedispatchCount.get(`${s}:m3`)).toBeUndefined();

      // The 6th dispatch, in mixed case, still trips the shared cap.
      await expect(
        hooks["tool.execute.before"](
          { tool: "task", sessionID: s, callID: "f1-ac002-6" },
          { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: m3\nMODE: swarm" } }
        )
      ).rejects.toThrow("SAFETY_STUCK");
    });

    it("a successful settle resets the per-milestone budget; re-dispatch starts fresh", async () => {
      const s = sid("f1-ac005");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      hooks.phaseRedispatchCount.set(`${s}:M1`, 5);

      // Artisan writes its milestone-scoped impl KD → the evidence settle resets the budget.
      const artisan = sid("f1-ac005-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "f1-ac005-w" },
        { args: { filePath: `knowledge/impl-M1-feature-${s}.md`, content: liveImplKD() } }
      );
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: evidence-landed");
      // The per-milestone counter is deleted on a successful settle.
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();

      // Re-dispatch re-open starts a fresh budget — zero prior attempts.
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "f1-ac005-r" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(1);
    });

    it("SWARM FORCE ADVANCE stays global and clears all per-milestone keys", async () => {
      const s = sid("f1-ac008");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);
      createKD(`impl-M1-feature-${s}.md`);
      hooks.phaseRedispatchCount.set(`${s}:M1`, 3);
      hooks.phaseRedispatchCount.set(`${s}:M2`, 2);
      hooks.phaseRedispatchCount.set(`${s}:${hooks.STATES.SWARM}`, 4);

      for (let i = 0; i < 15; i++) {
        await hooks["tool.execute.before"]({ tool: "glob", sessionID: s, callID: `g${i}` }, { args: { pattern: "knowledge/*.md" } });
      }

      // FORCE ADVANCE fails ALL non-checked-off, non-failed rows; M1's
      // checked-off evidence stays immutable (global lifecycle deadlock escape).
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: checked-off");
      expect(content).toContain("  M2: failed");
      // Per-milestone keys are cleared alongside the phase key.
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:M2`)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:${hooks.STATES.SWARM}`)).toBeUndefined();
    });

    it("regression to SWARM clears all per-milestone keys", async () => {
      const s = sid("f1-ac008-regress");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.phaseRedispatchCount.set(`${s}:M1`, 3);
      hooks.phaseRedispatchCount.set(`${s}:M2`, 2);
      hooks.phaseRedispatchCount.set(`${s}:${hooks.STATES.SWARM}`, 1);

      // Artisan re-dispatch with BACKWARD: true from VERIFY → SWARM.
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "f1-ac008-r" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nBACKWARD: true\nMILESTONE ID: M1\nMODE: swarm" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:M2`)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:${hooks.STATES.SWARM}`)).toBeUndefined();
    });

    it("non-SWARM phases keep the phase-keyed counter behavior", async () => {
      const s = sid("f1-ac009");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.CLEANUP);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "f1-ac009-1" },
        { args: { subagent_type: "committer", prompt: "AGENT: committer\nMODE: cleanup" } }
      );
      // The phase key is incremented; no per-milestone key is created.
      expect(hooks.phaseRedispatchCount.get(`${s}:${hooks.STATES.CLEANUP}`)).toBe(1);
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:${hooks.STATES.SWARM}`)).toBeUndefined();
    });

    it("/phase override from SWARM logs SAFETY_ESCAPE — the only automatic escape hatch removed", async () => {
      const s = sid("m5-escape");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"]]);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        const output = { parts: [] };
        await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "VERIFY" }, output);
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("SAFETY_ESCAPE");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("/phase SAFETY_ESCAPE from SWARM clears per-milestone keys but preserves phase counters", async () => {
      const s = sid("m2-escape-clear");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.phaseRedispatchCount.set(`${s}:M1`, 3);
      hooks.phaseRedispatchCount.set(`${s}:M2`, 2);
      hooks.phaseRedispatchCount.set(`${s}:${hooks.STATES.SWARM}`, 4);

      // User override escapes the stuck SWARM — the only automatic escape hatch.
      const output = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "VERIFY" }, output);

      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      // An escaped-and-continued lifecycle restarts each
      // milestone with a fresh budget, while the numeric phase counter stays.
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:M2`)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:${hooks.STATES.SWARM}`)).toBe(4);
    });

    it("same-phase /phase override (SWARM → SWARM) clears nothing", async () => {
      const s = sid("m2-same-phase");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.phaseRedispatchCount.set(`${s}:M1`, 2);
      hooks.phaseRedispatchCount.set(`${s}:${hooks.STATES.SWARM}`, 3);

      // A same-phase override is not an escape — budgets and counters are preserved.
      const output = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "SWARM" }, output);

      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(2);
      expect(hooks.phaseRedispatchCount.get(`${s}:${hooks.STATES.SWARM}`)).toBe(3);
    });

    it("MILESTONE_COUNT is no longer extracted or stored; counts have no gating effect", async () => {
      const s = sid("m5-nomc");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"]]);

      // Dispatch with a legacy MILESTONE_COUNT field — must not be stored or gate
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "c1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMILESTONE_COUNT: 3\nMODE: swarm" } }
      );
      expect(hooks.sessionPhaseMap.get(`${s}:milestones`)).toBeUndefined();
      expect(hooks.swarmDispatchCount.get(s)).toBe(1);

      // Even with dispatchCount 1, a pending row without its impl KD blocks —
      // count signals have no gating effect either way.
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      // Evidence lands — reconciliation promotes the pending row and the gate
      // opens on disk truth alone; dispatchCount 1 has no gating effect.
      createKD(`impl-M1-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);

      // Registry fully checked-off advances regardless of count signals
      createRegistry(s, [["M1", "checked-off"]]);
      hooks.swarmDispatchCount.set(s, 5);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
    });

    it("advances SWARM→VERIFY regardless of registry frontmatter status — the YAML block is the SSOT (draft)", async () => {
      const s = sid("m5-ssot-draft");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // Frontmatter status draft — the gate must not read it; only the
      // `## Milestone States` YAML block and the impl-KD disk evidence count.
      createKD(`milestones-feature-${s}.md`, `---
title: "MILESTONE REGISTRY: test"
version: 1.0.0
status: draft
type: milestones
session_id: "${s}"
author: Pathfinder
superseded_by: null
---

# MILESTONE REGISTRY: test

${registryContent([["M1", "checked-off"], ["M2", "checked-off"]])}
`);
      createKD(`impl-M1-feature-${s}.md`);
      createKD(`impl-M2-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
    });

    it("advances SWARM→VERIFY regardless of registry frontmatter status — the YAML block is the SSOT (approved)", async () => {
      const s = sid("m5-ssot-approved");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`milestones-feature-${s}.md`, `---
title: "MILESTONE REGISTRY: test"
version: 1.0.0
status: approved
type: milestones
session_id: "${s}"
author: Pathfinder
superseded_by: null
---

# MILESTONE REGISTRY: test

${registryContent([["M1", "checked-off"], ["M2", "checked-off"]])}
`);
      createKD(`impl-M1-feature-${s}.md`);
      createKD(`impl-M2-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
    });

    it("blocks SWARM→VERIFY when any registry row is not checked-off — frontmatter status cannot override the YAML block", async () => {
      const s = sid("m5-ssot-blocked");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // Even with frontmatter status approved, an in-progress row blocks the gate.
      createKD(`milestones-feature-${s}.md`, `---
title: "MILESTONE REGISTRY: test"
version: 1.0.0
status: approved
type: milestones
session_id: "${s}"
author: Pathfinder
superseded_by: null
---

# MILESTONE REGISTRY: test

${registryContent([["M1", "checked-off"], ["M2", "in-progress"]])}
`);
      createKD(`impl-M1-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
    });

    it("blocks SWARM→VERIFY when a checked-off row lacks its impl KD on disk — frontmatter status cannot override disk evidence", async () => {
      const s = sid("m5-ssot-noimpl");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`milestones-feature-${s}.md`, `---
title: "MILESTONE REGISTRY: test"
version: 1.0.0
status: approved
type: milestones
session_id: "${s}"
author: Pathfinder
superseded_by: null
---

# MILESTONE REGISTRY: test

${registryContent([["M1", "checked-off"], ["M2", "checked-off"]])}
`);
      createKD(`impl-M1-feature-${s}.md`);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
    });

    it("advances the parent session SWARM→VERIFY after the final impl KD write completes — no subsequent Overseer tool call (post-write auto-advance)", async () => {
      const s = sid("m5-postwrite-advance");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);
      createKD(`impl-M1-feature-${s}.md`);

      // The artisan writes the final impl KD. The before-hook settles the
      // row, but the file has NOT landed yet — the gate must stay closed.
      const artisan = sid("m5-postwrite-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/impl-M2-feature-${s}.md`, content: liveImplKD() } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M2: evidence-landed");

      // The write completes — the impl KD lands on disk. The after-hook
      // evaluates the gate and advances the parent session without any
      // Overseer tool call.
      createKD(`impl-M2-feature-${s}.md`);
      await hooks["tool.execute.after"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { output: "done", title: "impl" }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      // The subagent's own session is unaffected — only the parent advances.
      expect(hooks.sessionPhaseMap.get(artisan)).toBeUndefined();
    });

    it("does not advance the parent session when the final impl KD write completes but its milestone row is not checked off", async () => {
      const s = sid("m5-postwrite-blocked");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // M2 is in-progress with no evidence on disk — the only remaining
      // milestone. The artisan writes an impl KD whose filename does NOT match
      // M2 (wrong milestone ID), so the reconciliation finds no evidence for
      // M2 and the gate stays blocked.
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);
      createKD(`impl-M1-feature-${s}.md`);

      const artisan = sid("m5-postwrite-blocked-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/impl-M3-mismatch-${s}.md`, content: liveImplKD() } }
      );
      createKD(`impl-M3-mismatch-${s}.md`);
      await hooks["tool.execute.after"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { output: "done", title: "impl" }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M2: in-progress");
    });
  });

  describe("SWARM→VERIFY reconciliation + loud auto-checkoff diagnostics", () => {
    // Captures the loud channel (now file-based) — reads from the log file gated
    // behind PROTOCOL_GATE_DEBUG. Always clean up in finally.
    function readLoudLog() {
      try { return readFileSync(logPath, "utf8"); } catch (_) { return ""; }
    }

    it("refuses a generation-skewed stuck row at gate evaluation and keeps the gate blocked — pinned evidence is reported", async () => {
      const s = sid("m1-rec-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, 1);
      // Registry + M2 evidence carry the persisted generation suffix.
      createKD(`milestones-feature-${s}-gen1.md`, registryContent([["M1", "in-progress"], ["M2", "checked-off"]]));
      createKD(`impl-M2-feat-${s}-gen1.md`);
      // M1's impl KD embeds gen 0 while the lifecycle persists generation 1 —
      // the pinned predicate refuses the skew: the row stays in-progress, the
      // gate stays blocked, and the skip is named loudly.
      createKD(`impl-M1-feat-${s}-gen0.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);
        expect(readLoudLog()).toContain(`GEN_MISMATCH_SKIP`);
        expect(readLoudLog()).toContain(`impl-M1-feat-${s}-gen0.md`);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      // The refusal is persisted — the registry row itself still reads in-progress.
      const refused = readFileSync(join(knowledgeDir, `milestones-feature-${s}-gen1.md`), "utf8");
      expect(refused).toContain("  M1: in-progress");

      // Paired positive: evidence at the persisted generation is reported.
      createKD(`impl-M1-feat-${s}-gen1.md`);
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);
        expect(readLoudLog()).toContain(`RECONCILE_CHECKOFF: milestone=M1 file=impl-M1-feat-${s}-gen1.md state=in-progress promoted=false`);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      // The scan is a reporter — the registry row keeps its state; the write
      // hook settles and the VERIFY verdict completes.
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}-gen1.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
    });

    it("reconciliation reporting is idempotent — re-evaluation emits nothing further and leaves the registry stable", async () => {
      const s = sid("m1-rec-2");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"], ["M2", "checked-off"]]);
      createKD(`impl-M1-idem-${s}.md`);
      createKD(`impl-M2-idem-${s}.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);
        expect(readLoudLog()).toContain("RECONCILE_CHECKOFF: milestone=M1 file=impl-M1-idem-");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }

      const before = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      // Second call — the deduped report emits nothing further and the scan
      // never touches the registry bytes.
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);
        expect(readLoudLog()).not.toContain("RECONCILE_CHECKOFF");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toBe(before);
    });

    it("never promotes a stuck row without disk evidence — the gate stays blocked and the blocked-row diagnostic still names it", async () => {
      const s = sid("m1-rec-3");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"], ["M2", "checked-off"]]);
      createKD(`impl-M2-feat-${s}.md`);

      const gate = hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap);
      expect(gate.ok).toBe(false);
      expect(gate.checkedOff).toBe(1);
      // The registry row was never promoted.
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");

      // The blocked-row diagnostic still names the stuck row (warn channel).
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap);
        expect(readFileSync(logPath, "utf8")).toContain("blocked by: M1");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("never promotes across session ids — another session's impl KD is not evidence for this lifecycle's stuck row", async () => {
      const s = sid("m1-rec-4");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "failed"]]);

      const other = sid("m1-rec-other");
      createKD(`impl-M1-cross-${other}.md`);

      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: failed");
    });

    it("AUTO_CHECKOFF_FAILED fires on the loud channel (invalid-transition fixture)", async () => {
      const s = sid("m1-diag-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // A failed row still rejects the evidence-landed transition — the settle
      // from failed is invalid, which is exactly the silent-failure shape the
      // diagnostic exists to surface.
      createRegistry(s, [["M1", "failed"]]);

      const artisan = sid("m1-diag-1-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: artisan, callID: "c1" },
          { args: { filePath: `knowledge/impl-M1-early-${s}.md`, content: liveImplKD() } }
        );
        const log = readLoudLog();
        expect(log).toContain("AUTO_CHECKOFF_FAILED");
        expect(log).toContain("invalid-transition");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      // The registry row is untouched by the failed attempt.
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: failed");
    });

    it("AUTO_CHECKOFF_UNMATCHED fires on the loud channel when no parent candidate matches the filename", async () => {
      const s = sid("m1-diag-2");
      await initOverseer(s);

      const artisan = sid("m1-diag-2-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      const orphan = `knowledge/impl-M9-orphan-ses_foreign0000000000-gen7.md`;
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: artisan, callID: "c1" },
          { args: { filePath: orphan, content: liveImplKD() } }
        );
        expect(readLoudLog()).toContain(`AUTO_CHECKOFF_UNMATCHED: ${orphan}`);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("a FAIL-review-cited milestone's stale impl KDs are superseded — the reopened row is not instantly re-completed, and fresh evidence re-opens the gate", async () => {
      const s = sid("m1-supersede-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-first-${s}.md`);
      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);

      // Inspector FAIL verdict citing M1 → the row re-opens and its prior
      // completion evidence is superseded IN PLACE (citation-driven reopen):
      // the canonical filename is kept and the frontmatter is stamped, so
      // the evidence linkage never orphans.
      createKD(`review-fail-${s}.md`, reviewKD("FAIL", "impl-M1-first has a defect", "", ["M1"]));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      let content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
      expect(existsSync(join(knowledgeDir, `impl-M1-first-${s}.md`))).toBe(true);
      expect(existsSync(join(knowledgeDir, `impl-M1-first-${s}.md.superseded.md`))).toBe(false);
      const stale = readFileSync(join(knowledgeDir, `impl-M1-first-${s}.md`), "utf8");
      expect(stale).toContain("status: superseded");
      expect(hooks.findMilestoneImplKD(s, hooks.sessionPhaseMap, "M1")).toBeNull();

      // The stale evidence no longer re-checks-off the row — the gate stays closed.
      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);

      // Fresh fix evidence → the settle lands the row at its evidence state →
      // the gate opens. The before-hook fires the settle; the write tool
      // itself lands the impl KD right after — both halves of the write.
      const artisan = sid("m1-supersede-1-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c2" },
        { args: { filePath: `knowledge/impl-M1-fix-${s}-gen0.md`, content: liveImplKD() } }
      );
      createKD(`impl-M1-fix-${s}-gen0.md`);
      content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: evidence-landed");
      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);
    });

    it("a stuck row whose only same-session impl evidence is superseded file(s) emits SUPERSEDED_EVIDENCE and stays unpromoted", async () => {
      const s = sid("m1-superseded-ev");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // M1 is genuinely done; M2 is stuck and its stale completion evidence was
      // renamed by supersede-on-reopen — the only impl-M2-* files on disk carry
      // the .superseded.md suffix (generation-scoped and legacy variants).
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);
      createKD(`impl-M1-feature-${s}.md`);
      createKD(`impl-M2-old-${s}-gen1.md.superseded.md`);
      createKD(`impl-M2-legacy-${s}.md.superseded.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);
        const log = readLoudLog();
        expect(log).toContain("SUPERSEDED_EVIDENCE");
        expect(log).toContain(`impl-M2-old-${s}-gen1.md.superseded.md`);
        expect(log).toContain(`impl-M2-legacy-${s}.md.superseded.md`);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      // The row stays unpromoted — superseded evidence is provenance, proof of completion.
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M2: in-progress");
    });

    it("SUPERSEDED_EVIDENCE diagnostic includes milestone ID, superseded files, current state, and remediation options", async () => {
      const s = sid("m1-superseded-remedy");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M2", "in-progress"]]);
      createKD(`impl-M2-stale-${s}-gen1.md.superseded.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);
        const log = readLoudLog();
        // The diagnostic names the stuck milestone.
        expect(log).toContain("milestone M2");
        // The diagnostic lists the superseded file(s).
        expect(log).toContain(`impl-M2-stale-${s}-gen1.md.superseded.md`);
        // The diagnostic states the row's current state.
        expect(log).toContain("stays in-progress");
        // The diagnostic states the exact remediation options.
        expect(log).toContain("Remediation options:");
        expect(log).toContain("restore a canonical-path impl KD");
        expect(log).toContain("invoke the remediation path");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("live impl evidence alongside superseded files reports the row via the live file with zero SUPERSEDED_EVIDENCE", async () => {
      const s = sid("m1-live-plus-superseded");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      createKD(`impl-M1-old-${s}.md.superseded.md`);
      createKD(`impl-M1-fix-${s}.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);
        const log = readLoudLog();
        expect(log).toContain("RECONCILE_CHECKOFF");
        expect(log).not.toContain("SUPERSEDED_EVIDENCE");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      // The reporter names the evidence; the row keeps its state.
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: in-progress");
    });

    it("the explicit remediation path restores the canonical filename and advances a superseded-only row, emitting SUPERSEDED_RECONCILED", async () => {
      const s = sid("m1-reconcile-ok");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M2", "in-progress"]]);
      createKD(`impl-M2-stale-${s}-gen1.md.superseded.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        // The remediation path restores the canonical filename once and
        // advances the row to checked-off.
        const result = hooks.reconcileSupersededMilestone(s, hooks.sessionPhaseMap, "M2", "overseer");
        expect(result.ok).toBe(true);
        expect(result.milestoneId).toBe("M2");
        expect(result.evidence).toContain(`impl-M2-stale-${s}-gen1.md`);
        expect(result.actor).toBe("overseer");
        expect(existsSync(join(knowledgeDir, `impl-M2-stale-${s}-gen1.md`))).toBe(true);
        expect(existsSync(join(knowledgeDir, `impl-M2-stale-${s}-gen1.md.superseded.md`))).toBe(false);
        const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(content).toContain("  M2: checked-off");
        // The SUPERSEDED_RECONCILED diagnostic names milestone, restored evidence, and actor.
        const log = readLoudLog();
        expect(log).toContain("SUPERSEDED_RECONCILED");
        expect(log).toContain("milestone M2");
        expect(log).toContain(`impl-M2-stale-${s}-gen1.md`);
        expect(log).toContain("actor: overseer");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("the remediation path refuses a row with live impl evidence (superseded-only scope)", async () => {
      const s = sid("m1-reconcile-live");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      createKD(`impl-M1-old-${s}.md.superseded.md`);
      createKD(`impl-M1-fix-${s}.md`);

      const result = hooks.reconcileSupersededMilestone(s, hooks.sessionPhaseMap, "M1", "overseer");
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("live-evidence-present");
      // The row is untouched — the automatic reconcile path owns live evidence.
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: in-progress");
    });

    it("the remediation path refuses a row with no superseded evidence and an already-checked-off row", async () => {
      const s = sid("m1-reconcile-refuse");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);
      createKD(`impl-M1-fix-${s}.md`);

      // Already checked-off → refused.
      expect(hooks.reconcileSupersededMilestone(s, hooks.sessionPhaseMap, "M1", "overseer").reason).toBe("already-checked-off");
      // No superseded evidence → refused.
      expect(hooks.reconcileSupersededMilestone(s, hooks.sessionPhaseMap, "M2", "overseer").reason).toBe("no-superseded-evidence");
      // Unknown milestone → refused.
      expect(hooks.reconcileSupersededMilestone(s, hooks.sessionPhaseMap, "M9", "overseer").reason).toBe("milestone-not-found");
    });

    it("the /reconcile-superseded slash command advances a superseded-only row and is distinct from /phase", async () => {
      const s = sid("m1-reconcile-cmd");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M2", "in-progress"]]);
      createKD(`impl-M2-stale-${s}-gen1.md.superseded.md`);

      const out = {};
      await hooks["command.execute.before"](
        { command: "/reconcile-superseded", sessionID: s, arguments: "M2" },
        out
      );
      expect(out.parts[0].text).toContain("SUPERSEDED_RECONCILED");
      expect(out.parts[0].text).toContain("milestone M2");
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M2: checked-off");
      // The legacy file is restored to its canonical name once.
      expect(existsSync(join(knowledgeDir, `impl-M2-stale-${s}-gen1.md`))).toBe(true);
      expect(existsSync(join(knowledgeDir, `impl-M2-stale-${s}-gen1.md.superseded.md`))).toBe(false);
      // The phase is untouched — the remediation path never routes through
      // SAFETY_ESCAPE / the phase machine.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
    });

    it("the session-KD predicate keeps rejecting .superseded.md filenames across both naming eras", () => {
      const s = sid("m1-pred-pin");
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}-gen1.md.superseded.md`, s)).toBe(false);
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}.md.superseded.md`, s)).toBe(false);
      // Control: the un-superseded forms still match.
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}-gen1.md`, s)).toBe(true);
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}.md`, s)).toBe(true);
    });

    it("settles a milestone when the writing session's agent is not recorded (unknown-agent silent skip)", async () => {
      // The writing session never calls chat.params with an agent, so it is
      // absent from sessionAgentMap — the write-path trigger must still fire
      // the settle (the registry state machine is the guard, not the agent).
      const overseer = sid("m1-unknown-1");
      await initOverseer(overseer);
      hooks.sessionPhaseMap.set(overseer, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);
      createRegistry(overseer, [["M1", "in-progress"]]);

      const writer = sid("m1-unknown-1-w");
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: writer, callID: "c1" },
        { args: { filePath: `knowledge/impl-M1-feature-${overseer}.md`, content: liveImplKD() } }
      );

      const content = readFileSync(join(knowledgeDir, `milestones-feature-${overseer}.md`), "utf8");
      expect(content).toContain("  M1: evidence-landed");
    });

    it("emits a file-only AUTO_CHECKOFF_NON_ARTISAN diagnostic for an unknown writer and never writes to stderr", async () => {
      const overseer = sid("m1-nonart-1");
      await initOverseer(overseer);
      hooks.sessionPhaseMap.set(overseer, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${overseer}:sid`, overseer);
      createRegistry(overseer, [["M1", "in-progress"]]);

      const writer = sid("m1-nonart-1-w");
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: writer, callID: "c1" },
          { args: { filePath: `knowledge/impl-M1-feature-${overseer}.md`, content: liveImplKD() } }
        );
        const log = readLoudLog();
        expect(log).toContain(`AUTO_CHECKOFF_NON_ARTISAN: agent=unknown path=knowledge/impl-M1-feature-${overseer}.md`);
        expect(stderrSpy).not.toHaveBeenCalled();
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
        stderrSpy.mockRestore();
      }
      // The diagnostic is emit-always — the settle still proceeds.
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${overseer}.md`), "utf8")).toContain("  M1: evidence-landed");
    });

    it("declines a generation-mismatched same-session write with a GEN_MISMATCH_SKIP diagnostic — a pinned write settles", async () => {
      // The lifecycle persists generation 1; the impl KD filename embeds gen 0.
      // The live hook is generation-pinned, so skewed same-session evidence
      // declines with a GEN_MISMATCH_SKIP instead of settling — recovery
      // is diagnose → scoped-remove → redispatch with current-generation
      // evidence. No gate round-trip is required for pinned evidence.
      const s = sid("m1-genmis-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, 1);
      // Persist generation 1 on disk (the state file is the SSOT the write-path
      // trigger reads) so the gen0 impl KD filename is a genuine mismatch.
      writeFileSync(statePath(s), JSON.stringify({ phase: hooks.STATES.SWARM, generation: 1, sid: s, timestamp: Date.now() }));
      createKD(`milestones-feature-${s}-gen1.md`, registryContent([["M1", "in-progress"]]));

      const writer = sid("m1-genmis-1-w");
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: writer, callID: "c1" },
          { args: { filePath: `knowledge/impl-M1-feat-${s}-gen0.md`, content: liveImplKD() } }
        );
        expect(readLoudLog()).toContain("GEN_MISMATCH_SKIP");
        expect(readLoudLog()).toContain(`impl-M1-feat-${s}-gen0.md`);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      // The skewed write left the row open.
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}-gen1.md`), "utf8")).toContain("  M1: in-progress");
      // The write tool lands the impl KD on disk after the before-hook — disk
      // evidence alone still refuses the skew at the gate.
      createKD(`impl-M1-feat-${s}-gen0.md`);

      // The gate refuses the skewed disk evidence.
      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}-gen1.md`), "utf8")).toContain("  M1: in-progress");

      // Paired positive: a write at the persisted generation settles the row
      // at its evidence state.
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: writer, callID: "c2" },
        { args: { filePath: `knowledge/impl-M1-feat-${s}-gen1.md`, content: liveImplKD() } }
      );
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}-gen1.md`), "utf8")).toContain("  M1: evidence-landed");
      // The write tool lands the impl KD on disk after the before-hook.
      createKD(`impl-M1-feat-${s}-gen1.md`);

      // The gate confirms the row against the pinned disk evidence.
      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}-gen1.md`), "utf8")).toContain("  M1: evidence-landed");
    });
  });

  describe("gate disk-check tool-set widening — read/bash trigger reconciliation", () => {
    function readLoudLog() {
      try { return readFileSync(logPath, "utf8"); } catch (_) { return ""; }
    }

    it("an Overseer read call in SWARM triggers reconciliation and reports a stuck row's evidence", async () => {
      const s = sid("m2-read-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      createKD(`impl-M1-feature-${s}.md`);

      // The read tool-hook path: the Overseer reads the milestone registry KD
      // in SWARM (permitted by the SWARM read restriction) — the disk check now
      // runs on read calls (widened DISK_CHECK_TOOLS).
      await hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c1" },
        { args: { filePath: `knowledge/milestones-feature-${s}.md` } }
      );

      // The scan reported the evidence; the row keeps its state (purity).
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
      // Every row carries evidence → the gate advanced SWARM → VERIFY.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
    });

    it("DISK_CHECK_TOOLS includes shell and the gate opens on a stuck row's evidence at unit level", async () => {
      // Static assertion — the widened tool set is exported for tests.
      expect(hooks.DISK_CHECK_TOOLS).toContain("shell");
      expect(hooks.DISK_CHECK_TOOLS).toContain("read");
      expect(hooks.DISK_CHECK_TOOLS).toContain("skill");

      // Behavioral: the exact function the disk check invokes satisfies the
      // gate from the row's on-disk evidence. The full tool-hook shell path
      // is unreachable in SWARM — the SWARM allowlist excludes shell and the
      // allowlist check runs before the disk check (BR-3; widening the
      // allowlist is out of scope).
      const s = sid("m2-shell-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      createKD(`impl-M1-feature-${s}.md`);

      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(true);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: in-progress");
    });

    it("PREFLIGHT allowlist does not include edit — the intent KD is corrected in INTENT, not PREFLIGHT", async () => {
      // Static assertion — the PREFLIGHT allowlist must not gain edit; the
      // in-place intent-correction path is scoped to INTENT's edit allowlist.
      // The allowlist tables live in ./phases.js (gate-local split).
      const pluginSrc = readFileSync(join(process.cwd(), "plugins", "protocol-gate", "phases.js"), "utf8");
      const allowlistLine = pluginSrc.split("\n").find(line => line.includes('PREFLIGHT: ["subagent"'));
      expect(allowlistLine).not.toContain('"edit"');
      expect(allowlistLine).toContain('"subagent"');
    });

    it("a read call with no impl-KD evidence does not advance the phase", async () => {
      const s = sid("m2-nospur-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      // No impl KD on disk — the all-checked-off verdict is not met, so the
      // widened read path must not advance the phase.
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
      await hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "c1" },
        { args: { filePath: `knowledge/milestones-feature-${s}.md` } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: in-progress");
    });

    it("a live non-superseded same-session impl KD auto-advances on the next gate evaluation without a re-affirm dispatch", async () => {
      const s = sid("m2-live-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      // The expected-path impl KD: impl-<milestone_id>-<name>-<session_id>[-gen{N}].md
      createKD(`impl-M1-feature-${s}.md`);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        // Next gate evaluation — an Overseer read tool-hook call (widened tool set).
        await hooks["tool.execute.before"](
          { tool: "read", sessionID: s, callID: "c1" },
          { args: { filePath: `knowledge/milestones-feature-${s}.md` } }
        );
        const log = readLoudLog();
        expect(log).toContain("RECONCILE_CHECKOFF");
        expect(log).not.toContain("SUPERSEDED_EVIDENCE");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      // The gate advanced on the reported evidence — no re-affirm dispatch
      // needed — and the evaluation left the row state untouched.
      expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toContain("  M1: in-progress");
    });
  });

  describe("empty-result redispatch reconciliation", () => {
    // The before-hook charges the redispatch budget at the increment site and
    // records the dispatch in lastTaskDispatch; the tool.execute.after hook
    // restores the charge when no expected RESULT KD lands on disk
    // (empty-result detection). All tests drive the hooks directly — the same
    // pattern the redispatch suite uses — and assert against the exported
    // phaseRedispatchCount / lastTaskDispatch maps.

    it("an empty-result dispatch restores the counter to its pre-dispatch value; the next dispatch of the same milestone is not capped", async () => {
      const s = sid("t14-01");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      // First dispatch charges the M1 budget and records the dispatch.
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "t14-01-1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm\nRESULT KD: knowledge/impl-M1-feature.md" } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(1);
      expect(hooks.lastTaskDispatch.get(s)).toBeDefined();

      // The dispatch returns empty — no expected KD lands on disk. The
      // after-hook must restore the counter to its pre-dispatch value.
      await hooks["tool.execute.after"](
        { tool: "task", sessionID: s, callID: "t14-01-1" },
        { output: "", title: "" }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();
      expect(hooks.lastTaskDispatch.get(s)).toBeUndefined();

      // A second dispatch of the same milestone is not capped (regression
      // guard — the empty result did not burn a slot).
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "t14-01-2" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm\nRESULT KD: knowledge/impl-M1-feature.md" } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(1);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
    });

    it("a successful dispatch leaves the counter at its check-off/phase value", async () => {
      // Part A — SWARM: the impl-KD check-off resets the per-milestone key;
      // the after-hook leaves that reset state alone.
      const s = sid("t14-02-swarm");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "t14-02-1" },
        { args: { subagent_type: "artisan", prompt: `AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm\nRESULT KD: knowledge/impl-M1-feature-${s}.md` } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(1);

      // Artisan produces the expected impl KD → auto check-off deletes the key.
      const artisan = sid("t14-02-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "t14-02-w" },
        { args: { filePath: `knowledge/impl-M1-feature-${s}.md`, content: liveImplKD() } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();

      // After-hook sees the expected KD on disk — the counter stays reset.
      await hooks["tool.execute.after"](
        { tool: "task", sessionID: s, callID: "t14-02-1" },
        { output: "done", title: "impl" }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();
      expect(hooks.lastTaskDispatch.get(s)).toBeUndefined();

      // Part B — non-SWARM (CLEANUP): no check-off, so the increment survives
      // the after-hook when the expected cleanup KD exists on disk.
      const s2 = sid("t14-02-cleanup");
      await initOverseer(s2);
      hooks.sessionPhaseMap.set(s2, hooks.STATES.CLEANUP);
      hooks.sessionPhaseMap.set(`${s2}:sid`, s2);

      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s2, callID: "t14-02-c2" },
        { args: { subagent_type: "committer", prompt: "AGENT: committer\nMODE: cleanup\nRESULT KD: knowledge/cleanup-feature.md" } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s2}:${hooks.STATES.CLEANUP}`)).toBe(1);
      createKD("cleanup-feature.md");
      await hooks["tool.execute.after"](
        { tool: "task", sessionID: s2, callID: "t14-02-c2" },
        { output: "done", title: "cleanup" }
      );
      expect(hooks.phaseRedispatchCount.get(`${s2}:${hooks.STATES.CLEANUP}`)).toBe(1);
      expect(hooks.lastTaskDispatch.get(s2)).toBeUndefined();
    });

    it("the after-hook is a no-op for non-task tools and non-overseer sessions", async () => {
      const s = sid("t14-03");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      // Charge a dispatch, then fire the after-hook with a non-task tool — the
      // recorded entry and the counter must stay untouched.
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "t14-03-1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm\nRESULT KD: knowledge/impl-M1-feature.md" } }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(1);
      await hooks["tool.execute.after"](
        { tool: "glob", sessionID: s, callID: "t14-03-g" },
        { output: "", title: "" }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(1);
      expect(hooks.lastTaskDispatch.get(s)).toBeDefined();

      // A non-overseer (subagent) session's task after-hook never reconciles —
      // mirror of the :1779 gate; subagent→subagent task calls never touch the
      // overseer counter. Seed the map directly since the before-hook never
      // records for non-overseer sessions.
      const sub = sid("t14-03-sub");
      await hooks["chat.params"]({ sessionID: sub, agent: "artisan" }, {});
      hooks.lastTaskDispatch.set(sub, { redispatchKey: `${sub}:M1`, resultKd: null, prefixes: ["impl"], phase: hooks.STATES.SWARM, agentName: "artisan", callID: "t14-03-s" });
      hooks.phaseRedispatchCount.set(`${sub}:M1`, 1);
      await hooks["tool.execute.after"](
        { tool: "task", sessionID: sub, callID: "t14-03-s" },
        { output: "", title: "" }
      );
      expect(hooks.phaseRedispatchCount.get(`${sub}:M1`)).toBe(1);
      expect(hooks.lastTaskDispatch.get(sub)).toBeDefined();
    });

    it("the after-hook returns without changes when no dispatch is recorded for the session", async () => {
      const s = sid("t14-04");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.phaseRedispatchCount.set(`${s}:M1`, 3);

      await hooks["tool.execute.after"](
        { tool: "task", sessionID: s, callID: "t14-04-1" },
        { output: "", title: "" }
      );
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBe(3);
      expect(hooks.lastTaskDispatch.get(s)).toBeUndefined();
    });

    it("lastTaskDispatch entries are removed after reconciliation in both the KD-present and KD-absent paths", async () => {
      // KD-absent path (empty result) — entry removed, counter restored.
      const s = sid("t14-05-empty");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "t14-05-e1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm\nRESULT KD: knowledge/impl-M1-feature.md" } }
      );
      expect(hooks.lastTaskDispatch.get(s)).toBeDefined();
      await hooks["tool.execute.after"](
        { tool: "task", sessionID: s, callID: "t14-05-e1" },
        { output: "", title: "" }
      );
      expect(hooks.lastTaskDispatch.get(s)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s}:M1`)).toBeUndefined();

      // KD-present path (success) — entry removed, counter keeps its value.
      const s2 = sid("t14-05-kd");
      await initOverseer(s2);
      hooks.sessionPhaseMap.set(s2, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s2}:sid`, s2);
      createRegistry(s2, [["M1", "in-progress"]]);
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s2, callID: "t14-05-k1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm\nRESULT KD: knowledge/impl-M1-feature.md" } }
      );
      expect(hooks.lastTaskDispatch.get(s2)).toBeDefined();
      createKD("impl-M1-feature.md");
      await hooks["tool.execute.after"](
        { tool: "task", sessionID: s2, callID: "t14-05-k1" },
        { output: "done", title: "impl" }
      );
      expect(hooks.lastTaskDispatch.get(s2)).toBeUndefined();
      expect(hooks.phaseRedispatchCount.get(`${s2}:M1`)).toBe(1);
    });
  });

  describe("structural git-stage guard", () => {
    // The stage guard runs in toolExecuteBefore for tool ===
    // "bash" BEFORE the overseer/non-overseer split so it covers every session
    // — no lifecycle phase or overseer initialization is needed for these
    // tests. It rejects git add invocations that carry a force flag or an
    // explicit path under the gitignored knowledge/ set, and passes everything
    // else through.

    async function bash(s, callID, command) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: s, callID },
        { args: { command } }
      );
    }

    it("rejects `git add` with a force flag and a knowledge path (GITIGNORED_STAGE_REJECTED)", async () => {
      const s = sid("t43-01");
      await expect(bash(s, "t43-01-1", "git add -f knowledge/impl-foo.md")).rejects.toMatchObject({ code: "GITIGNORED_STAGE_REJECTED" });
      await expect(bash(s, "t43-01-2", "git add --force knowledge/impl-foo.md")).rejects.toMatchObject({ code: "GITIGNORED_STAGE_REJECTED" });
      await expect(bash(s, "t43-01-3", "git add plugins/foo.js -f")).rejects.toMatchObject({ code: "GITIGNORED_STAGE_REJECTED" });
    });

    it("rejects `git add` of an explicit knowledge/ path (GITIGNORED_STAGE_REJECTED)", async () => {
      const s = sid("t43-02");
      await expect(bash(s, "t43-02-1", "git add knowledge/impl-foo.md")).rejects.toMatchObject({ code: "GITIGNORED_STAGE_REJECTED" });
      await expect(bash(s, "t43-02-2", "git add ./knowledge/issues/issue-1.md")).rejects.toMatchObject({ code: "GITIGNORED_STAGE_REJECTED" });
      await expect(bash(s, "t43-02-3", "git add knowledge/")).rejects.toMatchObject({ code: "GITIGNORED_STAGE_REJECTED" });
    });

    it("passes through `git add <tracked-path>`", async () => {
      const s = sid("t43-03");
      await expect(bash(s, "t43-03-1", "git add plugins/protocol-gate/index.js")).resolves.toBeUndefined();
    });

    it("passes through `git add .`, `git add -A`, and non-add git commands", async () => {
      const s = sid("t43-04");
      await expect(bash(s, "t43-04-1", "git add .")).resolves.toBeUndefined();
      await expect(bash(s, "t43-04-2", "git add -A")).resolves.toBeUndefined();
      await expect(bash(s, "t43-04-3", "git status")).resolves.toBeUndefined();
      await expect(bash(s, "t43-04-4", "git ls-files")).resolves.toBeUndefined();
    });

    it("the guard is a no-op for non-bash tools", async () => {
      const s = sid("t43-05");
      await expect(
        hooks["tool.execute.before"]({ tool: "write", sessionID: s, callID: "t43-05-1" }, { args: { filePath: "knowledge/impl-foo.md", content: "x" } })
      ).resolves.toBeUndefined();
      await expect(
        hooks["tool.execute.before"]({ tool: "task", sessionID: s, callID: "t43-05-2" }, { args: { subagent_type: "committer", prompt: "AGENT: committer\nMODE: checkpoint" } })
      ).resolves.toBeUndefined();
    });
  });

  describe("registry write ordering fix", () => {
    it("a multi-milestone dispatch (repeated lines or comma list) is rejected before any registry write — registry byte-identical", async () => {
      const variants = [
        "AGENT: artisan\nMILESTONE ID: M1\nMILESTONE ID: M2\nMODE: swarm",
        "AGENT: artisan\nMILESTONE ID: M1, M2\nMODE: swarm",
      ];
      for (let i = 0; i < variants.length; i++) {
        const s = sid(`m4-card-${i}`);
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        createRegistry(s, [["M1", "pending"], ["M2", "pending"]]);
        const before = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");

        await expect(
          hooks["tool.execute.before"](
            { tool: "task", sessionID: s, callID: "c1" },
            { args: { subagent_type: "artisan", prompt: variants[i] } }
          )
        ).rejects.toThrow(/MULTI_MILESTONE|Multiple milestones/);

        // No phantom row, no partial write — the registry is byte-identical.
        const after = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(after).toBe(before);
        expect(after).toContain("  M1: pending");
        expect(after).toContain("  M2: pending");
      }
    });

    it("a single-milestone dispatch still advances its row exactly once (no phantom advancement)", async () => {
      const s = sid("m4-card-3");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"], ["M2", "pending"]]);

      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "c1" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
      );
      let content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
      expect(content).toContain("  M2: pending");

      // Idempotent second dispatch of the same milestone — still exactly one row advanced
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "c2" },
        { args: { subagent_type: "artisan", prompt: "AGENT: artisan\nMILESTONE ID: M1\nMODE: swarm" } }
      );
      content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
      expect(content).toContain("  M2: pending");
    });

    it("collectMilestoneIds collects every MILESTONE ID field variant, mirroring delegation-gate semantics", async () => {
      expect(hooks.collectMilestoneIds("MILESTONE ID: M3\nMILESTONE ID: M4")).toEqual(["M3", "M4"]);
      expect(hooks.collectMilestoneIds("MILESTONE_ID: M3\nMODE: swarm")).toEqual(["M3"]);
      expect(hooks.collectMilestoneIds("MILESTONE.ID: M3\nMODE: swarm")).toEqual(["M3"]);
      expect(hooks.collectMilestoneIds("**MILESTONE ID:** **M3**")).toEqual(["M3"]);
      expect(hooks.collectMilestoneIds("AGENT: artisan\nMODE: swarm")).toEqual([]);
      expect(hooks.collectMilestoneIds(null)).toEqual([]);
      // A comma inside one field is a single collected entry — the call site
      // rejects it as MULTI_MILESTONE (mirrors delegation-gate's /,/.test).
      expect(hooks.collectMilestoneIds("MILESTONE ID: M1, M2")).toEqual(["M1, M2"]);
    });
  });

  describe("anchored fence parsing", () => {
    it("a registry with the Milestone States heading glued to the opening ```yaml fence is located and updated", async () => {
      const s = sid("ac310-glued");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // A glued `## Milestone States` + ```yaml line — the regression fixture
      // that made the old unanchored indexOf search silently return no-registry.
      createKD(`milestones-feature-${s}.md`, `## Milestone States\`\`\`yaml
milestones:
  M1: pending
\`\`\`

## Milestone Details

| Milestone ID | Description | State |
| ------------ | ----------- | ----- |
| M1 | desc | pending |
`);

      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M1", ["assigned", "in-progress"]);
      expect(result.ok).toBe(true);
      expect(result.changed).toBe(true);
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
      // The human-readable details table stays untouched.
      expect(content).toContain("| M1 | desc | pending |");
    });

    it("the existing well-formed registry fixture (whitespace-only gap before the opening fence) still parses and updates", async () => {
      const s = sid("ac310-wellformed");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "pending"], ["M2", "pending"]]);

      const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M1", ["assigned", "in-progress"]);
      expect(result.ok).toBe(true);
      expect(result.changed).toBe(true);
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
      expect(content).toContain("  M2: pending");
      expect(content).toContain("| M1 | desc | pending |");
    });

    it("a foreign fence or embedded content between the heading and the YAML block fails closed with a byte-identical registry", async () => {
      const variants = [
        // A foreign json fence between the heading and the YAML block — the
        // old unanchored parser silently skipped it and parsed the later block.
        `## Milestone States

\`\`\`json
{"note": "embedded"}
\`\`\`

\`\`\`yaml
milestones:
  M1: pending
\`\`\`

## Milestone Details
`,
        // Plain embedded content between the heading and the YAML block.
        `## Milestone States

This registry section is malformed.

\`\`\`yaml
milestones:
  M1: pending
\`\`\`

## Milestone Details
`,
      ];
      for (let i = 0; i < variants.length; i++) {
        const s = sid(`ac310-malformed-${i}`);
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        createKD(`milestones-feature-${s}.md`, variants[i]);
        const before = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");

        const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M1", ["assigned", "in-progress"]);
        expect(result.ok).toBe(false);
        expect(result.reason).toBe("no-registry");
        // Fails closed — no row mutation, registry file byte-identical.
        expect(readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8")).toBe(before);
      }
    });
  });

  describe("duplicate milestone registry guard", () => {
    it("two milestone registries for the same session/generation fail closed with a DUPLICATE_REGISTRY diagnostic", async () => {
      const s = sid("dup-registry");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      // A second registry for the same session/generation — the ambiguity the
      // guard must fail closed on instead of silently tracking one of them.
      createKD(`milestones-other-${s}.md`, registryContent([["M2", "pending"]]));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Fail closed: the gate never tracks an ambiguous registry — SWARM
        // stays put (no spurious advance from a duplicate).
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        // The registry helpers surface the fail-closed null (REGISTRY_MISSING).
        expect(hooks.readMilestoneRegistry(s, hooks.sessionPhaseMap)).toBeNull();
        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("DUPLICATE_REGISTRY");
        expect(log).toContain(`milestones-feature-${s}.md`);
        expect(log).toContain(`milestones-other-${s}.md`);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("a second registry for a different session does not trigger the guard", async () => {
      const s = sid("dup-cross-session");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-fix-${s}.md`);
      // A prior lifecycle's registry (different session id) must not collide
      // with the current session's lookup.
      createKD(`milestones-other-${sid("dup-other")}.md`, registryContent([["M2", "pending"]]));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Single-registry behavior unchanged: the current session's registry
        // resolves and the gate advances normally.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        expect(readFileSync(logPath, "utf8")).not.toContain("DUPLICATE_REGISTRY");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });
  });

  describe("verdict-aware VERIFY gate", () => {
    // Delegates to the shared reviewKD builder — FAIL fixtures name their
    // reopen target in the `reopen_target` frontmatter field.
    function verdictKD(verdict, findings = "", extraBody = "", reopenTarget) {
      return reviewKD(verdict, findings, extraBody, reopenTarget);
    }

    it("a FAIL review KD auto-regresses VERIFY→SWARM without BACKWARD: true", async () => {
      const s = sid("f1-ac101");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`review-fail-${s}.md`, verdictKD("FAIL", "impl-M1-short-term-store has a defect", "", ["M1"]));

      // The next lifecycle tool call evaluates the gate — no BACKWARD flag,
      // no explicit dispatch, in any prompt.
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.verdictRegressedKDs.get(s).kdFilename).toBe(`review-fail-${s}.md`);
    });

    it("re-evaluating the same FAIL review KD without a new fix cycle does not regress again", async () => {
      const s = sid("f1-ac102");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`review-fail-${s}.md`, verdictKD("FAIL", "impl-M1 defect", "", ["M1"]));

      // First evaluation regresses VERIFY→SWARM.
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const regressedAt = hooks.verdictRegressedKDs.get(s).regressedAt;

      // A later re-advance to VERIFY re-evaluates the SAME unchanged filename —
      // the consumed-verdict guard suppresses a second regression (a fix cycle
      // is the recovery, not a re-trigger — no infinite FAIL→SWARM→VERIFY loop).
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c2" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      // Guard still records the same KD with the same regressedAt.
      const guard = hooks.verdictRegressedKDs.get(s);
      expect(guard.kdFilename).toBe(`review-fail-${s}.md`);
      expect(guard.regressedAt).toBe(regressedAt);
    });

    it("FAIL regression reopens ONLY the cited checked-off milestone rows and the SWARM gate stays closed", async () => {
      const s = sid("f1-ac103");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
      createKD(`impl-M1-feature-${s}.md`);
      createKD(`impl-M2-feature-${s}.md`);
      createKD(`impl-M3-feature-${s}.md`);
      // All rows checked-off with impl KDs on disk — the SWARM→VERIFY gate
      // would advance if the lifecycle were still in SWARM.
      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);

      // FAIL review cites ONLY M1 and M2 — M3 must stay checked-off.
      createKD(`review-fail-${s}.md`, verdictKD("FAIL", "- impl-M1-short-term-store has a defect\n- impl-M2-resume-hint has a defect", "", ["M1", "M2"]));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);

      // Only cited rows re-open to in-progress; the unrelated checked-off row
      // is untouched — the gate fails closed until fresh impl KDs land.
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      expect(content).toContain("  M1: in-progress");
      expect(content).toContain("  M2: in-progress");
      expect(content).toContain("  M3: checked-off");
      expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);
    });

    it("a retired verdict token blocks VERIFY advancement and names its replacement", async () => {
      const s = sid("f1-ac104");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      // The retired literal is invalid, never aliased to FAIL — the fixture
      // carries it verbatim so the straggler path is what runs.
      createKD(`review-fund-${s}.md`, verdictKD("FUNDAMENTAL"));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Blocked — stays in VERIFY, never regresses and never reopens.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        expect(hooks.verdictRegressedKDs.has(s)).toBe(false);
        const registry = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(registry).toContain("  M1: checked-off");
        // The diagnostic names the retired token, the replacement verdict, and
        // the replacement escalation carrier.
        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("FUNDAMENTAL_RETIRED");
        expect(log).toContain(`review-fund-${s}.md`);
        expect(log).toContain("FUNDAMENTAL");
        expect(log).toContain("FAIL");
        expect(log).toContain("## Escalation");
        expect(log).not.toContain("FUNDAMENTAL_ESCALATION");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("a FAIL carrying an escalation section and no target blocks without regressing (REOPEN_TARGET_INVALID)", async () => {
      const s = sid("f1-ac107");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      const escalation = "\n## Escalation\n\nThe design premise is wrong — delete the branch and re-plan.\n";
      createKD(`review-esc-${s}.md`, verdictKD("FAIL", "", escalation));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Design-level failure: blocked for a human decision, not routed into
        // the fix loop and not reopened as a fixable row. The refusal is the
        // no-target branch, recorded always-on with its reason.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        expect(hooks.verdictRegressedKDs.has(s)).toBe(false);
        const registry = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(registry).toContain("  M1: checked-off");
        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("REOPEN_TARGET_INVALID");
        expect(log).toContain("no-reopen-target");
        expect(log).toContain("escalate to the user");
        expect(log).not.toContain("MALFORMED_FAIL");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("a target-bearing FAIL carrying an escalation section blocks as ambiguous (VERDICT_AMBIGUOUS)", async () => {
      const s = sid("f1-ac108");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      const escalation = "\n## Escalation\n\nUnclear whether M1 is fixable at all.\n";
      createKD(`review-amb-${s}.md`, verdictKD("FAIL", "impl-M1-short-term-store is broken", escalation, ["M1"]));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Two intents in one verdict: a fix loop would guess which one was meant.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        expect(hooks.verdictRegressedKDs.has(s)).toBe(false);
        const registry = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
        expect(registry).toContain("  M1: checked-off");
        expect(readFileSync(logPath, "utf8")).toContain("VERDICT_AMBIGUOUS");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("an empty or fenced escalation heading does not count as a marker", async () => {
      // Empty section: the heading alone carries no escalation content.
      expect(hooks.hasEscalationMarker("## Verdict\n\nFAIL\n\n## Escalation\n\n## Next\n\nbody\n")).toBe(false);
      // Fenced example: a quoted grammar sample is not a marker.
      expect(hooks.hasEscalationMarker("## Verdict\n\nFAIL\n\n```\n## Escalation\n\nbecause\n```\n")).toBe(false);
      // Non-empty section before the next level-2 heading is a marker.
      expect(hooks.hasEscalationMarker("## Verdict\n\nFAIL\n\n## Escalation\n\nbecause\n\n## Next\n")).toBe(true);
      // End of file also terminates the section.
      expect(hooks.hasEscalationMarker("## Escalation\n\nbecause\n")).toBe(true);
    });

    it("a PASS ignores the escalation marker and advances on the fresh-PASS rule", async () => {
      const s = sid("f1-ac109");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`review-pass-esc-${s}.md`, verdictKD("PASS", "", "\n## Escalation\n\nleft over from an earlier draft\n"));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXTRACT);
    });

    it("a fresh PASS review KD advances on the merged surface; a MISSING verdict blocks", async () => {
      // Fresh PASS advances — single review KD, no audit KD required.
      const pass = sid("f1-ac105-pass");
      await initOverseer(pass);
      hooks.sessionPhaseMap.set(pass, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${pass}:sid`, pass);
      createKD(`review-pass-${pass}.md`, verdictKD("PASS"));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: pass, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(pass)).toBe(hooks.STATES.EXTRACT);

      // MISSING (no verdict field) blocks — never treated as PASS.
      const missing = sid("f1-ac105-missing");
      await initOverseer(missing);
      hooks.sessionPhaseMap.set(missing, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${missing}:sid`, missing);
      createKD(`review-legacy-${missing}.md`, "test content");
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: missing, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(missing)).toBe(hooks.STATES.VERIFY);
    });

    it("more than 3 FAIL regression cycles surface CYCLE_LIMIT_EXCEEDED instead of looping", async () => {
      const s = sid("f1-ac106");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      for (let i = 1; i <= 3; i++) {
        createKD(`review-cycle${i}-${s}.md`, verdictKD("FAIL", "impl-M1 defect", "", ["M1"]));
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: `c${i}` },
          { args: { pattern: "knowledge/*.md" } }
        );
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        // Drive the phase back to VERIFY for the next fix cycle.
        hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      }
      // The manual phase set back to VERIFY is NOT a forward advance,
      // so the per-target-phase cycle counter is never reset — it sits at the
      // cap before the 4th regression fires the hard stop.
      expect(hooks.cycleMap.get(s)[hooks.STATES.SWARM]).toBe(3);

      // The 4th distinct FAIL KD exceeds the 3-cycle cap.
      createKD(`review-cycle4-${s}.md`, verdictKD("FAIL", "impl-M1 defect", "", ["M1"]));
      const err = await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c4" },
        { args: { pattern: "knowledge/*.md" } }
      ).then(() => null, e => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe("CYCLE_LIMIT_EXCEEDED");
    });

    it("the newest review KD wins; a missing verdict blocks advancement (MISSING)", async () => {
      const s = sid("f1-ec01");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      createKD(`review-older-${s}.md`, verdictKD("FAIL", "impl-M1 defect", "", ["M1"]));
      createKD(`review-newer-${s}.md`, genericKD("## Review Findings\n\nNo verdict field is declared here.\n"));
      // Make the newer KD decisively newest via mtime so the filename
      // tie-break is not load-bearing (newest wins).
      utimesSync(join(knowledgeDir, `review-newer-${s}.md`), new Date(), new Date(Date.now() + 5000));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Newest has no verdict → MISSING → blocked (never treated as PASS);
        // the older FAIL verdict does not fire because newest wins.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        expect(readFileSync(logPath, "utf8")).toContain("VERDICT_MISSING");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("the REVIEW template carries the verdict frontmatter field and the reopen target field", async () => {
      const tpl = readFileSync(join(process.cwd(), "skills/template-review/SKILL.md"), "utf8");
      expect(tpl).toMatch(/^verdict\s*:\s*\{\{PASS \| FAIL\}\}\s*$/m);
      // The FAIL reopen target is a frontmatter field, so the template that
      // authors a review must carry it next to the verdict it governs.
      expect(tpl).toMatch(/^reopen_target\s*:\s*\{\{.*\}\}\s*$/m);
    });
  });

  // A blocked advance is never silent. Every advance-path branch that returns
  // without advancing writes an always-on record, so with the debug flag unset
  // an operator still reads "advance evaluated and blocked" instead of
  // inferring "never evaluated" from a log that says nothing.
  describe("blocked advance records always-on", () => {
    // Counts whole record lines for one token — the dedupe assertion needs
    // lines, not substring hits: a cause text may name another token.
    function countRecords(log, token) {
      const pattern = new RegExp(`^\\[[^\\]]+\\] \\[protocol-gate\\] ${token}:`, "gm");
      return (log.match(pattern) || []).length;
    }

    // Runs one evaluation with the debug channel off, restoring the suite's
    // flag afterwards. Only an always-on record survives this window, which is
    // what "diagnosable from the log alone" means for a normal run.
    async function withDebugOff(fn) {
      const prior = process.env.PROTOCOL_GATE_DEBUG;
      delete process.env.PROTOCOL_GATE_DEBUG;
      try { return await fn(); } finally {
        if (prior === undefined) delete process.env.PROTOCOL_GATE_DEBUG;
        else process.env.PROTOCOL_GATE_DEBUG = prior;
      }
    }

    function seedVerifySession(s) {
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-feature-${s}.md`);
    }

    it("no REVIEW KD and a verdictless REVIEW KD are distinct recorded states", async () => {
      const noKd = sid("m6-no-review-kd");
      await initOverseer(noKd);
      hooks.sessionPhaseMap.set(noKd, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${noKd}:sid`, noKd);
      seedVerifySession(noKd);
      try { rmSync(logPath); } catch (_) {}

      const noKdAdvanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(noKd, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(noKdAdvanced).toBe(false);
      const noKdLog = readFileSync(logPath, "utf8");
      expect(noKdLog).toContain(`REVIEW_KD_MISSING: session=${noKd}`);
      // The unreviewed row and the review-without-verdict row must not collapse
      // into one token: the repairs differ (review the work vs. write the verdict).
      expect(countRecords(noKdLog, "VERDICT_MISSING")).toBe(0);

      const verdictless = sid("m6-verdictless");
      await initOverseer(verdictless);
      hooks.sessionPhaseMap.set(verdictless, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${verdictless}:sid`, verdictless);
      seedVerifySession(verdictless);
      // A review round that ended before its verdict was written.
      createKD(`review-abandoned-${verdictless}.md`, genericKD("## Review Findings\n\nNo verdict was written.\n"));
      try { rmSync(logPath); } catch (_) {}

      const verdictlessAdvanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(verdictless, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(verdictlessAdvanced).toBe(false);
      const verdictlessLog = readFileSync(logPath, "utf8");
      expect(verdictlessLog).toContain(`VERDICT_MISSING: session=${verdictless}`);
      // Each record names the artifact inspected — here the verdictless KD.
      expect(verdictlessLog).toContain(`review-abandoned-${verdictless}.md`);
      expect(countRecords(verdictlessLog, "REVIEW_KD_MISSING")).toBe(0);
    });

    it("a stale PASS records STALE_PASS always-on, naming both artifacts compared", async () => {
      const s = sid("m6-stale-pass");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      seedVerifySession(s);
      createKD(`review-pass-${s}.md`, reviewKD("PASS"));
      // A fix cycle landed after the review, so the PASS is stale evidence.
      const implPath = join(knowledgeDir, `impl-M1-feature-${s}.md`);
      utimesSync(implPath, new Date(), new Date(Date.now() + 5000));
      try { rmSync(logPath); } catch (_) {}

      const advanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(advanced).toBe(false);
      const log = readFileSync(logPath, "utf8");
      expect(log).toContain(`STALE_PASS: session=${s}`);
      expect(log).toContain(`review-pass-${s}.md`);
    });

    it("a repeated identical blocked evaluation writes one record", async () => {
      const s = sid("m6-dedupe");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      seedVerifySession(s);
      try { rmSync(logPath); } catch (_) {}

      // The gate re-evaluates on every lifecycle tool call; unchanged state must
      // not grow the log by one line per call.
      for (let i = 0; i < 3; i++) {
        await withDebugOff(() => hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount));
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      }
      const log = readFileSync(logPath, "utf8");
      expect(countRecords(log, "REVIEW_KD_MISSING")).toBe(1);

      // A different blocking condition is a different event, not a repeat.
      createKD(`review-abandoned-${s}.md`, genericKD("## Review Findings\n\nNo verdict was written.\n"));
      await withDebugOff(() => hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount));
      const grown = readFileSync(logPath, "utf8");
      expect(countRecords(grown, "VERDICT_MISSING")).toBe(1);
      expect(countRecords(grown, "REVIEW_KD_MISSING")).toBe(1);
    });
  });

  // Every advance-evaluator refusal writes an always-on record the same way:
  // one line naming the phase, the session, the deciding values and the
  // reason, so a run with the debug flag unset can still read why the phase
  // did not move instead of inferring it from silence.
  describe("advance-evaluator refusals record always-on", () => {
    // Counts whole record lines for one token — a cause text may name another
    // token, so substring hits would over-count.
    function countRecords(log, token) {
      const pattern = new RegExp(`^\\[[^\\]]+\\] \\[protocol-gate\\] ${token}:`, "gm");
      return (log.match(pattern) || []).length;
    }

    // Runs one evaluation with the debug channel off, restoring the suite's
    // flag afterwards. Only always-on records survive this window.
    async function withDebugOff(fn) {
      const prior = process.env.PROTOCOL_GATE_DEBUG;
      delete process.env.PROTOCOL_GATE_DEBUG;
      try { return await fn(); } finally {
        if (prior === undefined) delete process.env.PROTOCOL_GATE_DEBUG;
        else process.env.PROTOCOL_GATE_DEBUG = prior;
      }
    }

    // Reads the gate log without failing when nothing was written — with the
    // debug flag unset an unconverted site leaves the file absent, and that
    // absence is the red state these cases exist to catch.
    function readLogQuiet() {
      try { return readFileSync(logPath, "utf8"); } catch (_) { return ""; }
    }

    async function seedSwarmSession(name) {
      const s = sid(name);
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      return s;
    }

    async function seedVerifySession(name) {
      const s = sid(name);
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      return s;
    }

    it("a missing or empty milestone registry blocks SWARM with an always-on record naming the condition", async () => {
      const s = await seedSwarmSession("r006-registry-missing");
      try { rmSync(logPath); } catch (_) {}

      // Repeated evaluations of the same state must not grow the log.
      for (let i = 0; i < 2; i++) {
        const advanced = await withDebugOff(() =>
          hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
        );
        expect(advanced).toBe(false);
      }
      const missingLog = readLogQuiet();
      expect(countRecords(missingLog, "REGISTRY_MISSING")).toBe(1);
      expect(missingLog).toContain(`REGISTRY_MISSING: session=${s}`);
      expect(missingLog).toContain("phase=SWARM");
      expect(missingLog).toContain("reason=no-registry");
      expect(missingLog).toContain("promoted=false");

      const empty = await seedSwarmSession("r006-registry-empty");
      createKD(`milestones-empty-${empty}.md`, registryContent([]));
      try { rmSync(logPath); } catch (_) {}
      const emptyAdvanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(empty, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(emptyAdvanced).toBe(false);
      const emptyLog = readLogQuiet();
      expect(countRecords(emptyLog, "REGISTRY_EMPTY")).toBe(1);
      expect(emptyLog).toContain(`REGISTRY_EMPTY: session=${empty}`);
      expect(emptyLog).toContain("phase=SWARM");
      expect(emptyLog).toContain("reason=no-rows");
      expect(emptyLog).toContain("promoted=false");
    });

    it("unchecked registry rows block SWARM with one always-on record naming the stuck rows", async () => {
      const s = await seedSwarmSession("r006-not-all-checked-off");
      createRegistry(s, [["M1", "in-progress"]]);
      try { rmSync(logPath); } catch (_) {}

      // The gate helper and the disk-check site both emit the event; the
      // shared dedupe key collapses them to one line per stuck set, however
      // often the gate re-evaluates.
      for (let i = 0; i < 2; i++) {
        const advanced = await withDebugOff(() =>
          hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
        );
        expect(advanced).toBe(false);
      }
      const log = readLogQuiet();
      expect(countRecords(log, "SWARM_GATE_BLOCKED")).toBe(1);
      expect(log).toContain(`SWARM_GATE_BLOCKED: session=${s}`);
      expect(log).toContain("phase=SWARM");
      expect(log).toContain("blocked=M1");
      expect(log).toContain("checkedOff=0");
      expect(log).toContain("total=1");
      expect(log).toContain("reason=not-all-checked-off");
      expect(log).toContain("promoted=false");
    });

    it("a retired verdict token blocks VERIFY with an always-on record naming the retired literal", async () => {
      const s = await seedVerifySession("r006-retired-verdict");
      createKD(`review-fund-${s}.md`, reviewKD("FUNDAMENTAL"));
      try { rmSync(logPath); } catch (_) {}

      const advanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(advanced).toBe(false);
      const log = readLogQuiet();
      expect(countRecords(log, "FUNDAMENTAL_RETIRED")).toBe(1);
      expect(log).toContain(`FUNDAMENTAL_RETIRED: session=${s}`);
      expect(log).toContain(`review=review-fund-${s}.md`);
      expect(log).toContain("phase=VERIFY");
      expect(log).toContain("retired=FUNDAMENTAL");
      expect(log).toContain("promoted=false");
    });

    it("a FAIL carrying both a resolvable target and an escalation blocks with an always-on ambiguity record", async () => {
      const s = await seedVerifySession("r006-ambiguous-verdict");
      createKD(`review-amb-${s}.md`, reviewKD(
        "FAIL",
        "impl-M1 defect",
        "\n## Escalation\n\nUnclear whether M1 is fixable at all.\n",
        ["M1"]
      ));
      try { rmSync(logPath); } catch (_) {}

      const advanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(advanced).toBe(false);
      const log = readLogQuiet();
      expect(countRecords(log, "VERDICT_AMBIGUOUS")).toBe(1);
      expect(log).toContain(`VERDICT_AMBIGUOUS: session=${s}`);
      expect(log).toContain(`review=review-amb-${s}.md`);
      expect(log).toContain("phase=VERIFY");
      expect(log).toContain("resolvable=M1");
      expect(log).toContain("promoted=false");
    });

    it("a preflight verdict that is not PASS blocks with an always-on record naming the verdict", async () => {
      const s = sid("r006-preflight-not-pass");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`preflight-escalation-${s}.md`, preflightKD("ESCALATION"));
      try { rmSync(logPath); } catch (_) {}

      for (let i = 0; i < 2; i++) {
        const advanced = await withDebugOff(() =>
          hooks.checkDiskAdvancement(s, hooks.STATES.PREFLIGHT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
        );
        expect(advanced).toBe(false);
      }
      const log = readLogQuiet();
      expect(countRecords(log, "PREFLIGHT_VERDICT_BLOCKED")).toBe(1);
      expect(log).toContain(`PREFLIGHT_VERDICT_BLOCKED: session=${s}`);
      expect(log).toContain(`preflight=preflight-escalation-${s}.md`);
      expect(log).toContain("phase=PREFLIGHT");
      expect(log).toContain("verdict=ESCALATION");
      expect(log).toContain("promoted=false");
    });

    it("a prior-generation KD is skipped from the disk-advance walk with an always-on record", async () => {
      const s = await seedSwarmSession("r006-walk-skip");
      // A non-INTENT artifact at a prior generation: no lifecycle anchor
      // governs a session that never wrote an INTENT, so the counter's
      // generation 0 stands and the walk must skip the gen-1 file.
      createKD(`spec-stale-${s}-gen1.md`);
      try { rmSync(logPath); } catch (_) {}

      for (let i = 0; i < 2; i++) {
        const advanced = await withDebugOff(() =>
          hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
        );
        expect(advanced).toBe(false);
      }
      const log = readLogQuiet();
      expect(countRecords(log, "GEN_MISMATCH_SKIP")).toBe(1);
      expect(log).toContain(`GEN_MISMATCH_SKIP: session=${s}`);
      expect(log).toContain("phase=SWARM");
      expect(log).toContain(`file=spec-stale-${s}-gen1.md`);
      expect(log).toContain("fileGen=1");
      expect(log).toContain("activeGen=0");
      expect(log).toContain("reason=gen-mismatch");
      expect(log).toContain("promoted=false");
    });

    it("a plan KD without a parseable registry blocks DECOMPOSE with an always-on record", async () => {
      const s = sid("r006-decompose-plan-only");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createFreshKD(`plan-only-${s}.md`);
      try { rmSync(logPath); } catch (_) {}

      for (let i = 0; i < 2; i++) {
        const advanced = await withDebugOff(() =>
          hooks.checkDiskAdvancement(s, hooks.STATES.DECOMPOSE, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
        );
        expect(advanced).toBe(false);
      }
      const log = readLogQuiet();
      expect(countRecords(log, "DECOMPOSE_GATE_BLOCKED")).toBe(1);
      expect(log).toContain(`DECOMPOSE_GATE_BLOCKED: session=${s}`);
      expect(log).toContain("phase=DECOMPOSE");
      expect(log).toContain("plan=true");
      expect(log).toContain("milestones=false");
      expect(log).toContain("registryParses=false");
      expect(log).toContain("promoted=false");
    });

    it("a subagent write that cannot advance the parent records the refusal always-on", async () => {
      const s = await seedSwarmSession("r006-postwrite-blocked");
      createRegistry(s, [["M1", "checked-off"], ["M2", "in-progress"]]);
      createKD(`impl-M1-feature-${s}.md`);

      // The artisan writes an impl KD whose filename names no open row, so the
      // landed write leaves the parent's gate exactly as it found it.
      const artisan = sid("r006-postwrite-blocked-art");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      await hooks["tool.execute.before"](
        { tool: "write", sessionID: artisan, callID: "c1" },
        { args: { filePath: `knowledge/impl-M3-mismatch-${s}.md`, content: liveImplKD() } }
      );
      createKD(`impl-M3-mismatch-${s}.md`);
      try { rmSync(logPath); } catch (_) {}

      await withDebugOff(() =>
        hooks["tool.execute.after"](
          { tool: "write", sessionID: artisan, callID: "c1" },
          { output: "done", title: "impl" }
        )
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const log = readLogQuiet();
      expect(countRecords(log, "POST_WRITE_BLOCKED")).toBe(1);
      expect(log).toContain(`POST_WRITE_BLOCKED: session=${s}`);
      expect(log).toContain("phase=SWARM");
      expect(log).toContain("reason=swarm-gate-not-passed");
      expect(log).toContain("promoted=false");
    });

    it("a FAIL verdict records its evaluation outcome always-on, naming the regression it applied", async () => {
      const s = await seedVerifySession("r006-fail-verdict");
      createKD(`review-fail-${s}.md`, reviewKD("FAIL", "impl-M1 defect", "", ["M1"]));
      try { rmSync(logPath); } catch (_) {}

      // Driven through the before-hook so the regression handler is wired — the
      // record then names the regression the FAIL verdict applied, which the
      // reopen records only mention per cited row.
      await withDebugOff(() =>
        hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        )
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const log = readLogQuiet();
      expect(countRecords(log, "VERDICT_FAIL_EVALUATED")).toBe(1);
      expect(log).toContain(`VERDICT_FAIL_EVALUATED: session=${s}`);
      expect(log).toContain("phase=VERIFY");
      expect(log).toContain(`review=review-fail-${s}.md`);
      expect(log).toContain("regressed=true");
      expect(log).toContain("reason=fail-regression-applied");
      expect(log).toContain("promoted=false");
    });
  });

  // Review independence: a PASS review and the impl KD it accepts must not
  // share an author. The comparison keys on the newest impl KD — the artifact
  // the fresh-PASS rule already reads — so one named artifact decides it.
  describe("review independence on the PASS path", () => {
    function countRecords(log, token) {
      const pattern = new RegExp(`^\\[[^\\]]+\\] \\[protocol-gate\\] ${token}:`, "gm");
      return (log.match(pattern) || []).length;
    }

    async function withDebugOff(fn) {
      const prior = process.env.PROTOCOL_GATE_DEBUG;
      delete process.env.PROTOCOL_GATE_DEBUG;
      try { return await fn(); } finally {
        if (prior === undefined) delete process.env.PROTOCOL_GATE_DEBUG;
        else process.env.PROTOCOL_GATE_DEBUG = prior;
      }
    }

    function seedVerifySession(s) {
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-feature-${s}.md`);
    }

    // Rewrites the fixture's single frontmatter author line; `undefined` drops
    // it, which is the KD written without an author field.
    function withAuthor(content, author) {
      return author === undefined
        ? content.replace(/^author: .*$\n/m, "")
        : content.replace(/^author: .*$/m, `author: ${author}`);
    }

    it("a PASS is refused when the reviewer authored the accepted impl KD", async () => {
      const s = sid("m9-author-equal");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      seedVerifySession(s);
      createKD(`review-pass-${s}.md`, withAuthor(reviewKD("PASS"), "Artisan"));
      try { rmSync(logPath); } catch (_) {}

      const advanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(advanced).toBe(false);
      const log = readFileSync(logPath, "utf8");
      expect(countRecords(log, "VERDICT_AUTHOR_CONFLICT")).toBe(1);
      // The record names both artifacts compared.
      expect(log).toContain(`review-pass-${s}.md`);
      expect(log).toContain(`impl-M1-feature-${s}.md`);

      // The gate re-evaluates on every lifecycle tool call; an unchanged
      // author pair is one condition, so it writes one record.
      await withDebugOff(() =>
        hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(countRecords(readFileSync(logPath, "utf8"), "VERDICT_AUTHOR_CONFLICT")).toBe(1);
    });

    it("a review by a different author advances unchanged", async () => {
      const s = sid("m9-author-differs");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      seedVerifySession(s);
      createKD(`review-pass-${s}.md`, reviewKD("PASS"));
      try { rmSync(logPath); } catch (_) {}

      const advanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      expect(advanced).toBe(true);
      // An advancing evaluation under the debug flag off writes no log line at
      // all, so the log may not exist yet.
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      expect(countRecords(log, "VERDICT_AUTHOR_CONFLICT")).toBe(0);
      expect(countRecords(log, "VERDICT_AUTHOR_UNKNOWN")).toBe(0);
    });

    it("an absent author is recorded as unknown and does not refuse the PASS", async () => {
      const s = sid("m9-author-absent");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      seedVerifySession(s);
      createKD(`review-pass-${s}.md`, withAuthor(reviewKD("PASS"), undefined));
      try { rmSync(logPath); } catch (_) {}

      const advanced = await withDebugOff(() =>
        hooks.checkDiskAdvancement(s, hooks.STATES.VERIFY, hooks.sessionPhaseMap, hooks.swarmDispatchCount)
      );
      // Absence is not equality: the pair is uncomparable, so the PASS stands
      // and the gap is visible in the log rather than silently accepted.
      expect(advanced).toBe(true);
      const log = readFileSync(logPath, "utf8");
      expect(countRecords(log, "VERDICT_AUTHOR_UNKNOWN")).toBe(1);
      expect(countRecords(log, "VERDICT_AUTHOR_CONFLICT")).toBe(0);
      expect(log).toContain(`review-pass-${s}.md`);
    });
  });

  describe("verdict-aware PREFLIGHT gate", () => {
    it("an escalation preflight KD blocks advancement past PREFLIGHT", async () => {
      const s = sid("preflight-escalation");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`preflight-collision-${s}.md`, preflightKD("ESCALATION"));
      try { rmSync(logPath); } catch (_) {}
      await tick(s, "c1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.PREFLIGHT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
      const log = readFileSync(logPath, "utf8");
      expect(log).toContain(`Disk check PREFLIGHT: newest=preflight-collision-${s}.md verdict=ESCALATION → false`);
    });

    it("a preflight KD without a verdict field blocks advancement", async () => {
      const s = sid("preflight-legacy");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`preflight-legacy-${s}.md`, genericKD("## Verification\n\n- preflight evidence without a verdict field\n"));
      try { rmSync(logPath); } catch (_) {}
      await tick(s, "c1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.PREFLIGHT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
      const log = readFileSync(logPath, "utf8");
      expect(log).toContain(`Disk check PREFLIGHT: newest=preflight-legacy-${s}.md verdict=MISSING → false`);
    });

    it("an unreadable verdict value blocks advancement", async () => {
      const s = sid("preflight-garbled");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`preflight-garbled-${s}.md`, preflightKD("MAYBE"));
      await tick(s, "c1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.PREFLIGHT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
    });

    it("a lowercase verdict value blocks advancement", async () => {
      const s = sid("preflight-lowercase");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`preflight-lowercase-${s}.md`, preflightKD("pass"));
      await tick(s, "c1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      expect(hooks.checkDiskAdvancement(s, hooks.STATES.PREFLIGHT, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);
    });

    it("a PASS preflight KD advances PREFLIGHT to EXPLORE", async () => {
      const s = sid("preflight-pass");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`preflight-ready-${s}.md`, preflightKD("PASS"));
      try { rmSync(logPath); } catch (_) {}
      await tick(s, "c1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      const log = readFileSync(logPath, "utf8");
      expect(log).toContain(`Disk check PREFLIGHT: newest=preflight-ready-${s}.md verdict=PASS → true`);
    });

    it("the newest preflight KD wins over an older one", async () => {
      const s = sid("preflight-newest");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`preflight-older-${s}.md`, preflightKD("ESCALATION"));
      createKD(`preflight-newer-${s}.md`, preflightKD("PASS"));
      utimesSync(join(knowledgeDir, `preflight-newer-${s}.md`), new Date(), new Date(Date.now() + 5000));
      await tick(s, "c1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
    });

    it("a stale PASS KD holds the override while a fresh PASS completes the hop back to origin", async () => {
      const s = sid("preflight-override");
      await initOverseer(s);
      createKD(`preflight-old-${s}.md`, preflightKD("PASS"));
      const aged = new Date(Date.now() - 10000);
      utimesSync(join(knowledgeDir, `preflight-old-${s}.md`), aged, aged);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "PREFLIGHT" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);

      try { rmSync(logPath); } catch (_) {}
      await tick(s, "o1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      expect(readFileSync(logPath, "utf8")).toContain(`PREFLIGHT_STALE_UNDER_OVERRIDE: session=${s} preflight=preflight-old-${s}.md`);

      createFreshKD(`preflight-fresh-${s}.md`, preflightKD("PASS"));
      await tick(s, "o2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });
  });

  describe("M2 protocol-gate fixes (cycle reset / superseded evidence / SWARM watchdog)", () => {
    // Captures the loud channel (file-based, gated behind PROTOCOL_GATE_DEBUG).
    function readLoudLog() {
      try { return readFileSync(logPath, "utf8"); } catch (_) { return ""; }
    }

    it("the per-target-phase cycle counter resets on a successful forward advance — a 4th regression after the advance does not throw CYCLE_LIMIT_EXCEEDED", async () => {
      const s = sid("r004-reset");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      // Three FAIL regressions to SWARM — the cap is not yet exceeded.
      for (let i = 1; i <= 3; i++) {
        createKD(`review-cycle${i}-${s}.md`, reviewKD("FAIL", "impl-M1 defect", "", ["M1"]));
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: `c${i}` },
          { args: { pattern: "knowledge/*.md" } }
        );
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        // Drive the phase back to VERIFY for the next fix cycle.
        hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      }
      expect(hooks.cycleMap.get(s)[hooks.STATES.SWARM]).toBe(3);

      // A genuine SWARM→VERIFY forward advance (all milestones checked-off
      // with impl KDs on disk) resets the SWARM cycle counter.
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-fix-${s}.md`);
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "adv" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      expect(hooks.cycleMap.get(s)[hooks.STATES.SWARM]).toBeUndefined();

      // A 4th regression after the successful advance does not throw — the
      // counter restarted at 1.
      createKD(`review-cycle4-${s}.md`, reviewKD("FAIL", "impl-M1 defect", "", ["M1"]));
      const err = await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c4" },
        { args: { pattern: "knowledge/*.md" } }
      ).then(() => null, e => e);
      expect(err).toBeNull();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.cycleMap.get(s)[hooks.STATES.SWARM]).toBe(1);
    });

    it("a SWARM phase whose only impl evidence is superseded files does not regress to DECOMPOSE", async () => {
      const s = sid("r005-superseded");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // Earlier-phase evidence (plan KD) so a regression WOULD fire without
      // the fix — a missing SWARM KD would walk back to DECOMPOSE.
      createKD(`plan-evidence-${s}.md`);
      // The only impl evidence for the current session is superseded files
      // (generation-scoped and legacy variants).
      createKD(`impl-M1-old-${s}.md.superseded.md`);
      createKD(`impl-M2-old-${s}-gen1.md.superseded.md`);

      const regressed = hooks.checkPhaseStateConsistency(
        s, hooks.STATES.SWARM, hooks.sessionPhaseMap,
        hooks.saveState, hooks.diskCheckFailures, hooks.phaseRedispatchCount, hooks.swarmDispatchCount,
        hooks.inFlightDispatches, hooks.freshAdvancement
      );
      expect(regressed).toBe(false);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);

      // Control: without the superseded evidence the same scan regresses to
      // DECOMPOSE — proving the superseded probe is what prevents regression.
      const s2 = sid("r005-control");
      await initOverseer(s2);
      hooks.sessionPhaseMap.set(s2, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s2}:sid`, s2);
      createKD(`plan-evidence-${s2}.md`);
      const regressedControl = hooks.checkPhaseStateConsistency(
        s2, hooks.STATES.SWARM, hooks.sessionPhaseMap,
        hooks.saveState, hooks.diskCheckFailures, hooks.phaseRedispatchCount, hooks.swarmDispatchCount,
        hooks.inFlightDispatches, hooks.freshAdvancement
      );
      expect(regressedControl).toBe(true);
      expect(hooks.sessionPhaseMap.get(s2)).toBe(hooks.STATES.DECOMPOSE);
    });

    it("the shared .superseded.md evidence predicates stay unchanged (MEM-212)", () => {
      const s = sid("r005-pred");
      // matchesSessionKD (generation-scoped) rejects superseded filenames.
      expect(hooks.matchesSessionKD(`impl-M2-x-${s}-gen1.md.superseded.md`, s, 1)).toBe(false);
      expect(hooks.matchesSessionKD(`impl-M2-x-${s}.md.superseded.md`, s, 0)).toBe(false);
      // matchesSessionKDAnyGeneration rejects superseded filenames.
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}-gen1.md.superseded.md`, s)).toBe(false);
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}.md.superseded.md`, s)).toBe(false);
      // Control: the un-superseded forms still match.
      expect(hooks.matchesSessionKD(`impl-M2-x-${s}-gen1.md`, s, 1)).toBe(true);
      expect(hooks.matchesSessionKD(`impl-M2-x-${s}.md`, s, 0)).toBe(true);
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}-gen1.md`, s)).toBe(true);
      expect(hooks.matchesSessionKDAnyGeneration(`impl-M2-x-${s}.md`, s)).toBe(true);
    });

    it("a blocked SWARM dispatch is recoverable via the watchdog without a manual /phase override", async () => {
      const s = sid("r006-watchdog");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        // Three blocked dispatches (wrong agent) — each throws WRONG_AGENT.
        for (let i = 1; i <= 3; i++) {
          const err = await hooks["tool.execute.before"](
            { tool: "task", sessionID: s, callID: `b${i}` },
            { args: { subagent_type: "inspector", prompt: "DISPATCH TO: inspector\nMODE: verify" } }
          ).then(() => null, e => e);
          expect(err).toBeInstanceOf(Error);
          expect(err.code).toBe("WRONG_AGENT");
        }
        // The watchdog fired at the threshold — loud diagnostic + counter reset.
        const log = readLoudLog();
        expect(log).toContain("SAFETY_STUCK");
        expect(log).toContain("blocked SWARM dispatches");
        expect(hooks.blockedDispatchCount.get(s)).toBeUndefined();
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("logs stalled SWARM dispatches to the log file without emitting to stderr", async () => {
      const s = sid("ac2-warn");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        // Path C: 10 tool calls without the expected KD → warn() "SWARM stalled".
        hooks.pendingVerification.set(s, { expectedPrefixes: ["impl"], toolType: "task", timestamp: Date.now(), toolCalls: 0 });
        hooks.pendingVerificationToolCount.set(s, 9);
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c10" },
          { args: { pattern: "knowledge/*.md" } }
        );
        let log = readLoudLog();
        expect(log).toContain("SWARM stalled");
        expect(log).toContain("10 tool calls");
        expect(log).toContain("impl");

        // Path A: 15 tool calls → pendingVerification force-advance marks the
        // stuck milestone failed and warn() "SWARM_STALLED" lists it.
        hooks.pendingVerification.set(s, { expectedPrefixes: ["impl"], toolType: "task", timestamp: Date.now(), toolCalls: 0 });
        hooks.pendingVerificationToolCount.set(s, 14);
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c15" },
          { args: { pattern: "knowledge/*.md" } }
        );
        log = readLoudLog();
        expect(log).toContain("SWARM_STALLED");
        expect(log).toContain("M1");
        expect(log).toContain("15 tool calls");
        expect(log).toContain("gate stays in SWARM");

        // Diagnostics are file-only — no stderr emission bleeds into the prompt.
        expect(stderrSpy).not.toHaveBeenCalled();
      } finally {
        stderrSpy.mockRestore();
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });
  });

  describe("verdict freshness and fix-cycle regression", () => {
    it("a: a consumed FAIL does not regress again on a fix cycle — only a re-emitted verdict regresses", async () => {
      const s = sid("i46a");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-v1-${s}.md`);
      const reviewName = `review-fail-${s}.md`;
      createKD(reviewName, reviewKD("FAIL", "impl-M1 defect", "", ["M1"]));

      // First evaluation regresses VERIFY→SWARM and records the guard.
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const firstGuard = hooks.verdictRegressedKDs.get(s);
      expect(firstGuard.kdFilename).toBe(reviewName);

      // Re-advance to VERIFY. A fix cycle lands AFTER regressedAt — the
      // consumed verdict stays consumed: no second regression, no reopen.
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      createKD(`impl-M1-v2-${s}.md`);
      utimesSync(join(knowledgeDir, `impl-M1-v2-${s}.md`), new Date(), new Date(Date.now() + 5000));

      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c2" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      expect(hooks.verdictRegressedKDs.get(s).regressedAt).toBe(firstGuard.regressedAt);

      // The Inspector re-emits the verdict (same filename, rewritten after
      // the regression) — new information, so it regresses again.
      utimesSync(join(knowledgeDir, reviewName), new Date(), new Date(Date.now() + 10000));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c3" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.verdictRegressedKDs.get(s).regressedAt).toBeGreaterThan(firstGuard.regressedAt);
    });

    it("b: a stale PASS verdict KD does not advance VERIFY; a fresh PASS advances", async () => {
      const s = sid("i46b");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      // The review lands BEFORE the fix: the PASS is stale relative to the
      // newest impl KD (a fix cycle landed after the review).
      const reviewName = `review-pass-${s}.md`;
      createKD(reviewName, reviewKD("PASS"));
      createKD(`impl-M1-after-${s}.md`);
      utimesSync(join(knowledgeDir, `impl-M1-after-${s}.md`), new Date(), new Date(Date.now() + 5000));

      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY); // stale PASS blocked

      // A fresh review (newer than the newest impl KD) advances.
      utimesSync(join(knowledgeDir, reviewName), new Date(), new Date(Date.now() + 10000));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c2" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXTRACT);
    });

    it("c: a MISSING verdict is blocked (never treated as PASS)", async () => {
      const s = sid("i46c");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`review-noverdict-${s}.md`, "test content");
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      expect(hooks.verdictRegressedKDs.has(s)).toBe(false);
    });

    it("d: /phase forward advance is blocked while the newest verdict is FAIL", async () => {
      const s = sid("i46d");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "in-progress"]]);
      // Pin the override at VERIFY, then a FRESH FAIL review lands after the
      // override's since marker.
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "VERIFY" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      createFreshKD(`review-fail-${s}.md`, reviewKD("FAIL", "impl-M1 defect", "", ["M1"]));

      // No forward advance while the newest verdict is FAIL — the override
      // evaluates the verdict after freshness, and the FAIL regresses to SWARM.
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
    });
  });

  describe("scoped milestone reopen + malformed-FAIL", () => {
    // Parses the registry's machine-readable YAML block back into row states.
    function regressedRegistryRows(s) {
      const content = readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
      const rows = {};
      const re = /^\s*([A-Za-z0-9_-]+):\s*([A-Za-z-]+)\s*$/gm;
      let m;
      while ((m = re.exec(content)) !== null) rows[m[1]] = m[2];
      return rows;
    }

    it("a: a single-target FAIL reopens only the named row", async () => {
      const s = sid("i49a");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
      createKD(`review-fail-${s}.md`, reviewKD("FAIL", "impl-M2-resume-hint is broken", "", ["M2"]));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const rows = regressedRegistryRows(s);
      expect(rows.M2).toBe("in-progress");
      expect(rows.M1).toBe("checked-off");
      expect(rows.M3).toBe("checked-off");
    });

    it("b: a multi-target FAIL reopens only the named rows", async () => {
      const s = sid("i49b");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"], ["M4", "checked-off"]]);
      createKD(`review-fail-${s}.md`, reviewKD("FAIL", "M2 and M3 fail", "", ["M2", "M3"]));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const rows = regressedRegistryRows(s);
      expect(rows.M2).toBe("in-progress");
      expect(rows.M3).toBe("in-progress");
      expect(rows.M1).toBe("checked-off");
      expect(rows.M4).toBe("checked-off");
    });

    it("c: a FAIL carrying no target is refused — no regress, no reopen, no advance", async () => {
      const s = sid("i49c");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"]]);
      createKD(`review-fail-${s}.md`, reviewKD("FAIL", "no milestone tokens here"));
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Blocked in VERIFY: no regression, no reopen, no forward advance, and
        // the refusal names the missing field rather than passing silently.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        expect(hooks.verdictRegressedKDs.has(s)).toBe(false);
        const rows = regressedRegistryRows(s);
        expect(rows.M1).toBe("checked-off");
        expect(rows.M2).toBe("checked-off");
        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("REOPEN_TARGET_INVALID");
        expect(log).toContain("reason=no-reopen-target");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("d: FAIL with a References section listing all impl KDs reopens ONLY the named rows (regression)", async () => {
      const s = sid("i49d");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
      // The field names ONLY M1, but the review KD's References section lists
      // ALL impl KDs (standard Inspector practice — the artifacts reviewed).
      // Those `impl-<milestone-id>-` path tokens are provenance, not targets:
      // the reopen must stay scoped to M1.
      createKD(
        `review-fail-${s}.md`,
        `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
reopen_target: [M1]
---

# REVIEW: test

## Verdict

FAIL

## Review Findings

### F001: defect

- **Milestone citation**: impl-M1-short-term-store
- **Status**: FAIL

### Traceability Matrix

| Req ID | Plan Step | Artifact                 | Test/Check | Status |
| ------ | --------- | ------------------------ | ---------- | ------ |
| R001   | P001      | impl-M1-short-term-store | test       | FAIL   |

## Audit

### Scope

audited

## References

- \`knowledge/impl-M1-short-term-store-${s}.md\` — M1 impl
- \`knowledge/impl-M2-resume-hint-${s}.md\` — M2 impl
- \`knowledge/impl-M3-promotion-${s}.md\` — M3 impl
`
      );
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const rows = regressedRegistryRows(s);
      expect(rows.M1).toBe("in-progress");
      expect(rows.M2).toBe("checked-off");
      expect(rows.M3).toBe("checked-off");
    });

    it("a target-driven reopen names the review KD in a loud diagnostic", async () => {
      const s = sid("i49-reopen-diag");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`review-fail-${s}.md`, reviewKD("FAIL", "impl-M1-short-term-store has a defect", "", ["M1"]));

      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("REOPEN:");
        expect(log).toContain("M1");
        expect(log).toContain(`review-fail-${s}.md`);
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
      expect(regressedRegistryRows(s).M1).toBe("in-progress");
    });

    it("d: unrelated checked-off rows stay checked-off across repeated FAIL evaluations", async () => {
      const s = sid("i49d");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"]]);
      createKD(`review-fail-${s}.md`, reviewKD("FAIL", "impl-M1 defect", "", ["M1"]));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      let rows = regressedRegistryRows(s);
      expect(rows.M1).toBe("in-progress");
      expect(rows.M2).toBe("checked-off");

      // A fix cycle lands and the same unchanged FAIL KD re-evaluates — the
      // consumed verdict stays consumed, so still only the cited row is open
      // and no second regression fires.
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      createKD(`impl-M1-fix-${s}.md`);
      utimesSync(join(knowledgeDir, `impl-M1-fix-${s}.md`), new Date(), new Date(Date.now() + 5000));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c2" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      rows = regressedRegistryRows(s);
      expect(rows.M1).toBe("in-progress"); // still only the cited row
      expect(rows.M2).toBe("checked-off");
    });

    describe("template-conformant Review Findings header regression", () => {
      // The retired citation scan matched a `## Review Findings` subsection
      // header; the reopen target now lives in frontmatter, so the header shape
      // no longer decides anything. The gate-level cases below keep the
      // behaviour the old parser tests protected — a template-shaped review
      // reopens exactly what its field names — and pin the extractor's
      // retirement.

      it("a template-conformant merged FAIL review (Review Findings + Audit sections) reopens exactly the named row", async () => {
        const s = sid("f001-gate-template");
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
        // Full template shape: the traceability matrix lives INSIDE Review
        // Findings (template SKILL.md:57-62) and the Audit section follows. The
        // field names M2; the matrix's PASS row and the audit prose name
        // nothing, so neither widens the reopen set.
        createKD(
          `review-fail-${s}.md`,
          `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
reopen_target: [M2]
---

# REVIEW: test

## Verdict

FAIL

## Review Findings

### F001: defect

- **Milestone citation**: M2
- **Status**: FAIL

### Traceability Matrix

| Req ID | Plan Step | Artifact | Test/Check | Status |
| ------ | --------- | -------- | ---------- | ------ |
| R001   | P001      | x        | test       | PASS   |

## Audit

### Scope

audited
`
        );
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        const rows = regressedRegistryRows(s);
        expect(rows.M2).toBe("in-progress");
        expect(rows.M1).toBe("checked-off");
        expect(rows.M3).toBe("checked-off");
      });

      it("gate-level fail-closed: a FAIL review with prose-only tokens and no field is refused — no regress, no reopen (swarm/99)", async () => {
        const s = sid("f001-gate-legacy");
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        createRegistry(s, [["M1", "checked-off"]]);
        createKD(
          `review-fail-${s}.md`,
          `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
---

# REVIEW: test

## Verdict

FAIL

## Findings

impl-M1-short-term-store has a defect
`
        );
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        // Prose is provenance, never a target: no `reopen_target` → the field
        // refusal, so the gate stays in VERIFY and the checked-off row is NOT
        // reopened.
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
        expect(hooks.verdictRegressedKDs.has(s)).toBe(false);
        expect(regressedRegistryRows(s).M1).toBe("checked-off");
        expect(readFileSync(logPath, "utf8")).toContain("reason=no-reopen-target");
      });

      it("a FAIL review with milestone tokens in PASS-row matrix cells reopens only the named row", async () => {
        const s = sid("f001-gate-matrix-guard");
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
        createKD(
          `review-fail-${s}.md`,
          `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
reopen_target: [M2]
---

# REVIEW: test

## Verdict

FAIL

## Review Findings

### F001: defect

- **Milestone citation**: M2
- **Status**: FAIL

### Traceability Matrix

| Req ID | Plan Step | Artifact                 | Test/Check | Status |
| ------ | --------- | ------------------------ | ---------- | ------ |
| R001   | P001      | impl-M1-short-term-store | test       | PASS   |
| R002   | P001      | impl-M3-promotion        | test       | PASS   |

## Audit

### Scope

audited
`
        );
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        const rows = regressedRegistryRows(s);
        expect(rows.M2).toBe("in-progress");
        expect(rows.M1).toBe("checked-off");
        expect(rows.M3).toBe("checked-off");
      });

      it("a FAIL naming only M1 does not reopen M2 when PASS findings' File fields reference impl-M2 paths", async () => {
        const s = sid("f001-fail-scoped-multi");
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
        hooks.sessionPhaseMap.set(`${s}:sid`, s);
        createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"]]);
        createKD(`impl-M1-feature-${s}.md`);
        createKD(`impl-M2-feature-${s}.md`);
        // The field names only M1; PASS findings' File fields reference
        // impl-M2 paths — those are provenance, and must not leak M2 into the
        // reopen set.
        createKD(
          `review-fail-${s}.md`,
          `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
reopen_target: [M1]
---

# REVIEW: test

## Verdict

FAIL

## Review Findings

### F001: defect

- **Milestone citation**: M1
- **Status**: FAIL

### F002: pass

- **File**: impl-M2-feature-${s}.md
- **Status**: PASS

### F003: pass

- **File**: impl-M2-other-${s}.md
- **Status**: PASS
`
        );
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: "c1" },
          { args: { pattern: "knowledge/*.md" } }
        );
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
        const rows = regressedRegistryRows(s);
        expect(rows.M1).toBe("in-progress");
        expect(rows.M2).toBe("checked-off");
        // M1's stale impl KD is superseded in place; M2's stays live.
        expect(existsSync(join(knowledgeDir, `impl-M1-feature-${s}.md`))).toBe(true);
        expect(existsSync(join(knowledgeDir, `impl-M1-feature-${s}.md.superseded.md`))).toBe(false);
        expect(readFileSync(join(knowledgeDir, `impl-M1-feature-${s}.md`), "utf8")).toContain("status: superseded");
        expect(existsSync(join(knowledgeDir, `impl-M2-feature-${s}.md`))).toBe(true);
        expect(existsSync(join(knowledgeDir, `impl-M2-feature-${s}.md.superseded.md`))).toBe(false);
      });
    });

    it("the field alone drives the reopen set — Verdict, matrix and Audit prose tokens stay inert", async () => {
      const s = sid("f001-scan-whole-kd");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M9", "checked-off"]]);
      createKD(
        `review-fail-${s}.md`,
        `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
reopen_target: [M2]
---

# REVIEW: test

## Verdict

FAIL

- **Milestone citation**: M2

## Review Findings

### F001: defect

The deficient milestone is named in the Verdict section above.

### Traceability Matrix

| Req ID | Plan Step | Artifact          | Test/Check | Status |
| ------ | --------- | ----------------- | ---------- | ------ |
| R001   | P001      | impl-M9-unrelated | test       | PASS   |

## Audit

### Scope

the audit re-run flagged milestone M1
`
      );
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const rows = regressedRegistryRows(s);
      expect(rows.M2).toBe("in-progress");
      expect(rows.M1).toBe("checked-off");
      expect(rows.M9).toBe("checked-off");
    });

    it("a FAIL review with M1/M2 tokens in excluded prose sections reopens ONLY the targeted M3 (swarm/99 live anomaly)", async () => {
      const s = sid("ac101-prose-leak");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
      // The review template's own prose sections carry literal example tokens
      // (Verdict Rules F7) and status prose — those are provenance, never
      // targets. The live swarm/99 anomaly: a FAIL whose prose named M1 and M2
      // reopened them as well. The field names M3 only.
      createKD(
        `review-fail-${s}.md`,
        `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
reopen_target: [M3]
---

# REVIEW: test

## Verdict

FAIL

## Verdict Rules

The template's own rules prose carries literal example tokens: impl-M1-short-term-store and M2 must never be treated as citations.

## Registry/Plan Consistency Note

M1 and M2 rows were consistent at review time.

## Test Results

impl-M1-short-term-store tests: 12 passed. M2 tests: 3 passed.

## Pass Rate

M1: 100%. M2: 100%.

## Process Friction

No friction observed for M1 or M2.

## Review Findings

### F001: defect

- **Milestone citation**: M3
- **Status**: FAIL
`
      );
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const rows = regressedRegistryRows(s);
      expect(rows.M3).toBe("in-progress");
      expect(rows.M1).toBe("checked-off");
      expect(rows.M2).toBe("checked-off");
    });

    it("a FAIL audit finding targeting M3 reopens M3; a PASS audit finding referencing impl-M2 paths does not leak M2", async () => {
      const s = sid("ac105-audit-scope");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
      createKD(
        `review-fail-${s}.md`,
        `---
title: "REVIEW: test"
version: 1.0.0
status: draft
type: review
session_id: "ses_test"
author: Inspector
superseded_by: null
verdict: FAIL
reopen_target: [M3]
---

# REVIEW: test

## Verdict

FAIL

## Review Findings

### F001: defect

The defect details live in the Audit section below.

## Audit

### A001: audit finding

- **Milestone citation**: M3
- **Status**: FAIL

### A002: audit note

- **File**: impl-M2-resume-hint
- **Status**: PASS
`
      );
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      const rows = regressedRegistryRows(s);
      expect(rows.M3).toBe("in-progress");
      expect(rows.M1).toBe("checked-off");
      expect(rows.M2).toBe("checked-off");
    });

    it("the citation extractor is retired — frontmatter is the only target surface", () => {
      // FR-11: the FAIL-finding subsection scan and the `Milestone citation:`
      // prose parse left the module together. Exporting either again would
      // reintroduce a second, disagreeing target source.
      expect(hooks.extractMilestoneCitationsFromReviewKD).toBeUndefined();
      expect(typeof hooks.parseReopenTarget).toBe("function");
    });
  });

  describe("merged-KD advancement/regression asymmetry", () => {
    it("a single review KD advances on fresh PASS (no audit KD required)", async () => {
      const s = sid("merged-advance");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createKD(`review-pass-${s}.md`, reviewKD("PASS"));
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXTRACT);
    });

    it("regression side stays OR — a single review KD holds VERIFY without an unbounded VERIFY⇄SWARM loop", async () => {
      const s = sid("merged-hold");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // A MISSING-verdict review blocks advancement but must NOT
      // consistency-regress to SWARM — the regression-side OR holds the phase.
      createKD(`review-noverdict-${s}.md`, "test content");
      for (let i = 1; i <= 5; i++) {
        await hooks["tool.execute.before"](
          { tool: "glob", sessionID: s, callID: `c${i}` },
          { args: { pattern: "knowledge/*.md" } }
        );
        expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      }
    });
  });

  describe("SWARM→VERIFY observability", () => {
    // Drives a SWARM→VERIFY disk advancement for a session with all milestones
    // checked-off (registry rows + milestone-scoped impl KDs on disk).
    async function advanceSwarmToVerify(s) {
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"], ["M3", "checked-off"]]);
      createKD(`impl-M1-feature-${s}.md`);
      createKD(`impl-M2-feature-${s}.md`);
      createKD(`impl-M3-feature-${s}.md`);
      await hooks["tool.execute.before"](
        { tool: "glob", sessionID: s, callID: "c1" },
        { args: { pattern: "knowledge/*.md" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
    }

    it("the advancement site emits an explicit log line with the transition and SWARM gate evidence", async () => {
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        const s = sid("m4-log-401");
        await advanceSwarmToVerify(s);
        const log = readFileSync(logPath, "utf8");
        expect(log).toContain("Disk advancement: SWARM → VERIFY (all milestones checked-off: 3/3)");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
      }
    });

    it("the first systemTransform after advancement injects the phase-transition announcement", async () => {
      const s = sid("m4-ann-402");
      await advanceSwarmToVerify(s);

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      const system = output.system.join("\n");
      expect(system).toContain("[Protocol Gate]");
      expect(system).toContain("Phase auto-advanced");
      expect(system).toContain("SWARM → VERIFY");
      expect(system).toContain("all milestones checked-off: 3/3");
      // One-shot consumption — the recorded entry is deleted in the same transform
      expect(hooks.advancementAnnouncements.has(s)).toBe(false);
    });

    it("the announcement is one-shot — never repeats across a second transform without a new advancement", async () => {
      const s = sid("m4-ann-403");
      await advanceSwarmToVerify(s);

      const first = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, first);
      expect(first.system.join("\n")).toContain("Phase auto-advanced");

      const second = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, second);
      expect(second.system.join("\n")).not.toContain("Phase auto-advanced");

      const all = [...first.system, ...second.system].join("\n");
      const occurrences = all.split("[Protocol Gate] Phase auto-advanced:").length - 1;
      expect(occurrences).toBe(1);
    });

    it("no announcement is emitted for non-overseer sessions", async () => {
      const artisan = sid("m4-ann-405");
      await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
      // Defense in depth: even a manually-seeded entry must never surface for a
      // non-overseer session (systemTransform early-returns before reading it).
      hooks.advancementAnnouncements.set(artisan, { from: "SWARM", to: "VERIFY", reason: "all milestones checked-off: 1/1" });

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      expect(output.system.join("\n")).not.toContain("Phase auto-advanced");
    });
  });

  describe("stale advancement announcement cleared on /phase override and backward transition", () => {
    // Drives EXPLORE → INVESTIGATE through the real disk-advancement path so
    // the one-shot announcement is set by the gate itself, not seeded.
    async function advanceExploreToInvestigate(s) {
      await initOverseer(s);
      await tick(s, "c1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      createKD(`intent-a-${s}.md`);
      await tick(s, "c2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      createKD(`preflight-a-${s}.md`, preflightKD("PASS"));
      await tick(s, "c3"); // PREFLIGHT skip consumed
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      await tick(s, "c4");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      createKD(`exploration-a-${s}.md`);
      await tick(s, "c5");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INVESTIGATE);
      expect(hooks.advancementAnnouncements.has(s)).toBe(true);
    }

    it("/phase deletes the pending announcement for every valid invocation", async () => {
      const s = sid("f1-ac001");
      await advanceExploreToInvestigate(s);

      const output = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "EXPLORE" }, output);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.advancementAnnouncements.has(s)).toBe(false);
    });

    it("after /phase, the next systemTransform carries no stale auto-advanced announcement", async () => {
      const s = sid("f1-ac002");
      await advanceExploreToInvestigate(s);

      const phaseOut = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "EXPLORE" }, phaseOut);

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      expect(output.system.join("\n")).not.toContain("Phase auto-advanced");
    });

    it("a backward transition deletes the pending announcement", async () => {
      const s = sid("f1-ac003");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.VERIFY);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // Seeded directly — no /phase in this test, so only the backward
      // transition (task dispatch with BACKWARD: true → handleBackwardTransition)
      // can clear the announcement.
      hooks.advancementAnnouncements.set(s, { from: "SWARM", to: "VERIFY", reason: "all milestones checked-off: 1/1" });

      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "b1" },
        { args: { prompt: "DISPATCH TO: artisan\nBACKWARD: true\nSCOPE: fix something", subagent_type: "artisan" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.advancementAnnouncements.has(s)).toBe(false);
    });

    it("the one-shot announcement still fires exactly once with no intervening override", async () => {
      const s = sid("f1-ac004");
      await advanceExploreToInvestigate(s);

      const first = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, first);
      expect(first.system.join("\n")).toContain("Phase auto-advanced: EXPLORE → INVESTIGATE");
      expect(hooks.advancementAnnouncements.has(s)).toBe(false);

      const second = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, second);
      expect(second.system.join("\n")).not.toContain("Phase auto-advanced");

      const all = [...first.system, ...second.system].join("\n");
      const occurrences = all.split("[Protocol Gate] Phase auto-advanced:").length - 1;
      expect(occurrences).toBe(1);
    });
  });

  it("GENERATION falls back to the protocol-gate state file when the prompt omits GENERATION", async () => {
    // The delegation-gate GENERATION fallback reads PROTOCOL_GATE_STATE_DIR at
    // call time — this suite's temp stateDir is that dir, so the real
    // plugins/protocol-gate/.state is never touched and the two suites cannot
    // race on it.
    const delegationHooks = await delegationPlugin.server({}, {});
    const s = sid("dg-fbk");
    writeFileSync(statePath(s), JSON.stringify({ phase: 3, generation: 4, sid: s, timestamp: Date.now() }));

    const prompt = `AGENT: artisan
MODE: swarm
INTENT KD: knowledge/intent-foo.md
SESSION DATE: 2026-07-15
SESSION ID: ${s}
MILESTONE ID: M1
SCOPE: Implement feature X
RESULT KD: knowledge/impl-M1-foo-${s}.md`;

    const output = { args: { prompt } };
    await delegationHooks["tool.execute.before"]({ tool: "task", sessionID: s, callID: "c1" }, output);

    // The debug writes from this cross-plugin invocation (DELEGATION_GATE_DEBUG
    // is asserted in beforeAll) must land in the suite's temp log dir — never in
    // the real delegation-gate log file. If the temp log exists, the redirect held.
    expect(existsSync(join(delegationLogDir, "delegation-gate.log"))).toBe(true);

    expect(output.args.prompt).toContain("GENERATION: 4");
    expect(output.args.prompt).toContain("knowledge/impl-<milestone-id>-<descriptive-name>-<session_id>-gen4.md");
    expect(output.args.description).toContain("knowledge/impl-<milestone-id>-<name>-<session_id>-gen4.md");
  });

  describe("sticky /phase override", () => {
    // Ages a KD so its mtime predates a subsequent /phase override — stale
    // evidence must never satisfy the override freshness contract (mtime >= since).
    // utimesSync treats numeric timestamps as SECONDS since epoch, so Date
    // objects are required for millisecond-precision backdating (EINVAL-adjacent
    // far-future mtimes would otherwise make every KD look fresh).
    function ageKD(filename, msBack = 10000) {
      const when = new Date(Date.now() - msBack);
      utimesSync(join(knowledgeDir, filename), when, when);
    }

    it("a pre-existing same-session preflight KD does not advance a /phase PREFLIGHT override", async () => {
      const s = sid("ac006-override");
      await initOverseer(s);
      // Pre-existing preflight + exploration KDs (same session, gen 0) — the
      // exact stale-evidence scenario that used to undo the override.
      createKD(`preflight-old-${s}.md`, preflightKD("PASS"));
      createKD(`exploration-old-${s}.md`);
      ageKD(`preflight-old-${s}.md`);
      ageKD(`exploration-old-${s}.md`);

      // At INVESTIGATE (4), override to PREFLIGHT (2).
      hooks.sessionPhaseMap.set(s, hooks.STATES.INVESTIGATE);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "PREFLIGHT" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phase).toBe(hooks.STATES.PREFLIGHT);
      expect(typeof marker.since).toBe("number");
      // The marker is persisted in the state file.
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toEqual({ phase: hooks.STATES.PREFLIGHT, since: marker.since });

      // The next disk-check cycle must NOT advance — the preflight KD predates
      // the override and is not fresh evidence.
      await tick(s, "o1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
    });

    it("a fresh post-override KD returns the session to origin and clears the marker; normal disk-evidence advancement then resumes", async () => {
      const s = sid("ac007-override");
      await initOverseer(s);
      createKD(`preflight-old-${s}.md`, preflightKD("PASS"));
      createKD(`exploration-old-${s}.md`);
      ageKD(`preflight-old-${s}.md`);
      ageKD(`exploration-old-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "PREFLIGHT" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      await tick(s, "o1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);

      // A NEW preflight KD (mtime >= since) completes the pinned hop: the
      // session returns to its origin phase and the override marker clears.
      createFreshKD(`preflight-fresh-${s}.md`, preflightKD("PASS"));
      await tick(s, "o2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toBeUndefined();

      // Disk-evidence semantics resume once the marker clears: a fresh intent
      // KD moves INTENT → PREFLIGHT (the PREFLIGHT-entry tick is skipped by
      // design, giving the Overseer time to dispatch), the fresh preflight
      // PASS then reaches EXPLORE, and the pre-existing exploration KD
      // advances to INVESTIGATE.
      createFreshKD(`intent-resume-${s}.md`);
      await tick(s, "o3");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      await tick(s, "o4");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      await tick(s, "o5");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      await tick(s, "o6");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INVESTIGATE);
    });

    it("/phase EXPLORE from INTENT holds EXPLORE until a matching exploration KD is written", async () => {
      const s = sid("ac008-override");
      await initOverseer(s);
      await tick(s, "k1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "EXPLORE" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.EXPLORE);

      // No exploration KD exists — the gate must not advance earlier.
      await tick(s, "k2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

      // A matching exploration KD for the current session completes the hop —
      // the session returns to origin and the marker clears.
      createFreshKD(`exploration-override-${s}.md`);
      await tick(s, "k3");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("consistency never regresses the phase while the override is active", async () => {
      const s = sid("ac009-override");
      await initOverseer(s);
      // Earlier-lifecycle evidence (spec KD at ALIGN=5) so a regression WOULD
      // fire without the override — the walk-back matches phase-5 evidence.
      createKD(`spec-evidence-${s}.md`);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "SWARM" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);

      // With the override active at SWARM, a missing impl KD logs but never
      // regresses.
      const regressed = hooks.checkPhaseStateConsistency(
        s, hooks.STATES.SWARM, hooks.sessionPhaseMap,
        hooks.saveState, hooks.diskCheckFailures, hooks.phaseRedispatchCount, hooks.swarmDispatchCount,
        hooks.inFlightDispatches, hooks.freshAdvancement
      );
      expect(regressed).toBe(false);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);

      // Control: WITHOUT the override the same scan regresses to ALIGN —
      // proving the override is what prevents regression.
      hooks.sessionPhaseMap.delete(`${s}:overrideUntil`);
      const regressedWithout = hooks.checkPhaseStateConsistency(
        s, hooks.STATES.SWARM, hooks.sessionPhaseMap,
        hooks.saveState, hooks.diskCheckFailures, hooks.phaseRedispatchCount, hooks.swarmDispatchCount,
        hooks.inFlightDispatches, hooks.freshAdvancement
      );
      expect(regressedWithout).toBe(true);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
    });

    it("the override marker survives a mid-session restart and honors fresh evidence", async () => {
      const s = sid("ac010b-override");
      await initOverseer(s);
      createKD(`exploration-old-${s}.md`);
      ageKD(`exploration-old-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "EXPLORE" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);

      // Simulated mid-session restart: a fresh plugin instance restores the
      // phase AND the marker from the state file (reconcile restore).
      hooks = await pluginModule.server({}, {});
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`)).toEqual({ phase: hooks.STATES.EXPLORE, since: marker.since });

      // The aged exploration KD still cannot advance the restored override.
      await tick(s, "r1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

      // A fresh exploration KD completes the restored override hop — the
      // session returns to origin and the restored marker clears.
      createFreshKD(`exploration-fresh-${s}.md`);
      await tick(s, "r2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("a /phase DECOMPOSE override requires BOTH fresh plan and fresh milestones KDs", async () => {
      const s = sid("override-decompose");
      await initOverseer(s);
      createKD(`plan-old-${s}.md`);
      createKD(`milestones-old-${s}.md`, registryContent([["M1", "checked-off"]]));
      ageKD(`plan-old-${s}.md`);
      ageKD(`milestones-old-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "DECOMPOSE" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);

      // Both KDs pre-exist but are stale — no advancement under the override.
      await tick(s, "d1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);

      // A fresh plan alone still does not satisfy the dual-KD gate.
      createFreshKD(`plan-fresh-${s}.md`);
      await tick(s, "d2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);

      // A fresh milestones KD completes the dual-KD gate → the session returns
      // to origin and the marker clears.
      // The stale registry is removed first — a second milestones KD for the
      // same session/generation is a duplicate registry, which fails closed.
      removeKD(`milestones-old-${s}.md`);
      createFreshKD(`milestones-fresh-${s}.md`, registryContent([["M1", "checked-off"]]));
      await tick(s, "d3");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    // The gate must still gate. Both legs run on one anchor and on identical
    // registry bytes, and only the milestones mtime differs — so a green accept
    // leg cannot be an artifact of a different fixture, and the reject leg is
    // what proves freshness is still enforced rather than merely satisfied.
    it("the DECOMPOSE dual-KD gate accepts and rejects the same registry bytes on mtime alone", async () => {
      const s = sid("override-decompose-pair");
      const registry = registryContent([["M1", "checked-off"]]);
      await initOverseer(s);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "DECOMPOSE" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);

      // Reject leg: a fresh plan plus the registry aged past the anchor.
      createFreshKD(`plan-pair-${s}.md`);
      createKD(`milestones-pair-stale-${s}.md`, registry);
      ageKD(`milestones-pair-stale-${s}.md`);
      await tick(s, "pair-r1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.DECOMPOSE);

      // Accept leg: the stale registry goes first — a second registry for the
      // same session/generation is a duplicate, which fails closed — then the
      // same bytes land fresh and the dual-KD gate opens.
      removeKD(`milestones-pair-stale-${s}.md`);
      createFreshKD(`milestones-pair-fresh-${s}.md`, registry);
      await tick(s, "pair-a1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("a /phase SWARM override requires a FRESH milestone registry as evidence", async () => {
      const s = sid("override-swarm");
      await initOverseer(s);
      // Registry with all milestones checked-off + matching impl KD would
      // normally advance — but the registry predates the override.
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-old-${s}.md`);
      ageKD(`milestones-feature-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "SWARM" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);

      // The all-checked-off gate passes but the registry is stale → no advance.
      await tick(s, "sw1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);

      // A fresh registry write completes the override hop — the session
      // returns to origin and the marker clears.
      createFreshRegistry(s, [["M1", "checked-off"]]);
      await tick(s, "sw2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("a /phase VERIFY override requires the NEWEST review KD to be fresh", async () => {
      const s = sid("override-verify");
      await initOverseer(s);
      createKD(`review-old-${s}.md`);
      ageKD(`review-old-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "VERIFY" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);

      // The review KD is stale → the override holds VERIFY.
      await tick(s, "v1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);

      // A fresh PASS review KD completes the hop + clears: the merged surface
      // needs a single fresh review KD (no separate audit KD).
      createFreshKD(`review-fresh-${s}.md`, reviewKD("PASS"));
      await tick(s, "v2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("a new /phase invocation replaces the prior override marker", async () => {
      const s = sid("override-replace");
      await initOverseer(s);
      let out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "SWARM" }, out);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.SWARM);
      const firstSince = hooks.sessionPhaseMap.get(`${s}:overrideUntil`).since;

      out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "EXPLORE" }, out);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phase).toBe(hooks.STATES.EXPLORE);
      expect(marker.since).toBeGreaterThanOrEqual(firstSince);
      const persisted = JSON.parse(readFileSync(statePath(s), "utf8"));
      expect(persisted.overrideUntil).toEqual({ phase: hooks.STATES.EXPLORE, since: marker.since });
    });

    it("a backward transition clears the override marker", async () => {
      const s = sid("override-backward");
      await initOverseer(s);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "VERIFY" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.VERIFY);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.VERIFY);

      // VERIFY → SWARM via an artisan dispatch with BACKWARD: true.
      await hooks["tool.execute.before"](
        { tool: "task", sessionID: s, callID: "b1" },
        { args: { prompt: "DISPATCH TO: artisan\nBACKWARD: true\nSCOPE: fix something", subagent_type: "artisan" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toBeUndefined();
    });

    it("the REPORT lifecycle-end reset clears the override marker", async () => {
      const s = sid("override-report");
      await initOverseer(s);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "REPORT" }, out);
      // A pin onto REPORT completes the walk on arrival, so the marker never
      // survives the commit. The lifecycle-end reset still owns marker clearing
      // for a walk that reaches REPORT any other way — seed one to cover it.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.REPORT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      hooks.sessionPhaseMap.set(`${s}:overrideUntil`, { phase: hooks.STATES.REPORT, since: Date.now() });

      await hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "r1" },
        { args: { filePath: `knowledge/report-override-${s}.md`, content: "report" } }
      );
      expect(hooks.sessionPhaseMap.has(s)).toBe(false);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      const persisted = JSON.parse(readFileSync(statePath(s), "utf8"));
      expect(persisted.overrideUntil).toBeUndefined();
    });
  });

  describe("multi-phase /phase override", () => {
    it("parsePhaseArg accepts comma-separated and brace-enclosed ordered lists plus single-phase", () => {
      expect(hooks.parsePhaseArg("3")).toBe(hooks.STATES.EXPLORE);
      expect(hooks.parsePhaseArg("INTENT")).toBe(hooks.STATES.INTENT);
      expect(hooks.parsePhaseArg("3,4,5")).toEqual([3, 4, 5]);
      expect(hooks.parsePhaseArg("{3,4,5}")).toEqual([3, 4, 5]);
      expect(hooks.parsePhaseArg("{INTENT,PREFLIGHT}")).toEqual([1, 2]);
      expect(hooks.parsePhaseArg("99")).toBeNull();
      expect(hooks.parsePhaseArg("INVALID")).toBeNull();
      expect(hooks.parsePhaseArg("")).toBeNull();
      expect(hooks.parsePhaseArg("{3,4,5")).toBeNull();
    });

    it("/phase {3,4,5} from SWARM re-arms across hops, then returns to the origin phase it started from", async () => {
      const s = sid("ac007-multi");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{3,4,5}" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phases).toEqual([3, 4, 5]);
      expect(typeof marker.since).toBe("number");
      // The queue is persisted in the state file.
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toEqual({ phases: [3, 4, 5], since: marker.since });

      // No exploration KD yet — the override holds EXPLORE.
      await tick(s, "m1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

      // Fresh exploration KD advances EXPLORE → INVESTIGATE and re-arms to 4.
      createFreshKD(`exploration-fresh-${s}.md`);
      await tick(s, "m2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INVESTIGATE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([4, 5]);

      // Fresh analysis KD advances INVESTIGATE → ALIGN and re-arms to 5.
      createFreshKD(`analysis-fresh-${s}.md`);
      await tick(s, "m3");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([5]);

      // Fresh spec KD exhausts the queue. ALIGN (5) was the last named hop, so
      // the lifecycle returns to the phase the override started from — SWARM (7),
      // the pre-walk origin — rather than the serial DECOMPOSE (6).
      createFreshKD(`spec-fresh-${s}.md`);
      await tick(s, "m4");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toBeUndefined();
    });

    it("comma-separated syntax (3,4,5) works like the brace-enclosed form", async () => {
      const s = sid("comma-multi");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "3,4,5" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([3, 4, 5]);
    });

    it("/phase {5,4,3} from SWARM validates each hop against backwardTransitions", async () => {
      const s = sid("ac008-multi");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{5,4,3}" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([5, 4, 3]);
      expect(out.parts[0].text).toContain("override queue [5,4,3]");
    });

    it("/phase 3 from SWARM sets the legacy single-phase marker { phase, since }", async () => {
      const s = sid("ac009-multi");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "3" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phase).toBe(hooks.STATES.EXPLORE);
      expect(marker.phases).toBeUndefined();
      expect(typeof marker.since).toBe("number");
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toEqual({ phase: hooks.STATES.EXPLORE, since: marker.since });
    });

    it("/phase {3,4,5} from PREFLIGHT is accepted — a forward-ordered plan is the contract", async () => {
      const s = sid("ac010-multi");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{3,4,5}" }, out);
      expect(out.phaseError).toBeUndefined();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([3, 4, 5]);
    });

    it("the multi-phase queue is capped at 12 phases", async () => {
      // The parser accepts a 12-phase list (the cap boundary).
      const twelve = hooks.parsePhaseArg("{1,2,3,4,5,6,7,8,9,10,11,12}");
      expect(twelve).toHaveLength(12);

      // A 13-phase list containing the invalid phase number 13 is rejected at
      // parse time (phases are 0-12).
      expect(hooks.parsePhaseArg("{1,2,3,4,5,6,7,8,9,10,11,12,13}")).toBeNull();

      // The command handler rejects a 13-element list of VALID phases with the
      // length-cap error — the defensive cap fires before hop validation.
      const s = sid("ac011-multi");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{1,2,3,4,5,6,7,8,9,10,11,12,1}" }, out);
      expect(out.parts[0].text).toContain("too many phases");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("an ordered multi-hop walk is accepted while the scope and gate-type checks still fail closed", async () => {
      const s = sid("atomic-prevalidate");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);

      // A forward-ordered walk is the contract now — connectivity no longer
      // rejects it. The walk lands on the first named phase, and the pre-walk
      // scope + gate-type checks run on the same atomic path.
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{3,4,5}" }, out);
      expect(out.phaseError).toBeUndefined();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([3, 4, 5]);

      // The retained validator classes reject without touching state (the
      // connectivity parameter is inert — an ordered plan is accepted).
      const chain = { 3: [4], 4: [3, 5], 5: [4], 7: [3, 5] };
      expect(hooks.validateMultiPhaseWalk([3, 4, 5], 7, chain)).toBeNull();
      expect(hooks.validateMultiPhaseWalk([3, 4, 5], 7, chain, { toolAllowlist: { EXPLORE: ["subagent"] } }))
        .toEqual({ from: 3, to: 4, reason: "scope" });
      expect(hooks.validateMultiPhaseWalk([3, 4, 5], 7, chain, { gatePrefixes: { 3: ["exploration"] } }))
        .toEqual({ from: 3, to: 4, reason: "gate-type" });
    });

    it("a committed queue whose head never earns fresh evidence reports a wedged queue and rolls back on clear", async () => {
      const s = sid("atomic-stall");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const commitOut = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{3,4,5}" }, commitOut);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phases).toEqual([3, 4, 5]);

      // No exploration KD arrives — the head hop earns nothing; the tick holds.
      await tick(s, "w1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

      // Clearing the stalled queue surfaces the wedged-queue error and
      // restores the pre-walk snapshot taken at commit time.
      const clearOut = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "clear" }, clearOut);
      expect(clearOut.wedgeError).toEqual({ hop: hooks.STATES.EXPLORE, since: marker.since, safePoint: { phase: hooks.STATES.SWARM, marker: null } });
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toBeUndefined();
      const history = hooks.sessionPhaseMap.get(`${s}:overrideHistory`);
      expect(history[history.length - 1]).toMatchObject({ wedgedHop: hooks.STATES.EXPLORE, rolledBackTo: { phase: hooks.STATES.SWARM } });
    });

    it("a pre-existing state file with { phase, since } loads as a single-phase override", async () => {
      const s = sid("ac022-multi");
      const since = Date.now() - 5000;
      writeFileSync(statePath(s), JSON.stringify({ phase: 3, generation: 0, sid: s, timestamp: Date.now(), overrideUntil: { phase: 3, since } }));
      // Simulated restart: fresh plugin instance restores the legacy marker.
      hooks = await pluginModule.server({}, {});
      await initOverseer(s);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker).toEqual({ phase: 3, since });
      // The legacy marker resolves to a single-phase queue [3].
      expect(hooks.getOverrideTargetPhase(marker)).toBe(3);
    });
  });

  describe("multi-phase override forward plan and origin-return", () => {
    it("accepts a forward-ordered plan and lands on the first named phase", async () => {
      const s = sid("fwd-plan");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "1,5,6" }, out);
      expect(out.phaseError).toBeUndefined();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([1, 5, 6]);
      expect(out.parts[0].text).toContain("override queue [1,5,6]");
    });

    it("still accepts a forward single hop", async () => {
      const s = sid("fwd-single");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "3" }, out);
      expect(out.phaseError).toBeUndefined();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
    });

    it("advancing at the active head jumps to the next named phase, not currentPhase + 1", async () => {
      const s = sid("head-jump");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "3,5" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([3, 5]);

      createFreshKD(`exploration-fresh-${s}.md`);
      await tick(s, "j1");
      // Jump-to-next-named: EXPLORE (3) → ALIGN (5), never the serial INVESTIGATE (4).
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([5]);

      // The final named hop exhausts the queue and returns to the origin (SWARM).
      createFreshKD(`spec-fresh-${s}.md`);
      await tick(s, "j2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("traverses the user's worked example /phase 1,3,4,5,6 from SWARM, then returns to the origin", async () => {
      const s = sid("worked");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "1,3,4,5,6" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([1, 3, 4, 5, 6]);

      // The Overseer rewrites the intent KD → auto-advance straight to EXPLORE (3),
      // skipping PREFLIGHT (2): the next list entry is 3 and preflight's work is done.
      createFreshKD(`intent-fixed-${s}.md`);
      await tick(s, "w1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

      // Each subsequent named entry is reached in list order.
      createFreshKD(`exploration-fixed-${s}.md`);
      await tick(s, "w2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INVESTIGATE);

      createFreshKD(`analysis-fixed-${s}.md`);
      await tick(s, "w3");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);

      createFreshKD(`spec-fixed-${s}.md`);
      await tick(s, "w4");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.DECOMPOSE);

      // Only after the list is exhausted does it return to SWARM (7) — the phase
      // the override started from — never between hops.
      createFreshKD(`plan-fixed-${s}.md`);
      createFreshKD(`milestones-fixed-${s}.md`, registryContent([["M1", "checked-off"]]));
      await tick(s, "w5");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("a single-phase override returns to its origin once the named phase's work completes", async () => {
      const s = sid("single-origin");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "1" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      createFreshKD(`intent-fixed-${s}.md`);
      await tick(s, "s1");
      // Origin-return: INTENT → SWARM, never the serial PREFLIGHT (2).
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("/phase never touches the milestone registry", () => {
      const src = readFileSync(join(process.cwd(), "plugins", "protocol-gate", "index.js"), "utf8");
      const start = src.indexOf("async function commandExecuteBefore(");
      const end = src.indexOf("// --- Hook: permission.ask ---", start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const body = src.slice(start, end);
      expect(body).not.toContain("updateMilestoneRegistry");
      expect(body).not.toContain("readMilestoneRegistry");
    });

    it("states the forward-plan contract in the /phase usage text and the Overseer override section", () => {
      const src = readFileSync(join(process.cwd(), "plugins", "protocol-gate", "index.js"), "utf8");
      expect(src).toContain("forward plan");
      const overseer = readFileSync(join(process.cwd(), "agents", "overseer.md"), "utf8");
      expect(overseer).toContain("forward plan");
    });
  });

  describe("terminal-hop override origin-return and refusal diagnostics (swarm/66)", () => {
    // Ages a KD so its mtime predates a subsequent /phase override — the stale
    // registry anchor whose absence the terminal-hop rule proves.
    function ageKD(filename, msBack = 10000) {
      const when = new Date(Date.now() - msBack);
      utimesSync(join(knowledgeDir, filename), when, when);
    }

    it("completes a terminal SWARM hop on the ordinary all-checked-off gate, then returns to the origin with the marker cleared ([1,7] from CLEANUP)", async () => {
      const s = sid("terminal-swarm-origin");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.CLEANUP);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      // 7/7 checked-off registry whose mtime predates the override, each row
      // backed by its milestone-scoped impl KD on disk.
      const rows = Array.from({ length: 7 }, (_, i) => [`M${i + 1}`, "checked-off"]);
      createRegistry(s, rows);
      for (let i = 1; i <= 7; i++) createKD(`impl-M${i}-${s}.md`);
      ageKD(`milestones-feature-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "1,7" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([1, 7]);

      // The fresh intent KD advances the head hop to the queue's terminal SWARM
      // hop, which re-arms to the one-element queue [7] — the marker SHAPE that
      // distinguishes a terminal hop from a genuine single-phase pin.
      createFreshKD(`intent-fresh-${s}.md`);
      await tick(s, "t1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([7]);

      // The terminal hop completes on the ordinary gate — the predated registry
      // mtime is not applied — then returns to the origin CLEANUP (11) with the
      // marker cleared.
      await tick(s, "t2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.CLEANUP);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toBeUndefined();
    });

    it("keeps a single-phase SWARM pin under the registry freshness anchor until an explicit clear", async () => {
      const s = sid("single-phase-pin-swarm");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      createRegistry(s, [["M1", "checked-off"]]);
      createKD(`impl-M1-${s}.md`);
      ageKD(`milestones-feature-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "SWARM" }, out);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phase).toBe(hooks.STATES.SWARM);
      expect(marker.phases).toBeUndefined();

      // The ordinary gate is satisfied but the registry predates `since` — a
      // genuine single-phase pin keeps the freshness anchor (contract #5).
      await tick(s, "p1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(true);

      // The pin clears through the explicit path without moving the phase.
      const clearOut = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "clear" }, clearOut);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.SWARM);
    });

    it("does not auto-clear an exhausted-but-unsatisfied queue — the marker holds until an explicit clear", async () => {
      const s = sid("no-auto-clear");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.PREFLIGHT);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "3,2" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([3, 2]);

      // Fresh exploration evidence exhausts the queue to its terminal PREFLIGHT
      // hop. No fresh PASS preflight KD follows, so the verdict gate stays
      // closed — the marker must hold, never auto-clear on exhaustion.
      createFreshKD(`exploration-exhaust-${s}.md`);
      await tick(s, "e1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([2]);

      await tick(s, "e2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.PREFLIGHT);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([2]);

      const clearOut = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "clear" }, clearOut);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("names the override queue state in a refusal instead of returning only WRONG_AGENT", async () => {
      const s = sid("override-refusal");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "3,5" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

      // A committer dispatch in EXPLORE is the expected agent mismatch. The
      // refusal must name the active override, its target, and the remaining
      // hop queue alongside the agent expectation.
      await expect(
        hooks["tool.execute.before"](
          { tool: "task", sessionID: s, callID: "ov1" },
          { args: { prompt: "DISPATCH TO: committer\nMODE: preflight", subagent_type: "committer" } }
        )
      ).rejects.toThrow(/Override active: target EXPLORE \(3\), queue \[3,5\] — 2 hops remaining/);

      try {
        await hooks["tool.execute.before"](
          { tool: "task", sessionID: s, callID: "ov2" },
          { args: { prompt: "DISPATCH TO: committer", subagent_type: "committer" } }
        );
        throw new Error("expected a WRONG_AGENT refusal");
      } catch (e) {
        expect(e.code).toBe("WRONG_AGENT");
        expect(e.message).toContain("Override active");
      }
    });

    it("names the terminal status of a one-element override queue in a refusal", async () => {
      const s = sid("override-refusal-terminal");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);

      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "3,5" }, { parts: [] });
      createFreshKD(`exploration-refuse-${s}.md`);
      await tick(s, "ov3");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([5]);

      await expect(
        hooks["tool.execute.before"](
          { tool: "task", sessionID: s, callID: "ov4" },
          { args: { prompt: "DISPATCH TO: inspector", subagent_type: "inspector" } }
        )
      ).rejects.toThrow(/Override active: target ALIGN \(5\), queue \[5\] — terminal hop — 1 remaining \(queue exhausted after this hop\)/);
    });

    it("keeps every override-marker clear path explicit — origin-return, explicit clear, backward transition, or REPORT reset", () => {
      const src = readFileSync(join(process.cwd(), "plugins", "protocol-gate", "index.js"), "utf8");
      // The advancement check is a pure query: it never deletes the marker on
      // exhaustion. Clearing happens only in the post-advance block
      // (origin-return), the explicit /phase clear block, the
      // backward-transition block, and the REPORT reset.
      const checkDiskStart = src.indexOf("function checkDiskAdvancement(");
      const checkDiskEnd = src.indexOf("function checkPhaseStateConsistency(", checkDiskStart);
      expect(checkDiskStart).toBeGreaterThan(-1);
      expect(checkDiskEnd).toBeGreaterThan(checkDiskStart);
      const checkDiskBody = src.slice(checkDiskStart, checkDiskEnd);
      expect(checkDiskBody).not.toContain("sessionPhaseMap.delete");
      expect(checkDiskBody).not.toContain("sessionPhaseMap.set");
      // The terminal-hop exemption is spelled out in the gate body it governs.
      expect(checkDiskBody).toContain("registry-mtime freshness anchor not applied");
    });
  });

  describe("/phase generation suffix, explicit clear, and override record", () => {
    it("strips a trailing generation suffix while leaving plain args untouched", () => {
      expect(hooks.stripGenerationSuffix("align gen1")).toEqual({ rest: "align", generation: 1 });
      expect(hooks.stripGenerationSuffix("5 gen 2")).toEqual({ rest: "5", generation: 2 });
      expect(hooks.stripGenerationSuffix("{3,4,5} generation3")).toEqual({ rest: "{3,4,5}", generation: 3 });
      expect(hooks.stripGenerationSuffix("CLEAR GEN12")).toEqual({ rest: "CLEAR", generation: 12 });
      expect(hooks.stripGenerationSuffix("align")).toEqual({ rest: "align", generation: null });
      expect(hooks.stripGenerationSuffix("3,4,5")).toEqual({ rest: "3,4,5", generation: null });
      expect(hooks.stripGenerationSuffix("clear")).toEqual({ rest: "clear", generation: null });
    });

    it("accepts a generation-suffixed single phase and notes the suffix as ignored", async () => {
      const s = sid("phase-gen-suffix");
      await initOverseer(s);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "align gen1" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.ALIGN);
      expect(out.parts[0].text).toContain("Phase set to ALIGN (5) for session");
      expect(out.parts[0].text).toContain("gen1 ignored");
    });

    it("accepts a generation-suffixed multi-phase queue", async () => {
      const s = sid("phase-gen-multi");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{3,4,5} gen1" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phases).toEqual([3, 4, 5]);
      expect(out.parts[0].text).toContain("override queue [3,4,5]");
      expect(out.parts[0].text).toContain("gen1 ignored");
    });

    it("rejects a bare generation token with usage guidance", async () => {
      const s = sid("phase-gen-bare");
      await initOverseer(s);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "gen1" }, out);
      expect(out.parts[0].text).toContain('invalid phase "gen1"');
      expect(out.parts[0].text).toContain("gen<N>");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
    });

    it("clears an active override marker explicitly without moving the phase", async () => {
      const s = sid("phase-clear");
      await initOverseer(s);
      let out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "ALIGN" }, out);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.ALIGN);

      out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "clear" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.ALIGN);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(out.parts[0].text).toContain("cleared");
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toBeUndefined();
    });

    it("reports nothing to clear when no override is active", async () => {
      const s = sid("phase-clear-empty");
      await initOverseer(s);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "CLEAR" }, out);
      expect(out.parts[0].text).toContain("nothing to clear");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
    });

    it("records each override walk in lifecycle state and restores it after restart", async () => {
      const s = sid("phase-history");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      let out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "{5,4,3}" }, out);
      out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "clear" }, out);
      expect(out.parts[0].text).toContain("overrideHistory");

      const history = hooks.sessionPhaseMap.get(`${s}:overrideHistory`);
      expect(history).toHaveLength(2);
      expect(history[0]).toMatchObject({ from: hooks.STATES.SWARM, to: hooks.STATES.ALIGN, queue: [5, 4, 3] });
      expect(history[1]).toMatchObject({ cleared: true });
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideHistory).toHaveLength(2);

      // Simulated restart: a fresh plugin instance restores the record.
      hooks = await pluginModule.server({}, {});
      await initOverseer(s);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideHistory`)).toHaveLength(2);
    });

    it("drops the override record at lifecycle end", async () => {
      const s = sid("phase-history-reset");
      await initOverseer(s);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "REPORT" }, out);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideHistory`)).toHaveLength(1);

      await hooks["tool.execute.before"](
        { tool: "write", sessionID: s, callID: "r1" },
        { args: { filePath: `knowledge/report-history-${s}.md`, content: "report" } }
      );
      expect(hooks.sessionPhaseMap.has(`${s}:overrideHistory`)).toBe(false);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideHistory).toBeUndefined();
    });
  });

  describe("/phase INTENT no longer traps the session", () => {
    // Ages a KD so its mtime predates the /phase marker — stale evidence under
    // the fresh-evidence rule. 60s of backdating dwarfs the millisecond
    // gap between the marker's `since` and this call, so the KD is always stale.
    function ageKD(filename, msBack = 60000) {
      const when = new Date(Date.now() - msBack);
      utimesSync(join(knowledgeDir, filename), when, when);
    }

    it("a pre-existing intent KD does not advance a /phase INTENT override — the read of the old KD cannot undo the override", async () => {
      const s = sid("f2-ac005");
      await initOverseer(s);
      // A pre-existing intent KD (the old KD the Overseer reads right after
      // the override) — its mtime predates the override marker's `since`.
      createKD(`intent-old-${s}.md`);
      ageKD(`intent-old-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phase).toBe(hooks.STATES.INTENT);

      // The Overseer's first read of the old intent KD (a disk-check tool
      // call) must NOT advance INTENT → PREFLIGHT and must NOT clear the marker.
      await hooks["tool.execute.before"](
        { tool: "read", sessionID: s, callID: "f2-r1" },
        { args: { filePath: `knowledge/intent-old-${s}.md` } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.INTENT);
    });

    it("a fresh post-override intent KD completes a /phase INTENT override hop and clears the marker", async () => {
      const s = sid("f2-ac005b");
      await initOverseer(s);
      createKD(`intent-old-${s}.md`);
      ageKD(`intent-old-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      const marker = hooks.sessionPhaseMap.get(`${s}:overrideUntil`);
      expect(marker.phase).toBe(hooks.STATES.INTENT);

      // A stale intent KD still cannot advance the override.
      await tick(s, "f2-1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      // A FRESH intent KD (mtime >= since) completes the pinned hop — the
      // session returns to its origin phase and the override marker clears.
      createFreshKD(`intent-fresh-${s}.md`);
      await tick(s, "f2-2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.has(`${s}:overrideUntil`)).toBe(false);
      expect(JSON.parse(readFileSync(statePath(s), "utf8")).overrideUntil).toBeUndefined();
    });

    it("/phase INTENT with no intent KD present does not advance on disk-check calls", async () => {
      const s = sid("f2-ac006");
      await initOverseer(s);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      await tick(s, "f2-1");
      await tick(s, "f2-2");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.INTENT);
    });

    it("the exemption is INTENT-only — a stale exploration KD still holds a /phase EXPLORE override", async () => {
      const s = sid("f2-ac007");
      await initOverseer(s);
      createKD(`exploration-stale-${s}.md`);
      ageKD(`exploration-stale-${s}.md`);

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "EXPLORE" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);

      await tick(s, "f2-1");
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXPLORE);
      expect(hooks.sessionPhaseMap.get(`${s}:overrideUntil`).phase).toBe(hooks.STATES.EXPLORE);
    });

    it("edit is in the INTENT allowlist — permissionAsk allows it and toolExecuteBefore does not block it", async () => {
      const s = sid("f2-ac008");
      await initOverseer(s);

      const pluginSrc = readFileSync(join(process.cwd(), "plugins", "protocol-gate", "phases.js"), "utf8");
      const allowlistLine = pluginSrc.split("\n").find(line => line.includes('INTENT: ["write"'));
      expect(allowlistLine).toContain('"edit"');

      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, out);
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.INTENT);

      const permOutput = {};
      await hooks["permission.ask"]({ sessionID: s, type: "edit" }, permOutput);
      expect(permOutput.status).not.toBe("deny");

      await expect(
        hooks["tool.execute.before"](
          { tool: "edit", sessionID: s, callID: "e1" },
          { args: { filePath: `knowledge/intent-feature-${s}.md` } }
        )
      ).resolves.toBeUndefined();
    });

    it("toolDefinition for edit in INTENT carries the scoped restriction text", async () => {
      const s = sid("f2-ac009");
      await initOverseer(s);
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "INTENT" }, { parts: [] });
      // toolDefinition reads lastSeenSession — set it with a real tool call.
      await hooks["tool.execute.before"](
        { tool: "edit", sessionID: s, callID: "e1" },
        { args: { filePath: `knowledge/intent-feature-${s}.md` } }
      );

      const output = { description: "Edit a file", parameters: {} };
      await hooks["tool.definition"]({ toolID: "edit" }, output);
      expect(output.description).toContain("[INTENT phase restriction:");
      expect(output.description).toContain("ONLY knowledge/intent-*.md");
      expect(output.description).not.toContain("⛔");
    });

    it("override marker semantics live in the plugin, not a command template", async () => {
      const pluginSrc = readFileSync(join(process.cwd(), "plugins", "protocol-gate", "index.js"), "utf8");
      expect(pluginSrc).toContain("overrideUntil");
      expect(pluginSrc).not.toContain("commands/phase.md");
    });
  });

  describe("verbatim raw-intent capture at plugin level", () => {
    // A verbatim demand is lawful only when the same sentence names the class
    // it applies to: the pin reads emitted text sentence by sentence so a
    // directive that copies whatever arrived cannot pass beside a correct rule.
    const VERBATIM_DEMAND = /verbatim|word for word|copy exactly/i;
    const TASK_SPECIFICATION = /task specification/i;
    const unqualifiedCopySentences = (text) =>
      text
        .split(/(?<=[.!?])\s+|\n+/)
        .map((sentence) => sentence.trim())
        .filter((sentence) => sentence && VERBATIM_DEMAND.test(sentence) && !TASK_SPECIFICATION.test(sentence));

    it("chat.message captures overseer text parts verbatim with no transformation", async () => {
      const s = sid("f4-ac012");
      await hooks["chat.message"](
        { sessionID: s, agent: "overseer", messageID: "m1" },
        { message: {}, parts: [{ type: "text", text: "Raw request text" }] }
      );
      expect(hooks.rawIntentCapture.get(s)).toEqual([{ messageID: "m1", text: "Raw request text" }]);
    });

    it("chat.message with only non-text parts adds no capture entry", async () => {
      const s = sid("f4-ac013");
      await hooks["chat.message"](
        { sessionID: s, agent: "overseer", messageID: "m1" },
        { message: {}, parts: [{ type: "file", file: { path: "/tmp/x" } }, { type: "agent", agent: "tool" }] }
      );
      expect(hooks.rawIntentCapture.has(s)).toBe(false);
    });

    it("chat.message with a subagent agent adds no capture entry", async () => {
      const s = sid("f4-ac014");
      await hooks["chat.message"](
        { sessionID: s, agent: "artisan", messageID: "m1" },
        { message: {}, parts: [{ type: "text", text: "subagent text must not leak" }] }
      );
      expect(hooks.rawIntentCapture.has(s)).toBe(false);
    });

    it("the entry-0 injection labels the earliest message and states both branches", async () => {
      const s = sid("f4-ac015");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);
      await hooks["chat.message"](
        { sessionID: s, agent: "overseer", messageID: "m1" },
        { message: {}, parts: [{ type: "text", text: "Raw request text" }] }
      );

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      const system = output.system.join("\n");
      const entry0 = output.system.find((line) => line.includes("Earliest user message"));
      expect(entry0).toBeDefined();
      // Entry 0 is labelled as the earliest message, not as the request: its
      // position decides nothing about what belongs in the Raw Request.
      expect(entry0).toContain("task specification");
      expect(entry0).toContain("verbatim");
      expect(entry0).toContain("discussion");
      expect(entry0).toContain("gist");
      expect(entry0).toContain("Triage Notes");
      expect(entry0).toContain("disposition");
      expect(entry0).toContain("would a downstream agent need these exact words");
      expect(entry0).toContain("tie-breaker");
      expect(entry0).toContain("Raw request text");
      expect(entry0).toContain("Message 1:");
      expect(system).not.toContain("Raw user request (verbatim)");
      expect(system).not.toContain("Do not paraphrase or summarize");
      expect(unqualifiedCopySentences(entry0)).toEqual([]);
    });

    it("a non-INTENT phase carries no raw-intent injection for the same session", async () => {
      const s = sid("f4-ac016");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.EXPLORE);
      await hooks["chat.message"](
        { sessionID: s, agent: "overseer", messageID: "m1" },
        { message: {}, parts: [{ type: "text", text: "Raw request text" }] }
      );

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      const system = output.system.join("\n");
      expect(system).not.toContain("Earliest user message");
      expect(system).not.toContain("copy exactly");
      expect(system).not.toContain("Raw request text");
    });

    it("chat.message + systemTransform perform no writes to the knowledge dir", async () => {
      const s = sid("f4-ac017");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);
      await hooks["chat.message"](
        { sessionID: s, agent: "overseer", messageID: "m1" },
        { message: {}, parts: [{ type: "text", text: "Raw request text" }] }
      );

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      expect(output.system.join("\n")).toContain("Raw request text");
      // The capture/injection path alone creates nothing — no intent KD
      // auto-write, no other knowledge file.
      expect(readdirSync(knowledgeDir)).toEqual([]);
    });

    it("the per-session capture is bounded at RAW_INTENT_MAX_MESSAGES and keeps the opening message", async () => {
      const s = sid("f4-ac018");
      for (let i = 1; i <= 11; i++) {
        await hooks["chat.message"](
          { sessionID: s, agent: "overseer", messageID: `m${i}` },
          { message: {}, parts: [{ type: "text", text: `message ${i}` }] }
        );
      }
      const entries = hooks.rawIntentCapture.get(s);
      expect(entries.length).toBe(hooks.RAW_INTENT_MAX_MESSAGES);
      // Entry 0 opened the lifecycle, so overflow drops follow-ups from index
      // 1 upward: the newest nine survive alongside the opening request.
      expect(entries[0]).toEqual({ messageID: "m1", text: "message 1" });
      expect(entries[1]).toEqual({ messageID: "m3", text: "message 3" });
      expect(entries[entries.length - 1]).toEqual({ messageID: "m11", text: "message 11" });
    });

    it("keeps the earliest message across twelve messages and labels it apart from the follow-ups", async () => {
      const s = sid("f4-ac018b");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);
      for (let i = 1; i <= 12; i++) {
        await hooks["chat.message"](
          { sessionID: s, agent: "overseer", messageID: `m${i}` },
          { message: {}, parts: [{ type: "text", text: `message ${i}` }] }
        );
      }

      const entries = hooks.rawIntentCapture.get(s);
      expect(entries.length).toBe(hooks.RAW_INTENT_MAX_MESSAGES);
      expect(entries[0]).toEqual({ messageID: "m1", text: "message 1" });
      expect(entries[1]).toEqual({ messageID: "m4", text: "message 4" });
      expect(entries[entries.length - 1]).toEqual({ messageID: "m12", text: "message 12" });

      const output = { system: [] };
      await hooks["experimental.chat.system.transform"]({}, output);
      const lines = output.system.filter(
        (line) => line.includes("Earliest user message") || line.includes("Follow-up message")
      );
      // One injected line per captured entry — the block mirrors the capture.
      expect(lines).toHaveLength(hooks.RAW_INTENT_MAX_MESSAGES);

      // Entry 0 is the earliest message and carries the classification test.
      expect(lines[0]).toContain("Earliest user message");
      expect(lines[0]).toContain("task specification");
      expect(lines[0]).toContain("Raw Request");
      expect(lines[0]).toContain("message 1");
      expect(unqualifiedCopySentences(lines[0])).toEqual([]);

      // Later entries keep the promotion path and route to the Triage Notes;
      // no line copies whatever arrived.
      for (const line of lines.slice(1)) {
        expect(line).not.toContain("Earliest user message");
        expect(line).toContain("Follow-up message");
        expect(line).toContain("task specification");
        expect(line).toContain("Triage Notes");
        expect(unqualifiedCopySentences(line)).toEqual([]);
      }
      expect(lines[9]).toContain("message 12");
    });

    it("the INTENT instruction asks for one complete write and carries the discriminator", async () => {
      const instruction = hooks.PHASE_INSTRUCTIONS.INTENT;
      expect(instruction).toContain("assemble");
      expect(instruction).toContain("task specification");
      expect(instruction).toContain("gist");
      expect(instruction).toContain("Triage Notes");
      expect(instruction).toContain("would a downstream agent need these exact words");
      expect(instruction).not.toContain("opening request");
      expect(unqualifiedCopySentences(instruction)).toEqual([]);
    });

    it("the overseer entry point mirrors the discriminator and the follow-up dispositions", () => {
      const overseer = readFileSync(join(process.cwd(), "agents", "overseer.md"), "utf8");
      const start = overseer.indexOf("### Entry Point");
      const end = overseer.indexOf("### Status Surface");
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const entryPoint = overseer.slice(start, end);
      expect(entryPoint).toContain("task specification");
      expect(entryPoint).toContain("verbatim");
      expect(entryPoint).toContain("gist");
      expect(entryPoint).toContain("Triage Notes");
      expect(entryPoint).toContain("disposition");
      expect(entryPoint).toContain("would a downstream agent need these exact words");
      expect(entryPoint).not.toContain("opening request");
      // The evicted-follow-up case and the request-changing case are both
      // recorded in the layer that acts on them.
      expect(overseer).toMatch(/oldest (captured )?follow-up/i);
      expect(overseer).toContain("/phase INTENT");
      expect(unqualifiedCopySentences(entryPoint)).toEqual([]);
    });
  });

  describe("skill tool allowlist across phases", () => {
    it("skill is allowed in SWARM — permissionAsk does not deny, toolExecuteBefore does not block, toolDefinition has no ⛔", async () => {
      const s = sid("swarm-skill-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);

      const permOutput = {};
      await hooks["permission.ask"]({ sessionID: s, type: "skill" }, permOutput);
      expect(permOutput.status).not.toBe("deny");

      await expect(
        hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "s1" }, { args: {} })
      ).resolves.toBeUndefined();

      // toolDefinition reads lastSeenSession — set it with a real tool call.
      await hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "s1" }, { args: {} });
      const output = { description: "Load a skill", parameters: {} };
      await hooks["tool.definition"]({ toolID: "skill" }, output);
      expect(output.description).not.toContain("⛔");
    });

    it("skill is allowed in INTENT — permissionAsk does not deny, toolExecuteBefore does not block, toolDefinition has no ⛔", async () => {
      const s = sid("intent-skill-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.INTENT);

      const permOutput = {};
      await hooks["permission.ask"]({ sessionID: s, type: "skill" }, permOutput);
      expect(permOutput.status).not.toBe("deny");

      await expect(
        hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "i1" }, { args: {} })
      ).resolves.toBeUndefined();

      await hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "i1" }, { args: {} });
      const output = { description: "Load a skill", parameters: {} };
      await hooks["tool.definition"]({ toolID: "skill" }, output);
      expect(output.description).not.toContain("⛔");
    });

    it("skill is allowed in REPORT — permissionAsk does not deny, toolExecuteBefore does not block, toolDefinition has no ⛔", async () => {
      const s = sid("report-skill-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.REPORT);

      const permOutput = {};
      await hooks["permission.ask"]({ sessionID: s, type: "skill" }, permOutput);
      expect(permOutput.status).not.toBe("deny");

      await expect(
        hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "r1" }, { args: {} })
      ).resolves.toBeUndefined();

      await hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "r1" }, { args: {} });
      const output = { description: "Load a skill", parameters: {} };
      await hooks["tool.definition"]({ toolID: "skill" }, output);
      expect(output.description).not.toContain("⛔");
    });

    it("skill is allowed in DECOMPOSE — permissionAsk does not deny, toolExecuteBefore does not block, toolDefinition has no ⛔", async () => {
      const s = sid("decompose-skill-1");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.DECOMPOSE);

      const permOutput = {};
      await hooks["permission.ask"]({ sessionID: s, type: "skill" }, permOutput);
      expect(permOutput.status).not.toBe("deny");

      await expect(
        hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "d1" }, { args: {} })
      ).resolves.toBeUndefined();

      await hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "d1" }, { args: {} });
      const output = { description: "Load a skill", parameters: {} };
      await hooks["tool.definition"]({ toolID: "skill" }, output);
      expect(output.description).not.toContain("⛔");
    });

    it("skill is allowed in every phase", async () => {
      const allPhases = [
        "INTENT", "PREFLIGHT", "EXPLORE", "INVESTIGATE", "ALIGN",
        "DECOMPOSE", "SWARM", "VERIFY", "EXTRACT", "EVOLVE", "CLEANUP", "REPORT"
      ];
      for (const phase of allPhases) {
        const s = sid(`cross-phase-${phase.toLowerCase()}`);
        await initOverseer(s);
        hooks.sessionPhaseMap.set(s, hooks.STATES[phase]);

        const permOutput = {};
        await hooks["permission.ask"]({ sessionID: s, type: "skill" }, permOutput);
        expect(permOutput.status, `permission.ask denies skill in ${phase}`).not.toBe("deny");

        await expect(
          hooks["tool.execute.before"]({ tool: "skill", sessionID: s, callID: "x1" }, { args: {} }),
          `tool.execute.before blocks skill in ${phase}`
        ).resolves.toBeUndefined();
      }
    });
  });

  describe("git-repo bootstrap guard", () => {
    function readLoudLog() {
      try { return readFileSync(logPath, "utf8"); } catch (_) { return ""; }
    }

    it("initializes a git repo in a directory lacking .git", () => {
      const dir = mkdtempSync(join(tmpdir(), "pg-git-init-"));
      try {
        const result = hooks.ensureGitRepo(dir);
        expect(result).toEqual({ initialized: true, reason: "initialized" });
        expect(existsSync(join(dir, ".git"))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("is a no-op when .git already exists — no error, no mutation, no subprocess spawn", () => {
      const dir = mkdtempSync(join(tmpdir(), "pg-git-idem-"));
      try {
        mkdirSync(join(dir, ".git"));
        const marker = join(dir, ".git", "marker");
        writeFileSync(marker, "keep");
        const result = hooks.ensureGitRepo(dir);
        expect(result).toEqual({ initialized: false, reason: "already-repo" });
        expect(readFileSync(marker, "utf8")).toBe("keep");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("never creates or modifies .gitignore", () => {
      const dir = mkdtempSync(join(tmpdir(), "pg-git-ignore-"));
      try {
        hooks.ensureGitRepo(dir);
        expect(existsSync(join(dir, ".gitignore"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("logs and continues when git init fails — returns failed without throwing", () => {
      const dir = mkdtempSync(join(tmpdir(), "pg-git-fail-"));
      const failingExec = () => { throw new Error("git not found"); };
      try { rmSync(logPath); } catch (_) {}
      process.env.PROTOCOL_GATE_DEBUG = "1";
      try {
        const result = hooks.ensureGitRepo(dir, failingExec);
        expect(result).toEqual({ initialized: false, reason: "failed" });
        const log = readLoudLog();
        expect(log).toContain("git init failed");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG;
        try { rmSync(logPath); } catch (_) {}
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("Log dir seam", () => {
    // ensureGitRepo() emits a debug line on every path, so it doubles as the
    // debug-write trigger without touching gate behavior. A pre-seeded .git
    // keeps it side-effect-free (no git init subprocess is spawned).
    function gitDir() {
      const dir = mkdtempSync(join(tmpdir(), "pg-seam-"));
      mkdirSync(join(dir, ".git"));
      return dir;
    }

    it("honors a runtime PROTOCOL_GATE_LOG_DIR change with no stale-cache writes", () => {
      const dirA = mkdtempSync(join(tmpdir(), "protocol-gate-a-"));
      const dirB = mkdtempSync(join(tmpdir(), "protocol-gate-b-"));
      const probe = gitDir();
      try {
        process.env.PROTOCOL_GATE_DEBUG = "1";
        process.env.PROTOCOL_GATE_LOG_DIR = dirA;
        hooks.ensureGitRepo(probe);
        const logA = join(dirA, "protocol-gate.log");
        expect(existsSync(logA)).toBe(true);
        const sizeA = statSync(logA).size;

        process.env.PROTOCOL_GATE_LOG_DIR = dirB;
        hooks.ensureGitRepo(probe);

        const logB = join(dirB, "protocol-gate.log");
        expect(existsSync(logB)).toBe(true);
        expect(readFileSync(logB, "utf8")).toContain("[protocol-gate]");
        // The module-level _logFile cache must rebind — no write may land in A.
        expect(statSync(logA).size).toBe(sizeA);
      } finally {
        process.env.PROTOCOL_GATE_LOG_DIR = protocolLogDir;
        rmSync(dirA, { recursive: true, force: true });
        rmSync(dirB, { recursive: true, force: true });
        rmSync(probe, { recursive: true, force: true });
      }
    });

    it("writes zero bytes when PROTOCOL_GATE_DEBUG is unset even with LOG_DIR pointed at a temp dir", () => {
      const quietDir = mkdtempSync(join(tmpdir(), "protocol-gate-quiet-"));
      const probe = gitDir();
      try {
        delete process.env.PROTOCOL_GATE_DEBUG;
        process.env.PROTOCOL_GATE_LOG_DIR = quietDir;
        hooks.ensureGitRepo(probe);
        expect(existsSync(join(quietDir, "protocol-gate.log"))).toBe(false);
      } finally {
        process.env.PROTOCOL_GATE_DEBUG = "1";
        process.env.PROTOCOL_GATE_LOG_DIR = protocolLogDir;
        rmSync(quietDir, { recursive: true, force: true });
        rmSync(probe, { recursive: true, force: true });
      }
    });

    it("enables logging via the DEBUG_FILE sentinel when the env flag is unset", () => {
      const sentinelDir = mkdtempSync(join(tmpdir(), "protocol-gate-sentinel-"));
      const sentinel = join(sentinelDir, ".debug");
      const altDir = mkdtempSync(join(tmpdir(), "protocol-gate-sentinel-log-"));
      const probe = gitDir();
      writeFileSync(sentinel, "");
      try {
        delete process.env.PROTOCOL_GATE_DEBUG;
        process.env.PROTOCOL_GATE_DEBUG_FILE = sentinel;
        process.env.PROTOCOL_GATE_LOG_DIR = altDir;
        hooks.ensureGitRepo(probe);
        const logFile = join(altDir, "protocol-gate.log");
        expect(existsSync(logFile)).toBe(true);
        expect(readFileSync(logFile, "utf8")).toContain("[protocol-gate]");
      } finally {
        delete process.env.PROTOCOL_GATE_DEBUG_FILE;
        process.env.PROTOCOL_GATE_DEBUG = "1";
        process.env.PROTOCOL_GATE_LOG_DIR = protocolLogDir;
        rmSync(sentinelDir, { recursive: true, force: true });
        rmSync(altDir, { recursive: true, force: true });
        rmSync(probe, { recursive: true, force: true });
      }
    });

    it("collapses repeat passing-through lines to first-3 verbatim plus one count summary", async () => {
      // Non-overseer pass-through fires on every subagent message — sustained
      // swarm traffic collapses to the first 3 lines plus a single summary.
      hooks.resetLogCollapse();
      const before = existsSync(logPath) ? readFileSync(logPath, "utf8").length : 0;
      try {
        for (let i = 0; i < 6; i++) {
          await hooks["chat.params"]({ sessionID: `s-collapse-${i}`, agent: "artisan" }, {});
        }
        const appended = readFileSync(logPath, "utf8").slice(before);
        const verbatim = appended.split("\n").filter(l => l.includes("passing through"));
        expect(verbatim).toHaveLength(3);
        expect(appended).toContain("passing-through: first 3 shown; further repeats collapsed");
      } finally {
        hooks.resetLogCollapse();
      }
    });
  });

  // The CLEANUP → REPORT advancement contract. Validity is one identity
  // predicate (type, session, generation, parseable frontmatter) shared by the
  // gate, the rejection record, the refusal text, and these cases — no wall
  // clock participates, and every rejection stays fail-closed.
  describe("CLEANUP → REPORT advancement", () => {
    function seedCleanup(s, gen = 2) {
      hooks.sessionPhaseMap.set(s, hooks.STATES.CLEANUP);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, gen);
      return `cleanup-m4-${s}-gen${gen}.md`;
    }

    // The real delivery shape: the Overseer dispatches the committer, the
    // artifact lands between the two hooks, and the after-hook is the only
    // post-delivery evaluation point.
    async function dispatchCommitter(s, callID) {
      await hooks["tool.execute.before"](
        { tool: "subagent", sessionID: s, callID: `${callID}-a` },
        { args: { subagent_type: "committer", prompt: "AGENT: committer\nMODE: cleanup" } }
      );
      await hooks["tool.execute.after"](
        { tool: "subagent", sessionID: s, callID: `${callID}-a` },
        { output: "cleanup delivered", title: "cleanup" }
      );
    }

    function readGateLog() {
      return existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    }

    it("AC-F1: a valid artifact advances CLEANUP → REPORT through the shared validity predicate", async () => {
      const s = sid("m4-acf1");
      await initOverseer(s);
      const file = seedCleanup(s);
      try { rmSync(logPath); } catch (_) {}

      await hooks["tool.execute.before"](
        { tool: "subagent", sessionID: s, callID: "acf1-b" },
        { args: { subagent_type: "committer", prompt: "AGENT: committer\nMODE: cleanup" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.CLEANUP);

      createKD(file, cleanupKD(s));

      await hooks["tool.execute.after"](
        { tool: "subagent", sessionID: s, callID: "acf1-b" },
        { output: "cleanup delivered", title: "cleanup" }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.REPORT);
      expect(hooks.evaluateCleanupArtifact(s, hooks.sessionPhaseMap))
        .toMatchObject({ ok: true, reason: null, filename: file, generation: 2 });
    });

    it("AC-F2: absent, unparsable, wrong-generation, wrong-type and wrong-session artifacts each block and record their own reason", async () => {
      delete process.env.PROTOCOL_GATE_DEBUG;
      try {
        // Absent — nothing on disk for this session/generation.
        const sMissing = sid("m4-acf2-missing");
        await initOverseer(sMissing);
        seedCleanup(sMissing);
        await dispatchCommitter(sMissing, "acf2-missing");
        expect(hooks.sessionPhaseMap.get(sMissing)).toBe(hooks.STATES.CLEANUP);
        expect(hooks.evaluateCleanupArtifact(sMissing, hooks.sessionPhaseMap))
          .toMatchObject({ ok: false, reason: "missing" });

        // Unparsable — no frontmatter block.
        const sUnparsable = sid("m4-acf2-unparsable");
        await initOverseer(sUnparsable);
        const unparsableFile = seedCleanup(sUnparsable);
        createKD(unparsableFile, "plain body with no frontmatter fence");
        await dispatchCommitter(sUnparsable, "acf2-unparsable");
        expect(hooks.sessionPhaseMap.get(sUnparsable)).toBe(hooks.STATES.CLEANUP);
        expect(hooks.evaluateCleanupArtifact(sUnparsable, hooks.sessionPhaseMap))
          .toMatchObject({ ok: false, reason: "unparsable" });

        // Wrong generation — a prior lifecycle's cleanup artifact.
        const sWrongGen = sid("m4-acf2-wrong-gen");
        await initOverseer(sWrongGen);
        seedCleanup(sWrongGen, 2);
        const wrongGenFile = `cleanup-m4-${sWrongGen}-gen1.md`;
        createKD(wrongGenFile, cleanupKD(sWrongGen));
        await dispatchCommitter(sWrongGen, "acf2-wrong-gen");
        expect(hooks.sessionPhaseMap.get(sWrongGen)).toBe(hooks.STATES.CLEANUP);
        expect(hooks.evaluateCleanupArtifact(sWrongGen, hooks.sessionPhaseMap))
          .toMatchObject({ ok: false, reason: "wrong-generation" });

        // Wrong type and wrong session ride the same predicate, each recorded
        // on its own dispatch.
        const sIdentity = sid("m4-acf2-identity");
        await initOverseer(sIdentity);
        const identityFile = seedCleanup(sIdentity);
        createKD(identityFile, cleanupKD("someone-else").replace("type: cleanup", "type: report"));
        expect(hooks.evaluateCleanupArtifact(sIdentity, hooks.sessionPhaseMap))
          .toMatchObject({ ok: false, reason: "wrong-type" });
        await dispatchCommitter(sIdentity, "acf2-identity-type");
        expect(hooks.sessionPhaseMap.get(sIdentity)).toBe(hooks.STATES.CLEANUP);
        createKD(identityFile, cleanupKD("someone-else"));
        expect(hooks.evaluateCleanupArtifact(sIdentity, hooks.sessionPhaseMap))
          .toMatchObject({ ok: false, reason: "wrong-session" });
        await dispatchCommitter(sIdentity, "acf2-identity-session");
        expect(hooks.sessionPhaseMap.get(sIdentity)).toBe(hooks.STATES.CLEANUP);

        // Every rejection is on the always-on log channel, and each record pairs
        // its own session, artifact path, persisted generation and reason — a
        // record that lost any field cannot be satisfied by another record's.
        const records = readGateLog()
          .split("\n")
          .filter(l => l.includes("CLEANUP_ADVANCE_BLOCKED:"));
        const paired = (sessionID, path, reason) => records.some(l =>
          l.includes(`session=${sessionID} `) &&
          l.includes(`path=${path} `) &&
          l.includes(`generation=2 `) &&
          l.includes(`reason=${reason} `)
        );
        expect(paired(sMissing, `knowledge/cleanup-*-${sMissing}-gen2.md`, "missing"),
          "no single record pairs the absent-artifact session with its expected path and reason").toBe(true);
        expect(paired(sUnparsable, `knowledge/${unparsableFile}`, "unparsable"),
          "no single record pairs the unparsable artifact with its path and reason").toBe(true);
        expect(paired(sWrongGen, `knowledge/${wrongGenFile}`, "wrong-generation"),
          "no single record pairs the wrong-generation artifact with its path and reason").toBe(true);
        expect(paired(sIdentity, `knowledge/${identityFile}`, "wrong-type"),
          "no single record pairs the wrong-type artifact with its path and reason").toBe(true);
        expect(paired(sIdentity, `knowledge/${identityFile}`, "wrong-session"),
          "no single record pairs the wrong-session artifact with its path and reason").toBe(true);
      } finally {
        process.env.PROTOCOL_GATE_DEBUG = "1";
      }
    });

    it("AC-F3: a clock rollover between phase entry and artifact write does not prevent the advance", async () => {
      const s = sid("m4-acf3");
      await initOverseer(s);
      const file = seedCleanup(s);
      const anchor = Date.parse("2026-10-21T09:05:20.065Z");
      hooks.sessionPhaseMap.set(`${s}:phaseEnteredAt`, anchor);
      hooks.sessionPhaseMap.set(`${s}:overrideUntil`, { phases: [11, 12], since: anchor });

      await hooks["tool.execute.before"](
        { tool: "subagent", sessionID: s, callID: "acf3-a" },
        { args: { subagent_type: "committer", prompt: "AGENT: committer\nMODE: cleanup" } }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.CLEANUP);

      // Synthetic inverted order: the artifact lands while the wall clock reads
      // a day before the phase entry and the override anchor.
      createKD(file, cleanupKD(s));
      const rolledBack = new Date("2026-10-20T23:00:00Z");
      utimesSync(join(knowledgeDir, file), rolledBack, rolledBack);

      await hooks["tool.execute.after"](
        { tool: "subagent", sessionID: s, callID: "acf3-a" },
        { output: "cleanup delivered", title: "cleanup" }
      );
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.REPORT);
      expect(hooks.evaluateCleanupArtifact(s, hooks.sessionPhaseMap)).toMatchObject({ ok: true, reason: null });
    });

    // The agent-facing rule and the verdict vocabulary are one contract: the
    // predicate's reasons come from the exported enumeration, and the Overseer
    // definition must name each of them, so a new or retired reason cannot land
    // in the plugin while the description keeps stating the old set.
    it("names every CLEANUP rejection reason the predicate emits in the Overseer's rule", async () => {
      const s = sid("m4-vocab-pin");
      await initOverseer(s);
      const file = seedCleanup(s);
      const verdictFor = () => hooks.evaluateCleanupArtifact(s, hooks.sessionPhaseMap);
      const observed = new Set();

      observed.add(verdictFor().reason);
      createKD(file, "plain body with no frontmatter fence");
      observed.add(verdictFor().reason);
      // A declaration that stops at the closing fence carries no body: the
      // completeness floor refuses it as its own reason.
      createKD(
        file,
        `---\ntitle: "CLEANUP: test"\nversion: 1.0.0\nstatus: draft\ntype: cleanup\nsession_id: "${s}"\nauthor: Committer\nsuperseded_by: null\n---\n`
      );
      observed.add(verdictFor().reason);
      createKD(file, cleanupKD(s).replace("type: cleanup", "type: report"));
      observed.add(verdictFor().reason);
      createKD(file, cleanupKD("someone-else"));
      observed.add(verdictFor().reason);

      // A prior generation's artifact is all that may exist for wrong-generation
      // to be the reported reason.
      rmSync(join(knowledgeDir, file));
      createKD(`cleanup-m4-${s}-gen1.md`, cleanupKD(s));
      observed.add(verdictFor().reason);

      expect(observed.size).toBe(Object.keys(hooks.CLEANUP_REJECTION_REASONS).length);
      const vocabulary = Object.values(hooks.CLEANUP_REJECTION_REASONS).sort();
      expect([...observed].sort()).toEqual(vocabulary);

      const overseer = readFileSync(new URL("../../../agents/overseer.md", import.meta.url), "utf8");
      for (const reason of vocabulary) {
        expect(overseer, `the Overseer definition does not name the CLEANUP rejection reason "${reason}"`)
          .toContain(`\`${reason}\``);
      }
    });

    // A hop re-entered with an artifact from an earlier pass: the before-hook's
    // disk check advances on that artifact before the dispatch is validated, so
    // the phase ends up REPORT and the Committer dispatch is refused against the
    // post-advancement phase rather than running.
    it("a re-entered CLEANUP hop advances on the earlier artifact and refuses the Committer dispatch", async () => {
      const s = sid("m4-reenter");
      await initOverseer(s);
      const file = seedCleanup(s);
      createKD(file, cleanupKD(s));

      let refusal = null;
      try {
        await hooks["tool.execute.before"](
          { tool: "subagent", sessionID: s, callID: "reenter-a" },
          { args: { subagent_type: "committer", prompt: "AGENT: committer\nMODE: cleanup" } }
        );
      } catch (e) {
        refusal = e;
      }

      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.REPORT);
      expect(refusal, "the dispatch ran instead of being refused after the phase advanced").toBeTruthy();
      expect(refusal.code).toBe("BLOCKED_WRONG_PHASE");
    });

    it("AC-F4: the CLEANUP refusal names the artifact and the reason; other phases keep their text", async () => {
      const s = sid("m4-acf4");
      await initOverseer(s);
      seedCleanup(s);

      let cleanupRefusal = null;
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: s, callID: "acf4-1" },
          { args: { filePath: `knowledge/report-m4-${s}-gen2.md`, content: "report" } }
        );
      } catch (e) {
        cleanupRefusal = e;
      }
      expect(cleanupRefusal?.code).toBe("BLOCKED_WRONG_PHASE");
      expect(cleanupRefusal.message).toContain(`knowledge/cleanup-*-${s}-gen2.md`);
      expect(cleanupRefusal.message).toContain("reason=missing");
      expect(cleanupRefusal.message).toContain("subagent");

      const other = sid("m4-acf4-other");
      await initOverseer(other);
      hooks.sessionPhaseMap.set(other, hooks.STATES.EXPLORE);
      hooks.sessionPhaseMap.set(`${other}:sid`, other);
      let otherRefusal = null;
      try {
        await hooks["tool.execute.before"](
          { tool: "write", sessionID: other, callID: "acf4-2" },
          { args: { filePath: `knowledge/report-m4-${other}-gen2.md`, content: "report" } }
        );
      } catch (e) {
        otherRefusal = e;
      }
      expect(otherRefusal?.code).toBe("BLOCKED_WRONG_PHASE");
      expect(otherRefusal.message).toBe(
        `❌ BLOCKED: Wrong phase. Tool "write" is not available in EXPLORE. Available tools in EXPLORE: ${hooks.TOOL_ALLOWLIST.EXPLORE.join(", ")}`
      );
      expect(otherRefusal.message).not.toContain("cleanup");
    });
  });

  // The fallback a force-advance supplies when no walk queue governs the phase.
  // Every member of the phase table is asserted: a hardcoded target is only
  // wrong for the phases nobody happened to exercise, so the table itself is
  // the expectation and the hook case proves the behaviour end to end.
  describe("force-advance fallback never targets a phase behind the current one", () => {
    const allPhases = () =>
      Object.values(hooks.STATES).filter((p) => typeof p === "number").sort((a, b) => a - b);

    it("steps one phase forward from every phase, capped at the terminal phase", () => {
      const phases = allPhases();
      expect(phases).toHaveLength(12);
      for (const p of phases) {
        const expected = p < hooks.STATES.REPORT ? p + 1 : hooks.STATES.REPORT;
        expect(hooks.noWalkFallback(p, true), `forced target from phase ${p}`).toBe(expected);
      }
    });

    it("never leaves a phase where it found it", () => {
      for (const p of allPhases()) {
        const target = hooks.noWalkFallback(p, true);
        expect(target, `forced target from phase ${p}`).toBeGreaterThanOrEqual(p);
        expect(target, `forced target from phase ${p}`).toBeLessThanOrEqual(hooks.STATES.REPORT);
      }
    });

    it("an unforced fallback is the serial next phase", () => {
      for (const p of allPhases()) {
        expect(hooks.noWalkFallback(p), `serial target from phase ${p}`).toBe(p + 1);
        expect(hooks.noWalkFallback(p, false), `serial target from phase ${p}`).toBe(p + 1);
      }
    });

    it("a force-advance stuck in EXTRACT lands in EVOLVE", async () => {
      const s = sid("force-extract");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.EXTRACT);
      // The no-walk path is constructed explicitly: no queue is committed, so
      // the phase's missing evidence runs the safety counter to its threshold
      // and the fallback alone decides the target.
      expect(hooks.walkExists(s)).toBe(false);
      for (let i = 0; i < 15; i++) {
        await tick(s, `fx${i}`);
      }
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EVOLVE);
      // The recorded safety override names the same hop, so the landing is the
      // fallback's work rather than an unrelated advancement on the same call.
      expect(readFileSync(logPath, "utf8")).toContain("SAFETY_OVERRIDE: FORCE ADVANCE — EXTRACT → EVOLVE");
    });

    it("a walk in progress wins over the fallback", async () => {
      const s = sid("force-walk");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.EXTRACT);
      const out = { parts: [] };
      await hooks["command.execute.before"]({ command: "phase", sessionID: s, arguments: "9,12" }, out);
      expect(out.phaseError).toBeUndefined();
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.EXTRACT);

      for (let i = 0; i < 15; i++) {
        await tick(s, `fw${i}`);
      }
      // The queue's next named hop is REPORT; the serial fallback (EVOLVE)
      // never runs while a walk governs the phase.
      expect(hooks.sessionPhaseMap.get(s)).toBe(hooks.STATES.REPORT);
    });
  });

  // The two always-on records the gate writes when it cannot advance on
  // evidence. A record earns its place only when the reader learns which state
  // holds, which cause the code established, and the one route out — so each
  // case asserts the facts the sentence must carry and the claims it must not
  // make, and both lists come from the same emitted line.
  describe("operator messages name a live remedy and an established cause", () => {
    it("records the anchor rule and the candidate count without judging the candidates it did not pick", async () => {
      const s = sid("msg-anchor-ambiguous");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      hooks.sessionPhaseMap.set(`${s}:gen`, 6);
      // Two INTENTs for one session: the counter has moved past its own label,
      // so only modification time separates the candidates.
      createKD(`intent-feature-${s}-gen6.md`);
      createKD(`intent-feature-${s}-gen5.md`);
      const now = Date.now() / 1000;
      utimesSync(join(knowledgeDir, `intent-feature-${s}-gen6.md`), now - 120, now - 120);
      utimesSync(join(knowledgeDir, `intent-feature-${s}-gen5.md`), now, now);
      try { rmSync(logPath); } catch (_) {}

      expect(hooks.getActiveLifecycleGeneration(s)).toBe(5);

      const log = readFileSync(logPath, "utf8");
      expect(log).toContain("LIFECYCLE_ANCHOR_AMBIGUOUS");
      // Present: the candidate count and the tie-break rule the sort applies,
      // in the order it applies them.
      expect(log).toContain("several lifecycle INTENTs");
      expect(log).toContain("modification time");
      expect(log).toContain("then by generation");
      expect(log).toContain("then by name");
      // Absent: any state asserted for the candidates the sort did not pick. No
      // code path establishes what became of them, and the case that matters is
      // a live lifecycle whose own INTENT is the older one.
      for (const unestablishedClaim of ["prior", "abandoned", "inert", "stale"]) {
        expect(log).not.toContain(unestablishedClaim);
      }
      // The record's fields and its anchor/others pair are unchanged.
      expect(log).toContain("activeGen=5");
      expect(log).toContain(`anchor=intent-feature-${s}-gen5.md`);
      expect(log).toContain(`others=intent-feature-${s}-gen6.md@gen6`);
    });

    it("names the /phase walk as the way out of a stale-pin park and offers no route the park forecloses", async () => {
      const s = sid("msg-swarm-parked");
      await initOverseer(s);
      hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
      hooks.sessionPhaseMap.set(`${s}:sid`, s);
      // Every row complete with its artifact on disk: the gate's own evidence
      // passes, and the freshness pin alone refuses the transition.
      createRegistry(s, [["M1", "checked-off"], ["M2", "checked-off"]]);
      createKD(`impl-M1-feature-${s}.md`);
      createKD(`impl-M2-feature-${s}.md`);
      hooks.sessionPhaseMap.set(`${s}:overrideUntil`, { phase: hooks.STATES.SWARM, since: Date.now() + 60_000 });
      try { rmSync(logPath); } catch (_) {}

      expect(hooks.checkDiskAdvancement(s, hooks.STATES.SWARM, hooks.sessionPhaseMap, hooks.swarmDispatchCount)).toBe(false);

      const log = readFileSync(logPath, "utf8");
      expect(log).toContain("SWARM_GATE_PARKED");
      expect(log).toContain("reason=stale-registry");
      // Present: the gate that passed, the pin that refused, the one live
      // remedy, and the fact that no further evidence moves the pin.
      expect(log).toContain("all-checked-off gate passed");
      expect(log).toContain("freshness pin is unmet");
      expect(log).toContain("/phase");
      expect(log).toContain("cannot satisfy the pin");
      expect(log).toContain("retry");
      // Absent: the row transition the park state forecloses — a checked-off
      // row is never rewritten, and the session is parked before that write.
      expect(log).not.toContain("land a row transition");
      // The field names this session's registry file. The source strips the
      // directory with a POSIX split idiom, so a win32-resolved path keeps
      // its backslashes and the field carries the full path there; the
      // naming contract holds in both shapes.
      if (process.platform === "win32") {
        expect(log).toMatch(/registry=[^\s]*milestones-feature-/);
      } else {
        expect(log).toContain("registry=milestones-feature-");
      }
    });
  });
});
