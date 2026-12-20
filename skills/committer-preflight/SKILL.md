---
name: committer-preflight
description: "Git workspace setup: status check, branch creation, dirty workspace resolution. Exit when workspace is ready."
---

# Committer Preflight

## Overview

PREFLIGHT mode sets up a clean git workspace for feature development. It handles repo initialization, branch creation, dirty workspace resolution, and .gitignore management. This mode handles workspace setup exclusively.

## When to Load

Load this skill when dispatched in PREFLIGHT mode by the Overseer (Phase 2 — git workspace setup).

## Protocol

1. **Prepare repository** — Check `.git/` existence.
   - **When `.git/` is absent**: `git init`, then proceed to step 4 to establish the working branch. Skip pull — remote is absent at this stage.
   - **Clean repo**: Run `git remote -v` to check remote configuration.
     - **When remote is absent**: Log a warning that no remote is available. Skip fetch and pull. Proceed to step 4 from current local state.
     - **Remote configured**: Proceed with the default-branch pull flow:
       1. `git fetch origin` — update all remote tracking refs
       2. Detect default branch: try `main`, fall back to `master`, then `git branch --show-current`. Log a warning if fallback used.
       3. **Detached HEAD check**: Check HEAD status with `git branch --show-current`. If detached, log a warning, skip `git checkout <default-branch>`. Proceed with `git pull --ff-only`.
       4. `git checkout <default-branch>` — switch to the default branch (skip if detached)
       5. `git pull --ff-only` — fast-forward to latest remote state
       6. On pull failure: report the failure reason, proceed to step 4 from the current state.
   - **Dirty repo**:
     - **Stash**: Run `git stash push` to save pending changes. Pending changes to files the dispatch or INTENT names hands-off stay in the working tree: run the stash with the pathspecs of the remaining pending files.
       - If stash fails: log the error with details about what prevented the stash (files preventing stash, merge conflicts, etc.) and abort. Attempt pull after the working tree is stable.
     - **Pull flow**: Apply the same default-branch pull flow as the clean-repo remote-configured path (steps 1-5 above), including the detached HEAD check.
     - **Restore**: The stash is popped in step 4 after the working branch is established.

2. **Gitignore management** — Check if `.gitignore` exists. If not, create with project-appropriate patterns. If it exists, review and verify all standard gitignore patterns for the project's tech stack are included (e.g., `node_modules/`, `.env`, `*.log`, build output). Preserve all existing entries. Ensure `knowledge/` is listed in `.gitignore` so KDs are excluded from git tracking. Ensure `.swarm/tmp/` is listed in `.gitignore` and the directory exists — it is the project-internal scratch surface, so executable-verification residue and proof fixtures land there without dirtying the tree. File-free scratch state rides the short-term memory note tools.

3. **Ignore file management** — Check if `.ignore` exists. If not, create it. Add `!knowledge/` to `.ignore` so that OpenCode (and other editors) can still scan KDs despite them being gitignored. Preserve all existing entries.

4. **Establish working branch** — Create a feature branch from the detected base branch. The Committer derives the feature branch name from the INTENT KD context using the Branch Naming Convention below. Branch establishment runs once per PREFLIGHT — CHECKPOINT and CLEANUP modes operate on the established branch.
   1. **Derive feature branch name** — Read the INTENT KD context to derive a feature branch name using the Branch Naming Convention table (task type → branch prefix). If INTENT KD is not available or context is insufficient, use `improve/<timestamp>` as fallback.
   2. **Detect base branch** — Determine the base branch from workspace docs or git history (`git log --oneline -10` shows where the current HEAD branched off). The base branch is the branch point, which may differ from `main`. When the INTENT context states the work stays on the current branch, adoption replaces branching.
   3. **Check for branch collision** — Compare current branch against the derived target BEFORE the existence check. Run `git branch --show-current` and compare against `<feature-branch>`.
      - **When current equals target (same-branch idempotency)**: verify workspace state (`git status --porcelain` for clean/dirty, `git stash list` for pending stash). Treat the branch as ready. Restore stashed changes if present via the adopt-then-pop flow (`git stash pop` after adopting the branch; warn and continue on pop failure per step 4.4). Complete step 5 first — the ignore files are committed on every path — then write a `preflight_verdict: PASS` PREFLIGHT KD and exit. Escalation is prohibited on this path.
      - **When current differs from target**: Run `git branch --list <feature-branch>` to check whether a branch with the derived name already exists.
        - **When the branch does NOT exist**: Run `git checkout -b <feature-branch> <base>` to create and switch to the new branch.
        - **When the branch already exists (stale-branch triage)**:
          1. Gather context on the existing branch: run `git log --oneline -3 <feature-branch>` to show its recent commits, and `git rev-list --left-right --count <base>...<feature-branch>` to determine ahead/behind counts versus the base branch.
          2. Report the collision with context and escalate: "Branch `<feature-branch>` already exists (latest commit: `<hash> <subject>`; ahead/behind `<base>`: `<ahead> ahead, <behind> behind`). The existing branch may be stale. Options: (a) delete the stale branch and recreate, (b) rename the new branch with a suffix, (c) continue on the existing branch. Escalate to Overseer for decision."
          3. **Wait for direction.** Force-update, auto-rename, silent adoption, and proceeding without approval are forbidden. Preserve any pending stash state — keep the stash intact while the collision is unresolved. Complete step 5 first — escalation defers branch direction, not workspace setup — then write a `preflight_verdict: ESCALATION` PREFLIGHT KD documenting the collision.
   4. **Restore stashed changes** — If step 1 stashed pending changes (dirty repo), run `git stash pop` after the working branch is established (adopt-then-pop: adopt the branch first, then pop). Preserve stash state through adopt-and-pop: keep the stash intact while any collision is unresolved, and pop after the branch is adopted. If pop fails, log a warning and continue on the adopted branch.

5. **Stage and commit the ignore files** — Runs after the working branch is established and before every Exit path, including a same-branch PASS verdict and a branch-collision escalation. Escalation defers branch direction, not workspace setup.
   - **Create what is missing** — On a greenfield workspace the flow jumps from init straight to branch establishment, so create `.gitignore` and `.ignore` here under the rules of steps 2 and 3 before staging. In an existing repository, stage the files as they stand and preserve their existing entries.
   - **Stage and commit** — Stage `.gitignore` and `.ignore` and commit them during this run, so both are tracked in the HEAD of the checked-out branch and no ignore file is left untracked. Both files already tracked → nothing to stage and no empty commit. A file present but untracked → staged and committed here. A file the ignore rules exclude → record the conflict and its resolution path in the PREFLIGHT KD; resolve it by editing the ignoring pattern, then stage the file through the plain staging path — a force flag is rejected by the tool layer.

## Workspace-Critical Inventory

**Definition.** A **workspace-critical file** is workspace-present, index-absent, gitignored, user/operator-visible, and runtime-affecting: the live copy sits in the working tree, no index entry tracks it, an ignore rule keeps it out of git, the operator sees and edits it, and the runtime reads it. `opencode.json` is the live instance — the operator's local config produced by copying one of the tracked templates, ignored by the `.gitignore` rule.

**Pre-merge diff step.** Before any `git merge` runs, diff the prospective merge tree against HEAD restricted to workspace-critical paths (`git merge-tree --write-tree HEAD <theirs>` output or equivalent), and list every removal or rename of a workspace-critical path in the report. Each entry carries a consequence line in the form *file, what changes, what breaks* — for example: `opencode.json — removed by the merge (renamed to opencode.json.zen.template) — the live config vanishes and agent nesting fails`. Index bookkeeping ("deleted in merge") leaves the consequence unstated.

**Restore route.** When a merge has already removed or renamed a workspace-critical file, restore the live file from its tracked template (copy the template to the live path) before the next dispatch, then raise the consequence in the report so the operator sees what changed and what was restored.

**Enforcement home.** This skill is the enforcement home of the workspace-critical rule. A shell-hook matcher on `git merge` inside compound commands is fragile, so the rule lives here and the Committer applies the pre-merge diff step on every merge.

## Branch Naming Convention

Task-dependent branch prefix derived from the INTENT KD context:

| Task                | Branch prefix   |
| ------------------- | --------------- |
| Bugfix              | `fix/…`         |
| Version bump        | `chore/…`       |
| Feature             | `feature/…`     |
| Investigation       | `investigate/…` |
| General improvement | `improve/…`     |

## Exit

1. **Verify-output reporting discipline** — Ground-truth verify the workspace-state claims the PREFLIGHT KD reports (branch, clean/dirty, stash) using `git branch --show-current`/`git status` from the repo and `read`/`glob` from disk. This reporting discipline complements the verification steps above.
2. **Write PREFLIGHT KD** — Write a PREFLIGHT KD at the `RESULT KD` path specified in the dispatch context using the `template-preflight` skill. The KD documents workspace setup results (branch, gitignore, etc.) and signals to the protocol-gate that PREFLIGHT is complete and can advance to EXPLORE. Every PREFLIGHT KD carries a machine-readable `preflight_verdict` frontmatter field with exactly one of the two values `PASS` (workspace ready, same-branch adopted or branch created) or `ESCALATION` (branch collision awaiting direction), plus a `## Verification` branch-ready checklist (branch name from `git branch --show-current`, clean/dirty state from `git status`). Record in that `## Verification` checklist the outcome of `git ls-files --error-unmatch .gitignore .ignore`, so the ignore files' tracked state is observable from the KD itself. The Committer sets the field at this Exit step. The KD records the determined base branch and HEAD SHA with the branch name.
3. Report branch name, clean/dirty state, and any stashed changes. Exit after workspace is ready.
