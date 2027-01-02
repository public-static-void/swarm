import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import pluginModule from "../../../plugins/protocol-gate/index.js";
import { stampFresh } from "./walk-unification-fixture.js";

// A phase advances on an artifact that is complete: a frontmatter block plus a
// body that carries at least one heading. A frontmatter-only file, a file with
// no frontmatter, and a body with prose but no heading are all refused, so
// writing a header alone cannot walk a lifecycle forward. Every phase artifact
// family is exercised through the same disk check the gate runs.
describe("phase advancement requires a complete artifact body", () => {
  let tempRoot;
  let knowledgeDir;
  let stateDir;
  let protocolLogDir;
  let priorKnowledgeDir;
  let priorStateDir;
  let priorLogDir;
  let priorDebug;
  let hooks;

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "pg-advance-"));
    knowledgeDir = join(tempRoot, "knowledge");
    stateDir = join(tempRoot, "state");
    priorKnowledgeDir = process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    priorStateDir = process.env.PROTOCOL_GATE_STATE_DIR;
    priorLogDir = process.env.PROTOCOL_GATE_LOG_DIR;
    priorDebug = process.env.PROTOCOL_GATE_DEBUG;
    process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = knowledgeDir;
    process.env.PROTOCOL_GATE_STATE_DIR = stateDir;
    protocolLogDir = mkdtempSync(join(tmpdir(), "pg-advance-log-"));
    process.env.PROTOCOL_GATE_LOG_DIR = protocolLogDir;
    delete process.env.PROTOCOL_GATE_DEBUG;
  });

  afterAll(() => {
    if (priorKnowledgeDir === undefined) delete process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    else process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = priorKnowledgeDir;
    if (priorStateDir === undefined) delete process.env.PROTOCOL_GATE_STATE_DIR;
    else process.env.PROTOCOL_GATE_STATE_DIR = priorStateDir;
    if (priorLogDir === undefined) delete process.env.PROTOCOL_GATE_LOG_DIR;
    else process.env.PROTOCOL_GATE_LOG_DIR = priorLogDir;
    if (priorDebug === undefined) delete process.env.PROTOCOL_GATE_DEBUG;
    else process.env.PROTOCOL_GATE_DEBUG = priorDebug;
    rmSync(protocolLogDir, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    rmSync(knowledgeDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    mkdirSync(knowledgeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    process.env.PROTOCOL_GATE_LOG_DIR = protocolLogDir;
    delete process.env.PROTOCOL_GATE_DEBUG;
    hooks = await pluginModule.server({}, {});
  });

  function kdFields(type, sessionID) {
    return {
      title: `"${type.toUpperCase()}: test"`,
      version: "1.0.0",
      status: "draft",
      type,
      session_id: `"${sessionID}"`,
      author: "Artisan",
      superseded_by: "null"
    };
  }

  // A declared artifact whose body stops at the closing fence.
  function frontmatterOnly(fields) {
    const lines = Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n");
    return `---\n${lines}\n---\n`;
  }

  // The same declared artifact with a body that carries a heading and content.
  function completeBody(fields, heading) {
    return `${frontmatterOnly(fields)}\n${heading}\n\n- delivered the phase artifact\n`;
  }

  function registryContent(sessionID, rows) {
    const yaml = rows.map(([id, state]) => `  ${id}: ${state}`).join("\n");
    return `${frontmatterOnly(kdFields("milestones", sessionID))}\n## Milestone States\n\n\`\`\`yaml\nmilestones:\n${yaml}\n\`\`\`\n\n## Milestone Details\n\n| Milestone ID | Description | State |\n| ------------ | ----------- | ----- |\n${rows.map(([id, state]) => `| ${id} | desc | ${state} |`).join("\n")}\n`;
  }

  // Starts the session at the phase under test with the given artifacts landed
  // on disk, stamped forward of the phase-entry anchor so a freshness gate
  // never decides the case the completeness floor is meant to decide.
  async function startAt(sessionID, phase, files) {
    await hooks["chat.params"]({ sessionID, agent: "overseer" }, {});
    hooks.sessionPhaseMap.set(sessionID, phase);
    hooks.sessionPhaseMap.set(`${sessionID}:sid`, sessionID);
    for (const [filename, content] of files) {
      writeFileSync(join(knowledgeDir, filename), content);
      stampFresh(join(knowledgeDir, filename));
    }
  }

  function advance(sessionID, phase) {
    return hooks.checkDiskAdvancement(sessionID, phase, hooks.sessionPhaseMap, hooks.swarmDispatchCount);
  }

  const genericFamilies = [
    { family: "intent", phase: "INTENT", prefix: "intent" },
    { family: "exploration", phase: "EXPLORE", prefix: "exploration" },
    { family: "analysis", phase: "INVESTIGATE", prefix: "analysis" },
    { family: "spec", phase: "ALIGN", prefix: "spec" },
    { family: "composed", phase: "EXTRACT", prefix: "composed" },
    { family: "process", phase: "EVOLVE", prefix: "process" }
  ];

  it.each(genericFamilies)(
    "a frontmatter-only $family artifact does not advance $phase",
    async ({ family, phase, prefix }) => {
      const s = `advance-red-${family}`;
      const phaseValue = hooks.STATES[phase];
      await startAt(s, phaseValue, [[`${prefix}-feature-${s}.md`, frontmatterOnly(kdFields(family, s))]]);
      expect(advance(s, phaseValue)).toBe(false);
    }
  );

  it.each(genericFamilies)(
    "a complete-body $family artifact advances $phase",
    async ({ family, phase, prefix }) => {
      const s = `advance-green-${family}`;
      const phaseValue = hooks.STATES[phase];
      await startAt(s, phaseValue, [
        [`${prefix}-feature-${s}.md`, completeBody(kdFields(family, s), `# ${family.toUpperCase()}: test`)]
      ]);
      expect(advance(s, phaseValue)).toBe(true);
    }
  );

  it("a body without a heading does not advance", async () => {
    const s = "advance-no-heading";
    await startAt(s, hooks.STATES.INTENT, [
      [`intent-feature-${s}.md`, `${frontmatterOnly(kdFields("intent", s))}\nplain prose with no heading\n`]
    ]);
    expect(advance(s, hooks.STATES.INTENT)).toBe(false);
  });

  it("an artifact with no frontmatter does not advance", async () => {
    const s = "advance-no-frontmatter";
    await startAt(s, hooks.STATES.INTENT, [[`intent-feature-${s}.md`, "test content\n"]]);
    expect(advance(s, hooks.STATES.INTENT)).toBe(false);
  });

  it("a frontmatter-only plan KD does not advance DECOMPOSE", async () => {
    const s = "advance-plan-red";
    await startAt(s, hooks.STATES.DECOMPOSE, [
      [`plan-feature-${s}.md`, frontmatterOnly(kdFields("plan", s))],
      [`milestones-feature-${s}.md`, registryContent(s, [["M1", "pending"]])]
    ]);
    expect(advance(s, hooks.STATES.DECOMPOSE)).toBe(false);
  });

  it("a complete-body plan KD advances DECOMPOSE", async () => {
    const s = "advance-plan-green";
    await startAt(s, hooks.STATES.DECOMPOSE, [
      [`plan-feature-${s}.md`, completeBody(kdFields("plan", s), "# PLAN: test")],
      [`milestones-feature-${s}.md`, registryContent(s, [["M1", "pending"]])]
    ]);
    expect(advance(s, hooks.STATES.DECOMPOSE)).toBe(true);
  });

  it("a frontmatter-only impl KD leaves its milestone row without evidence", async () => {
    const s = "advance-impl-red";
    await startAt(s, hooks.STATES.SWARM, [
      [`milestones-feature-${s}.md`, registryContent(s, [["M1", "in-progress"]])],
      [`impl-M1-feature-${s}.md`, frontmatterOnly(kdFields("impl", s))]
    ]);
    expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(false);
    expect(advance(s, hooks.STATES.SWARM)).toBe(false);
  });

  it("a complete-body impl KD carries its milestone row's evidence", async () => {
    const s = "advance-impl-green";
    await startAt(s, hooks.STATES.SWARM, [
      [`milestones-feature-${s}.md`, registryContent(s, [["M1", "in-progress"]])],
      [`impl-M1-feature-${s}.md`, completeBody(kdFields("impl", s), "# IMPLEMENTATION SUMMARY: test")]
    ]);
    expect(hooks.checkAllMilestonesCheckedOff(s, hooks.sessionPhaseMap).ok).toBe(true);
    expect(advance(s, hooks.STATES.SWARM)).toBe(true);
  });

  it("a frontmatter-only review KD does not advance VERIFY", async () => {
    const s = "advance-review-red";
    const fields = { ...kdFields("review", s), verdict: "PASS" };
    await startAt(s, hooks.STATES.VERIFY, [[`review-feature-${s}.md`, frontmatterOnly(fields)]]);
    expect(advance(s, hooks.STATES.VERIFY)).toBe(false);
  });

  it("a complete-body review KD advances VERIFY", async () => {
    const s = "advance-review-green";
    const fields = { ...kdFields("review", s), verdict: "PASS" };
    await startAt(s, hooks.STATES.VERIFY, [[`review-feature-${s}.md`, completeBody(fields, "# REVIEW: test")]]);
    expect(advance(s, hooks.STATES.VERIFY)).toBe(true);
  });

  it("a frontmatter-only preflight KD does not advance PREFLIGHT", async () => {
    const s = "advance-preflight-red";
    const fields = { ...kdFields("preflight", s), preflight_verdict: "PASS" };
    await startAt(s, hooks.STATES.PREFLIGHT, [[`preflight-feature-${s}.md`, frontmatterOnly(fields)]]);
    expect(advance(s, hooks.STATES.PREFLIGHT)).toBe(false);
  });

  it("a complete-body preflight KD advances PREFLIGHT", async () => {
    const s = "advance-preflight-green";
    const fields = { ...kdFields("preflight", s), preflight_verdict: "PASS" };
    await startAt(s, hooks.STATES.PREFLIGHT, [[`preflight-feature-${s}.md`, completeBody(fields, "# PREFLIGHT: test")]]);
    expect(advance(s, hooks.STATES.PREFLIGHT)).toBe(true);
  });

  it("a frontmatter-only cleanup KD does not advance CLEANUP", async () => {
    const s = "advance-cleanup-red";
    await startAt(s, hooks.STATES.CLEANUP, [[`cleanup-feature-${s}.md`, frontmatterOnly(kdFields("cleanup", s))]]);
    expect(advance(s, hooks.STATES.CLEANUP)).toBe(false);
  });

  it("a complete-body cleanup KD advances CLEANUP", async () => {
    const s = "advance-cleanup-green";
    await startAt(s, hooks.STATES.CLEANUP, [[`cleanup-feature-${s}.md`, completeBody(kdFields("cleanup", s), "# CLEANUP: test")]]);
    expect(advance(s, hooks.STATES.CLEANUP)).toBe(true);
  });
});
