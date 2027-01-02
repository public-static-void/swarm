---
name: template-review
description: "KD template for creating REVIEW documents (merged review + audit: the review KD carries both the Review Findings and the Audit sections). Load this skill, then use the template body as your KD structure reference."
---

---

title: "REVIEW: {{artifact reviewed}}"
version: 1.0.0
status: draft
type: review
session_id: "{{session_id}}"
author: Inspector
superseded_by: null
verdict: {{PASS | FAIL}}
reopen_target: {{[M3, M7] — REQUIRED on FAIL, omitted on PASS}}
---

<!-- Filename: knowledge/review-{{artifact}}-{{session_id}}-gen{{generation}}.md -->
<!-- GENERATION: {{generation}} is the lifecycle counter from protocol-gate state. Each lifecycle's KDs are scoped to its generation (`-genN-` after the session ID) so stale KDs from prior lifecycles are never matched. Use the generation value provided by the dispatcher. -->

# REVIEW: {{artifact}}

## Verdict

{{PASS / FAIL}}

The `verdict` frontmatter field above is the single machine source — protocol-gate
reads it during VERIFY, and the REVIEW KD carries the lifecycle acceptance proof (full suite re-run, dependency and SAST scans, traceability matrix). `MISSING` (absent or invalid) blocks VERIFY with a
diagnostic and is not treated as PASS; `PASS` advances when this review KD is
newer than the newest `impl-*` KD (fresh PASS after the last fix — a stale PASS
blocks); `FAIL` auto-regresses VERIFY→SWARM and reopens the milestone rows named
by the `reopen_target` field.

**Escalation.** To block advancement and escalate a design-level failure instead of
requesting a fix, issue `FAIL` with no `reopen_target` field and add a level-2
section titled `Escalation` carrying at least one non-empty line before the next
level-2 heading. That section is the escalation: the gate blocks with
`REOPEN_TARGET_INVALID reason=no-reopen-target`, regresses nothing, and reopens
nothing, leaving the phase at VERIFY for a user decision. A `FAIL` that both names
targets and carries the section is `VERDICT_AMBIGUOUS` and blocks. An empty section
counts as absent, and `PASS` ignores the section.

A `FAIL` whose owning phase sits above SWARM routes backward rather than escalating:
`Owning Phase` names the phase that must repair the artifact and `Consuming Act`
names the act in this review that consumed it and saw the defect, so a defect in a
SPEC, PLAN, registry or INTENT artifact is a repair with an owner, dispatched backward
to that phase through the transition the lifecycle declares for VERIFY, and not a
design flaw. The reopened SWARM rows cover the SWARM-owned share of the finding.
Where the owning phase is INTENT, no declared transition reaches it, so the
escalation route is what remains.

A finding carried forward by a `PASS` verdict names its **scheduled consuming act**
alongside `Owning Phase` and `Consuming Act`: the dispatch that will consume the
repair, so a carried finding reaches an act rather than staying a label. That
scheduled act is a re-execution — a declared check satisfied by a paraphrase of
its output does not count, and the milestone owning independent re-execution must
re-execute rather than copy an earlier row.

Where a finding reports a contradiction, it names which half holds and why: of two
plan instructions that are mutually unsatisfiable, it states which one the tree
supports, and where a premise was not read from the tree, it names the premise the
tree refutes. The self-consistency pass recorded in the PLAN is the record the
finding measures against, so a finding that contradicts it says so.

## Verdict Rules (reopen_target mandate)

- A **FAIL** MUST carry `reopen_target` in the frontmatter, naming the checked-off
  milestone row ids the fix must redo — a list (`reopen_target: [M3, M7]`) or a
  single id (`reopen_target: M3`). The protocol-gate reads that field to reopen
  rows when a FAIL regresses VERIFY→SWARM.
- Prose is provenance: the field selects the rows. Milestone-shaped tokens in
  findings, the traceability matrix or a `References` list stay provenance, so
  name the rows under repair in the field.
- A field that is absent, empty, malformed, declared twice, or naming a row the
  registry does not have is **refused**: the gate blocks with
  `REOPEN_TARGET_INVALID` carrying `no-reopen-target`, `invalid-reopen-target`,
  `ambiguous-target` or `unresolvable-reopen-target`, regresses nothing and
  reopens nothing. Re-issue the review with a usable field rather than relying on
  the refusal.
- A target naming a row that is not checked-off reopens nothing and is recorded as
  `REOPEN_NOOP reason=not-checked-off`.
- `PASS` ignores the field: a field on a PASS is recorded as `REOPEN_TARGET_IGNORED`
  and changes no state.

## Review Findings

A finding names who owns the repair: `Owning Phase` is the phase whose artifact must
change, so a defect in a SPEC, PLAN, registry or INTENT artifact does not read as a
SWARM defect, and `Consuming Act` is the act in this review that consumed the
artifact and saw the defect — the traceability pass, the audit sweep or the purpose
check — so the owning phase knows which consumption found it. `Milestone` stays
provenance: the gate reads `reopen_target`.

The finding's `File` field carries file:line beside the actual state and the
expected state. A reference the repair keeps resolving anchors by heading, symbol,
path, or API name, so it reads the same after the code moves.

### F001: {{finding title}}

- **Requirement**: {{R001}}
- **Plan Step**: {{P001}}
- **File**: {{path/to/file}}:{{line}}
- **Severity**: {{critical / major / minor}}
- **Status**: {{PASS / FAIL}}
- **Detail**: {{what's wrong and why}}
- **Owning Phase**: {{INTENT / PREFLIGHT / EXPLORE / INVESTIGATE / ALIGN / DECOMPOSE / SWARM}}
- **Consuming Act**: {{the act that consumed the artifact and saw the defect — traceability pass / audit sweep / purpose check}}
- **Milestone** (provenance — the gate reads `reopen_target`, not this line): {{M\d+ id}}

### F002: {{finding title}}

### Traceability Matrix

| Req ID | Plan Step | Artifact  | Declared Gate | Actually-Run Gate | Test/Check     | Evidence       | Status      |
| ------ | --------- | --------- | ------------- | ----------------- | -------------- | -------------- | ----------- |
| R###   | P###      | `src/...` | `npm test`    | `npm test`        | `npm test ...` | `12 passed`    | PASS / FAIL |
| R###   | P###      | `src/...` | `npm test`    | `npm test`        | `npm test ...` | `logs/e2e.log` | PASS / FAIL |

Each row's evidence is the declared command's literal output or a durable path to the captured artifact, and each row stands alone — a paraphrase of an output, and a row that leans on another row's capture, are not evidence.

## Audit

### Scope

{{What was audited — code, config, dependencies, infrastructure, secrets,
third-party dependency versions, SAST/dependency scan output}}

### Risk Summary

- **Critical**: {{count}}
- **High**: {{count}}
- **Medium**: {{count}}
- **Low**: {{count}}

### Security Findings

### A001: {{vulnerability}}

- **Severity**: {{critical / high / medium / low}}
- **CWE**: {{CWE-ID if applicable}}
- **File**: {{path}}
- **Description**: {{the vulnerability}}
- **Remediation**: {{how to fix}}
- **Owning Phase**: {{INTENT / PREFLIGHT / EXPLORE / INVESTIGATE / ALIGN / DECOMPOSE / SWARM}}
- **Consuming Act**: {{the act that consumed the artifact and saw the finding — traceability pass / audit sweep / purpose check}}
- **Milestone** (provenance — the gate reads `reopen_target`, not this line): {{M\d+ id}}

### A002: ...

## Test Results (optional)

Summarize test execution results relevant to each finding.

| Test Suite | Tests Run | Passed | Failed | Coverage |
| ---------- | --------- | ------ | ------ | -------- |
|            |           |        |        |          |

## Pass Rate (optional)

Overall acceptance criteria pass rate.

- **Passed**: X / Y criteria
- **Percentage**: XX%
- **Blocking failures**: list any ACs that failed with FAIL verdict

## Prior Rounds

Each review round records the prior rounds' verdicts and outcomes here before the
per-round overwrite: the verdict each round reached, the transition it triggered, and
the state the milestone rows were left in. A round that ends before its verdict is
written still lands in this section, so its rows read as reviewed and failed rather
than unreviewed.

## Process Friction

_This section is optional — include it when friction was encountered during work._

| ID     | Issue                       | Severity            | Status                  | Fixed by            |
| ------ | --------------------------- | ------------------- | ----------------------- | ------------------- |
| PF-001 | {{description of friction}} | {{low/medium/high}} | {{unresolved/resolved}} | {{agent or PR ref}} |

## References

Runtime KDs are cleanup targets, so a claim that has to outlive the lifecycle names at least one durable substitute — a commit, an issue record, a memory entry, a report, or a tracked file — beside its runtime pointer.

- {{durable substitute carrying the claim}}
- {{runtime KD path: the pointer to the substitute}}
