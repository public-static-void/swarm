---
name: escalation-protocol
description: "Escalation protocol for the Agentic Swarm. Use when encountering an issue beyond the agent's resolution capability — defines two-step escalation, trigger conditions, the structured reporting format, and Overseer response procedures."
---

# Escalation Protocol

## Overview

When an agent encounters a situation beyond its resolution scope, it escalates directly and produces verified results. This skill defines the complete escalation protocol — the single source of truth for all agents and the Overseer.

## When to Load This Skill

- **Agents**: Load this skill when you encounter an issue beyond your resolution scope (any of the 5 trigger conditions below). Use the ESCALATION format to report back to Overseer.
- **Overseer**: Load this skill when you receive an escalation from any agent. Follow the Overseer Response section to process it.

## Two-Step Escalation

### Step 1 (preferred): Agent → Overseer

Agent reports back to Overseer via the agent's return message. The agent describes: (a) what failed, (b) what was attempted, (c) what tool/permission/information is needed to proceed. The Overseer resolves or dispatches a different agent.

The agent uses this structured format:

```
ESCALATION:
Agent: <agent name>
Task: <what was being attempted>
Failed action: <what failed>
Attempted: <what the agent tried before escalating>
Needed: <what resource/permission/tool is missing>
Proposed resolution: <delegate to Agent X, grant permission Y, or use tool Z>
```

### Step 2 (fallback): Overseer → User

When the Overseer lacks resolution capability, the Overseer escalates to the user via structured REPORT KDs. Agents escalate solely through the Overseer.

## Trigger Conditions

An agent MUST escalate when any of these conditions apply:

| #   | Condition                | Description                                          | Example                                                       |
| --- | ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------- |
| 1   | Missing permission       | A required action is denied by the permission system | Edit path denied, bash command denied                         |
| 2   | Missing tool             | The agent lacks a tool required for the task         | `webfetch`, `websearch`, `lsp`, etc.                          |
| 3   | Inaccessible information | The task requires data inaccessible to the agent     | External API, user credentials, offline resource              |
| 4   | Outside skillset         | The task falls outside the agent's defined role      | Scribe asked to write code, Overseer asked to edit files      |
| 5   | Ambiguous requirements   | Requirements unresolvable from existing KDs          | Missing SPEC, contradictory PLAN, unclear acceptance criteria |

### Trigger #1 precondition — shell-denial follow-through

A shell-denial escalation under trigger #1 is well-formed when it carries a log of distinct alternatives already tried with observed outcomes; escalation after a single or small number of denied attempts carrying no such log is malformed. Guardrail: reaching an allowed outcome through a dedicated tool instead of shell counts as legitimate fallback; evading a by-design scope wall counts as bypass — e.g. routing read/write work through subagents to evade scope limits — and fails review.

### Denial-Handling Steps

Any role that meets a missing allowance follows the same steps, whatever stack is in hand:

1. **Read the denial.** The refusal names the denied tool, segment or path and lists the variants the role does hold. Isolate the scoped segment and re-run each segment as its own call.
2. **Reach for a dedicated tool.** Where a dedicated tool covers the same need — the search tool beside a shell search, the read tool beside a shell read — that fallback is legitimate: it reaches an allowed outcome through a route the role holds. Routing the same read or write through a subagent to reach past a scope is bypass and fails review.
3. **Record the friction.** In the KD the role is writing, enter the gap as a process-friction row: the work the role's definition asked for, the refusal text, every alternative tried with its observed allow or deny outcome, and the narrowest allowance that would settle it.
4. **Carry the task forward.** Continue through the routes the role holds and name the missing capability in the KD. A blocked step is recorded rather than hidden.
5. **Escalate when the gap stops the work.** Send the escalation with its attempt log: each alternative tried, with the allow or deny outcome observed for it. A request arriving with its attempts and its narrowest ask is the evidence a permit-or-deny decision reads next lifecycle.

## Blocked Path Procedure

When information is blocked by permission rules:

1. **Accept the block** — Permission restrictions are intentional by design. The Overseer does not need this information to dispatch correctly.
2. **Document** — Note the information gap in the REPORT KD.
3. **Continue lifecycle** — Dispatch the next-phase agent with available KDs. The receiving agent reads what it needs independently.
4. **Network Effect** — Sub-agents have broader permissions by design. They access information through their own tool set and report findings through KDs. The Overseer receives KD paths as the report channel.

## Overseer Response

On receiving an escalation, the Overseer must:

1. **Assess legitimacy** — Determine whether the request is legitimate (task truly requires the escalated resource)
2. **Resolve** — Take one of these actions:
   - Continue the lifecycle normally — the receiving agent reads what it needs independently
   - Escalate to the user via REPORT KD (Step 2)
3. **Resolution** — Resolve restrictions by continuing the lifecycle or escalating to the user

## Agent Conduct Rules

- Operate within granted permissions; escalate when a required action is denied
- Report complete, accurate results or escalate unresolved issues
- Clearly communicate any incomplete output and specify what remains unresolved
