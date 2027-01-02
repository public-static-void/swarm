---
name: code-review-skill
description: "Code review skill covering review criteria checklist, V-Model traceability verification, architecture alignment validation, convention compliance checking, and documentation completeness assessment. Trigger on: review, code review, quality gate, traceability."
---

# Code Review Skill

## OVERVIEW

Covers systematic code review processes including review criteria evaluation, V-Model requirement-to-implementation traceability, architectural pattern alignment verification, project convention compliance checking, and documentation completeness assessment. Scope covers reviewing existing code changes for correctness, quality, and alignment. Security concerns are flagged during review.

## CONVENTIONS

- Reviews follow a structured checklist approach; every review evaluates the same categories consistently.
- Require every implementation change to trace to a requirement, user story, or bug report.
- Architecture alignment: changes must conform to the project's established architectural patterns (layering, module boundaries, dependency direction). Violations require explicit justification and architectural review approval.
- Convention compliance: code must follow the project's established conventions for naming, formatting, error handling, logging, and testing. Flag deviations; approve those that improve clarity or correctness.
- Documentation completeness: changes affecting public APIs, configuration, or user-facing behavior must include corresponding documentation updates (API docs, README, inline comments for non-trivial logic).
- Review comments distinguish between blocking issues (must fix before merge) and suggestions (improvements that can be addressed later). Blocking issues are clearly marked.

## CHECKLIST

Each criterion states the property the requirement asks for and names the artifact it judges; a criterion that restates the artifact's current wording judges nothing.

### Correctness and Completeness

- [ ] Implementation satisfies all acceptance criteria from the associated requirement or ticket
- [ ] Edge cases and error conditions are handled, including the happy path and edge cases
- [ ] No partially implemented features, TODO placeholders, or commented-out code blocks
- [ ] All new dependencies are justified and added to the project dependency manifest

### Architecture Alignment

- [ ] Changes follow established layering (controller -> service -> repository) without cross-layer coupling
- [ ] Module boundaries respected — circular dependencies are absent
- [ ] Dependency injection used consistently
- [ ] New abstractions justified by actual variation points

### Convention Compliance

- [ ] Naming follows project conventions (variables, functions, classes, files, directories)
- [ ] Error handling follows project pattern (consistent error types, propagation strategy)
- [ ] Logging follows structured format with appropriate levels (debug, info, warn, error)
- [ ] Code formatting matches project linter/formatter configuration
- [ ] Test names and comments describe behavior — requirement-ID codes (R/AC/M) and issue-number tokens (`issue-\d+`) live in the traceability matrix

### Permission Coherence

- [ ] Grant-consumer check — every advertised grant has a consumer: a tool, skill, or action that the instructions shipping beside it reach for. A grant nothing reaches for is an unowned entitlement — either the instruction it serves is missing or the grant is surplus
- [ ] Ask-vs-question cross-check — every `ask` effect pairs with an open `question` channel, so the confirmation an `ask` raises has a route to be answered. An `ask` effect beside a denied `question` goes back for an `allow` revision or a user-requested human-in-loop approval; a guarded-destructive `ask` boundary is a deliberate carve-out and sits outside this check

### Testing and Traceability

- [ ] New code has corresponding tests at the appropriate level (unit for logic, integration for boundaries)
- [ ] Tests cover happy path, edge cases, and error conditions
- [ ] V-Model traceability: every change links to a requirement, story, or bug report
- [ ] A `deferred` traceability row names the curator-owned store write, the curator (`Habit Builder` or `Scribe`), the owning phase (`EVOLVE` or `EXTRACT`), and the routing note that the write is deferred by design to that phase and reaches the record through the gate's tools; every other unchecked row is a FAIL
- [ ] Every test assertion reads parsed configuration structure or a code path's output — returned value, rendered output, emitted finding; a test that asserts a verbatim config layout (raw configuration bytes, quote- or indentation-sensitive match, literal rule block) or a verbatim prose sentence in a markdown artifact is a blocking FAIL
- [ ] Every guard pin reads each operand its requirement names against one fixed expectation, and its injected-offender case reds one operand at a time — the operand is the parsed contract value; a pin whose fact list is derived from a single operand is incomplete, and a presence assertion satisfied by residual content leaves the property unread
- [ ] Test names describe the behavior under test

### Comments

- [ ] The comment on a non-trivial block states the chosen option, the plausible alternative, and the deciding property — correctness, exactness, cost, or compatibility — and describes the current design, with the edit history in version control; the code states its mechanics through its names

### Documentation

- [ ] Public API changes documented in API specification or OpenAPI/Swagger definitions
- [ ] Configuration changes documented with defaults, valid values, and effects
- [ ] A change that carries documentation is judged by its references: each names a heading, a symbol, a file path, or an API name — because a content anchor survives an insertion, a deletion, a move, and a rename inside the tree, and the reference names the thing rather than a position in it
- [ ] Breaking changes include migration guide or deprecation notice

### Instruction Framing

- [ ] The reviewed change states every behavioral instruction as the expected action — a prohibition is restated as the behavior it wants performed, because a reader acts on the action it is given and a negation leaves that action to be inferred

### Security and Performance

- [ ] No hardcoded secrets, credentials, or API keys
- [ ] Input validation applied at all external boundaries
- [ ] No obvious performance anti-patterns (N+1 queries, unbounded loops, missing indexes)
- [ ] Sensitive data handled appropriately (masked in logs, encrypted at rest if PII)

## PATTERNS

### Structured Review Comment Format

Review comments follow a consistent format: location -> issue type -> description -> recommendation. The location is file:line beside the actual state and the expected state, and a recommendation that must keep resolving anchors by heading, symbol, path, or API name.

```
📍 File: src/services/order.ts, Line 45
🚫 Blocking: Missing input validation
💬 The `quantity` parameter is used in arithmetic without validation. Negative or zero values will produce incorrect totals.
✅ Recommendation: Add validation at the service boundary: if (quantity <= 0) throw new ValidationError('Quantity must be positive');
```

### V-Model Traceability

Trace every change to its originating requirement. The traceability matrix carries one row per requirement with Req ID → Plan Step → Artifact → Declared Gate → Actually-Run Gate → Test/Check → Status, so every artifact traces to at least one requirement and every requirement has a verification entry.

### Review Decision Framework

Classify findings into three categories to guide resolution priority.

| Category   | Symbol | Action                             | Example                                      |
| ---------- | ------ | ---------------------------------- | -------------------------------------------- |
| Blocking   | 🚫     | Must fix before merge              | Security vulnerability, broken functionality |
| Suggestion | 💡     | Fix if feasible; merge proceeds    | Naming improvement, minor refactoring        |
| Question   | ❓     | Clarify intent; change is optional | Unfamiliar pattern — request explanation     |

### Architecture Decision Documentation

When changes deviate from established patterns, document the rationale.

```markdown
## ADR-012: Direct Database Access in Reporting Module

**Context**: The reporting module requires complex aggregations beyond the ORM's efficient expression capability.
**Decision**: Allow raw SQL queries within the ReportingRepository implementation.
**Consequences**: Bypasses ORM abstraction for this module. Requires manual index management and migration coordination.
```

## CONSTRAINTS

- Approve code changes after all blocking issues are resolved.
- Evaluate code changes against existing project conventions.
- Request changes for violations of codified project conventions.
- Approve changes when new business logic includes corresponding tests.
- Verify traceability for every change.
- Flag suspicious security patterns during review and escalate to security-audit-skill.
- Approve changes that maintain acyclic dependency graphs.
