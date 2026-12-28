---
name: permission-model
description: "The permission model of the Agentic Swarm — the whitelist the harness enforces, the loop that settles a missing allowance, the distinction between role grants and lifecycle lists, and how a compound shell command is denied. Load when a denial, a missing grant, or a question about permissions arises."
---

# Permission Model

## Overview

This skill is the single point of truth for how permissions work in the swarm. It states the whitelist the harness applies to every tool call, the loop that turns a missing allowance into a settled decision, the difference between a role's grants and a lifecycle list, the shape of a shell denial, and the procedure any role follows when a grant is missing.

## When to Load This Skill

Load this skill when a tool call or a shell command is denied, when your task needs a capability your role definition does not appear to cover, when you are writing a process-friction entry about a missing allowance, or when you need to tell a role grant from a lifecycle list.

## The Whitelist

The harness admits every tool call through a whitelist. The shell tool decides per command, so the granularity reaches one command and its arguments.

- **Deny by default.** The whitelist opens in deny: dangerous commands are blocked before any allowance exists, and the safe baseline every role shares is what the harness admits from the start.
- **Allow gradually.** A capability enters the whitelist when a real need arises — a role definition asks for something and the task in hand needs it. A whitelist cannot be exhaustive in advance, so it grows one justified entry at a time.
- **Prose stays generic.** A role definition's prose states a generic way to handle a situation; concrete command names and tool names live in the entitlement block the harness reads, which is the one place a mechanism enforces them.
- **The narrowest entry.** A new allowance names the smallest command prefix or path that covers the need, so the whitelist stays a statement of what the role does.

## The Missing-Grant Loop

A whitelist that grows on need has one route from a gap to a decision:

1. **Friction is flagged.** An agent whose role definition asks for something the whitelist lacks an allowance for records the gap as process friction in the KD it is writing — the work requested, the refusal text, and each alternative tried with its observed outcome.
2. **An issue is raised.** The Habit Builder collects the friction entry and raises an issue through the issue tool, carrying the recommendation and its provenance.
3. **The issue is injected.** The open issue is injected into the Overseer's INTENT for the next lifecycle, beside the recommendation and provenance it carries.
4. **The next lifecycle settles it.** The issue is handled one of two ways:
   - **Permit** — the capability is safe and in phase with the role, so the narrowest allowance that covers it is added to the role's grants.
   - **Deny** — the request is dangerous (arbitrary code execution, arbitrary deletion) or deviates from the role's remit, so the denial is recorded with its reason.

The loop is the design rather than a failure of it: an entry arriving through these steps carries the role, the need and the evidence a grant decision reads, so the whitelist stays tight while it grows.

## Role Grants and Lifecycle Lists

Two mechanisms decide what an agent may do. They differ in what they govern and in the time over which they hold:

| Mechanism | Home | What it decides | When it changes |
| --- | --- | --- | --- |
| Role grants | The entitlement block in a role definition's frontmatter | Which tools, paths and command prefixes the role holds in every project it runs in | Across lifecycles, through the loop above |
| Lifecycle lists | A plugin's allow and deny lists | Which of the role's tools are live in the current phase, and what a guarded operation may touch | Within a lifecycle, phase by phase |

Role grants answer a role question; lifecycle lists answer a phase question. The two are read at different moments for different purposes: a grant that holds in every phase is the grant layer's business, and a tool that opens in the review phase and closes after it is the lifecycle layer's business. Each is by design, and neither is derived from the other — a phase list says what the current lifecycle needs, and a role's whitelist says what the role is.

Role grants have one source: the entitlement block in a role definition's frontmatter is the sole source of permission truth. Tests and code read that block and derive the capability they check from it; no test or code restates a role's grants in a second table or list. The shell-denial attribution module (`attribution.js`) is the code-side precedent: it reads the role definition for the variants it suggests and guesses nothing when the file is unreadable.

## Compound Shell Commands

A shell call that joins several commands (`&&`, `||`, `;`, `|`) is read segment by segment against the same whitelist a single command is read against:

- A joined call passes when every segment is allowed, and it is denied as a unit when any segment is denied.
- A denial names the segment that was denied, why it was denied, and what to do instead. The refusal is feedback about the named command: the denied segment is the whole reason, and the segments around it carry no fault.
- The directory belongs in the tool's `workdir` parameter, so the role's grant for that directory covers the call.
- Running each segment as its own call reaches the same result, with a clean allow or deny per segment.

## Missing-Grant Procedure

Any role that meets a missing allowance follows the same steps, whatever stack is in hand:

1. **Read the denial.** The refusal names the denied tool, segment or path and lists the variants the role does hold. Isolate the scoped segment and re-run each segment as its own call.
2. **Reach for a dedicated tool.** Where a dedicated tool covers the same need — the search tool beside a shell search, the read tool beside a shell read — that fallback is legitimate: it reaches an allowed outcome through a route the role holds. Routing the same read or write through a subagent to reach past a scope is bypass and fails review.
3. **Record the friction.** In the KD the role is writing, enter the gap as a process-friction row: the work the definition asked for, the refusal text, every alternative tried with its observed allow or deny outcome, and the narrowest allowance that would settle it.
4. **Carry the task forward.** Continue through the routes the role holds and name the missing capability in the KD. A blocked step is recorded rather than hidden.
5. **Escalate when the gap stops the work.** Load the `escalation-protocol` skill and send the escalation with its attempt log: each alternative tried, with the allow or deny outcome observed for it.

The gap settles on the next lifecycle through the loop this skill describes. A request that arrives with its attempts and its narrowest ask is the evidence a permit-or-deny decision reads.
