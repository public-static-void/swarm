# Deferred scope: verbatim assertion cleanup in `tests/config-guard.test.js`

The assertion-shape doctrine and the structural lint backstop forbid verbatim
layout and verbatim prose assertions in tests going forward. The sites listed
here predate that rule and stay as they are: they remain present, working, and
unmodified. Converting or deleting them is outside the current lifecycle's
acceptance and is carried as the follow-up below.

## Deferred classes

| Class | Scope |
| --- | --- |
| 1 | Other literal grant-block pins in `tests/config-guard.test.js` — guards that build, strip, or regex-match an exact YAML rule block against a role file (baseline anchors `:1158-1174`, `:1694-1705`, `:1742-1855`, `:4409`, `:8825-8837`; e.g. `ISSUE_READ_ALLOW`, `expect(readAgent("artisan.md")).toContain("- action: memory_note")`). |
| 2 | Source-substring pins — assertions over plugin source text (baseline anchors `:2442`, `:4940-4947`; e.g. `gateSource.toContain("function checkAllMilestonesCheckedOff")`, `TRANSPORT_TOOLS`/`admitTool` substrings). Behavior tests under `tests/plugins/**` cover the same paths. |
| 3 | Prose-fact tables and remaining prose pins — ~284 `.toContain`/`.toMatch` occurrences across ~90 describes in `tests/config-guard.test.js`, including `EVIDENCE_SHAPE_FACTS`, `DURABLE_SUBSTITUTE_FACTS`, `DEFERRAL_PROVENANCE_FACTS`, `PIN_SHAPE_FACTS`, `AMEND_REPLACE_FACTS`, `ARTIFACT_IDENTITY_FACTS`, `CONTINUITY_CARRIER_FACTS`, `KD_SYSTEM_LOAD_SENTENCE`/`CONTINUITY_CARRIER_SENTENCE`, `TURN_CRITERIA`, `STORE_ROUTING_GROUND_RULE_FACTS`, `GUARDED_SURFACE_FACTS`. |
| 4 | Duplicate `permissionRules` parser and shared-helper hoist — `permissionRules` is duplicated in `tests/config-guard.test.js` and `tests/plugins/knowledge-gate/index.test.js`; hoisting both copies to one shared test helper is deferred. |

Baseline anchors are line coordinates from before the role-read-scope repair in
`tests/config-guard.test.js`; they shift with any edit above them, so locate a
site by name and surrounding content.

## Follow-up

- **Instruction-only contracts with no executable consumer.** A contract that
  lives only in instruction prose and has no executable consumer reading that
  text (a plugin parser, a lint rule, a template renderer) is not a behavioral
  assertion. Conversion to an executable-consumer test, deletion, or a named
  exception is deferred to the wider audit; none is carried by a new prose pin
  in the meantime.
- **Wider audit unscheduled.** The audit across classes 1–4 is not scheduled in
  this record. When it runs, each pin either asserts the parsed structure or a
  code path's output, or is deleted, and the behavior coverage moves to an
  executable consumer.
- **Shared-helper hoist deferred with class 4.** The duplicate parser stays
  duplicated until the audit; a schema change mirrors both copies.
- **Issue copy.** A `scope: swarm` issue record in the swarm issue store may
  later carry a copy of this deferral for Habit Builder records; this tracked
  file is the durable carrier of the deferral across lifecycle cleanup.

## Relation to the structural lint backstop

The `assertion-shape/no-verbatim-assertion` ESLint rule flags only an inline
string-literal expected operand with a line break passed to `.toContain` or
`.toMatch`; it performs no prose matching and does not trace variables, so the
deferred sites above stay unflagged and the repository lint run is green.
