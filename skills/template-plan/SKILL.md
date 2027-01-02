---
name: template-plan
description: "KD template for creating PLAN documents. Load this skill, then use the template body as your KD structure reference."
---

---

title: "PLAN: {{feature name}}"
version: 1.0.0
status: draft
type: plan
session_id: "{{session_id}}"
author: Pathfinder
superseded_by: null
---

<!-- Filename: knowledge/plan-{{feature}}-{{session_id}}-gen{{generation}}.md -->
<!-- GENERATION: {{generation}} is the lifecycle counter from protocol-gate state. Each lifecycle's KDs are scoped to its generation (`-genN-` after the session ID) so stale KDs from prior lifecycles are never matched. Use the generation value provided by the dispatcher. -->

# PLAN: {{feature name}}

## Dependency Graph

```mermaid
flowchart LR
    P001 --> P002
    P001 --> P003
    P002 --> P004
    P003 --> P004
```

## Milestones

Every milestone is an independently dispatchable unit: one Artisan dispatch completes exactly one milestone. Milestones are planned for the SWARM phase and executed by the Artisan agent. Plans include implementation milestones — code changes, config edits, file operations. Verification is handled by the protocol's VERIFY phase. Shape each SWARM milestone as implementation plus handoff: behavior delivery, standing-suite extension in the same milestone, and the handoff block. Each behavior-changing milestone extends the standing suite in place — failing test first for the milestone behavior, minimal code to green, refactor while green. The first implementation milestone creates the standing suite skeleton alongside testable behavior; there is no behavior-less skeleton milestone. Carry each repo-file edit with the milestone that caused it. Milestone IDs must be unique within the plan and match `/^[A-Za-z0-9][A-Za-z0-9_-]*$/` (filesystem-safe — IDs appear in registry filenames and dispatch prompts). Every plan step `P###` must belong to exactly one milestone. State is tracked in the milestone registry KD `knowledge/milestones-{{feature}}-{{session_id}}-gen{{generation}}.md` written by Pathfinder at DECOMPOSE.

### M1: {{milestone description}}

- **Plan Steps**: {{P001, P002}}
- **Completion Criteria**: {{what must be true when this milestone is done}}
- **Dispatch Unit**: one Artisan dispatch completes this milestone independently

### M2: {{milestone description}}

- **Plan Steps**: {{P003}}
- **Completion Criteria**: {{condition}}
- **Dispatch Unit**: one Artisan dispatch completes this milestone independently

## Steps

### P001: {{step description}}

- **Owner**: Artisan
- **Depends on**: {{none / P00X}}
- **Completion**: {{what must be true when done}}
- **Output**: {{what KDs or artifacts produced}}

### P002: {{step description}}

- **Owner**: {{Artisan}}
- **Depends on**: {{P001}}
- **Completion**: {{condition}}
- **Output**: {{artifacts}}

## Self-Consistency

This pass runs before the plan leaves DECOMPOSE, and the section records what it found. Read the whole plan for it rather than one step at a time.

**Satisfiability prompt.** Read every pair of instructions that shares a file, a milestone or a check and confirm the pair holds together: two steps editing one region are ordered or folded into one milestone, and two requirements pulling in different directions carry the resolution that settles them. A pair that is mutually unsatisfiable is a plan defect — resolve it in the plan, or record the resolution that defers it and the milestone that carries the debt. List the shared-surface pairs you checked, so a reviewer tests the ordering instead of re-deriving it.

**Premise-source prompt.** Every premise the plan asserts about the code is read from the tree at the baseline the plan names, with the file and line recorded, or it is re-established by the check it rests on. A premise the tree refutes is corrected in the milestone that leaned on it, and a premise outside the plan's reach is named as pending with the check that settles it.

**Binding resolutions.** A user-confirmed resolution is recorded in `## Binding Resolutions` below, and it supersedes contrary SPEC language at the named milestone alone. With none recorded, the SPEC's defaults bind and that section states so.

## Binding Resolutions

User-confirmed resolutions recorded here are binding and supersede any contrary language in the SPEC's `## Open Questions`.

| Resolution | OQ ref | Source (user decision) |
| ---------- | ------ | ---------------------- |
| {{resolved contract}} | {{OQ-N}} | {{user decision / INTENT ref}} |

Pathfinder records every user-confirmed OQ resolution from the SPEC here at DECOMPOSE.

## Process Friction

_This section is optional — include it when friction was encountered during work._

| ID     | Issue                       | Severity            | Status                  | Fixed by            |
| ------ | --------------------------- | ------------------- | ----------------------- | ------------------- |
| PF-001 | {{description of friction}} | {{low/medium/high}} | {{unresolved/resolved}} | {{agent or PR ref}} |

## References

Runtime KDs are cleanup targets, so a claim that has to outlive the lifecycle names at least one durable substitute — a commit, an issue record, a memory entry, a report, or a tracked file — beside its runtime pointer.

- {{durable substitute carrying the claim}}
- {{runtime KD path: the pointer to the substitute}}
