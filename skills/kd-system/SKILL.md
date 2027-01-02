---
name: kd-system
description: "Knowledge Document System for the Agentic Swarm. Use when creating, updating, or managing Knowledge Documents (KDs) — intent, spec, plan, milestone registry, review, analysis, report, process, implementation summary, checkpoint, or cleanup documents."
---

# KD System — Agentic Swarm

## Overview

The Knowledge Document System (KDS) is the communication backbone of the Agentic Swarm. All state passes through KDs. All agent communication flows through KDs.

## KD Types

| Type                   | Prefix         | Producer      | Consumer                                                                               | Template Skill         |
| ---------------------- | -------------- | ------------- | -------------------------------------------------------------------------------------- | ---------------------- |
| INTENT                 | `intent-`      | Overseer      | Explorer, Analyzer, Spec Weaver, Pathfinder, Artisan, Inspector, Scribe, Habit Builder | `template-intent`      |
| PREFLIGHT              | `preflight-`   | Committer     | Scribe, Habit Builder                                                                  | `template-preflight`   |
| SPEC                   | `spec-`        | Spec Weaver   | Pathfinder, Artisan, Inspector, Scribe, Habit Builder                                  | `template-spec`        |
| PLAN                   | `plan-`        | Pathfinder    | Artisan, Inspector, Scribe, Habit Builder                                              | `template-plan`        |
| MILESTONE REGISTRY     | `milestones-`  | Pathfinder    | Overseer, Artisan, Inspector                                                           | `template-milestones`  |
| IMPLEMENTATION SUMMARY | `impl-`        | Artisan       | Inspector, Scribe, Habit Builder                                                       | `template-impl`        |
| REVIEW                 | `review-`      | Inspector     | Artisan, Scribe, Habit Builder                                                         | `template-review`      |
| ANALYSIS               | `analysis-`    | Analyzer      | Spec Weaver, Scribe, Habit Builder                                                     | `template-analysis`    |
| REPORT                 | `report-`      | Overseer      | User                                                                                   | `template-report`      |
| PROCESS                | `process-`     | Habit Builder | User                                                                                   | `template-process`     |
| COMPOSED               | `composed-`    | Scribe        | Habit Builder                                                                          | `template-composed`    |
| EXPLORATION            | `exploration-` | Explorer      | Analyzer, Spec Weaver, Scribe, Habit Builder                                           | `template-exploration` |
| CHECKPOINT             | `checkpoint-`  | Committer     | Scribe, Habit Builder                                                                  | `template-checkpoint`  |
| CLEANUP                | `cleanup-`     | Committer     |                                                                                        | `template-cleanup`     |

**Consumer legend:**

- Agents: Spec Weaver, Pathfinder, Artisan, Inspector, Scribe, Analyzer, Habit Builder, Explorer, User
- Plugins read all KDs for disk checks — not listed as consumers
- Overseer writes INTENT/REPORT. Input comes from the user and from issue files surfaced by the Knowledge Gate plugin
- Committer writes PREFLIGHT/CHECKPOINT/CLEANUP. Input comes from the dispatch MODE field and skill protocols

## KD Structure

Every KD must have:

1. **YAML frontmatter** with: `title`, `version`, `status`, `type`, `session_id`, `author`, `superseded_by`
2. **Body** with sections appropriate to its type — see the Pre-Creation Compliance Checklist below and the corresponding template for the expected structure.

## Frontmatter Fields

```yaml
---
title: "TYPE: Descriptive Title"
version: 1.0.0
status: draft
type: spec
session_id: "{{session_id}}"
author: Agent Name
superseded_by: null
---
```

**Status values:** `draft` → `review` → `approved` → `superseded`

## Status Transitions

```
draft──►review──►approved──►superseded
  ▲        ▲          ▲            ▲
Created  Ready     Passed       Replaced
by agent for rev.  review      by new KD
```

## Naming Convention

```
{type}-{descriptive-name}-{session_id}-gen{generation}.md
```

Example: `spec-auth-flow-ses_0711b9644ffe-gen1.md`

The `-gen{N}` suffix is the lifecycle generation from protocol-gate state. Each lifecycle's KDs are scoped to its generation — the protocol-gate matches KDs whose generation equals the current lifecycle generation, and stale KDs from prior lifecycles stay inert. Legacy KDs without `-genN-` are treated as generation 0.

## Storage

- Runtime KDs live under project-relative `knowledge/` directory

Runtime KDs are cleanup targets at lifecycle end, so a KD claim that has to outlive its lifecycle names at least one durable substitute — a commit, an issue record, a memory entry, a report, or a tracked file. The claim and its substitute travel together: a reader who finds the runtime KD follows the named substitute past cleanup.

## Amending and Replacing a KD

When a write updates an existing KD, choose the basis by how much of the existing artifact stays valid, and record the basis and the version bump in the write:

- **Amend** when most of the existing artifact stays valid: apply targeted edits, keep the preserved sections intact, and bump the `version` field.
- **Replace in place** when the majority of the existing artifact is invalid or superseded: write the new content on the same file and bump the `version` field.

Amend and in-place replace share the fixed naming path — `{type}-{descriptive-name}-{session_id}-gen{generation}.md` — so the recorded basis (amend or replace) and the version bump are what distinguish them; a replace lands in place on the same file and creates no duplicate file.

A durable rewrite substitutes its claim in place and records the supersession: set `superseded_by` where a superseding artifact takes over, and state what changed beside the substituted claim, so the superseded claim is not left live beside the new one. The record names the earlier claim and the rewrite that replaced it, so a reader holding either version finds the other.

## Artifact Identity Test

Decide dispatch continuity by comparing the dispatched `RESULT KD` against the existing current-session/current-generation artifact:

- Canonicalize both names to the canonical artifact, the SWARM milestone registry row or the PLAN-named artifact path, rather than comparing raw path strings: a path alone cannot carry identity because one artifact can be dispatched under a descriptive name that differs from its registry row or PLAN name, and a superseded or abandoned artifact can still sit at its path.
- The scope delta is not an identity input: a changed scope does not make a different artifact.
- Record continuity `same` when a live artifact exists at that canonical name; the dispatch is rework of the existing artifact.
- Record continuity `fresh: new-task` when the canonical artifact is absent, or when it is explicitly marked abandoned or superseded (`status: superseded`, a non-null `superseded_by`, or a recorded abandonment); the dispatch is a new task.

No plugin state and no new schema field is introduced: the test reads the existing artifact on disk and its frontmatter fields.

## Pre-Creation Compliance Checklist

Before creating any KD, verify each of these:

### Step 1: Frontmatter

- [ ] `title` — `"TYPE: Descriptive Title"` format
- [ ] `version` — Semantic version MAJOR.MINOR.PATCH
- [ ] `status` — `draft` | `review` | `approved` | `superseded`
- [ ] `type` — Matches one of the KD types defined in the table above
- [ ] `session_id` — `"{{session_id}}"`
- [ ] `author` — Your agent name
- [ ] `superseded_by` — `null` for new KDs, path string for superseded

### Step 2: Body Structure

- [ ] Body follows the structure defined in the corresponding template skill
- [ ] All template placeholders (`{{...}}`) replaced with actual content
- [ ] (optional) Process Friction section present if issues encountered
- [ ] Friction table has correct columns: ID, Issue, Severity, Status, Fixed by

### Step 3: Naming

- [ ] File name: `{prefix}-{descriptive-name}-{session_id}-gen{generation}.md`
- [ ] Prefix matches the KD type from the table above
- [ ] Generation matches the lifecycle generation provided by the dispatcher

### Step 4: Storage

- [ ] Saved to project-relative `knowledge/` directory
- [ ] Directory exists (create if missing)

### Step 5: Process Friction (optional)

- [ ] If friction was encountered during this work, append a `## Process Friction` section at the end of the body (after Content, before References)
- [ ] Table columns: ID, Issue, Severity, Status, Fixed by
- [ ] Severity is `low` (a fix local to this agent's remit), `medium` (a change reaching other agents, or ambiguous requirements), or `high` (a wildcard permission, an identity/description change, or a model-config change)
- [ ] Omit the section when friction is absent

## Post-Creation Verification

After writing the KD file:

1. File exists on disk at expected path
2. Frontmatter parses correctly as YAML
3. All 7 required frontmatter fields are present
4. Body follows expected structure for the KD type
5. (optional) If Process Friction section is present, verify table columns: ID, Issue, Severity, Status, Fixed by

**Complete all checks before concluding your task.**

### One-Pass Write and Repair

A terminal artifact is written in one pass: the write that creates the file carries the full body, because the advance gate reads the body beyond the frontmatter fence and a file that stops at the fence cannot satisfy it.

A rewrite is a repair, and a repair restates its closure evidence: what changed, why, and what a reader who consumed the earlier version must re-read. A reader holding the earlier version can then tell which claims moved and which still stand.

## Usage

When creating a KD:

1. Load this skill to access the template reference
2. Load the corresponding template skill using the `skill` tool: `skill("template-{type}")`
3. Run the Pre-Creation Compliance Checklist above
4. Copy the template structure and fill in the placeholders
5. Save to `knowledge/{prefix}-{name}-{session_id}-gen{generation}.md`
6. Run Post-Creation Verification
7. Set `status: draft` initially, advance through states as it moves through gates
