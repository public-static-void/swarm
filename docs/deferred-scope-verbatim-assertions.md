# Deferred scope: verbatim assertion cleanup in `tests/config-guard.test.js`

The assertion-shape doctrine and the structural lint backstop forbid verbatim
layout and verbatim prose assertions in tests going forward. The sites listed
here predate that rule and stay as they are: they remain present, working, and
unmodified. Converting or deleting them is outside the current lifecycle's
acceptance and is carried as the follow-up below.

## Deferred classes

| Class | Scope |
| --- | --- |
| 1 | Literal grant-block pins outside the permission guards the role-read-scope repair converted — guards that build, strip, or regex-match an exact YAML rule block against a role file (e.g. the permission-table key-shape fixtures in `agent metadata block purity` that regex-match the artisan blanket read allow, the pinned `ANALYZER_INTROSPECTION_COMMANDS` introspection class, and `expect(readAgent("artisan.md")).toContain("- action: memory_note")` in `short-term memory bare channel`). |
| 2 | Source-substring pins — assertions over plugin source text (e.g. the `TOOL_RESTRICTIONS[phaseName]?.[toolID]` and `phase restriction: ${restriction}` pins in `advertised-vs-granted seam — Overseer glob scope`, and the `checkAllMilestonesCheckedOff` / `TRANSPORT_TOOLS` / `admitTool` pins). Behavior tests under `tests/plugins/**` cover the same paths. |
| 3 | Prose-fact tables and remaining prose pins — the `.toContain`/`.toMatch` occurrences across describes in `tests/config-guard.test.js`, including `EVIDENCE_SHAPE_FACTS`, `DURABLE_SUBSTITUTE_FACTS`, `DEFERRAL_PROVENANCE_FACTS`, `PIN_SHAPE_FACTS`, `AMEND_REPLACE_FACTS`, `ARTIFACT_IDENTITY_FACTS`, `CONTINUITY_CARRIER_FACTS`, `KD_SYSTEM_LOAD_SENTENCE`/`CONTINUITY_CARRIER_SENTENCE`, `TURN_CRITERIA`, `STORE_ROUTING_GROUND_RULE_FACTS`, `GUARDED_SURFACE_FACTS`. |
| 4 | Duplicate `permissionRules` parser and shared-helper hoist — `permissionRules` is duplicated in `tests/config-guard.test.js` and `tests/plugins/knowledge-gate/index.test.js`; hoisting both copies to one shared test helper is deferred. |

Sites are named by description rather than by line coordinate: a coordinate
shifts with any edit above it, so a reader locates a site by its describe name
and surrounding content.

## Sites left unmigrated by the role-read-scope repair

The role-read-scope repair converted the permission guards in
`tests/config-guard.test.js` to derived capabilities and scoping invariants.
These duplicated sites were deliberately left in place:

- **Cross-file role-grant duplicate in `tests/plugins/knowledge-gate/index.test.js`** — `describe("tool-exclusivity permission denials")`: `hasRule` assertions over the Habit Builder's issue-store read allow, memory-store read deny, issue-store edit deny and `issue_read` allow, and the Scribe's memory-store read allow and edit deny. Outside the repair's scope (which covers `tests/config-guard.test.js`).
- **Pinned permission-model facts and README statement in `permission model home and role grants`** — the `PERMISSION_MODEL_SECTIONS` section facts (with the hollow-to-red proof), the README statement pins, the skill-name shape match, and the loop-home term sweep. Kept because the existing pinned facts remain required and no new prose pin is added.
- **Pinned introspection class in `analyzer read-only introspection class (swarm/60)`** — the `ANALYZER_INTROSPECTION_COMMANDS` grant pattern and the role-instruction class-rule prose pins.
- **Gate-verification prose labels in `harmless version-probe class`** — the Artisan gate-verification rule labels and the re-run phrasing.
- **README boundary sentence in `working-directory boundary (no external literals)`** — the stated boundary remedy sentence.
- **Generic restriction-path source pins in `advertised-vs-granted seam — Overseer glob scope (A2)`** — the gate source-substring assertions over the generic `TOOL_RESTRICTIONS` lookup; the scope findings themselves are derived from the parsed definition and the advertisement.
- **Overseer body prose pins in `advertised-vs-granted seam — Overseer status scope`** — the status-surface statement, status vocabulary nouns, read-back phrasing, and body absence sweep.
- **Memory-channel literal pins in `short-term memory bare channel`** — the `artisan.md` `- action: memory_note` pin and the knowledge-gate `Callable as memory_note, or through Code Mode as tools.memory_note.` sentence with its occurrence count.
- **Permission-table key-shape fixtures in `agent metadata block purity`** — regexes matching the artisan blanket read-allow block to drop or extend one key.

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
