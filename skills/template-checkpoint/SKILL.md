---
name: template-checkpoint
description: "KD template for creating CHECKPOINT documents. Load this skill, then use the template body as your KD structure reference."
---

---

title: "CHECKPOINT: {{description}}"
version: 1.0.0
status: draft
type: checkpoint
session_id: "{{session_id}}"
author: Committer
superseded_by: null
---

<!-- Filename: knowledge/checkpoint-{{feature}}-{{session_id}}-gen{{generation}}.md -->
<!-- GENERATION: {{generation}} is the lifecycle counter from protocol-gate state. Each lifecycle's KDs are scoped to its generation (`-genN-` after the session ID) so stale KDs from prior lifecycles are never matched. Use the generation value provided by the dispatcher. -->

# CHECKPOINT: {{description}}

## What Was Committed

{{Summary of changes committed in this checkpoint — list files, scopes, and commit types}}

### Batch 1: {{module/scope}}

- **Type**: {{feat/fix/refactor/docs/test/chore}}
- **Files**: {{comma-separated list}}
- **Message**: {{commit message}}

### Batch 2: {{module/scope}}

- **Type**: {{feat/fix/refactor/docs/test/chore}}
- **Files**: {{comma-separated list}}
- **Message**: {{commit message}}

## Remaining Work

{{Description of what remains — uncommitted files, pending changes, or work still in progress}}

## Verification

- [ ] All staged changes committed successfully
- [ ] Commit messages follow repository conventions
- [ ] No knowledge/ files included in commits

## Process Friction

_This section is optional — include it when friction was encountered during work._

| ID     | Issue                       | Severity            | Status                  | Fixed by            |
| ------ | --------------------------- | ------------------- | ----------------------- | ------------------- |
| PF-001 | {{description of friction}} | {{low/medium/high}} | {{unresolved/resolved}} | {{agent or PR ref}} |

## Checkpoint Scope

A checkpoint KD is a work-in-progress save. A milestone may have several steps, hence several Committers and several checkpoint KDs, and the count is unknown before the act. Milestone evidence is the impl KD; the registry rows pair one-to-one with milestones, and checkpoint KDs are an unbounded work-in-progress count that sits beside them.

The commit payload is the tracked, non-gitignored changes this dispatch commits, together with the checkpoint KD this dispatch writes at the `RESULT KD` path. The milestone's impl KD and its registry row are written after the checkpoint, so their absence at checkpoint time is the expected state. A reopened milestone's existing impl KD is available as a context read without standing as a precondition.
