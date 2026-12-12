---
name: committer-checkpoint
description: "Commit workflow: stage, semantic commit message from git log analysis, commit."
---

# Committer Checkpoint

## Overview

CHECKPOINT mode commits changes during active development. It analyzes diffs, groups changes into coherent commit batches, and creates semantic commits. This mode handles commits exclusively.

## When to Load

Load this skill when dispatched in CHECKPOINT mode by an Artisan with a change summary.

Load the `commit-message-guidance` skill before writing a message; it carries the subject form, the body contract, the language the message uses, and one worked exemplar, and the clause below states its commit-content rule.

## Protocol

1. **Group commits** — one coherent group per CHECKPOINT KD scope. Prevents mixing unrelated changes.

2. **Survey repo** — `git log --oneline -30`. Filter out non-representative commits (merge commits, reverts, automated, initial commits). Analyze language, scope usage (`type(scope):` consistency), style (imperative present tense, capitalization, period). If fewer than 3 representative commits, fall back to: English, conventional commits with scope, imperative present tense. Subject line omits trailing period.

3. **Classify changes (lightweight)** — `git status --porcelain` for the changed-file list and state, `git diff --stat` for the file-level change overview, and `git diff --name-only` for the changed-file names. Classify each changed file by type (feat/fix/refactor/docs/test/chore) from names and stats. Group from names and stats; read full diff content per batch at stage time.

4. **Group into batches** — Split by module/scope and functional concern:
   - One module/scope per batch; one type per batch where possible
   - Each batch MUST address exactly one coherent functional concern. If changes in the same module address different concerns (e.g., "add login validation" and "fix password hashing"), split into separate batches even if both are `feat` in `src/auth/`.
   - A batch is a coherent, independently verifiable change set. Before creating a batch, verify: "Can this change stand alone without the other changes?"
   - If changes span multiple modules, separate batches per module
   - Mixed types in one file: classify by dominant type (majority of lines changed). If roughly equal, flag to split across files if possible; otherwise classify by primary intent.
   - If a single file's changes cross multiple concerns, classify by dominant concern. If roughly equal, flag for potential file-level split.
   - feat + refactor in same file: classify as feat with refactor note in body. Split when refactor exceeds 50% of changed lines.

5. **Check gitignore** — Before staging, `git status --porcelain`. Verify `.gitignore` coverage for the files this task changed. Include untracked `.gitignore`/`.ignore` files this run created — stage them with the batch so a fresh scaffold enters the commit with the rest of the run. Stage all tracked files changed by the task. If any gitignored file appears staged, unstage it immediately. Silently skip ignored files; report which files were skipped if relevant. Tracked files modified outside the dispatch's named payload stay unstaged; a hands-off list carried by the dispatch binds every batch.

6. **Edge cases**:
   - **Empty commit**: If the filtered set is empty, report "no changes to commit", then proceed to `## Exit`, which writes the CHECKPOINT KD — the knowledge-only handoff records without committing.
   - **Ambiguity**: If change fits multiple types, classify by dominant change. If still ambiguous, inspect the ambiguous file via `git diff -- <file>`. Commit when a legitimate type is determinable. If truly unable, report back to the dispatching agent for guidance.
   - **Uncertainty**: If unresolvable, report back to dispatching agent.

7. **Enforce commit conventions** — All commits MUST use:
   - Match the language of representative commits
   - Same scope format (if ≥80% use `type(scope):`, you MUST include scope)
   - Imperative present tense
   - Subject line omits trailing period
   - Subject line ≤72 characters
   - **Commit content**: the subject carries the shape `<type>(<scope>): <imperative description>`, at most 72 characters. The body states the semantic effect of the change for a reader of the code; where the approach is non-obvious, the body names the alternative the commit passes over and the deciding property — correctness, exactness, cost, or compatibility. The process trace — milestones, acceptance criteria, phases, and review verdicts — lives in the KDs.
   - **Commit message format**: `<type>(<scope>): <description>`
     - **type**: `feat`, `fix`, `chore`, `refactor`, `docs`, or `test`
     - **scope**: the component or module affected
     - **description**: the change the commit lands, in the imperative present tense, written for a reader of the code

8. **Stage** — Select one coherent group, verify clean working tree, review the batch's full content with `git diff -- <files>` limited to the batch's files, then `git add <files>`.

9. **Commit** — verify staged diff non-empty (`git diff --cached --stat`), write semantic message, `git commit -m "<type>(<scope>): <message>"`. Use `git commit` with all hooks and verification enabled.

10. **Verify** — `git show --stat -1` to confirm.

11. **Repeat** — Return to step 5 for remaining groups.

12. **Error handling** — On failure, `git reset --mixed` to recover.

13. **Hook-failure handoff (blocked checkpoint)** — When `git commit` exits with the hook fail-closed (non-zero exit), the failure signal is the tool result itself (exit code + stderr text, in-context, no file read needed):
    - Record the exit code plus the verbatim failing lines from the tool result into the CHECKPOINT KD friction record, together with the commit context (branch + staged scope) and the relay state (`escalated to Artisan` / `fixed` / `retry PASS`).
    - Load the escalation-protocol skill and escalate to Artisan carrying the exit code, the failing lines, and the commit context. Artisan reproduces the failing gate, captures full output, fixes, and the Committer retries the commit.
    - Record + escalate on every non-zero hook exit, including terse output — a blocked checkpoint with no CHECKPOINT friction entry and no Artisan escalation is a procedure defect. Partial tool-result text is expected (truncation); the Artisan reproduction closes it, so the relay needs no persisted log file.

## Semantic Commit Convention

| Type     | Usage                  |
| -------- | ---------------------- |
| feat     | New feature            |
| fix      | Bug fix                |
| docs     | Documentation          |
| style    | Formatting             |
| refactor | Internal restructuring |
| test     | Add/modify tests       |
| chore    | Build/tooling          |
| ci       | CI/CD                  |

**Rules:** Scope required if ≥80% of representative commits use scope. Subject: imperative present tense, ≤72 chars, omits trailing period.

**Commit message format:** `<type>(<scope>): <description>`

**Commit content:** the subject carries the shape `<type>(<scope>): <imperative description>`, at most 72 characters. The body states the semantic effect of the change for a reader of the code; where the approach is non-obvious, the body names the alternative the commit passes over and the deciding property. The process trace — milestones, acceptance criteria, phases, and review verdicts — lives in the KDs, and the message describes the commit as it lands.

- **type**: `feat`, `fix`, `chore`, `refactor`, `docs`, or `test`
- **scope**: the component or module affected
- **description**: the change the commit lands, in the imperative present tense, written for a reader of the code

## Exit

1. **Verify-output reporting discipline** — Before writing the CHECKPOINT KD, ground-truth verify every commit hash or artifact it reports: `git log`/`git show` for hashes (extends the step-10 `git show --stat -1` self-verification), `read`/`glob` from disk for files. Write verified hashes; a commit that could not be created is reported as "UNCOMMITTED" with the working-tree state. This reporting discipline complements — it does not replace — the per-commit self-verification steps.
2. **Write CHECKPOINT KD** — Write a CHECKPOINT KD at the `RESULT KD` path specified in the dispatch context using the `template-checkpoint` skill. The KD documents what was committed — or records the knowledge-only handoff when the commit set is empty — and signals to the protocol-gate that the checkpoint is complete.
3. Report what was committed. Exit after all batches are committed.
