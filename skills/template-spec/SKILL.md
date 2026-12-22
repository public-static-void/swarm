---
name: template-spec
description: "KD template for creating SPEC documents. Load this skill, then use the template body as your KD structure reference."
---

---

title: "SPEC: {{feature name}}"
version: 1.0.0
status: draft
type: spec
session_id: "{{session_id}}"
author: Spec Weaver
superseded_by: null
---

<!-- Filename: knowledge/spec-{{feature}}-{{session_id}}-gen{{generation}}.md -->
<!-- GENERATION: {{generation}} is the lifecycle counter from protocol-gate state. Each lifecycle's KDs are scoped to its generation (`-genN-` after the session ID) so stale KDs from prior lifecycles are never matched. Use the generation value provided by the dispatcher. -->

# SPEC: {{feature name}}

## Overview

{{One-paragraph description of the feature}}

## Check Alignment

{{Summarize your understanding of the intent: the problem, the audience, and the constraints. Record every assumption the requirements rest on and the uncertainties that remain open. Where the evidence leaves a gap, proceed with the best interpretation and name it here.}}

## Functional Requirements

- **R001**: {{requirement}}
- **R002**: {{requirement}}

## Non-Functional Requirements

- **NFR001**: {{performance, security, UX constraint}}

## Interface Contracts

{{Inputs, outputs, API signatures}}

## Acceptance Criteria

- [ ] AC001: {{verifiable criterion referencing R001}}
- [ ] AC002: {{verifiable criterion referencing R002}}

Acceptance criteria for gitignored artifacts (`knowledge/`, `knowledge/issues/`, `knowledge/memory/`) are verified from disk via `read`/`glob`/`grep`. Rewrite any AC about a gitignored artifact that cannot be verified from disk so it verifies from disk.

Any acceptance criterion whose proof requires a rendered browser surface is authored pre-split: the automatable half asserts over the served artifact or served DOM inside the project's declared test gate, and the human half is labeled for the REPORT-phase walkthrough.

Acceptance-criteria legs with a live-server component are authored scripted-equivalent by default: the leg is proven inside the project's declared test gate — a test case that spawns the server on an OS-assigned port and asserts over the served response. A leg that requires a literal human walkthrough is labeled for the REPORT-phase walkthrough.

## Verification Methods

{{For each functional requirement, name the observable check that proves it: a disk read, grep, or glob over the artifact; a test command naming the suite or file it runs; or a hook test. A requirement with no stated method is unverified.}}

| Requirement | Verification method |
| --- | --- |
| R001 | {{observable check}} |
| R002 | {{observable check}} |

## Edge Cases & Failure Modes

- {{Boundary condition, failure path, or degraded mode the requirements must handle}}

## Open Questions

- {{Question that needs resolution}}

Unresolved OQ options remain open until the user resolves them. Binding resolutions land in the PLAN KD's `## Binding Resolutions` and supersede this section; consumers must read the PLAN for the authoritative resolved contract.

## Process Friction

_This section is optional — include it when friction was encountered during work._

| ID     | Issue                       | Severity            | Status                  | Fixed by            |
| ------ | --------------------------- | ------------------- | ----------------------- | ------------------- |
| PF-001 | {{description of friction}} | {{low/medium/high}} | {{unresolved/resolved}} | {{agent or PR ref}} |

## References

Runtime KDs are cleanup targets, so a claim that has to outlive the lifecycle names at least one durable substitute — a commit, an issue record, a memory entry, a report, or a tracked file — beside its runtime pointer.

- {{durable substitute carrying the claim}}
- {{runtime KD path: the pointer to the substitute}}
