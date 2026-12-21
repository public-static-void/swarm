import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import pluginModule from "../../../plugins/protocol-gate/index.js";

// A milestone row whose dispatch write missed the flip out of `pending` (or
// `assigned`) still recovers: a live milestone-scoped impl KD settles the row
// to `evidence-landed` through the one settle path, and the verdict commit
// promotes it. These cases drive the production write hook and the settle
// entry points from both source states and keep the `failed` row outside the
// source set.
describe("milestone evidence settles from pending and assigned", () => {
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
    tempRoot = mkdtempSync(join(tmpdir(), "pg-evidence-"));
    knowledgeDir = join(tempRoot, "knowledge");
    stateDir = join(tempRoot, "state");
    priorKnowledgeDir = process.env.PROTOCOL_GATE_KNOWLEDGE_DIR;
    priorStateDir = process.env.PROTOCOL_GATE_STATE_DIR;
    priorLogDir = process.env.PROTOCOL_GATE_LOG_DIR;
    priorDebug = process.env.PROTOCOL_GATE_DEBUG;
    process.env.PROTOCOL_GATE_KNOWLEDGE_DIR = knowledgeDir;
    process.env.PROTOCOL_GATE_STATE_DIR = stateDir;
    protocolLogDir = mkdtempSync(join(tmpdir(), "pg-evidence-log-"));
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

  function implKD(sessionID) {
    return `---
title: "IMPLEMENTATION SUMMARY: feature"
version: 1.0.0
status: draft
type: impl
session_id: "${sessionID}"
author: Artisan
superseded_by: null
---

# IMPLEMENTATION SUMMARY: feature

## What Was Built

- delivered the milestone work
`;
  }

  function registryContent(rows) {
    const yaml = rows.map(([id, state]) => `  ${id}: ${state}`).join("\n");
    const table = rows.map(([id, state]) => `| ${id} | desc | ${state} |`).join("\n");
    return `## Milestone States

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

  function createKD(filename, content) {
    writeFileSync(join(knowledgeDir, filename), content);
  }

  function readRegistry(s) {
    return readFileSync(join(knowledgeDir, `milestones-feature-${s}.md`), "utf8");
  }

  async function startSwarm(s, rows) {
    await hooks["chat.params"]({ sessionID: s, agent: "overseer" }, {});
    hooks.sessionPhaseMap.set(s, hooks.STATES.SWARM);
    hooks.sessionPhaseMap.set(`${s}:sid`, s);
    createKD(`milestones-feature-${s}.md`, registryContent(rows));
  }

  // One gate evaluation of a landed milestone-scoped impl KD: the artisan's
  // write hook judges the incoming document while the landed copy sits on disk.
  async function landImplKD(overseer, milestoneId, callID = "c1") {
    const artisan = `${overseer}-artisan`;
    const relPath = `knowledge/impl-${milestoneId}-feature-${overseer}.md`;
    const content = implKD(overseer);
    createKD(relPath.split("/").pop(), content);
    await hooks["chat.params"]({ sessionID: artisan, agent: "artisan" }, {});
    await hooks["tool.execute.before"](
      { tool: "write", sessionID: artisan, callID },
      { args: { filePath: relPath, content } }
    );
  }

  it.each(["pending", "assigned"])(
    "a %s row reads evidence-landed after one write-hook evaluation of its impl KD",
    async (state) => {
      const s = `evidence-source-${state}`;
      await startSwarm(s, [["M1", state]]);
      await landImplKD(s, "M1");
      expect(readRegistry(s)).toContain("  M1: evidence-landed");
    }
  );

  it("settleMilestoneEvidence advances a pending and an assigned row to evidence-landed", async () => {
    for (const state of ["pending", "assigned"]) {
      const s = `evidence-settle-${state}`;
      await startSwarm(s, [["M1", state]]);
      createKD(`impl-M1-feature-${s}.md`, implKD(s));
      const result = hooks.settleMilestoneEvidence(s, hooks.sessionPhaseMap, "M1");
      expect(result.ok, `${state} row must settle`).toBe(true);
      expect(result.changed).toBe(true);
      expect(readRegistry(s)).toContain("  M1: evidence-landed");
    }
  });

  it("settleStampClearForArtifact admits a pending row and settles it on its landed bytes", async () => {
    const s = "evidence-stamp-pending";
    const base = `impl-M6-first-${s}.md`;
    await startSwarm(s, [["M6", "pending"]]);
    const stamped = implKD(s);
    createKD(base, stamped);
    const snapshots = hooks.getStampSnapshots(hooks.sessionPhaseMap, s, true);
    snapshots[`M6|${base}`] = hooks.digestContent(stamped);
    createKD(base, `${implKD(s)}\n## Fix evidence\n\n- addresses the review finding\n`);
    const result = hooks.settleStampClearForArtifact(s, hooks.sessionPhaseMap, {
      dir: knowledgeDir,
      transport: "after-hook",
      base,
      milestoneId: "M6"
    });
    expect(result.settled).toBe(true);
    expect(readRegistry(s)).toContain("  M6: evidence-landed");
  });

  it("the evidence-landed admissibility set keeps a failed row out", async () => {
    const s = "evidence-failed";
    await startSwarm(s, [["M1", "failed"]]);
    const result = hooks.updateMilestoneRegistry(s, hooks.sessionPhaseMap, "M1", [
      hooks.EVIDENCE_LANDED_STATE
    ]);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("invalid-transition");
    expect(readRegistry(s)).toContain("  M1: failed");
  });

  it("a verdict PASS promotes a pending and an assigned row whose live impl KD sits on disk", async () => {
    for (const state of ["pending", "assigned"]) {
      const s = `evidence-verdict-${state}`;
      await startSwarm(s, [["M1", state]]);
      createKD(`impl-M1-feature-${s}.md`, implKD(s));
      const promoted = hooks.promoteEvidenceRowsOnVerdictPass(
        s,
        hooks.sessionPhaseMap,
        `review-pass-${s}.md`
      );
      expect(promoted, `${state} row must promote`).toBe(1);
      expect(readRegistry(s)).toContain("  M1: checked-off");
    }
  });

  it("a verdict PASS leaves a pending row without live evidence on disk unpromoted", async () => {
    const s = "evidence-verdict-no-evidence";
    await startSwarm(s, [["M1", "pending"]]);
    const promoted = hooks.promoteEvidenceRowsOnVerdictPass(
      s,
      hooks.sessionPhaseMap,
      `review-pass-${s}.md`
    );
    expect(promoted).toBe(0);
    expect(readRegistry(s)).toContain("  M1: pending");
  });
});
