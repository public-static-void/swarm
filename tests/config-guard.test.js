import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  readdirSync,
  readFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "os";
import { dirname, join } from "path";
import pluginModule from "../plugins/delegation-gate/index.js";
import * as protocolPhases from "../plugins/protocol-gate/phases.js";

// Static guards for the swarm configuration surface: SPEC-template git
// hygiene, agent permission allowlists, the git force-add staging guard, the
// committer plan/spec read contract, memory tool ownership, agents delegation
// dispatch docs, and delegation-gate integration. Each group verifies a
// runtime contract — files exist, permissions stay scoped, dispatch examples
// stay valid — without pinning the exact prose of the rules themselves.

const ROOT = process.cwd();
const AGENTS_DIR = join(ROOT, "agents");

// The retired prompt-level resume field. A prohibition has to name what it
// forbids, so the literal lives in this pin and nowhere else on the
// configuration surface: the handle travels as the subagent call's
// `sessionID` argument, and a prompt field re-taught in any layer is the
// regression this regex catches.
const RETIRED_RESUME_FIELD = /\bTASK ID\b|\btask_id\b/;

// Guards compare contract content, not checkout line endings: a Windows
// checkout (core.autocrlf) yields CRLF bytes, and every LF-anchored regex,
// split, and exact-line comparison below would see trailing \r. Normalizing
// at the read site keeps the guards platform-neutral; an LF checkout reads
// byte-identically.
function readRoot(name) {
  return readFileSync(join(ROOT, name), "utf8").replace(/\r\n/g, "\n");
}

function agentFiles() {
  return readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".md")).sort();
}

function readAgent(name) {
  return readFileSync(join(AGENTS_DIR, name), "utf8").replace(/\r\n/g, "\n");
}

// The rendered body of a delegation-gate template. Parsed, never raw-matched:
// the JSON string is escaped, so a raw match against the file would pass on an
// escape change while the dispatch the Inspector receives said something else.
function renderedTemplate(name) {
  return JSON.parse(readRoot(join("plugins", "delegation-gate", "templates", `${name}.json`))).template;
}

// The in-code fallback body for one mode. `defaultTemplates` is local to
// `loadTemplates`, so the entry is sliced out of the plugin source and decoded
// as the JSON string literal it is.
function defaultTemplateBody(mode) {
  const source = readRoot(join("plugins", "delegation-gate", "index.js"));
  const blockStart = source.indexOf("const defaultTemplates = {");
  const block = source.slice(blockStart, source.indexOf("};", blockStart));
  const entry = block.match(new RegExp(`^\\s{4}${mode}:\\s*("(?:[^"\\\\]|\\\\.)*")`, "m"));
  return entry ? JSON.parse(entry[1]) : "";
}

// Parses the v2 `permissions:` frontmatter list (ordered action / resource /
// effect rules) into flat entries. The `bash:` / `read:` / `edit:` mapping
// blocks an earlier revision of this guard read predate the migration; no
// agent file uses them anymore, so the parser follows the current schema.
function permissionRules(content) {
  const lines = content.split("\n");
  const start = lines.findIndex((l) => l.trim() === "permissions:");
  if (start === -1) return [];
  const rules = [];
  let current = null;
  const flush = () => {
    if (current && current.action && current.resource && current.effect) rules.push(current);
    current = null;
  };
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^---\s*$/.test(line)) break;
    let m;
    if ((m = line.match(/^\s*-\s*action:\s*(\S+)\s*$/))) {
      flush();
      current = { action: m[1] };
    } else if (current && (m = line.match(/^\s*resource:\s*"?([^"]*)"?\s*$/))) {
      current.resource = m[1];
    } else if (current && (m = line.match(/^\s*effect:\s*(allow|deny|ask)\s*$/))) {
      current.effect = m[1];
      flush();
    } else if (/^\S/.test(line)) {
      break;
    }
  }
  flush();
  return rules;
}

// Entries for one action, shaped as { pattern, mode } so every invariant
// below reads unchanged (pattern is the rule resource, mode the effect).
function actionEntries(content, action) {
  return permissionRules(content)
    .filter((r) => r.action === action)
    .map((r) => ({ pattern: r.resource, mode: r.effect }));
}

function bashEntries(content) {
  return actionEntries(content, "shell");
}

// Renders a standalone v2 permissions document from action / resource / effect
// triples. Synthetic content carries its own quoting and rule order, so
// capability proofs turn on the parsed rule set rather than on any role file's
// layout or grant set.
function syntheticPermissionsDocument(rules) {
  const lines = ["---", "permissions:"];
  for (const { action, resource, effect } of rules) {
    lines.push(`  - action: ${action}`, `    resource: "${resource}"`, `    effect: ${effect}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

// Effective capability query over a definition's parsed permission rules: a
// blanket `resource "*" allow` grants any target, a blanket `resource "*" deny`
// is deny-by-default and requires a matching allow, a matching allow overrides
// the blanket baseline, and an explicit matching deny blocks a target an allow
// would otherwise grant. Quoting, indentation, and the order of equivalent
// rules do not change the result. The harness matcher's own precedence is
// undocumented, so the model is stated here and kept local to this query.
function effectiveCapability(content, action, targetPattern) {
  const rules = actionEntries(content, action);
  const covers = (rulePattern) => {
    if (rulePattern === "*" || rulePattern === targetPattern) return true;
    const source = rulePattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${source}$`).test(targetPattern);
  };
  if (rules.some((e) => e.mode === "deny" && e.pattern !== "*" && covers(e.pattern))) {
    return "blocked";
  }
  return rules.some((e) => e.mode === "allow" && covers(e.pattern)) ? "granted" : "blocked";
}

// Metadata-family shell grants: the resource strings of every shell grant whose
// second whitespace token (the target subcommand, wildcard stripped) is a member
// of the declared family. The helper reads the same ordered grants the role
// holds, so membership is decided by the grant itself and never by a prose
// mention.
function metadataFamilyGrants(content, family) {
  const out = [];
  for (const { pattern } of bashEntries(content)) {
    const tokens = pattern.replace(/\*+$/, "").split(" ").filter(Boolean);
    if (tokens.length > 1 && family.includes(tokens[1])) out.push(pattern);
  }
  return out;
}

// Line-index span of a file's leading `--- … ---` metadata region. Only the
// first region is ever returned: a file whose first line is not `---` has no
// frontmatter, and a later `---` region belongs to a different document shape
// (the multi-region skill template) that this guard deliberately does not fold
// into the leading one.
function frontmatterRegion(content) {
  const lines = content.split("\n");
  if (lines[0].trim() !== "---") return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  return end === -1 ? null : { start: 0, end };
}

// 1-based line numbers inside that region whose first non-whitespace character
// is `#` — a YAML comment where the metadata block carries data only. The test
// keys on a line-leading `#`, so a `#` inside a quoted scalar value is never
// mistaken for a comment.
function metadataCommentOffenders(content) {
  const region = frontmatterRegion(content);
  if (!region) return [];
  const lines = content.split("\n");
  const offenders = [];
  for (let i = region.start + 1; i < region.end; i++) {
    if (/^\s*#/.test(lines[i])) offenders.push(i + 1);
  }
  return offenders;
}

// Prose body of a role definition: everything after the leading metadata
// region's closing fence. The class rule lives here, so a member literal in
// this region would restate membership the ordered grants already carry.
function bodyRegion(content) {
  const region = frontmatterRegion(content);
  if (!region) return content;
  return content.split("\n").slice(region.end + 1).join("\n");
}

// The member literals whose membership the ordered grants carry: each pinned
// entry with its trailing wildcard stripped, so a prose mention is caught with
// or without the wildcard.
function introspectionMemberLiterals() {
  return ANALYZER_INTROSPECTION_COMMANDS.map((cmd) => cmd.replace(/\*+$/, ""));
}

// Every source file beneath a tree, filtered by extension. Used to sweep the
// configuration surface for external path literals; directories named in
// `skip` are pruned wholesale.
function sourceFilesRecursive(dir, extensions, skip = []) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (skip.includes(full)) continue;
    if (entry.isDirectory()) out.push(...sourceFilesRecursive(full, extensions, skip));
    else if (extensions.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

const FORBIDDEN_BARE = [
  "node", "bun", "npm", "npx", "yarn", "pnpm", "deno",
  "cargo", "poetry", "pip", "make", "mvn", "gradle", "cmake", "composer",
  "rustc", "rustup", "uv", "pytest",
];
const VITEST_AGENTS = ["inspector.md", "artisan.md", "analyzer.md"];
const GIT_AGENTS = ["inspector.md", "explorer.md", "analyzer.md"];
// Required shell capabilities are concrete command targets resolved against
// each role's parsed rules: a blanket or matching grant covers the target, so
// a wider grant satisfies the requirement and a narrower one does not.
const GIT_INSPECTION_CAPABILITIES = [
  "git branch --show-current",
  "git merge-base main HEAD",
  "git check-ignore README.md",
  "git log --oneline -5",
];
const READONLY_BASELINE_AGENTS = ["explorer.md", "inspector.md", "pathfinder.md", "artisan.md"];
const READONLY_BASELINE_CAPABILITIES = [
  "cat README.md", "head README.md", "tail README.md", "wc -l README.md",
  "git show HEAD", "git status -sb",
];
const TEXT_INSPECTION_AGENTS = ["scribe.md", "habit-builder.md", "spec-weaver.md"];
const TEXT_INSPECTION_CAPABILITIES = [
  "cat notes.md", "head notes.md", "tail notes.md", "wc -l notes.md",
];
const ANALYZER_READ_BASELINE_CAPABILITIES = [
  "ls -la", "find . -name '*.md'", "cat README.md", "head README.md",
  "tail README.md", "wc -l README.md", "sort README.md", "uniq README.md",
  "diff a b", "tree", "which node", "type node", "stat README.md",
  "du -sh .", "df -h",
];
const COMMITTER_LIST_CAPABILITIES = ["ls -la", "git ls-files"];
// The permission-wall decision grants the audit roles the tracked-file
// inventory verb and the analysis role the node probe family. These lists name
// roles only: the capability resolves from each role's parsed definition, and
// an inventory grant outside the holder set reddens here.
const FILE_INVENTORY_REQUIRED_HOLDERS = ["explorer.md", "analyzer.md", "inspector.md", "artisan.md"];
// The committer's inventory capability predates the matrix decision and stands
// outside it; the boundary set admits it without re-granting the verb.
const FILE_INVENTORY_HOLDERS = [...FILE_INVENTORY_REQUIRED_HOLDERS, "committer.md"];
const NODE_PROBE_TARGETS = ["node --version", "node --check script.js", "node --test"];
const NODE_PROBE_HOLDER = "analyzer.md";
const SCAN_AGENTS = ["analyzer.md", "artisan.md", "inspector.md"];
// Per-capability owners: the python scan probe is a scanner-role capability
// (the builder holds it for dependency work, the verifier for scan parity)
// while the investigator role stays denied by design.
const SCAN_CAPABILITIES = [
  { target: "npm audit", holders: SCAN_AGENTS },
  { target: "npm run audit", holders: SCAN_AGENTS },
  { target: "pip audit", holders: ["artisan.md", "inspector.md"] },
];
const INSTALL_AGENTS = ["artisan.md"];
const INSTALL_CAPABILITIES = [
  "npm install left-pad",
  "npm install --save-dev left-pad",
  "npm update left-pad",
];
const RUST_BUILD_AGENTS = ["artisan.md"];
const RUST_BUILD_CAPABILITY = "cargo build --release";
const RUST_FMT_CHECK_CAPABILITY = "cargo fmt --all --check";
// Intentionally empty: no cargo run invocation is project-agnostic, so any
// cargo run allow in any agent file is an offender by design.
const SANCTIONED_CARGO_RUN_COMMANDS = [];
// Concrete headless install, exec, and scratch-removal capabilities the builder
// must resolve, one representative target per supported toolchain family. The
// grant patterns themselves live only in the role definition.
const ARTISAN_HEADLESS_CAPABILITIES = [
  "git rm .swarm/tmp/proof.txt",
  "npm install left-pad",
  "npm install --save-dev left-pad",
  "npm update left-pad",
  "npm ci",
  "bun install",
  "yarn install --frozen-lockfile",
  "pnpm install --frozen-lockfile",
  "poetry install",
  "poetry run pytest",
  "poetry add requests",
  "poetry update requests",
  "poetry lock",
  "uv run pytest",
  "uv sync",
  "uv add requests",
  "uv lock",
  "pip install requests",
  "cargo build",
  "cmake --build build",
  "composer install",
  "make test",
  "make build",
  "go get example.com/mod",
  "go install example.com/mod@latest",
  "docker compose exec web sh",
  "docker compose run --rm web sh",
  "podman compose exec web sh",
  "podman compose run --rm web sh",
  "compose exec web sh",
  "compose run --rm web sh",
  "docker exec web sh",
  "podman exec web sh",
  "apptainer exec image.sif true",
  "gradle build",
];
const ARTISAN_READONLY_GATE_CAPABILITIES = ["cargo fmt --check"];
// Read-only diagnostic capabilities the implementation role must resolve for
// headless triage: shell builtins-free inspection verbs shared with the
// analysis role's baseline, each resolved against the role's scoped grants.
const ARTISAN_DIAGNOSTIC_CAPABILITIES = [
  "pwd", "whoami", "date", "printenv PATH", "find .", "sort README.md",
  "uniq README.md", "diff a b", "tree", "which node", "type node",
  "stat README.md", "du -sh .", "df -h",
];
// Toolchain version-probe capabilities for the implementation role: a verb
// with a version or help flag, never a bare interpreter invocation.
const ARTISAN_VERSION_PROBE_CAPABILITIES = [
  "npm --version", "node --help", "node --version", "npx --version",
  "python3 --version", "go version", "gh --version",
  "yarn --version", "pnpm --version", "bun --version",
];
const ANALYZER_BUILDER_INSTALLER_CAPABILITIES = [
  "cargo build", "pip install requests", "poetry install", "make build",
  "composer install", "cmake --build build", "gradle build", "uv sync",
];
const RUST_FMT_CHECK_AGENTS = ["inspector.md", "analyzer.md"];
// Concrete plan and spec artifacts the committer must be able to read to commit
// the revision; the read grant patterns live only in the role definition.
const COMMITTER_PLAN_SPEC_READ_TARGETS = [
  "knowledge/plan-example-ses-example-gen0.md",
  "knowledge/spec-example-ses-example-gen0.md",
];
// Verb families the overseer shell scope admits. A new family reddens by
// design (shell growth deserves review); a narrower grant inside a listed
// family stays green.
const OVERSEER_SHELL_FAMILIES = ["mkdir"];
// Concrete example artifacts for the Overseer's three docs-only families: the
// files the role must be able to glob and read. The grant patterns themselves
// live only in the role definition, so a pattern reframe keeps these required
// capabilities green.
const OVERSEER_DOC_ARTIFACT_TARGETS = {
  intent: "knowledge/intent-example-ses_demo-gen6.md",
  report: "knowledge/report-example-ses_demo-gen6.md",
  milestones: "knowledge/milestones-example-ses_demo-gen6.md",
};

// Execution verbs that make a bare `<tool> <verb>` grant a runner. The
// wildcard-strip equality check cannot see this shape — the stripped string is
// not a FORBIDDEN_BARE member — so the classifier names the verbs explicitly
// instead of relying on exact comparison.
const RUNNER_SHAPED_VERBS = ["run", "exec", "shell", "repl", "x", "script", "python", "-m"];

// Inspection subcommands: a forbidden tool invoked with one of these reads
// state instead of running code — version/help flags, read-only subcommands,
// and the dependency-scan probes.
const PROBE_SUBCOMMANDS = [
  "--version", "--help", "-V", "-h", "version",
  "check", "clippy", "fmt", "metadata", "audit", "list", "show", "freeze",
  "info", "search", "inspect", "ls", "describe", "verify", "toolchain", "env", "config",
];

// Per-role runner sanctions: the implementation role's headless toolchain
// managers may run or exec inside their own toolchain scope, and the
// deliberately empty cargo-run allow set sanctions nothing. Sanction is a
// family rule over the parsed grant, never a copy of the role's command list.
const HEADLESS_TOOLCHAIN_RUNNER_MANAGERS = [
  "apptainer", "compose", "docker", "podman", "poetry", "uv",
];

function sanctionedRunnerGrant(agentFile, pattern) {
  if (SANCTIONED_CARGO_RUN_COMMANDS.includes(pattern)) return true;
  const tokens = pattern.replace(/\*+$/, "").split(/\s+/).filter(Boolean);
  return (
    agentFile === "artisan.md" &&
    tokens.length === 2 &&
    HEADLESS_TOOLCHAIN_RUNNER_MANAGERS.includes(tokens[0]) &&
    RUNNER_SHAPED_VERBS.includes(tokens[1])
  );
}

// Classifies one shell grant of one agent file per the permission-entry
// contract: strip the trailing wildcard, classify {bare-forbidden |
// probe-of-forbidden-tool | runner-shape | other}, consult the role's runner
// sanction, and return offenders as { file, pattern }[] (empty = pass). The
// runner-shape verdict covers the exact two-token `<tool> <verb>` form the
// equality check is blind to; a scoped target such as `npm run lint*`
// classifies as other unless one of its tokens is a probe subcommand.
function runnerShapeOffenders(agentFile, pattern) {
  const tokens = pattern.replace(/\*+$/, "").split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || !FORBIDDEN_BARE.includes(tokens[0])) return [];
  if (tokens.length === 1) return [{ file: agentFile, pattern }];
  if (tokens.slice(1).some((t) => PROBE_SUBCOMMANDS.includes(t))) return [];
  if (tokens.length === 2 && RUNNER_SHAPED_VERBS.includes(tokens[1])) {
    return sanctionedRunnerGrant(agentFile, pattern) ? [] : [{ file: agentFile, pattern }];
  }
  return [];
}

// Least-scope findings for an overseer permission rule set: deny-by-default
// present, shell allows family-closed with no bare grants, read/edit/glob
// allows confined to the docs scope. Empty means the scope holds.
function overseerScopeFindingsFor(rules) {
  const findings = [];
  if (!rules.some((r) => r.resource === "*" && r.effect === "deny")) {
    findings.push("no wildcard deny — deny-by-default missing");
  }
  for (const r of rules) {
    if (r.action === "shell" && r.effect === "allow") {
      const verb = r.resource.split(" ")[0].replace(/\*+$/, "");
      if (r.resource === "*" || FORBIDDEN_BARE.includes(verb)) {
        findings.push(`unscoped shell grant: ${r.resource}`);
      } else if (!OVERSEER_SHELL_FAMILIES.includes(verb)) {
        findings.push(`shell allow outside admitted families: ${r.resource}`);
      }
    }
    if ((r.action === "read" || r.action === "edit" || r.action === "glob") && r.effect === "allow") {
      if (!r.resource.startsWith("knowledge/")) {
        findings.push(`non-docs allow: ${r.action} ${r.resource}`);
      }
    }
  }
  return findings;
}

function overseerScopeFindings(content) {
  return overseerScopeFindingsFor(permissionRules(content));
}
const CURATED_ALLOWLIST_AGENTS = ["artisan.md", "inspector.md"];
// Curated test/build capabilities: each target carries a verb-first shape
// (tool verb, test subcommand, scoped target) so project-declared gates run
// directly through the role capability the definition grants.
const CURATED_TEST_BUILD_CAPABILITIES = [
  "npm test",
  "npm run test",
  "npx vitest run",
  "cargo test",
  "pytest tests/unit",
  "go test ./...",
];
// Python read-only probe capabilities shared by the gate-running roles.
// Ownership varies per capability (only the builder holds pip-compile), so
// each target names its owning roles and resolves through the definition.
const PYTHON_READ_PROBE_CAPABILITIES = [
  { target: "poetry check", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "poetry show --tree", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "poetry --version", holders: ["analyzer.md", "artisan.md"] },
  { target: "pip check", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "pip list", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "pip show requests", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "pip freeze", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "pip --version", holders: ["analyzer.md", "artisan.md"] },
  { target: "uv pip list", holders: ["analyzer.md", "artisan.md"] },
  { target: "uv --version", holders: ["analyzer.md", "artisan.md"] },
  { target: "python --version", holders: ["analyzer.md", "artisan.md"] },
  { target: "pip-compile --version", holders: ["artisan.md"] },
];
// Python mutators stay builder-only: the investigator and verifier roles
// must not gain dependency-write capabilities.
const PYTHON_MUTATOR_CAPABILITIES = [
  "poetry add requests", "poetry update requests", "poetry lock",
  "pip install requests", "uv add requests", "uv sync", "uv lock",
];
// Read-only make gate capabilities: lint/check/vet/audit for all three
// gate-running roles; the format gate mutates sources so only the builder
// holds that capability.
const MAKE_GATE_CAPABILITIES = [
  { target: "make fmt", holders: ["artisan.md"] },
  { target: "make lint", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "make check", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "make vet", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
  { target: "make audit", holders: ["analyzer.md", "artisan.md", "inspector.md"] },
];
// Read-only gh inspection capabilities for the gate-running roles; roles
// without a verification mandate hold none of them.
const GH_READ_CAPABILITIES = [
  "gh issue view 1", "gh pr view 1", "gh search prs read",
  "gh release view v1", "gh repo view owner/repo",
];
const GH_READ_AGENTS = ["analyzer.md", "artisan.md", "inspector.md"];
const GH_READ_EXCLUDED_AGENTS = ["committer.md", "explorer.md", "overseer.md"];
// Read-only posture for the narrow inspection roles: none of them holds an
// echo shell grant (echo with redirect is a file-write primitive). The
// absence assertion below fails on any echo-verb allow in those files.
const READONLY_NO_ECHO_AGENTS = ["explorer.md", "scribe.md", "pathfinder.md"];
const EXPLORER_GIT_DIAG_CAPABILITIES = ["git diff HEAD", "git log -5"];
// Analyzer parity additions: the test-runner capability and toolchain probes
// the other gate-running roles already hold, without any installer scope.
const ANALYZER_PARITY_CAPABILITIES = ["npm run test", "cargo --version", "cargo fmt --check"];
// Read-only workspace-introspection class (swarm/60): verb-first, exact-prefix
// shell entries whose target subcommand reports workspace structure/metadata
// with no build, run, or mutation side effect. The pinned list below carries the
// members; the class rule in the role instructions carries the generality, so a
// future workspace ecosystem's metadata verb joins this pinned list rather than
// being added speculatively.
const ANALYZER_INTROSPECTION_COMMANDS = ["cargo metadata*"];
// Target subcommands carrying a build, run, or mutation side effect — an entry
// whose subcommand is one of these is not a read-only introspection probe.
const INTROSPECTION_MUTATION_SUBCOMMANDS = [
  "build", "run", "install", "add", "remove", "update", "clean",
  "check", "test", "clippy", "fmt", "fix", "bench", "publish",
];
// Ecosystem metadata verbs the class rule deliberately leaves ungranted: each
// joins the class only when that ecosystem is the workspace.
const SPECULATIVE_INTROSPECTION_COMMANDS = [
  "npm ls*", "bun pm ls*", "go list*", "yarn list*", "pnpm list*",
];
// The declared finite set of target-subcommand tokens that make a shell grant
// metadata-family-shaped. The granted-to-pinned predicate decides only inside
// this set, so a metadata-shaped verb under a name outside it is not decided
// here; the speculative-list check above covers the deliberately ungranted set.
const INTROSPECTION_METADATA_FAMILY = ["metadata", "ls", "info", "describe"];
// The boundary rule this suite keeps: frontmatter is data; body is prose; tests
// are the enforcement home. Each clause names the assertion that backs it, so a
// clause left without a live predicate shows up as a dangling name.
const BOUNDARY_RULE = {
  "frontmatter is data": "keeps agent metadata blocks free of comment lines",
  "body is prose": "states the class rule without naming a member",
  "tests enforce membership": "pins every metadata-family grant or declares it speculative",
};
// Working-directory boundary: the external-directory posture is a blanket deny
// in every role, and no OS-specific or literal external path prefix appears in
// the swarm configuration. The matcher below is the scannable boundary
// predicate; the scan is grant-shaped — a permission `resource:` value, an
// `external_directory` rule, or an allow-mapping entry — so the path literals
// that ordinary suite fixtures carry are not mistaken for grants. Scratch is
// workspace-relative (`.swarm/tmp/`), so the exception list is empty: no role
// carries an external literal grant.
const EXTERNAL_PATH =
  /(?:~|\$HOME)[/\\]|\b[A-Za-z]:[/\\]|(?:^|[\s"'`([{=:])\/(?:tmp|home|Users|usr|etc|var|opt|root|mnt|media|srv|proc|sys|dev|boot|lib|bin|sbin|run)(?=[/\\])/;
const EXTERNAL_GRANT_SHAPE =
  /\bresource\s*:|\bexternal_directory\b|["'][^"'\n]+["']\s*:\s*["']?(?:allow|ask)["']/;

function hasExternalLiteral(text) {
  return EXTERNAL_GRANT_SHAPE.test(text) && EXTERNAL_PATH.test(text);
}

// The scratch surface is workspace-relative, so no role carries an external
// path literal grant and the enumerated exception list stays empty.
const EXTERNAL_LITERAL_EXCEPTIONS = [];

describe("SPEC-template git hygiene", () => {
  const skill = readRoot(join("skills", "template-spec", "SKILL.md"));
  const gitignore = readRoot(".gitignore");

  it("requires disk-tool evidence in the AC template", () => {
    const acSection = skill.slice(skill.indexOf("## Acceptance Criteria"));
    const tools = ["`read`", "`glob`", "`grep`"].filter((t) => acSection.includes(t));
    expect(tools.length).toBeGreaterThanOrEqual(2);
    // Staging guidance belongs to the Committer that stages: the template's
    // acceptance section carries the disk-verification rule alone.
    expect(acSection).not.toMatch(/stage/i);
  });

  it("requires no git-diff or staged-state evidence in the AC template", () => {
    const acSection = skill.slice(skill.indexOf("## Acceptance Criteria"));
    expect(acSection).not.toContain("git diff");
    expect(acSection).not.toContain("staged");
  });

  it("keeps the post-AC template sections free of git-state evidence", () => {
    // The AC slice spans to end of file, so the sections added after it are
    // read by the same guard; a git-state token in either one reddens it.
    const postAc = skill.slice(
      skill.indexOf("## Verification Methods"),
      skill.indexOf("## Open Questions")
    );
    expect(postAc).not.toContain("git diff");
    expect(postAc).not.toContain("staged");
  });

  it("keeps knowledge/ gitignored in .gitignore", () => {
    expect(gitignore.split("\n")).toContain("knowledge/");
  });
});

// The SPEC template shapes the artifact the Spec Weaver writes, so the template
// section set and the body order the producing protocol declares are one
// contract with two on-disk homes. A section the protocol requires without a
// template home is dropped in practice; a template section the protocol never
// assembles has no producer. Both sides are read from disk and compared, so a
// drop on either side reddens.
const SPEC_SECTION_ORDER = [
  "Overview",
  "Check Alignment",
  "Functional Requirements",
  "Non-Functional Requirements",
  "Interface Contracts",
  "Acceptance Criteria",
  "Verification Methods",
  "Edge Cases & Failure Modes",
  "Open Questions",
  "Process Friction",
  "References",
];

// Level-two headings in document order. The template's first heading is the
// level-one title, so only `##` sections enter the shape.
function markdownSections(content) {
  return [...content.matchAll(/^## +(.+?)\s*$/gm)].map((m) => m[1]);
}

// The section order the producing protocol declares, read from the sentence
// that names it, so the guard follows the shipped contract rather than a second
// hand-maintained list.
function declaredSpecSections(weaver) {
  const marker = "Assemble the SPEC KD body in this order:";
  const line = weaver.split("\n").find((l) => l.includes(marker));
  if (!line) return [];
  return line
    .slice(line.indexOf(marker) + marker.length)
    .trim()
    .replace(/\.$/, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Two-way section-set comparison: a section one side carries and the other
// omits is a drop, and a reordering of the shared set is drift.
function specSectionDrift(actual, required) {
  const shared = actual.filter((s) => required.includes(s));
  return {
    missing: required.filter((s) => !actual.includes(s)),
    extra: actual.filter((s) => !required.includes(s)),
    misordered: shared.join(" | ") !== required.join(" | "),
  };
}

describe("SPEC template and protocol section conformance", () => {
  const template = readRoot(join("skills", "template-spec", "SKILL.md"));
  const weaver = readAgent("spec-weaver.md");
  const templateSections = markdownSections(template);
  const declaredSections = declaredSpecSections(weaver);

  it("declares the required section order in the producing protocol", () => {
    expect(declaredSections).toEqual(SPEC_SECTION_ORDER);
  });

  it("shapes the template to the declared sections in order", () => {
    expect(templateSections).toEqual(SPEC_SECTION_ORDER);
    expect(specSectionDrift(templateSections, declaredSections)).toEqual({
      missing: [],
      extra: [],
      misordered: false,
    });
  });

  it("places the alignment section ahead of the requirements", () => {
    const alignment = templateSections.indexOf("Check Alignment");
    expect(alignment).toBeGreaterThan(templateSections.indexOf("Overview"));
    expect(alignment).toBeLessThan(templateSections.indexOf("Functional Requirements"));
  });

  it("places the verification and failure sections after the acceptance criteria", () => {
    const ac = templateSections.indexOf("Acceptance Criteria");
    expect(templateSections.indexOf("Verification Methods")).toBe(ac + 1);
    expect(templateSections.indexOf("Edge Cases & Failure Modes")).toBe(ac + 2);
  });

  it("requires a per-requirement observable check in the verification section", () => {
    const section = template.slice(
      template.indexOf("## Verification Methods"),
      template.indexOf("## Edge Cases & Failure Modes")
    );
    expect(section).toMatch(/each functional requirement/i);
    expect(section).toContain("observable check");
  });

  it("states the alignment step once in the producing protocol", () => {
    const normative = weaver.match(/summarize your understanding/gi) || [];
    expect(normative).toHaveLength(1);
  });

  it("keeps the authoring rule with the producing agent, not the template", () => {
    expect(template).not.toContain("Spec-author requirement");
    const principles = weaver.slice(weaver.indexOf("## Principles"), weaver.indexOf("## Constraints"));
    expect(principles).toMatch(/positive framing/i);
    expect(principles).toContain("expected action directly");
  });

  it("fails when either side drops a required section", () => {
    // Injected offenders: a template that loses the alignment section, and a
    // protocol that stops requiring the verification-methods section.
    const templateDropped = templateSections.filter((s) => s !== "Check Alignment");
    expect(specSectionDrift(templateDropped, declaredSections).missing).toEqual(["Check Alignment"]);
    const declaredDropped = declaredSections.filter((s) => s !== "Verification Methods");
    expect(specSectionDrift(templateSections, declaredDropped).extra).toEqual(["Verification Methods"]);
  });

  it("fails on a misordered section set", () => {
    const swapped = [...templateSections];
    const i = swapped.indexOf("Edge Cases & Failure Modes");
    swapped[i] = swapped[i - 1];
    swapped[i - 1] = "Edge Cases & Failure Modes";
    expect(specSectionDrift(swapped, declaredSections).misordered).toBe(true);
  });
});

describe("agent permission allowlists", () => {
  const files = agentFiles();
  const contentByFile = new Map(files.map((f) => [f, readAgent(f)]));
  const entriesByFile = new Map(
    files.map((f) => [f, bashEntries(contentByFile.get(f))])
  );

  // Effective shell capability for one role: resolves a concrete target
  // against the role's parsed rules, so the definition stays the sole source
  // of the granted command patterns.
  const capability = (roleFile, target) =>
    effectiveCapability(contentByFile.get(roleFile), "shell", target);
  const capabilityGaps = (roleFile, targets) =>
    targets.filter((target) => capability(roleFile, target) !== "granted");

  it("rejects bare runtime and build-tool wildcards", () => {
    const offenders = [];
    for (const f of files) {
      for (const { pattern } of entriesByFile.get(f)) {
        if (FORBIDDEN_BARE.includes(pattern.replace(/\*+$/, ""))) {
          offenders.push(`${f}: ${pattern}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("flags runner-shape grants for roles without a runner sanction", () => {
    expect(runnerShapeOffenders("analyzer.md", "uv run*")).toEqual([
      { file: "analyzer.md", pattern: "uv run*" },
    ]);
    expect(runnerShapeOffenders("analyzer.md", "poetry run*")).toEqual([
      { file: "analyzer.md", pattern: "poetry run*" },
    ]);
  });

  it("passes probes, scan probes, and sanctioned headless grants", () => {
    const probePatterns = [
      "uv --version*", "poetry check*",
      "cargo check*", "cargo clippy*",
    ];
    for (const pattern of probePatterns) {
      expect(runnerShapeOffenders("analyzer.md", pattern)).toEqual([]);
    }
    for (const file of ["analyzer.md", "inspector.md", "artisan.md"]) {
      expect(runnerShapeOffenders(file, "npm run audit*")).toEqual([]);
    }
    const sanctionedArtisan = [
      "uv run*", "uv sync*", "poetry run*",
      "docker compose exec*", "npm install*",
    ];
    for (const pattern of sanctionedArtisan) {
      expect(runnerShapeOffenders("artisan.md", pattern)).toEqual([]);
    }
  });

  it("sweeps every agent definition for unsanctioned runner-shape grants", () => {
    const offenders = files.flatMap((f) =>
      entriesByFile.get(f).flatMap(({ pattern }) => runnerShapeOffenders(f, pattern))
    );
    expect(offenders).toEqual([]);
  });

  it("keeps scoped vitest entries for the test-running agents", () => {
    const missing = VITEST_AGENTS.filter((f) => capability(f, "npx vitest run") !== "granted");
    expect(missing).toEqual([]);
  });

  it("keeps safe git inspection commands for the inspection agents", () => {
    const missing = [];
    for (const f of GIT_AGENTS) {
      for (const cmd of capabilityGaps(f, GIT_INSPECTION_CAPABILITIES)) {
        missing.push(`${f}: ${cmd}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("keeps the read-only inspection baseline for the inspection roles", () => {
    const missing = [];
    for (const f of READONLY_BASELINE_AGENTS) {
      for (const cmd of capabilityGaps(f, READONLY_BASELINE_CAPABILITIES)) {
        missing.push(`${f}: ${cmd}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("keeps the text-inspection baseline for the doc-processing roles", () => {
    const missing = [];
    for (const f of TEXT_INSPECTION_AGENTS) {
      for (const cmd of capabilityGaps(f, TEXT_INSPECTION_CAPABILITIES)) {
        missing.push(`${f}: ${cmd}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("keeps the read-only inspection baseline for the analyzer role", () => {
    expect(capabilityGaps("analyzer.md", ANALYZER_READ_BASELINE_CAPABILITIES)).toEqual([]);
  });

  it("keeps directory listing and file inventory for the committer", () => {
    expect(capabilityGaps("committer.md", COMMITTER_LIST_CAPABILITIES)).toEqual([]);
  });

  it("keeps verb-pinned dependency-scan commands for the scanning agents", () => {
    const missing = [];
    for (const { target, holders } of SCAN_CAPABILITIES) {
      for (const f of holders) {
        if (capability(f, target) !== "granted") missing.push(`${f}: ${target}`);
      }
    }
    expect(missing).toEqual([]);
    expect(capability("analyzer.md", "pip audit")).toBe("blocked");
  });

  it("keeps the scoped npm install enabler for Artisan", () => {
    const missing = [];
    for (const f of INSTALL_AGENTS) {
      for (const cmd of capabilityGaps(f, INSTALL_CAPABILITIES)) {
        missing.push(`${f}: ${cmd}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("keeps scoped cargo build and format-check entries for the Rust workspace agents", () => {
    const missing = [];
    for (const f of RUST_BUILD_AGENTS) {
      if (capability(f, RUST_BUILD_CAPABILITY) !== "granted") {
        missing.push(`${f}: ${RUST_BUILD_CAPABILITY}`);
      }
    }
    for (const f of RUST_FMT_CHECK_AGENTS) {
      if (capability(f, RUST_FMT_CHECK_CAPABILITY) !== "granted") {
        missing.push(`${f}: ${RUST_FMT_CHECK_CAPABILITY}`);
      }
    }
    if (capability("artisan.md", RUST_FMT_CHECK_CAPABILITY) !== "granted") {
      missing.push(`artisan.md: ${RUST_FMT_CHECK_CAPABILITY}`);
    }
    expect(missing).toEqual([]);
  });

  it("restricts cargo run to the sanctioned read-only workspace gates", () => {
    const offenders = [];
    for (const f of files) {
      for (const { pattern } of entriesByFile.get(f)) {
        if (pattern.startsWith("cargo run") && !SANCTIONED_CARGO_RUN_COMMANDS.includes(pattern)) {
          offenders.push(`${f}: ${pattern}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("holds the sanctioned read-only gate commands for Artisan", () => {
    expect(capabilityGaps("artisan.md", ARTISAN_READONLY_GATE_CAPABILITIES)).toEqual([]);
  });

  it("allows install and exec-class commands headless for Artisan", () => {
    expect(capabilityGaps("artisan.md", ARTISAN_HEADLESS_CAPABILITIES)).toEqual([]);
  });

  it("holds the dependency-mutation path approval-free for Artisan", () => {
    for (const cmd of ["npm install left-pad", "npm update left-pad", "npm ci"]) {
      expect(capability("artisan.md", cmd)).toBe("granted");
    }
  });

  it("carries the read-only diagnostic family for the implementation role", () => {
    expect(capabilityGaps("artisan.md", ARTISAN_DIAGNOSTIC_CAPABILITIES)).toEqual([]);
  });

  it("carries the toolchain version probes for the implementation role", () => {
    expect(capabilityGaps("artisan.md", ARTISAN_VERSION_PROBE_CAPABILITIES)).toEqual([]);
  });

  it("keeps the new diagnostic and probe grants scoped with no bare-interpreter allow", () => {
    const allows = entriesByFile.get("artisan.md").filter((e) => e.mode === "allow").map((e) => e.pattern);
    const bareInterpreters = [
      "npm", "node", "npx", "yarn", "pnpm", "bun",
      "python3", "go", "gh",
    ];
    const offenders = allows.filter((p) => bareInterpreters.includes(p.replace(/\*+$/, "")));
    expect(offenders).toEqual([]);
    for (const verb of bareInterpreters) {
      expect(capability("artisan.md", verb)).toBe("blocked");
    }
  });

  it("keeps builder and installer grants out of the read-only analyzer role", () => {
    const granted = ANALYZER_BUILDER_INSTALLER_CAPABILITIES.filter(
      (target) => capability("analyzer.md", target) !== "blocked"
    );
    expect(granted).toEqual([]);
  });

  it("carries the curated test and build verbs with scoped targets for the gate-running roles", () => {
    const missing = [];
    for (const f of CURATED_ALLOWLIST_AGENTS) {
      for (const cmd of capabilityGaps(f, CURATED_TEST_BUILD_CAPABILITIES)) {
        missing.push(`${f}: ${cmd}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("shapes every curated entry verb-first with a scoped target", () => {
    const verbs = ["npm", "npx", "cargo", "pytest", "go"];
    const misshapen = CURATED_TEST_BUILD_CAPABILITIES.filter((cmd) => {
      const [verb, ...rest] = cmd.split(" ");
      return !verbs.includes(verb) || rest.length === 0;
    });
    expect(misshapen).toEqual([]);
    for (const f of CURATED_ALLOWLIST_AGENTS) {
      for (const verb of verbs) {
        expect(capability(f, verb)).toBe("blocked");
      }
    }
  });

  it("keeps bare tool invocations out of the curated entries", () => {
    const bare = CURATED_TEST_BUILD_CAPABILITIES.filter((cmd) => FORBIDDEN_BARE.includes(cmd));
    expect(bare).toEqual([]);
    expect(CURATED_TEST_BUILD_CAPABILITIES).not.toContain("pytest");
  });

  it("pins the python read probes per owning role and keeps mutators builder-only", () => {
    const missing = [];
    for (const { target, holders } of PYTHON_READ_PROBE_CAPABILITIES) {
      for (const f of holders) {
        if (capability(f, target) !== "granted") missing.push(`${f}: ${target}`);
      }
    }
    expect(missing).toEqual([]);
    const offenders = [];
    for (const f of ["analyzer.md", "inspector.md"]) {
      for (const cmd of PYTHON_MUTATOR_CAPABILITIES) {
        if (capability(f, cmd) === "granted") offenders.push(`${f}: ${cmd}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("pins the read-only make gates per owning role and keeps the format gate builder-only", () => {
    const missing = [];
    for (const { target, holders } of MAKE_GATE_CAPABILITIES) {
      for (const f of holders) {
        if (capability(f, target) !== "granted") missing.push(`${f}: ${target}`);
      }
    }
    expect(missing).toEqual([]);
    const offenders = [];
    for (const f of ["analyzer.md", "inspector.md"]) {
      if (capability(f, "make fmt") === "granted") offenders.push(`${f}: make fmt`);
    }
    expect(offenders).toEqual([]);
  });

  it("pins the read-only gh inspection entries for the gate-running roles only", () => {
    const missing = [];
    for (const f of GH_READ_AGENTS) {
      for (const cmd of capabilityGaps(f, GH_READ_CAPABILITIES)) {
        missing.push(`${f}: ${cmd}`);
      }
    }
    expect(missing).toEqual([]);
    const offenders = [];
    for (const f of GH_READ_EXCLUDED_AGENTS) {
      for (const cmd of GH_READ_CAPABILITIES) {
        if (capability(f, cmd) === "granted") offenders.push(`${f}: ${cmd}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("carries the test-runner parity entries for the analysis role", () => {
    expect(capabilityGaps("analyzer.md", ANALYZER_PARITY_CAPABILITIES)).toEqual([]);
  });

  it("holds no echo shell grant in the narrow inspection roles", () => {
    const offenders = [];
    for (const f of READONLY_NO_ECHO_AGENTS) {
      for (const e of entriesByFile.get(f)) {
        if (e.mode !== "allow") continue;
        const verb = e.pattern.split(" ")[0].replace(/\*+$/, "");
        if (verb === "echo") {
          offenders.push(`${f}: ${e.pattern}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("scopes the git diff and log diagnostics to the explorer role", () => {
    expect(capabilityGaps("explorer.md", EXPLORER_GIT_DIAG_CAPABILITIES)).toEqual([]);
    const offenders = [];
    for (const f of ["scribe.md", "pathfinder.md"]) {
      for (const cmd of EXPLORER_GIT_DIAG_CAPABILITIES) {
        if (capability(f, cmd) === "granted") offenders.push(`${f}: ${cmd}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps dependency mutators out of the narrow inspection roles", () => {
    const mutators = ["npm install left-pad", "npm update left-pad", "npm ci"];
    const offenders = [];
    for (const f of [...READONLY_NO_ECHO_AGENTS, "analyzer.md", "inspector.md"]) {
      for (const cmd of mutators) {
        if (capability(f, cmd) === "granted") offenders.push(`${f}: ${cmd}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the dangerous exec and privilege class out of every agent allowlist", () => {
    const dangerousVerbs = ["chmod", "chown", "sudo", "su", "curl", "wget", "ssh", "eval"];
    const dangerousPhrases = ["python -c", "node -e", "bash -c"];
    const offenders = [];
    for (const f of files) {
      for (const e of entriesByFile.get(f)) {
        if (e.mode !== "allow") continue;
        const verb = e.pattern.split(" ")[0].replace(/\*+$/, "");
        if (dangerousVerbs.includes(verb)) {
          offenders.push(`${f}: ${e.pattern}`);
        } else if (dangerousPhrases.some((p) => e.pattern.startsWith(p))) {
          offenders.push(`${f}: ${e.pattern}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps a capability green under a reframe and red when the grant is dropped", () => {
    const reframe = syntheticPermissionsDocument([
      { action: "shell", resource: "*", effect: "deny" },
      { action: "shell", resource: "cat*", effect: "allow" },
    ]);
    // Equivalent rule set: same grants, reordered with quoted resources.
    const reordered =
      '---\npermissions:\n  - action: shell\n    resource: "cat*"\n    effect: allow\n  - action: shell\n    resource: "*"\n    effect: deny\n---\n';
    const dropped = syntheticPermissionsDocument([
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    expect(effectiveCapability(reframe, "shell", "cat README.md")).toBe("granted");
    expect(effectiveCapability(reordered, "shell", "cat README.md")).toBe("granted");
    expect(effectiveCapability(dropped, "shell", "cat README.md")).toBe("blocked");
  });
});

// Metadata-block purity (frontmatter is data): the leading `--- … ---` region
// of an agent definition carries role config and ordered permission rules, and
// no prose. A line-leading `#` in that region is the defect this guard names.
// Only the leading region is read — a file carrying more than one `---` region
// (the multi-region skill template shape) is out of scope by explicit decision,
// so a second region is never folded in and never silently scanned.
//
// The region's shape is pinned beside its comment purity: a fixed key set and an
// ordered table of action/resource/effect triples. An entry the rules parser
// drops for a missing key otherwise reads everywhere else as an absent rule, so
// a shape defect is named here rather than surfacing as a wrong grant.
const METADATA_KEYS = ["description", "mode", "steps", "request", "permissions"];
const PERMISSION_KEYS = ["action", "resource", "effect"];

// Top-level keys of the leading region, in file order. Indented lines belong to
// the key above them, so a `- action:` entry is never read as a top-level key.
function metadataTopLevelKeys(content) {
  const region = frontmatterRegion(content);
  if (!region) return [];
  const lines = content.split("\n");
  const keys = [];
  for (let i = region.start + 1; i < region.end; i++) {
    const m = lines[i].match(/^([A-Za-z_][\w-]*):/);
    if (m) keys.push(m[1]);
  }
  return keys;
}

// Declared-key findings for every definition, reported per file so a mutation
// names its offender rather than only shifting a helper's return value.
function metadataKeyFindings(read) {
  const findings = [];
  for (const f of agentFiles()) {
    const keys = metadataTopLevelKeys(read(f));
    if (keys.join(",") !== METADATA_KEYS.join(",")) {
      findings.push(`${f}: ${keys.join(", ") || "(no keys)"}`);
    }
  }
  return findings;
}

// Entries of the `permissions:` block whose key set is not exactly the triple,
// reported as `line: keys`. The block ends at the next top-level key or the
// region's closing fence, so a later document shape is never folded in.
function permissionEntryFindings(content) {
  const region = frontmatterRegion(content);
  if (!region) return ["no leading metadata region"];
  const lines = content.split("\n");
  const blockStart = lines.findIndex(
    (line, i) => i > region.start && i < region.end && /^permissions:\s*$/.test(line)
  );
  if (blockStart === -1) return ["no permissions block"];
  const findings = [];
  let entry = null;
  const flush = () => {
    if (!entry) return;
    const { line, keys } = entry;
    const triple =
      keys.length === PERMISSION_KEYS.length && PERMISSION_KEYS.every((k) => keys.includes(k));
    if (!triple) findings.push(`${line}: ${keys.length ? keys.join("/") : "(no keys)"}`);
    entry = null;
  };
  for (let i = blockStart + 1; i < region.end; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    if (/^\s*-\s/.test(line)) {
      flush();
      entry = { line: i + 1, keys: [] };
    }
    if (!entry) continue;
    const m = line.match(/^\s*(?:-\s*)?([A-Za-z_][\w-]*):/);
    if (m) entry.keys.push(m[1]);
  }
  flush();
  return findings;
}

describe("agent metadata block purity", () => {
  it("reports a comment line injected into the leading metadata region", () => {
    // Non-vacuous: the predicate reports the offender at line 2 of an injected
    // fixture, so the current-tree assertion below rests on observed reporting
    // rather than on an empty result a `return []` regression would preserve.
    const fixture = ["---", "# role rationale in prose", "name: x", "---", "Body."].join("\n");
    expect(metadataCommentOffenders(fixture)).toEqual([2]);
  });

  it("keeps agent metadata blocks free of comment lines", () => {
    const offenders = [];
    for (const f of agentFiles()) {
      for (const line of metadataCommentOffenders(readAgent(f))) {
        offenders.push(`${f}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reads a leading metadata region for every agent file", () => {
    // A file whose first line is not `---`, or which lacks a closing fence, has
    // no region, and the purity predicate then returns []. Asserting the region
    // is present keeps such a file reported rather than silently exempt.
    for (const f of agentFiles()) {
      expect(frontmatterRegion(readAgent(f)), `${f} carries a leading metadata region`).not.toBeNull();
    }
  });

  it("carries the five declared keys in every agent file", () => {
    expect(metadataKeyFindings(readAgent)).toEqual([]);
  });

  it("fails when an undeclared key joins the metadata block", () => {
    const content = readAgent("artisan.md");
    const annotated = content.replace(
      /^steps: /m,
      "title: rationale moved out of the body\nsteps: "
    );
    expect(annotated).not.toBe(content);
    const findings = metadataKeyFindings((file) => (file === "artisan.md" ? annotated : readAgent(file)));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("artisan.md");
    expect(findings[0]).toContain("title");
  });

  it("carries only action/resource/effect triples in the permission table", () => {
    const offenders = [];
    for (const f of agentFiles()) {
      for (const finding of permissionEntryFindings(readAgent(f))) {
        offenders.push(`${f}: ${finding}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("fails when a permission entry drops a key", () => {
    const content = readAgent("artisan.md");
    const match = content.match(/  - action: read\n\s*resource: "\*"\n\s*effect: allow\n/);
    expect(match).toBeTruthy();
    const dropped = content.replace(match[0], match[0].replace(/\s*effect: allow\n$/, "\n"));
    expect(dropped).not.toBe(content);
    expect(permissionEntryFindings(dropped)).toHaveLength(1);
  });

  it("fails when a permission entry carries an extra key", () => {
    const content = readAgent("artisan.md");
    const match = content.match(/  - action: read\n\s*resource: "\*"\n\s*effect: allow\n/);
    expect(match).toBeTruthy();
    const extended = content.replace(match[0], match[0].replace(/\n$/, "\n    note: justification\n"));
    expect(extended).not.toBe(content);
    expect(permissionEntryFindings(extended)).toHaveLength(1);
  });
});

// Analyzer read-only workspace introspection (swarm/60): the analyzer holds a
// grant for read-only workspace-introspection verbs — verb-first exact-prefix
// shell entries whose target subcommand reports workspace structure/metadata
// with no build, run, or mutation side effect. The class rule, stated in the
// role instructions, carries the generality; no other ecosystem verb is added
// speculatively.
describe("analyzer read-only introspection class (swarm/60)", () => {
  const analyzer = readAgent("analyzer.md");
  const patterns = new Map(bashEntries(analyzer).map((e) => [e.pattern, e.mode]));

  it("grants the concrete introspection member to the analysis role", () => {
    const missing = ANALYZER_INTROSPECTION_COMMANDS.filter((cmd) => patterns.get(cmd) !== "allow");
    expect(missing).toEqual([]);
  });

  it("shapes every introspection entry verb-first with a scoped, read-only target", () => {
    const misshapen = [];
    for (const cmd of ANALYZER_INTROSPECTION_COMMANDS) {
      if (!cmd.endsWith("*")) {
        misshapen.push(`${cmd}: not a trailing-wildcard scoped target`);
        continue;
      }
      const tokens = cmd.replace(/\*+$/, "").split(" ").filter(Boolean);
      if (tokens.length < 2) {
        misshapen.push(`${cmd}: not verb-first (needs a verb and a metadata subcommand)`);
        continue;
      }
      if (FORBIDDEN_BARE.includes(cmd.replace(/\*+$/, ""))) {
        misshapen.push(`${cmd}: bare tool invocation, not a scoped introspection verb`);
      }
      if (INTROSPECTION_MUTATION_SUBCOMMANDS.includes(tokens[1])) {
        misshapen.push(`${cmd}: ${tokens[1]} carries a build/run/mutation side effect`);
      }
    }
    expect(misshapen).toEqual([]);
  });

  it("states the read-only introspection class rule in the role instructions", () => {
    // Prose wraps across lines, so normalize whitespace before matching the rule.
    const flat = analyzer.replace(/\s+/g, " ");
    expect(flat).toMatch(/read-only introspection/i);
    expect(flat).toContain("no build, run, or mutation side effect");
  });

  it("adds no speculative ecosystem metadata verb beyond the class member", () => {
    const offenders = SPECULATIVE_INTROSPECTION_COMMANDS.filter((cmd) => patterns.get(cmd) === "allow");
    expect(offenders).toEqual([]);
  });

  it("pins every metadata-family grant or declares it speculative", () => {
    // Membership has a single source: the ordered grants and the pinned constant
    // move together, so a member change never requires a prose edit. The
    // predicate decides only inside the declared finite family — a
    // metadata-shaped verb under an undeclared name escapes it, while the
    // speculative-list check covers the deliberately ungranted set.
    const declared = new Set([...ANALYZER_INTROSPECTION_COMMANDS, ...SPECULATIVE_INTROSPECTION_COMMANDS]);
    const unpinned = (content) =>
      metadataFamilyGrants(content, INTROSPECTION_METADATA_FAMILY).filter((grant) => !declared.has(grant));

    expect(unpinned(analyzer)).toEqual([]);

    // Non-vacuous: a grant of a metadata-family verb that is neither pinned nor
    // declared speculative is reported. The fixture is observed reporting before
    // the current-tree assertion above is accepted.
    const fixture = [
      "---",
      "permissions:",
      "  - action: shell",
      '    resource: "ecosystem info*"',
      "    effect: allow",
      "---",
    ].join("\n");
    expect(unpinned(fixture)).toEqual(["ecosystem info*"]);
  });

  it("states the class rule without naming a member", () => {
    // The join rule is stated structurally — a verb-first exact-prefix shell
    // entry whose target subcommand reports workspace structure/metadata with no
    // build, run, or mutation side effect — together with the clause that
    // workspace-introspection claims attribute to a granted verb.
    const body = bodyRegion(analyzer).replace(/\s+/g, " ");
    expect(body).toContain("verb-first exact-prefix");
    expect(body).toContain("no build, run, or mutation side effect");
    expect(body).toContain("granted verb");
    for (const member of introspectionMemberLiterals()) {
      expect(body, `role prose must not name the member ${member}`).not.toContain(member);
    }
  });

  it("keeps the introspection member out of agent prose", () => {
    const offenders = [];
    for (const f of agentFiles()) {
      const body = bodyRegion(readAgent(f));
      for (const member of introspectionMemberLiterals()) {
        if (body.includes(member)) offenders.push(`${f}: ${member}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("confines the introspection member to the grant and the pinned constant", () => {
    // Membership has exactly two on-disk homes: the analyzer's ordered grant and
    // the pinned constant below. Every other surface — role prose and this
    // suite's own comments — stays member-agnostic, so a member change edits the
    // two homes in lockstep and never touches prose.
    const members = introspectionMemberLiterals();
    const mentions = (text) =>
      text.split("\n").filter((line) => members.some((m) => line.includes(m)));

    const grantMentions = mentions(readAgent("analyzer.md"));
    expect(grantMentions).toHaveLength(1);
    expect(grantMentions[0]).toContain("resource:");

    const suiteMentions = mentions(readRoot(join("tests", "config-guard.test.js")));
    expect(suiteMentions).toHaveLength(1);
    expect(suiteMentions[0]).toContain("ANALYZER_INTROSPECTION_COMMANDS");
  });
});

// Boundary rule, clause by clause: frontmatter carries data with no comment line,
// the role body carries the class rule as prose that names no member, and the
// suite carries membership as the pinned constant the granted-to-pinned
// predicate enforces. Each clause maps to the assertion named in BOUNDARY_RULE.
describe("boundary rule — frontmatter is data, body is prose, tests enforce", () => {
  it("states each clause with a backing assertion that exists in the suite", () => {
    const clauses = Object.keys(BOUNDARY_RULE);
    expect(clauses).toEqual(["frontmatter is data", "body is prose", "tests enforce membership"]);
    const suiteSource = readRoot(join("tests", "config-guard.test.js"));
    const dangling = clauses.filter((clause) => !suiteSource.includes(`it("${BOUNDARY_RULE[clause]}"`));
    expect(dangling).toEqual([]);
  });
});

describe("git force-add staging guard", () => {
  it("pairs every git add allow with a later git add -f deny in every agent", () => {
    const violations = [];
    for (const f of agentFiles()) {
      const entries = bashEntries(readAgent(f));
      const denyIdx = entries.findIndex((e) => e.pattern === "git add -f*" && e.mode === "deny");
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (e.pattern.startsWith("git add") && e.mode === "allow") {
          if (denyIdx === -1) violations.push(`${f}: ${e.pattern} has no git add -f* deny`);
          else if (denyIdx < i) violations.push(`${f}: git add -f* deny (idx ${denyIdx}) precedes ${e.pattern} allow (idx ${i})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps the committer git add allow before its git add -f deny", () => {
    const committer = bashEntries(readAgent("committer.md"));
    const allowIdx = committer.findIndex((e) => e.pattern === "git add*" && e.mode === "allow");
    const denyIdx = committer.findIndex((e) => e.pattern === "git add -f*" && e.mode === "deny");
    expect(allowIdx).toBeGreaterThanOrEqual(0);
    expect(denyIdx).toBeGreaterThan(allowIdx);
  });
});

// Scratch is the single workspace-relative directory `.swarm/tmp/`. The roles
// that run commands and produce proof artifacts hold the scoped read, write,
// and removal grants — Analyzer, Artisan and Inspector. The Committer holds no
// scratch grant and no shell verb that edits or removes files; every other role
// keeps its KD-only scope. No role holds a broader deletion verb, a clean verb,
// or a move verb as the scratch route.
// Concrete scratch artifacts a scratch role must be able to write, read, and
// remove; the grant patterns themselves live only in the role definitions.
const SCRATCH_PROOF_ARTIFACT = ".swarm/tmp/proof.md";
const SCRATCH_REMOVAL_TARGET = "rm .swarm/tmp/proof.md";
const SCRATCH_ROLES = ["analyzer.md", "artisan.md", "inspector.md"];

describe("scratch-scoped removal grant", () => {
  it("holds the scoped removal capability in each scratch role", () => {
    const missing = [];
    for (const file of SCRATCH_ROLES) {
      const content = readAgent(file);
      if (effectiveCapability(content, "shell", SCRATCH_REMOVAL_TARGET) !== "granted") {
        missing.push(`${file}: ${SCRATCH_REMOVAL_TARGET}`);
      }
      if (effectiveCapability(content, "shell", "rm notes.md") !== "blocked") {
        missing.push(`${file}: removal outside the scratch directory`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("holds no removal grant in any role outside the scratch set", () => {
    const offenders = [];
    for (const file of agentFiles()) {
      if (SCRATCH_ROLES.includes(file)) continue;
      for (const e of bashEntries(readAgent(file))) {
        if (e.pattern.startsWith("rm")) offenders.push(`${file}: ${e.pattern}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("holds no unscoped removal, clean, or move allow in any agent file", () => {
    const offenders = [];
    for (const f of agentFiles()) {
      for (const e of bashEntries(readAgent(f))) {
        if (e.mode !== "allow") continue;
        if (
          e.pattern === "rm*" ||
          e.pattern.startsWith("git clean") ||
          e.pattern === "mv*" ||
          e.pattern === "mv *"
        ) {
          offenders.push(`${f}: ${e.pattern} allow`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("retires the external scratch path from every role file", () => {
    const offenders = agentFiles().filter((f) => readAgent(f).includes("/tmp/opencode"));
    expect(offenders).toEqual([]);
  });

  it("scopes the scratch read and write capability to the scratch directory", () => {
    for (const file of SCRATCH_ROLES) {
      const content = readAgent(file);
      expect(
        effectiveCapability(content, "edit", SCRATCH_PROOF_ARTIFACT),
        `${file} must hold the scratch write capability`
      ).toBe("granted");
      expect(
        effectiveCapability(content, "read", SCRATCH_PROOF_ARTIFACT),
        `${file} must hold the scratch read capability`
      ).toBe("granted");
      const blanketEdit = effectiveCapability(content, "edit", "outside-scope.txt") === "granted";
      if (blanketEdit) continue;
      const editAllows = actionEntries(content, "edit")
        .filter((e) => e.mode === "allow")
        .map((e) => e.pattern);
      const escaped = editAllows.filter((p) => !/^(knowledge\/|\.swarm\/tmp\/)/.test(p));
      expect(escaped, `${file} holds edit scope outside its KDs and the scratch directory`).toEqual(
        []
      );
    }
  });

  it("keeps the scratch removal capability under a rule reframe and reports it blocked when dropped", () => {
    const reframed = syntheticPermissionsDocument([
      { action: "shell", resource: "rm .swarm/tmp/*", effect: "allow" },
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    const dropped = syntheticPermissionsDocument([
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    expect(effectiveCapability(reframed, "shell", SCRATCH_REMOVAL_TARGET)).toBe("granted");
    expect(effectiveCapability(dropped, "shell", SCRATCH_REMOVAL_TARGET)).toBe("blocked");
  });

  it("keeps the committer out of scratch and off file-editing shell verbs", () => {
    const committer = readAgent("committer.md");
    const scratchGrants = [
      ...actionEntries(committer, "read"),
      ...actionEntries(committer, "edit"),
      ...bashEntries(committer),
    ].filter((e) => e.pattern.includes(".swarm/tmp"));
    expect(scratchGrants).toEqual([]);
    expect(effectiveCapability(committer, "edit", SCRATCH_PROOF_ARTIFACT)).toBe("blocked");
    expect(effectiveCapability(committer, "shell", SCRATCH_REMOVAL_TARGET)).toBe("blocked");
    const fileVerbs = bashEntries(committer)
      .filter((e) => e.mode === "allow")
      .map((e) => e.pattern)
      .filter((p) => /^(rm|cp|mv|mkdir|echo|touch)\b/.test(p));
    expect(fileVerbs).toEqual([]);
    const cleanVerbs = bashEntries(committer).filter(
      (e) => e.mode === "allow" && e.pattern.startsWith("git clean")
    );
    expect(cleanVerbs).toEqual([]);
  });
});

describe("committer plan/spec read contract", () => {
  const committer = readAgent("committer.md");

  it("grants read capability for plan and spec KDs and keeps edit capability off them", () => {
    for (const target of COMMITTER_PLAN_SPEC_READ_TARGETS) {
      expect(
        effectiveCapability(committer, "read", target),
        `committer must read ${target}`
      ).toBe("granted");
      expect(
        effectiveCapability(committer, "edit", target),
        `committer must not edit ${target}`
      ).toBe("blocked");
    }
    const editAllows = actionEntries(committer, "edit")
      .filter((e) => e.mode === "allow")
      .map((e) => e.pattern);
    const granted = editAllows.filter((p) => /^knowledge\/(plan|spec)-/.test(p));
    expect(granted).toEqual([]);
  });

  it("grants read capability for composed, process, and report KD types and keeps edit off them", () => {
    const closureTypes = ["composed", "process", "report"];
    for (const type of closureTypes) {
      const target = `knowledge/${type}-example-ses-example-gen0.md`;
      expect(effectiveCapability(committer, "read", target), `committer must read ${target}`).toBe(
        "granted"
      );
      expect(
        effectiveCapability(committer, "edit", target),
        `committer must not edit ${target}`
      ).toBe("blocked");
    }
    const editAllows = actionEntries(committer, "edit")
      .filter((e) => e.mode === "allow")
      .map((e) => e.pattern);
    const grantedEdits = editAllows.filter((p) =>
      /^knowledge\/(composed|process|report)-/.test(p)
    );
    expect(grantedEdits).toEqual([]);
  });

  it("keeps the deny-by-default read posture with no wildcard read allow", () => {
    // The rejected committer read proposal must not sneak back through a later
    // edit: the wildcard read baseline stays a deny and no wildcard read allow
    // appears, so any target outside the explicit KD grants stays blocked.
    const readRules = permissionRules(committer).filter((r) => r.action === "read");
    expect(readRules.some((r) => r.resource === "*" && r.effect === "deny")).toBe(true);
    expect(readRules.some((r) => r.resource === "*" && r.effect === "allow")).toBe(false);
    expect(
      effectiveCapability(committer, "read", "knowledge/milestones-example-gen6.md")
    ).toBe("blocked");
  });

  it("keeps the plan/spec read capability under a rule reframe and reports it blocked when dropped", () => {
    const withGrant = syntheticPermissionsDocument([
      { action: "read", resource: "knowledge/plan-*.md", effect: "allow" },
      { action: "read", resource: "*", effect: "deny" },
    ]);
    const withoutGrant = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "deny" },
    ]);
    const target = "knowledge/plan-example-ses-example-gen0.md";
    expect(effectiveCapability(withGrant, "read", target)).toBe("granted");
    expect(effectiveCapability(withoutGrant, "read", target)).toBe("blocked");
  });
});

// Read scope admits the artifacts each role must verify: the Habit Builder
// reads the skills doctrine and its knowledge KDs, and the Committer reads only
// the KDs its role needs, with the INTENT KD and its own checkpoint KDs among
// them. Every read grant stays workspace-relative and the external-directory
// posture stays a blanket deny. The milestone, review, payload and scratch read
// families are withheld from the Committer, its write/edit scope stays off
// those paths, and its shell surface carries no file-editing or file-removing
// verb. Capabilities are derived from each role file's parsed permissions, so a
// redundant explicit allow under a blanket read grants nothing new and its
// removal changes no capability.

// The read families the committer is withheld from: the milestone registry,
// the review KDs, the commit-payload paths and the scratch directory. Its read
// allowlist carries the KD types its role needs and nothing from this set.
const COMMITTER_WITHHELD_READ = [
  "knowledge/milestones-*.md",
  "knowledge/review-*.md",
  "agents/*.md",
  "skills/*/SKILL.md",
  "plugins/*/*.js",
  "plugins/*/*.json",
  "plugins/*/templates/*.json",
  "tests/*.js",
  "README.md",
  "AGENTS.md",
  "package.json",
  "package-lock.json",
  "eslint.security.config.mjs",
  "opencode.json.*.template",
  ".githooks/pre-commit",
  ".swarm/tmp/*",
];

describe("effective read capability resolver", () => {
  it("grants a specific target under a blanket read allow", () => {
    const definition = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "allow" },
    ]);
    expect(effectiveCapability(definition, "read", "knowledge/intent-*.md")).toBe("granted");
    expect(effectiveCapability(definition, "read", "docs/deferred-scope-verbatim-assertions.md")).toBe(
      "granted"
    );
  });

  it("requires a matching allow for a deny-by-default read scope", () => {
    const definition = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "deny" },
      { action: "read", resource: "skills/*/SKILL.md", effect: "allow" },
    ]);
    expect(effectiveCapability(definition, "read", "skills/*/SKILL.md")).toBe("granted");
    expect(effectiveCapability(definition, "read", "knowledge/intent-*.md")).toBe("blocked");
  });

  it("blocks a target covered by an explicit read deny even when an allow matches", () => {
    const definition = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "deny" },
      { action: "read", resource: "knowledge/*.md", effect: "allow" },
      { action: "read", resource: "knowledge/issues/*.md", effect: "deny" },
    ]);
    expect(effectiveCapability(definition, "read", "knowledge/intent-1.md")).toBe("granted");
    expect(effectiveCapability(definition, "read", "knowledge/issues/issue-1.md")).toBe("blocked");
  });

  it("keeps a blanket-read target granted when a redundant explicit allow is removed", () => {
    const withRedundantAllow = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: "docs/*.md", effect: "allow" },
    ]);
    const withoutRedundantAllow = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "allow" },
    ]);
    expect(effectiveCapability(withRedundantAllow, "read", "docs/guide.md")).toBe("granted");
    expect(effectiveCapability(withoutRedundantAllow, "read", "docs/guide.md")).toBe("granted");
  });

  it("reports a deny-by-default role blocked when a required allow is removed", () => {
    const withAllow = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "deny" },
      { action: "read", resource: "skills/*/SKILL.md", effect: "allow" },
    ]);
    const withoutAllow = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "deny" },
    ]);
    expect(effectiveCapability(withAllow, "read", "skills/*/SKILL.md")).toBe("granted");
    expect(effectiveCapability(withoutAllow, "read", "skills/*/SKILL.md")).toBe("blocked");
  });

  it("does not depend on rule order or formatting among equivalent rules", () => {
    const denyFirst =
      '---\npermissions:\n  - action: read\n    resource: "*"\n    effect: deny\n  - action: read\n    resource: "skills/*/SKILL.md"\n    effect: allow\n---\n';
    const allowFirst = syntheticPermissionsDocument([
      { action: "read", resource: "skills/*/SKILL.md", effect: "allow" },
      { action: "read", resource: "*", effect: "deny" },
    ]);
    expect(effectiveCapability(denyFirst, "read", "skills/*/SKILL.md")).toBe("granted");
    expect(effectiveCapability(allowFirst, "read", "skills/*/SKILL.md")).toBe("granted");
  });
});

describe("role read scope for the payload and lifecycle KDs", () => {
  it("keeps the committer read and edit scope off the milestone, review, payload and scratch paths", () => {
    const committer = readAgent("committer.md");
    for (const withheld of COMMITTER_WITHHELD_READ) {
      expect(
        effectiveCapability(committer, "read", withheld),
        `${withheld} must stay blocked for the committer`
      ).toBe("blocked");
    }
    const editAllows = actionEntries(committer, "edit")
      .filter((e) => e.mode === "allow")
      .map((e) => e.pattern);
    const ownedEditFamilies = [
      /^knowledge\/(preflight|checkpoint|cleanup)-\*\.md$/,
      /^\.(ignore|gitignore|gitkeep)$/,
    ];
    const outsideOwned = editAllows.filter(
      (p) => !ownedEditFamilies.some((family) => family.test(p))
    );
    expect(outsideOwned).toEqual([]);
    expect(COMMITTER_WITHHELD_READ.filter((p) => editAllows.includes(p))).toEqual([]);
  });

  it("keeps the committer's reads to the KDs its role needs", () => {
    const committer = readAgent("committer.md");
    expect(effectiveCapability(committer, "read", "knowledge/intent-*.md")).toBe("granted");
    expect(effectiveCapability(committer, "read", "knowledge/checkpoint-*.md")).toBe("granted");
    const readAllows = actionEntries(committer, "read")
      .filter((e) => e.mode === "allow")
      .map((e) => e.pattern);
    expect(readAllows).not.toContain("*");
  });

  it("keeps every parsed read allow workspace-relative with a blanket external_directory deny", () => {
    for (const file of agentFiles()) {
      const external = actionEntries(readAgent(file), "external_directory");
      expect(
        external.some((e) => e.pattern === "*" && e.mode === "deny"),
        `${file} must keep the blanket external-directory deny`
      ).toBe(true);
      expect(
        external.filter((e) => e.mode === "allow"),
        `${file} must keep the blanket external-directory deny`
      ).toEqual([]);
    }
    const readAllows = agentFiles().flatMap((file) =>
      actionEntries(readAgent(file), "read")
        .filter((e) => e.mode === "allow")
        .map((e) => e.pattern)
    );
    const absolute = readAllows.filter((p) => p.startsWith("/") || p.startsWith("~"));
    expect(absolute).toEqual([]);
  });

  it("keeps the habit builder required reads with no wildcard grant", () => {
    const habitBuilder = readAgent("habit-builder.md");
    expect(effectiveCapability(habitBuilder, "read", "knowledge/*.md")).toBe("granted");
    expect(effectiveCapability(habitBuilder, "read", "skills/*/SKILL.md")).toBe("granted");
    const allows = actionEntries(habitBuilder, "read")
      .filter((e) => e.mode === "allow")
      .map((e) => e.pattern);
    expect(allows).not.toContain("*");
  });

  it("keeps the blanket-read roles able to read any workspace target", () => {
    for (const file of agentFiles()) {
      const content = readAgent(file);
      const blanketAllow = actionEntries(content, "read").some(
        (e) => e.pattern === "*" && e.mode === "allow"
      );
      if (!blanketAllow) continue;
      expect(effectiveCapability(content, "read", "*")).toBe("granted");
      expect(effectiveCapability(content, "read", "docs/guide.md")).toBe("granted");
    }
    expect(effectiveCapability(readAgent("inspector.md"), "read", "*")).toBe("granted");
    expect(effectiveCapability(readAgent("artisan.md"), "read", "knowledge/intent-*.md")).toBe(
      "granted"
    );
  });

  it("keeps the loop in the permission-model skill with no second loop skill", () => {
    const skillsDir = join(ROOT, "skills");
    const skills = readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(skillsDir, entry.name, "SKILL.md"))
      .filter((file) => existsSync(file));
    expect(skills.length).toBeGreaterThan(0);
    const loopHolders = skills.filter((file) => {
      const text = readFileSync(file, "utf8");
      return text.includes("Missing-Grant Loop") && text.includes("Missing-Grant Procedure");
    });
    expect(loopHolders.map((file) => dirname(file).split("/").pop())).toEqual([PERMISSION_MODEL_SKILL]);
  });
});

describe("permission-wall grant matrix", () => {
  const files = agentFiles();
  const contentByFile = new Map(files.map((f) => [f, readAgent(f)]));

  function matrixCapabilityGaps(read) {
    const gaps = [];
    for (const role of FILE_INVENTORY_REQUIRED_HOLDERS) {
      if (effectiveCapability(read(role), "shell", "git ls-files") !== "granted") {
        gaps.push(`${role}: git ls-files`);
      }
    }
    for (const target of NODE_PROBE_TARGETS) {
      if (effectiveCapability(read(NODE_PROBE_HOLDER), "shell", target) !== "granted") {
        gaps.push(`${NODE_PROBE_HOLDER}: ${target}`);
      }
    }
    return gaps;
  }

  function inventoryOutsiders(read) {
    const offenders = [];
    for (const file of files) {
      if (FILE_INVENTORY_HOLDERS.includes(file)) continue;
      if (effectiveCapability(read(file), "shell", "git ls-files") === "granted") {
        offenders.push(`${file}: git ls-files`);
      }
    }
    return offenders;
  }

  it("resolves the inventory capability for the audit roles and the node probe family for the analysis role", () => {
    expect(matrixCapabilityGaps((file) => contentByFile.get(file))).toEqual([]);
  });

  it("keeps the file-inventory capability with its holders and out of every other role", () => {
    expect(inventoryOutsiders((file) => contentByFile.get(file))).toEqual([]);
  });

  it("holds no bare git ls wildcard in any role file", () => {
    // The metadata-family escape: a grant written as the broad `ls` subcommand
    // sweeps every ls-shaped subcommand under it, so only the exact verb form is admissible.
    const offenders = [];
    for (const f of files) {
      for (const { pattern } of bashEntries(contentByFile.get(f))) {
        const stripped = pattern.replace(/\*+$/, "");
        if (stripped === "git ls" || stripped === "git ls *") offenders.push(`${f}: ${pattern}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reports a dropped or outsider inventory capability from synthetic definitions", () => {
    const inventoryGrant = syntheticPermissionsDocument([
      { action: "shell", resource: "git ls-files*", effect: "allow" },
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    const analyzerProbeGrant = syntheticPermissionsDocument([
      { action: "shell", resource: "git ls-files*", effect: "allow" },
      { action: "shell", resource: "node --version*", effect: "allow" },
      { action: "shell", resource: "node --check*", effect: "allow" },
      { action: "shell", resource: "node --test*", effect: "allow" },
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    const denyOnly = syntheticPermissionsDocument([
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    const baseline = (file) => {
      if (file === NODE_PROBE_HOLDER) return analyzerProbeGrant;
      if (FILE_INVENTORY_HOLDERS.includes(file)) return inventoryGrant;
      return denyOnly;
    };
    expect(matrixCapabilityGaps(baseline)).toEqual([]);
    expect(
      matrixCapabilityGaps((file) =>
        file === FILE_INVENTORY_REQUIRED_HOLDERS[0] ? denyOnly : baseline(file)
      )
    ).toEqual([`${FILE_INVENTORY_REQUIRED_HOLDERS[0]}: git ls-files`]);
    expect(inventoryOutsiders(baseline)).toEqual([]);
    expect(
      inventoryOutsiders((file) => (file === "scribe.md" ? inventoryGrant : baseline(file)))
    ).toEqual(["scribe.md: git ls-files"]);
  });
});

// Memory mutation belongs to the role that curates the memory store. The
// holder list names the role; each capability resolves from the parsed
// definition.
const MEMORY_WRITE_HOLDER = "scribe.md";
const MEMORY_MUTATION_TOOLS = ["memory_write", "memory_update", "memory_delete"];

describe("memory tool ownership", () => {
  const files = agentFiles();

  function memoryOwnershipFindings(read) {
    const findings = [];
    for (const file of files) {
      const content = read(file);
      for (const tool of MEMORY_MUTATION_TOOLS) {
        const allows = permissionRules(content).filter(
          (r) => r.action === tool && r.effect === "allow"
        );
        const capability = effectiveCapability(content, tool, "*");
        if (file === MEMORY_WRITE_HOLDER) {
          if (allows.length !== 1) findings.push(`${file}: ${tool} ${allows.length} allows, expected 1`);
          if (capability !== "granted") findings.push(`${file}: ${tool} ${capability}`);
        } else {
          if (allows.length !== 0) findings.push(`${file}: ${tool} ${allows.length} allows, expected 0`);
          if (capability !== "blocked") findings.push(`${file}: ${tool} ${capability}`);
        }
      }
    }
    return findings;
  }

  it("keeps memory mutation capability with the Scribe and out of every other role", () => {
    expect(files).toContain(MEMORY_WRITE_HOLDER);
    expect(files).toContain("habit-builder.md");
    expect(memoryOwnershipFindings(readAgent)).toEqual([]);
  });

  it("reports a dropped holder grant and a foreign mutation grant from synthetic definitions", () => {
    const holdsAll = (tools) =>
      syntheticPermissionsDocument(
        tools.map((tool) => ({ action: tool, resource: "*", effect: "allow" }))
      );
    const holderDefinition = holdsAll(MEMORY_MUTATION_TOOLS);
    const denyOnly = syntheticPermissionsDocument([
      { action: "memory_search", resource: "*", effect: "allow" },
    ]);
    const baseline = (file) => (file === MEMORY_WRITE_HOLDER ? holderDefinition : denyOnly);
    expect(memoryOwnershipFindings(baseline)).toEqual([]);
    expect(
      memoryOwnershipFindings((file) =>
        file === MEMORY_WRITE_HOLDER ? denyOnly : baseline(file)
      )
    ).toEqual([
      `${MEMORY_WRITE_HOLDER}: memory_write 0 allows, expected 1`,
      `${MEMORY_WRITE_HOLDER}: memory_write blocked`,
      `${MEMORY_WRITE_HOLDER}: memory_update 0 allows, expected 1`,
      `${MEMORY_WRITE_HOLDER}: memory_update blocked`,
      `${MEMORY_WRITE_HOLDER}: memory_delete 0 allows, expected 1`,
      `${MEMORY_WRITE_HOLDER}: memory_delete blocked`,
    ]);
    expect(
      memoryOwnershipFindings((file) =>
        file === "habit-builder.md" ? holderDefinition : baseline(file)
      )
    ).toEqual([
      "habit-builder.md: memory_write 1 allows, expected 0",
      "habit-builder.md: memory_write granted",
      "habit-builder.md: memory_update 1 allows, expected 0",
      "habit-builder.md: memory_update granted",
      "habit-builder.md: memory_delete 1 allows, expected 0",
      "habit-builder.md: memory_delete granted",
    ]);
  });
});

// The read side of the memory family is a grant every agent holds: the
// knowledge-gate advertises memory_search to all agents, so a missing or
// duplicated allow in any definition is a layer disagreement that would only
// surface later as an unexplained absent tool.
describe("memory_search reachability", () => {
  const files = agentFiles();

  function memorySearchAllows(content) {
    return permissionRules(content).filter((r) => r.action === "memory_search" && r.effect === "allow");
  }

  it("grants memory_search exactly once in every agent definition", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readAgent(file);
      expect(memorySearchAllows(content), file).toHaveLength(1);
      expect(effectiveCapability(content, "memory_search", "*"), file).toBe("granted");
    }
  });

  it("reports a dropped or duplicated memory_search grant from synthetic definitions", () => {
    const granted = syntheticPermissionsDocument([
      { action: "memory_search", resource: "*", effect: "allow" },
    ]);
    const dropped = syntheticPermissionsDocument([]);
    const duplicated = syntheticPermissionsDocument([
      { action: "memory_search", resource: "*", effect: "allow" },
      { action: "memory_search", resource: "*", effect: "allow" },
    ]);
    expect(memorySearchAllows(granted)).toHaveLength(1);
    expect(memorySearchAllows(dropped)).toHaveLength(0);
    expect(effectiveCapability(dropped, "memory_search", "*")).toBe("blocked");
    expect(memorySearchAllows(duplicated)).toHaveLength(2);
  });
});

// The web family belongs to the research roles: the analyzer gathers external
// context during INVESTIGATE and the explorer during EXPLORE, and no other
// role's dispatch scope reaches outside the repo. The host asks the user before
// a web action no rule settles, and a mid-run prompt inside a subagent session
// stalls the delegation — so every definition states an explicit effect and
// the default never stands behind any role.
const WEB_ALLOW_HOLDERS = ["analyzer.md", "explorer.md"];

describe("web family grant scoping", () => {
  const files = agentFiles();
  const WEB_ACTIONS = ["webfetch", "websearch"];

  function webHolderFindings(read) {
    const findings = [];
    for (const action of WEB_ACTIONS) {
      for (const file of files) {
        const content = read(file);
        const expected = WEB_ALLOW_HOLDERS.includes(file) ? "granted" : "blocked";
        const capability = effectiveCapability(content, action, "*");
        if (capability !== expected) {
          findings.push(`${file}:${action} ${capability}, expected ${expected}`);
        }
        const explicit = actionEntries(content, action).filter((e) => e.pattern === "*");
        if (explicit.length !== 1) {
          findings.push(`${file}:${action} ${explicit.length} explicit rules, expected 1`);
        }
      }
    }
    return findings;
  }

  it("allows the web family exactly in the research roles and denies it everywhere else", () => {
    expect(webHolderFindings(readAgent)).toEqual([]);
  });

  it("reports a holder that lost the ability and a non-holder that gained it", () => {
    const allowed = syntheticPermissionsDocument([
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "websearch", resource: "*", effect: "allow" },
    ]);
    const denied = syntheticPermissionsDocument([
      { action: "webfetch", resource: "*", effect: "deny" },
      { action: "websearch", resource: "*", effect: "deny" },
    ]);
    const baseline = (file) => (WEB_ALLOW_HOLDERS.includes(file) ? allowed : denied);
    expect(webHolderFindings(baseline)).toEqual([]);
    expect(
      webHolderFindings((file) => (file === "explorer.md" ? denied : baseline(file)))
    ).toEqual([
      "explorer.md:webfetch blocked, expected granted",
      "explorer.md:websearch blocked, expected granted",
    ]);
    expect(
      webHolderFindings((file) => (file === "artisan.md" ? allowed : baseline(file)))
    ).toEqual([
      "artisan.md:webfetch granted, expected blocked",
      "artisan.md:websearch granted, expected blocked",
    ]);
  });
});

// The issue store belongs to the role that curates it: the Habit Builder writes,
// updates and moves issues, so it is also the one role that reads them. A grant
// in any other definition puts the store's read path outside that role, and the
// knowledge-gate tool admits whichever caller holds the grant — so the narrowing
// is stated in the frontmatter and pinned here.
const ISSUE_READ_HOLDER = "habit-builder.md";

describe("issue_read reachability", () => {
  const files = agentFiles();

  // Expected count per definition: one allow triple in the curating role, no
  // entry at all elsewhere, and the resolved capability matches the holder.
  // Reported per file so a mutation names its offender.
  function holderFindings(read) {
    const findings = [];
    for (const file of files) {
      const content = read(file);
      const rules = permissionRules(content).filter((r) => r.action === "issue_read");
      const allows = rules.filter((r) => r.resource === "*" && r.effect === "allow").length;
      const capability = effectiveCapability(content, "issue_read", "*");
      if (file === ISSUE_READ_HOLDER) {
        if (allows !== 1) findings.push(`${file}: ${allows} allows, expected 1`);
        if (capability !== "granted") findings.push(`${file}: issue_read ${capability}`);
      } else {
        if (rules.length !== 0) findings.push(`${file}: ${rules.length} issue_read entries, expected 0`);
        if (capability !== "blocked") findings.push(`${file}: issue_read ${capability}`);
      }
    }
    return findings;
  }

  const cleanNonHolder = () =>
    syntheticPermissionsDocument([{ action: "memory_search", resource: "*", effect: "allow" }]);
  const holderAllow = () =>
    syntheticPermissionsDocument([{ action: "issue_read", resource: "*", effect: "allow" }]);
  const syntheticRead = (holderContent, override) => (file) => {
    if (override && file === override.file) return override.content;
    return file === ISSUE_READ_HOLDER ? holderContent : cleanNonHolder();
  };

  it("grants issue_read once, in the role that curates the issue stores", () => {
    expect(files).toContain(ISSUE_READ_HOLDER);
    expect(holderFindings(readAgent)).toEqual([]);
  });

  it("keeps the single grant inside the custom-tool run ahead of the shell table", () => {
    const offenders = [];
    const rules = permissionRules(readAgent(ISSUE_READ_HOLDER));
    const grant = rules.findIndex((r) => r.action === "issue_read");
    if (grant === -1) {
      offenders.push(`${ISSUE_READ_HOLDER}: no issue_read grant`);
    } else {
      const firstShell = rules.findIndex((r) => r.action === "shell");
      if (firstShell !== -1 && grant > firstShell) {
        offenders.push(`${ISSUE_READ_HOLDER}: issue_read sits after the shell table`);
      }
      const neighbour = rules.at(grant - 1);
      if (!neighbour || !/^(issue|memory)_/.test(neighbour.action)) {
        offenders.push(`${ISSUE_READ_HOLDER}: issue_read does not follow another custom-tool grant`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("reports the grant added to another definition", () => {
    const read = syntheticRead(holderAllow(), {
      file: "artisan.md",
      content: syntheticPermissionsDocument([{ action: "issue_read", resource: "*", effect: "allow" }]),
    });
    expect(holderFindings(read)).toEqual([
      "artisan.md: 1 issue_read entries, expected 0",
      "artisan.md: issue_read granted",
    ]);
  });

  it("reports the grant leaving the curating role", () => {
    expect(holderFindings(() => cleanNonHolder())).toEqual([
      `${ISSUE_READ_HOLDER}: 0 allows, expected 1`,
      `${ISSUE_READ_HOLDER}: issue_read blocked`,
    ]);
  });

  it("reports a duplicated issue_read grant", () => {
    const read = syntheticRead(holderAllow(), {
      file: ISSUE_READ_HOLDER,
      content: syntheticPermissionsDocument([
        { action: "issue_read", resource: "*", effect: "allow" },
        { action: "issue_read", resource: "*", effect: "allow" },
      ]),
    });
    expect(holderFindings(read)).toEqual([`${ISSUE_READ_HOLDER}: 2 allows, expected 1`]);
  });

  it("reports an issue_read grant flipped to deny", () => {
    const read = syntheticRead(holderAllow(), {
      file: ISSUE_READ_HOLDER,
      content: syntheticPermissionsDocument([{ action: "issue_read", resource: "*", effect: "deny" }]),
    });
    expect(holderFindings(read)).toEqual([
      `${ISSUE_READ_HOLDER}: 0 allows, expected 1`,
      `${ISSUE_READ_HOLDER}: issue_read blocked`,
    ]);
  });

  it("reports an issue_read grant narrowed to one store record", () => {
    const read = syntheticRead(holderAllow(), {
      file: ISSUE_READ_HOLDER,
      content: syntheticPermissionsDocument([
        { action: "issue_read", resource: "knowledge/issues/issue-77.md", effect: "allow" },
      ]),
    });
    expect(holderFindings(read)).toEqual([
      `${ISSUE_READ_HOLDER}: 0 allows, expected 1`,
      `${ISSUE_READ_HOLDER}: issue_read blocked`,
    ]);
  });
});

describe("agents delegation dispatch docs", () => {
  const files = agentFiles();

  it("teaches no top-level task() args with placeholder prompt or description", () => {
    const offenders = [];
    for (const f of files) {
      const content = readAgent(f);
      if (/prompt:\s*"placeholder"/i.test(content)) {
        offenders.push(`${f}: prompt: "placeholder"`);
      }
      if (/description:\s*"placeholder"/i.test(content)) {
        offenders.push(`${f}: description: "placeholder"`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("embeds no literal brace placeholders in dispatch examples", () => {
    const offenders = [];
    for (const f of files) {
      const content = readAgent(f);
      const fence = /```([\s\S]*?)```/g;
      let m;
      while ((m = fence.exec(content)) !== null) {
        const block = m[1];
        if (!block.includes("task(") && !block.includes("subagent(")) continue;
        const brace = block.match(/\{[a-zA-Z_][a-zA-Z0-9_]*\}/);
        if (brace) offenders.push(`${f}: ${brace[0]} inside a dispatch example`);
      }
    }
    expect(offenders).toEqual([]);
  });

  describe("delegation-gate integration", () => {
    let hooks;
    let logDir;
    let priorLogDir;
    let priorDebug;

    beforeAll(async () => {
      // Log isolation: bind the module-level log cache to a temp dir before
      // the first server() call so this file never writes the real log.
      priorLogDir = process.env.DELEGATION_GATE_LOG_DIR;
      priorDebug = process.env.DELEGATION_GATE_DEBUG;
      logDir = mkdtempSync(join(tmpdir(), "config-guard-test-"));
      process.env.DELEGATION_GATE_LOG_DIR = logDir;
      hooks = await pluginModule.server({}, {});
    });

    afterAll(() => {
      if (priorLogDir === undefined) delete process.env.DELEGATION_GATE_LOG_DIR;
      else process.env.DELEGATION_GATE_LOG_DIR = priorLogDir;
      if (priorDebug === undefined) delete process.env.DELEGATION_GATE_DEBUG;
      else process.env.DELEGATION_GATE_DEBUG = priorDebug;
      rmSync(logDir, { recursive: true, force: true });
    });

    it("annotates the task tool definition with a single format hint", async () => {
      const output = { description: "Delegate work to another agent." };
      await hooks["tool.definition"]({ toolID: "task" }, output);
      expect(output.description).toContain("Delegation Prompt Format:");
      expect(output.description).toContain("KEY: value lines");
      expect(output.description).toContain("prompt parameter");
      expect(output.description.match(/Delegation Prompt Format:/g)).toHaveLength(1);

      // A description that already carries the hint is left alone: the hint
      // still appears exactly once and the original text survives. Matched
      // by containment rather than exact equality so a legitimate reformat
      // of the hint template cannot break the dedupe contract this guards.
      const dupe = { description: "Delegate work. Delegation Prompt Format:\nDISPATCH TO: <agent>" };
      await hooks["tool.definition"]({ toolID: "task" }, dupe);
      expect(dupe.description).toContain("Delegate work.");
      expect(dupe.description).toContain("DISPATCH TO: <agent>");
      expect(dupe.description.match(/Delegation Prompt Format:/g)).toHaveLength(1);

      const other = { description: "Read a file." };
      await hooks["tool.definition"]({ toolID: "read" }, other);
      expect(other.description).toContain("Read a file.");
      expect(other.description).not.toContain("Delegation Prompt Format:");
    });

    // BRANCH format hint test removed — BRANCH parameter eliminated from delegation system

    it("validates the artisan.md checkpoint dispatch example", async () => {
      const artisan = readAgent("artisan.md");
      const m = artisan.match(/prompt:\s*`([\s\S]*?)`/);
      expect(m, "artisan.md must contain a task() example with a template-literal prompt").toBeTruthy();
      const prompt = m[1];
      expect(prompt).toContain("DISPATCH TO: committer");
      expect(prompt).toContain("MODE: checkpoint");
      expect(prompt).not.toContain("{");

      const output = { args: { prompt, subagent_type: "committer" } };
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_abc123", callID: "c1" }, output);
      expect(output.args.prompt).toContain("MODE: checkpoint");
      expect(output.args.prompt).toContain("RESULT KD: knowledge/checkpoint-");
      expect(output.args.prompt).not.toContain("INTENT KD:");
    });

    it("dispatches the checkpoint after every plan step, unconditionally", async () => {
      // The cadence rule, the unconditional framing, and the red-gate
      // handling live in one protocol block: cadence never splits from the
      // dispatch guarantee, and a red run delays rather than cancels it.
      const artisan = readAgent("artisan.md");
      const stepBlock = artisan.slice(
        artisan.indexOf("7. Implement incrementally"),
        artisan.indexOf("### Dispatching Committer")
      );
      expect(stepBlock, "incremental-dispatch protocol block must exist").not.toBe("");
      expect(stepBlock).toContain("unconditional");
      expect(stepBlock).toMatch(/each plan step/);
      expect(stepBlock).toMatch(/red gate/);

      // Live proof: the documented example validates end to end as a
      // checkpoint dispatch — mode and result path survive the gate, and no
      // intent reference leaks into a committer-owned mode.
      const m = artisan.match(/prompt:\s*`([\s\S]*?)`/);
      expect(m, "artisan.md must contain a task() example with a template-literal prompt").toBeTruthy();
      const output = { args: { prompt: m[1], subagent_type: "committer" } };
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_abc123", callID: "c1" }, output);
      expect(output.args.prompt).toContain("MODE: checkpoint");
      expect(output.args.prompt).toContain("RESULT KD: knowledge/checkpoint-");
      expect(output.args.prompt).not.toContain("INTENT KD:");
    });
  });
});

// The overseer's field example is the grammar the dispatcher copies, and the
// delegation-gate extractor is what reads that copy at dispatch time. A KEY
// line the extractor does not recognize is dropped from the rendered dispatch
// without an error, so the example's anchoring and its key set are one contract
// with the shipped alternation. Both sides are read from disk and compared.
//
// The block's column zero sits at the fence's own indentation: Markdown strips
// the fence prefix from the content, so the guard measures indentation relative
// to it rather than to the raw line start.
function fieldExampleLines(markdown) {
  for (const m of markdown.matchAll(/^([ \t]*)```[^\n]*\n([\s\S]*?)^\1```/gm)) {
    const indent = m[1];
    const lines = m[2]
      .split("\n")
      .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line));
    if (lines.some((line) => /^MODE:\s/.test(line))) return lines;
  }
  return null;
}

// Keys as the example spells them: an uppercase KEY followed by `: `.
function fieldExampleKeys(lines) {
  return lines
    .map((line) => line.match(/^([A-Z][A-Z ]*?):\s/))
    .filter(Boolean)
    .map((m) => m[1]);
}

// The extractor's recognized key alternation, read out of the plugin source so
// the guard follows the shipped grammar instead of a second hand-kept list.
function extractorFieldKeys() {
  const source = readRoot(join("plugins", "delegation-gate", "index.js"));
  const match = source.match(/\((MODE\|MILESTONE\[\. _\]ID\|[^)]*)\)/);
  if (!match) return [];
  return match[1]
    .split("|")
    .map((key) => key.replace(/\[\. _\]/g, " ").trim())
    .filter(Boolean);
}

// Swarm-only recognized field: the dispatcher hint marks it "swarm mode only"
// and the extractor's shared block is mode-agnostic, so its documentation lives
// with the swarm dispatch path rather than in the shared example.
const SWARM_ONLY_FIELDS = ["MILESTONE ID"];

describe("delegation provenance field example", () => {
  const overseer = readAgent("overseer.md");

  it("anchors every KEY line of the field example at column zero", () => {
    const lines = fieldExampleLines(overseer);
    expect(lines, "overseer.md must carry the field example fenced block").toBeTruthy();
    const indented = lines.filter((line) => /^[ \t]+[A-Z][A-Z ]*?:\s/.test(line));
    expect(indented).toEqual([]);
  });

  it("keeps the example key set aligned with the extractor alternation", () => {
    const lines = fieldExampleLines(overseer);
    const exampleKeys = new Set(fieldExampleKeys(lines));
    const extractorKeys = new Set(extractorFieldKeys());
    expect(extractorKeys.size).toBeGreaterThan(0);

    // A copied example line the extractor cannot match renders empty.
    const unrecognized = [...exampleKeys].filter((key) => !extractorKeys.has(key));
    expect(unrecognized).toEqual([]);

    // A recognized shared field the example omits silently drops on copy.
    const undocumented = [...extractorKeys].filter(
      (key) => !exampleKeys.has(key) && !SWARM_ONLY_FIELDS.includes(key)
    );
    expect(undocumented).toEqual([]);
  });

  describe("leading-space field carry", () => {
    let hooks;
    let logDir;
    let priorLogDir;

    beforeAll(async () => {
      priorLogDir = process.env.DELEGATION_GATE_LOG_DIR;
      logDir = mkdtempSync(join(tmpdir(), "header-guard-"));
      process.env.DELEGATION_GATE_LOG_DIR = logDir;
      hooks = await pluginModule.server({}, {});
    });

    afterAll(() => {
      if (priorLogDir === undefined) delete process.env.DELEGATION_GATE_LOG_DIR;
      else process.env.DELEGATION_GATE_LOG_DIR = priorLogDir;
      rmSync(logDir, { recursive: true, force: true });
    });

    it("carries a required field's value into the rendered dispatch when the line is indented", async () => {
      // Leading indentation must not cost the field: the extractor tolerates
      // it, so an indented required line still counts toward the required
      // check and its value survives into the rendered header.
      const prompt = `DISPATCH TO: committer
MODE: checkpoint
SESSION ID: ses_abc123
GENERATION: 0
 SESSION DATE: 2026-10-19
SCOPE: Checkpoint commit for the header guard
RESULT KD: knowledge/checkpoint-header-ses_abc123-gen0.md`;

      const output = { args: { prompt, subagent_type: "committer" } };
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_abc123", callID: "c1" }, output);
      expect(output.args.prompt).toContain("SESSION DATE: 2026-10-19");
    });

    it("states the swarm-only scope of the exempt field in the dispatcher hint", async () => {
      // The guard exempts MILESTONE ID from the shared mode-agnostic example on
      // the ground that the dispatcher hint marks it swarm-only, so the hint is
      // where that exemption is anchored.
      const output = { description: "Delegate work to another agent." };
      await hooks["tool.definition"]({ toolID: "task" }, output);
      expect(output.description).toMatch(/MILESTONE ID:[^\n]*swarm mode only/);
    });

    it("keeps the swarm dispatch contract intact for an indented milestone field", async () => {
      const prompt = `DISPATCH TO: artisan
MODE: swarm
 MILESTONE ID: M3
INTENT KD: knowledge/intent-example-ses_abc123-gen0.md
SESSION DATE: 2026-10-19
SESSION ID: ses_abc123
GENERATION: 0
SCOPE: Execute milestone M3
RESULT KD: knowledge/impl-M3-example-ses_abc123-gen0.md`;

      const output = { args: { prompt, subagent_type: "artisan" } };
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_abc123", callID: "c2" }, output);
      expect(output.args.prompt).toContain("MILESTONE ID: M3");
      expect(output.args.prompt).toContain("RESULT KD: knowledge/impl-M3-example-ses_abc123-gen0.md");
    });
  });
});

describe("planning shape and scribe composition discipline", () => {
  const scribe = readAgent("scribe.md");

  it("routes permanent suite changes to the body and ephemeral scratch to Excluded with disposition", () => {
    const rule = scribe.split("\n").find((l) => l.includes("Excluded"));
    expect(rule, "scribe must carry one composed-routing rule naming Excluded").toBeTruthy();
    for (const token of ["permanent", "ephemeral", "disposition"]) {
      expect(rule).toContain(token);
    }
  });
});

// The PLAN shape carries the slot the self-consistency pass is written into.
// Two prompts name what the pass checks and the section points at the table
// that overrides the SPEC where a user decision exists. The slot is read as a
// section, so an obligation stated elsewhere in the file leaves the slot empty
// while the file still reads as though it carries the pass.
const PLAN_TEMPLATE_SELF_CONSISTENCY_TOKENS = [
  { token: "mutually unsatisfiable", pattern: /mutually unsatisfiable/i },
  { token: "read from the tree", pattern: /read from the tree/i },
  { token: "re-established by the check it rests on", pattern: /re-established by the check it rests on/i },
  { token: "## Binding Resolutions", pattern: /## Binding Resolutions/ },
];

function planTemplate(content = readRoot(join("skills", "template-plan", "SKILL.md"))) {
  return headingSection(content, "## Self-Consistency");
}

function planTemplateObligations(section) {
  return PLAN_TEMPLATE_SELF_CONSISTENCY_TOKENS.filter((entry) => entry.pattern.test(section)).map(
    (entry) => entry.token
  );
}

describe("PLAN template self-consistency slot", () => {
  const template = readRoot(join("skills", "template-plan", "SKILL.md"));

  it("places the slot between the steps and the binding resolutions", () => {
    const positions = ["## Steps", "## Self-Consistency", "## Binding Resolutions"].map((heading) =>
      template.indexOf(heading)
    );
    expect(positions.every((position) => position >= 0), "all three headings exist").toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it("carries both prompts and the binding-resolutions reference", () => {
    expect(planTemplateObligations(planTemplate(template))).toEqual(
      PLAN_TEMPLATE_SELF_CONSISTENCY_TOKENS.map((entry) => entry.token)
    );
  });

  it("reds the slot when an obligation leaves it", () => {
    // Each obligation is stripped on its own, so a report names the half the
    // slot lost rather than the whole section.
    for (const entry of PLAN_TEMPLATE_SELF_CONSISTENCY_TOKENS) {
      const live = planTemplate(template);
      const stripped = live.replace(entry.pattern, "");
      expect(stripped, `${entry.token} is present to strip`).not.toBe(live);
      expect(planTemplateObligations(stripped)).not.toContain(entry.token);
    }
  });

  it("reads the obligations from the slot alone", () => {
    // A token surviving elsewhere in the file leaves the slot empty while the
    // file reads as though it carries the pass, so the empty region is the
    // finding.
    const withoutSlot = template.replace(planTemplate(template), "");
    expect(withoutSlot, "the slot is present to remove").not.toBe(template);
    expect(planTemplate(withoutSlot)).toBe("");
    expect(planTemplateObligations(planTemplate(withoutSlot))).toEqual([]);
  });
});

// The retired prose-citation rule. A FAIL used to be said to reopen the rows its
// findings cite, and a FAIL citing none was called MALFORMED; protocol-gate reads
// the frontmatter `reopen_target` field and derives no target from prose. A site
// that still demands citations tells an Inspector to satisfy a rule the gate
// never reads, so the verdict is refused instead of regressing the milestone.
const RETIRED_CITATION_TOKENS = [
  "CITATION MANDATE",
  "MALFORMED",
  "zero milestone citations",
  "reopens exactly the milestone row(s)",
  "Milestone citation",
];

// The retired tokens present in a text, so one predicate drives both the sweep
// and its injection proof. MALFORMED matches as a word: the log record name
// MALFORMED_FAIL is a different string and is not this rule.
function citationOffenders(text) {
  return RETIRED_CITATION_TOKENS.filter((token) =>
    token === "MALFORMED" ? /\bMALFORMED\b/.test(text) : text.includes(token)
  );
}

// The five sites that carried the rule: the three prose layers an agent reads,
// the template the gate renders into every REVIEW dispatch, and the in-code
// fallback the gate renders when the template file is unreadable. The guard
// names exactly these — a sweep of the prose layers alone let the rendered
// mandate survive a template rewrite.
function citationSites() {
  return [
    ["agents/inspector.md", readAgent("inspector.md")],
    ["skills/verification-gates/SKILL.md", readRoot(join("skills", "verification-gates", "SKILL.md"))],
    ["skills/template-review/SKILL.md", readRoot(join("skills", "template-review", "SKILL.md"))],
    ["plugins/delegation-gate/templates/review.json (parsed template)", renderedTemplate("review")],
    ["plugins/delegation-gate/index.js (defaultTemplates.review)", defaultTemplateBody("review")],
  ];
}

// The evidence rule is stated where the matrix is defined and where the gate
// renders it into a dispatch: the gate protocol that owns the traceability
// matrix, and the review template a reviewer fills in. A row is evidence only
// when it carries captured output, so a paraphrase of a result nobody captured
// — and a row leaning on another row's capture — is the drift this catches.
const EVIDENCE_SHAPE_ID = "evidence shape";

const EVIDENCE_SHAPE_FACTS = [
  { token: "the declared command's literal output", pattern: /the declared command's literal output/i },
  { token: "a durable path to the captured artifact", pattern: /a durable path to the captured artifact/i },
  { token: "each row stands alone", pattern: /each row stands alone/i },
];

// The tokens one site carries, matched by the fact's own pattern rather than
// read off the table, so a site that loses a clause reports the clause it lost.
function evidenceShapeTokens(text) {
  return EVIDENCE_SHAPE_FACTS.filter((fact) => fact.pattern.test(text)).map((fact) => fact.token);
}

// The clause sits under the traceability matrix at both sites, so the region
// runs from the matrix heading to the next section: a clause left elsewhere in
// the file cannot keep the site green after its matrix lost it.
function gatesEvidenceClause(content = readRoot(join("skills", "verification-gates", "SKILL.md"))) {
  return sectionBetween(content, "### Traceability Matrix", "### Enforcement Rules");
}

function reviewEvidenceClause(content = readRoot(join("skills", "template-review", "SKILL.md"))) {
  return sectionBetween(content, "### Traceability Matrix", "## Audit");
}

// A matrix row read cell by cell: the Evidence column is what makes a row's own
// capture readable, so the header is compared as a column order rather than as a
// substring that a later column could satisfy.
function matrixHeaderCells(clause) {
  const header = clause.split("\n").find((line) => line.trimStart().startsWith("| Req ID |"));
  return header
    ? header
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim())
    : [];
}

function matrixBodyRows(clause) {
  return clause
    .split("\n")
    .filter((line) => /^\s*\|/.test(line))
    .map((line) =>
      line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim())
    )
    .filter((cells) => cells[0] !== "Req ID" && !/^:?-+:?$/.test(cells[0]));
}

const MATRIX_COLUMNS = [
  "Req ID",
  "Plan Step",
  "Artifact",
  "Declared Gate",
  "Actually-Run Gate",
  "Test/Check",
  "Evidence",
  "Status",
];

describe("VERIFY evidence shape", () => {
  const inspector = readAgent("inspector.md");
  const gates = readRoot(join("skills", "verification-gates", "SKILL.md"));
  const reviewTemplate = readRoot(join("skills", "template-review", "SKILL.md"));
  const milestonesTemplate = readRoot(join("skills", "template-milestones", "SKILL.md"));

  // The verdict contract a rendered REVIEW dispatch must carry: the field that
  // selects the reopened rows, the refusal it produces, and the recency rule.
  const RENDERED_CONTRACT_TOKENS = ["reopen_target", "REOPEN_TARGET_INVALID", "no-reopen-target", "stale PASS"];

  it("frames VERIFY around REVIEW KD evidence with a single verdict field", () => {
    for (const content of [inspector, gates, reviewTemplate]) {
      expect(content).toContain("traceability matrix");
      expect(content).toContain("full suite");
    }
    expect(reviewTemplate).toContain("verdict: {{PASS | FAIL}}");
    for (const content of [inspector, gates]) {
      expect(content).toContain("single machine source");
    }
  });

  it("carries declared-gate and actually-run-gate columns in the VERIFY traceability matrices", () => {
    for (const content of [gates, reviewTemplate]) {
      expect(content).toContain("Declared Gate");
      expect(content).toContain("Actually-Run Gate");
    }
  });

  // The run and the capture of the run are separate facts: a row that names the
  // command but not the output leaves the reader re-running it, and a row that
  // leans on a sibling row's capture states no fact of its own. The Evidence
  // column gives each row one cell to hold its own capture.
  it("gives every traceability row an Evidence column of its own", () => {
    for (const [site, clause] of [
      ["gate protocol matrix", gatesEvidenceClause()],
      ["review template matrix", reviewEvidenceClause()],
    ]) {
      expect(matrixHeaderCells(clause), `${site} must state the Evidence column in place`).toEqual(MATRIX_COLUMNS);
      const rows = matrixBodyRows(clause);
      expect(rows.length, `${site} must carry example rows`).toBeGreaterThan(1);
      for (const cells of rows) {
        expect(cells.length, `${site} row "${cells[0]}" must fill every column`).toBe(MATRIX_COLUMNS.length);
        expect(cells[6], `${site} row "${cells[0]}" must carry its own evidence`).not.toBe("");
      }
    }
  });

  // The handoff block is where the Artisan produces the capture the matrix
  // judges, so the executed output sits beside the gate line in both blocks.
  it("records the executed output beside the gate in both impl handoff blocks", () => {
    const template = readRoot(join("skills", "template-impl", "SKILL.md"));
    expect(template.match(/actually-run gate:/g) || [], "the handoff blocks the output line joins").toHaveLength(2);
    expect(template.match(/actually-run output:/g) || [], "each handoff block carries the executed output").toHaveLength(2);
    expect(template).toContain("literal output or durable capture path");
  });

  // The reviewer is the agent that inherits a row from a handoff block, so the
  // refusal lives in the review protocol: a paraphrase of an output nobody
  // captured and a row carried by a sibling row that did run are both refused.
  it("refuses a PASS over paraphrased or sibling-carried evidence", () => {
    const protocol = sectionBetween(readAgent("inspector.md"), "\n## Protocol", "\n### Standard Protocol");
    expect(protocol, "the review protocol must state the closeout").not.toBe("");
    expect(protocol).toMatch(/paraphrase/i);
    expect(protocol).toMatch(/sibling row/i);
    expect(protocol).toMatch(/names the affected rows/i);
  });

  // A row's evidence is the run itself: the command's literal output, or a
  // durable path to the capture, and never a summary of a run the row does not
  // hold. Each row stands alone so one unrun command cannot be carried by a
  // sibling row that did run.
  it("makes every traceability row evidence of its own declared command", () => {
    const expected = EVIDENCE_SHAPE_FACTS.map((fact) => fact.token);
    for (const [site, clause] of [
      ["gate protocol matrix", gatesEvidenceClause()],
      ["review template matrix", reviewEvidenceClause()],
    ]) {
      expect(clause, `${site} must carry the traceability matrix`).toContain("| Req ID |");
      expect(evidenceShapeTokens(clause), `${site} must state the whole evidence rule`).toEqual(expected);
    }
  });

  it("reds a matrix whose evidence clause is paraphrased away", () => {
    // The strip is asserted to have landed, so a reworded clause reds on the
    // next line instead of turning this into a no-op.
    const gateClause = gatesEvidenceClause();
    const gateStripped = gateClause.replace(/each row stands alone/i, "each row expounds on the run");
    expect(gateStripped, "the gate matrix must carry the standalone clause to strip").not.toBe(gateClause);
    expect(evidenceShapeTokens(gateStripped)).not.toEqual(EVIDENCE_SHAPE_FACTS.map((fact) => fact.token));

    const reviewClause = reviewEvidenceClause();
    const reviewStripped = reviewClause.replace(
      /the declared command's literal output/i,
      "a summary of the declared command"
    );
    expect(reviewStripped, "the review matrix must carry the literal-output clause to strip").not.toBe(reviewClause);
    expect(evidenceShapeTokens(reviewStripped)).not.toEqual(EVIDENCE_SHAPE_FACTS.map((fact) => fact.token));
  });

  it("refuses a FAIL with an unusable reopen target under the stale-PASS recency rule", () => {
    // The two skill layers carry the whole verdict contract. The inspector body
    // states the same contract in role terms and names no gate code, so the
    // contract's code names are read where the gate's own language belongs.
    for (const content of [gates, reviewTemplate]) {
      expect(content).toContain("REOPEN_TARGET_INVALID");
      expect(content).toMatch(/no-reopen-target/);
      expect(content).toContain("stale PASS");
    }
  });

  it("retires the citation mandate from all five sites that carried it", () => {
    for (const [site, text] of citationSites()) {
      expect(text, `${site} must be readable — an empty read makes the sweep vacuous`).not.toBe("");
      expect(citationOffenders(text), `${site} still carries the retired citation rule`).toEqual([]);
    }
  });

  it("states the reopen_target contract in the template it renders", () => {
    const rendered = renderedTemplate("review");
    for (const token of RENDERED_CONTRACT_TOKENS) {
      expect(rendered, `rendered review template must state: ${token}`).toContain(token);
    }
    // The positive check is not vacuous: the same check rejects a body with the
    // field removed, which is the state the template was in before the repair.
    const withoutField = rendered.replace(/reopen_target/g, "the findings");
    expect(RENDERED_CONTRACT_TOKENS.filter((token) => !withoutField.includes(token))).not.toEqual([]);
  });

  it("fails when any one of the five sites carries a retired token", () => {
    // Each retired token is injected into each site one at a time: a fixture
    // that only reddens one site would leave the other four unguarded.
    for (const [site, text] of citationSites()) {
      for (const token of RETIRED_CITATION_TOKENS) {
        expect(citationOffenders(`${text}\n${token}`), `${site} must redden on an injected ${token}`).not.toEqual([]);
      }
    }
  });

  it("gates SWARM-to-VERIFY on registry-plus-disk evidence, fail-closed", () => {
    expect(milestonesTemplate).toContain("checkAllMilestonesCheckedOff");
    expect(milestonesTemplate).toContain("on disk");
    expect(milestonesTemplate).toContain("fails closed");
    const gateSource = readFileSync(join(ROOT, "plugins", "protocol-gate", "index.js"), "utf8");
    expect(gateSource).toContain("function checkAllMilestonesCheckedOff");
  });
});

// A finding that names the artifact and the defect but not the phase that owns
// the repair leaves VERIFY with no owner to dispatch to: the regression route
// reopens SWARM rows, so an upstream defect reads as a SWARM defect and the
// phase that has to fix it never sees the finding. Every finding shape names its
// owning phase and the act that consumed the artifact, the vocabulary it offers
// is the lifecycle's own phases upstream of VERIFY, and the verdict rules name
// the backward route that reaches each of them.
describe("review findings name their owning phase", () => {
  const reviewTemplate = readRoot(join("skills", "template-review", "SKILL.md"));
  const lifecycle = JSON.parse(readRoot(join("plugins", "protocol-gate", "lifecycle.json")));

  // INTENT is the requester's own artifact, so the upstream set starts there;
  // VERIFY is the reviewing phase, so it never owns the repair of a finding its
  // own review raised.
  const UPSTREAM_PHASES = lifecycle.phases.slice(0, lifecycle.phases.indexOf("VERIFY"));

  const OWNER_FIELDS = ["Owning Phase", "Consuming Act"];
  const ROUTE_FACTS = ["Owning Phase", "Consuming Act", "dispatched backward", "INTENT"];

  const FINDING_SHAPES = [
    ["review finding", sectionBetween(reviewTemplate, "### F001:", "### F002:")],
    ["audit finding", sectionBetween(reviewTemplate, "### A001:", "### A002:")],
  ];

  function fieldLine(shape, field) {
    return shape.split("\n").find((line) => line.includes(`**${field}**`)) || "";
  }

  // The phases a shape offers, read from its `Owning Phase` placeholder.
  function owningPhases(shape) {
    const placeholder = fieldLine(shape, "Owning Phase").match(/\{\{([^}]*)\}\}/);
    if (!placeholder) return [];
    return placeholder[1]
      .split("/")
      .map((phase) => phase.trim())
      .filter(Boolean);
  }

  // A field whose placeholder is missing or empty states a label and no value,
  // which reads as filled-in while carrying nothing the owner can act on.
  function unfilledFields(shape) {
    return OWNER_FIELDS.filter((field) => {
      const placeholder = fieldLine(shape, field).match(/\{\{([^}]*)\}\}/);
      return !placeholder || placeholder[1].trim() === "";
    });
  }

  function missingRouteFacts(text) {
    return ROUTE_FACTS.filter((fact) => !text.includes(fact));
  }

  const inspectorVerdicts = sectionBetween(readAgent("inspector.md"), "## Verdict Rules", "\n## ");
  const shapedVerdicts = sectionBetween(reviewTemplate, "## Verdict", "\n## Verdict Rules");

  it("gives every finding shape an owning phase and a consuming act", () => {
    for (const [site, shape] of FINDING_SHAPES) {
      expect(shape, `${site} shape must be readable`).not.toBe("");
      expect(unfilledFields(shape), `${site} must fill both owner fields`).toEqual([]);
      expect(shape, `${site} must keep the milestone line as provenance`).toMatch(/provenance/);
    }
  });

  it("draws the owning-phase vocabulary from the phases upstream of the review", () => {
    expect(UPSTREAM_PHASES, "the lifecycle must declare the phases upstream of VERIFY").toContain("SWARM");
    for (const [site, shape] of FINDING_SHAPES) {
      expect(owningPhases(shape), `${site} must offer exactly the phases upstream of VERIFY`).toEqual(
        UPSTREAM_PHASES
      );
    }
    // The vocabulary is the lifecycle's phase list, not free text: a shape that
    // offers a phase the lifecycle does not have reds above, and the review
    // cannot own the repair of a finding it raised itself.
    expect(owningPhases(FINDING_SHAPES[0][1])).not.toContain("VERIFY");
  });

  it("declares a backward route to every owning phase that can carry one", () => {
    const reachable = lifecycle.backwardTransitions.VERIFY || [];
    expect(reachable, "a defect in a SPEC artifact must be routable to the phase that owns it").toContain(
      "ALIGN"
    );
    // Every phase a finding may name is reachable except INTENT, which is the
    // requester's artifact: the verdict rules name that case as the one that
    // escalates instead of routing.
    expect(UPSTREAM_PHASES.filter((phase) => phase !== "INTENT" && !reachable.includes(phase))).toEqual([]);
    expect(reachable).not.toContain("INTENT");
  });

  it("states the route in the verdict rules and in the shape its author fills", () => {
    for (const [site, text] of [
      ["inspector verdict rules", inspectorVerdicts],
      ["review template verdict section", shapedVerdicts],
    ]) {
      expect(text, `${site} must be readable — an empty read makes the sweep vacuous`).not.toBe("");
      expect(missingRouteFacts(text), `${site} must name the route and its one exception`).toEqual([]);
    }
  });

  it("reds the route one fact at a time at both sites", () => {
    for (const [site, text] of [
      ["inspector verdict rules", inspectorVerdicts],
      ["review template verdict section", shapedVerdicts],
    ]) {
      for (const fact of ROUTE_FACTS) {
        const stripped = text.split(fact).join("the route");
        expect(stripped, `${site} must carry ${fact} to strip`).not.toBe(text);
        expect(missingRouteFacts(stripped), `${site} must red without ${fact}`).not.toEqual([]);
      }
    }
  });
});

// The rules layer reaches its audience by injection — an agent definition to
// that agent alone, a skill at the moment an agent loads it, AGENTS.md to every
// agent. The reader does not open a sibling file at runtime, so a layer that
// points at another layer strands the rule its reader never loads. Each layer
// states its rule whole; this group fails on a pointer to another file or a
// truncated statement.
describe("rule layers state their rules self-containedly", () => {
  // A pointer to a sibling rules-layer file, a section anchor into another
  // document, or a "see <file>" clause. A hit means the layer defers its rule
  // to a file its reader does not load.
  const CROSS_FILE_REFERENCE =
    /agents\/[a-z-]+\.md|skills\/[a-z-]+\/SKILL\.md|§|see\s+`?(?:agents|skills)\//i;

  function headingRegion(content, startHeading, endHeading) {
    const start = content.indexOf(startHeading);
    if (start === -1) return "";
    const end = content.indexOf(endHeading, start + startHeading.length);
    return content.slice(start, end === -1 ? undefined : end);
  }

  function missingFacts(content, facts) {
    return facts.filter((fact) => !content.includes(fact));
  }

  // The Artisan applies the redispatch choice to its own Committer dispatches,
  // so its section carries the reuse-versus-fresh choice itself; the Overseer's
  // section states the same choice for its own dispatches. The handle travels
  // as the subagent call's `sessionID` argument, and the continuity record
  // names the decision rather than the handle value.
  const REDISPATCH_FACTS = [
    "`sessionID`",
    "Reuse the same instance",
    "Start a fresh instance",
    "returned an empty result",
    "exhausted its token budget",
  ];

  // The verdict semantics each loading agent needs: the erroneous-verdict
  // posture, the refused-target malform, and the stale-PASS recency rule.
  const VERDICT_FACTS = ["reopen_target", "REOPEN_TARGET_INVALID", "stale PASS"];

  // The failure classes a resume can produce, and the recovery each one calls
  // for. A dispatch failure used to be taught as one class — a dead handle — so
  // a correct handle that failed on agent resolution or a quota gate read as
  // lost context. Every layer that teaches recovery states all three branches
  // itself: the dispatcher acts at the moment its dispatch fails, with no
  // sibling file in hand.
  const RESUME_CLASS_FACTS = ["session-not-found", "agent-resolution", "quota-denied"];

  function resumeFallbackSites() {
    return [
      ["artisan redispatch", artisanRedispatch],
      ["overseer redispatch", overseerRedispatch],
      ["swarm template (parsed template)", renderedTemplate("swarm")],
    ];
  }

  function missingResumeClasses(text) {
    return RESUME_CLASS_FACTS.filter((failureClass) => !text.includes(failureClass));
  }

  const artisanRedispatch = headingRegion(
    readAgent("artisan.md"),
    "### Same-Instance Redispatch",
    "\n### "
  );
  const overseerRedispatch = headingRegion(
    readAgent("overseer.md"),
    "### Redispatch Preference Rules",
    "\n### "
  );
  const gatesVerdicts = headingRegion(
    readRoot(join("skills", "verification-gates", "SKILL.md")),
    "### VERIFY Acceptance Proof",
    "\n## Feedback Loop"
  );
  const reviewVerdicts = headingRegion(
    readRoot(join("skills", "template-review", "SKILL.md")),
    "## Verdict",
    "\n## Review Findings"
  );

  it("states the redispatch choice on the live channel in the Artisan layer", () => {
    expect(artisanRedispatch, "artisan.md must carry the Same-Instance Redispatch section").not.toBe("");
    expect(missingFacts(artisanRedispatch, REDISPATCH_FACTS)).toEqual([]);
  });

  it("keeps the retired resume field out of both dispatcher layers", () => {
    expect(overseerRedispatch, "overseer.md must carry the Redispatch Preference Rules section").not.toBe("");
    for (const [layer, text] of [
      ["artisan", artisanRedispatch],
      ["overseer", overseerRedispatch],
    ]) {
      expect(text, `${layer} redispatch section present`).not.toBe("");
      expect(RETIRED_RESUME_FIELD.test(text), `${layer} section names the retired resume field`).toBe(false);
    }
  });

  it("states the verdict semantics in each layer that carries them", () => {
    expect(missingFacts(gatesVerdicts, VERDICT_FACTS)).toEqual([]);
    expect(missingFacts(reviewVerdicts, VERDICT_FACTS)).toEqual([]);
  });

  it("names all three resume failure classes at every fallback site", () => {
    for (const [site, text] of resumeFallbackSites()) {
      expect(text, `${site} must be readable — an empty read makes the sweep vacuous`).not.toBe("");
      expect(missingResumeClasses(text), `${site} must name every resume failure class`).toEqual([]);
      for (const failureClass of RESUME_CLASS_FACTS) {
        expect(text, `${site} must record the decision as fresh: ${failureClass}`).toContain(`fresh: ${failureClass}`);
      }
      expect(text, `${site} must keep the handle value out of the record`).toContain("handle value");
    }
  });

  it("fails when one fallback site drops one resume failure class", () => {
    // Each class is removed from each site one at a time: a fixture that only
    // reddens one site would leave the other two teaching the retired
    // single-class fallback, which is how the drift started.
    for (const [site, text] of resumeFallbackSites()) {
      for (const failureClass of RESUME_CLASS_FACTS) {
        const stripped = text.split(failureClass).join("the failure");
        expect(missingResumeClasses(stripped), `${site} must redden without ${failureClass}`).not.toEqual([]);
      }
    }
  });

  // The closed continuity vocabulary. `same` reuses an instance, `fresh:
  // new-task` covers a first dispatch or a genuinely new task, `fresh:
  // unclassified` covers a failure whose text names no class a dispatcher can act
  // on, and one value per classed failure a re-dispatch recovers from. A set that
  // closes before every case has a member leaves the instruction that mandates
  // the record unfollowable, so a site teaching a set missing a member is what
  // this pins.
  const CONTINUITY_VALUES = [
    "same",
    "fresh: new-task",
    "fresh: session-not-found",
    "fresh: agent-resolution",
    "fresh: quota-denied",
    "fresh: unclassified",
  ];

  // The shape a dispatcher section uses to name the failure-keyed branch. It is
  // a placeholder rather than a value a record carries, so the invented-value
  // check admits it while still rejecting every other `fresh:` spelling.
  const CONTINUITY_SHAPE = "fresh: <class>";

  function continuitySites() {
    return [
      ...resumeFallbackSites(),
      [
        "impl template (Continuity section)",
        headingRegion(readRoot(join("skills", "template-impl", "SKILL.md")), "## Continuity", "\n## "),
      ],
    ];
  }

  // Presence is checked on the backticked spelling: bare "same" is ordinary
  // English and would pass in any paragraph.
  function missingContinuityValues(text) {
    return CONTINUITY_VALUES.filter((value) => !text.includes(`\`${value}\``));
  }

  // Every backticked `fresh:` spelling that is neither a legal value nor the
  // shape placeholder. A record that invents a value cannot be told apart from
  // a legal one, which is what the closed set exists to prevent.
  function inventedFreshValues(text) {
    const legal = new Set([...CONTINUITY_VALUES, CONTINUITY_SHAPE]);
    const spellings = [...text.matchAll(/`fresh: [^`]+`/g)].map((match) => match[0].slice(1, -1));
    return [...new Set(spellings)].filter((spelling) => !legal.has(spelling));
  }

  it("states the closed continuity vocabulary at every site that teaches it", () => {
    const offenders = continuitySites().flatMap(([site, text]) =>
      missingContinuityValues(text).map((value) => `${site} omits ${value}`)
    );
    expect(offenders).toEqual([]);
  });

  it("admits no continuity value outside the closed set", () => {
    for (const [site, text] of continuitySites()) {
      expect(text, `${site} must be readable — an empty read makes the check vacuous`).not.toBe("");
      expect(inventedFreshValues(text), `${site} carries a value outside the closed set`).toEqual([]);
    }
  });

  it("fails when a site keeps the retired continuity vocabulary or invents a value", () => {
    // Both directions per site: dropping the first-dispatch value is the retired
    // set, and an invented class-shaped value is what two records wrote when no
    // legal value existed.
    for (const [site, text] of continuitySites()) {
      const retired = text.split("fresh: new-task").join("");
      expect(missingContinuityValues(retired), `${site} must redden without fresh: new-task`).not.toEqual([]);
      expect(
        inventedFreshValues(`${text}\n\`fresh: new-milestone\``),
        `${site} must redden on an invented continuity value`
      ).not.toEqual([]);
    }
  });

  it("keeps each of the three layers free of cross-file references", () => {
    for (const [layer, text] of [
      ["artisan redispatch", artisanRedispatch],
      ["verification-gates verdicts", gatesVerdicts],
      ["review-template verdicts", reviewVerdicts],
    ]) {
      expect(text, `${layer} section present`).not.toBe("");
      expect(CROSS_FILE_REFERENCE.test(text), `${layer} states its rule without a pointer`).toBe(false);
    }
  });

  it("fails on an injected cross-file reference or a truncated section", () => {
    // Injected offenders: a pointer strands the reader, a truncated section
    // drops the facts its audience needs.
    expect(CROSS_FILE_REFERENCE.test(`${artisanRedispatch}\nSee agents/overseer.md for the contract.`)).toBe(true);
    expect(CROSS_FILE_REFERENCE.test(`${gatesVerdicts}\nThe rules live in agents/inspector.md.`)).toBe(true);
    expect(CROSS_FILE_REFERENCE.test(`${reviewVerdicts}\nSee skills/verification-gates/SKILL.md.`)).toBe(true);
    expect(
      missingFacts("### Same-Instance Redispatch\n\nPass the prior call's `sessionID`.\n", REDISPATCH_FACTS)
    ).not.toEqual([]);
    expect(missingFacts("## Verdict\n\nPASS / FAIL / FUNDAMENTAL\n", VERDICT_FACTS)).not.toEqual([]);
  });

  // A dispatch loads one committer mode skill, so a site that hands its rule to
  // a sibling file strands the reader who loaded this one. The predicate also
  // catches a sibling skill named as the rule's owner, which a path-only match
  // would miss.
  const SIBLING_OWNER_POINTER =
    /agents\/[a-z-]+\.md|skills\/[a-z-]+\/SKILL\.md|§|see\s+`?(?:agents|skills)\/|committer-(?:checkpoint|cleanup|preflight)`?\s+skill|handoff step owns/i;

  // The cleanup convention its loading agent applies: the type table, the
  // scope rule, and the message format.
  const CLEANUP_CONVENTION_FACTS = [
    "| feat",
    "| fix",
    "| style",
    "| refactor",
    "| test",
    "| chore",
    "Scope required if ≥80% of representative commits use scope",
    "imperative present tense",
    "≤72 chars",
    "<type>(<scope>): <description>",
  ];

  // The relay the committer definition's reader runs: capture the hook signal,
  // record it, escalate, retry.
  const COMMITTER_RELAY_FACTS = [
    "exit code",
    "stderr",
    "CHECKPOINT KD friction record",
    "escalate to Artisan",
    "retries",
  ];

  // The staging constraints state their own behavior rather than naming the
  // skill step that carries it.
  const COMMITTER_CONSTRAINT_FACTS = [
    "classify by dominant concern",
    "coherent, independently verifiable change set",
  ];

  const cleanupConvention = headingRegion(
    readRoot(join("skills", "committer-cleanup", "SKILL.md")),
    "## Semantic Commit Convention",
    "\n## Exit"
  );
  const committerPrinciples = headingRegion(readAgent("committer.md"), "## Principles", "\n## Constraints");
  const committerConstraints = headingRegion(readAgent("committer.md"), "## Constraints", "\n## Context Marker");

  it("states the semantic commit convention in the cleanup skill itself", () => {
    expect(cleanupConvention, "committer-cleanup must carry the Semantic Commit Convention section").not.toBe("");
    expect(missingFacts(cleanupConvention, CLEANUP_CONVENTION_FACTS)).toEqual([]);
    expect(SIBLING_OWNER_POINTER.test(cleanupConvention), "cleanup convention states its rule without a pointer").toBe(
      false
    );
  });

  it("states the hook-failure relay whole in the committer definition", () => {
    expect(committerPrinciples, "committer.md must carry a Principles section").not.toBe("");
    expect(missingFacts(committerPrinciples, COMMITTER_RELAY_FACTS)).toEqual([]);
    expect(SIBLING_OWNER_POINTER.test(committerPrinciples), "relay principle states its rule without a pointer").toBe(
      false
    );
  });

  it("states the committer staging constraints without deferring to a skill", () => {
    expect(committerConstraints, "committer.md must carry a Constraints section").not.toBe("");
    expect(missingFacts(committerConstraints, COMMITTER_CONSTRAINT_FACTS)).toEqual([]);
    expect(SIBLING_OWNER_POINTER.test(committerConstraints), "staging constraints state their rule").toBe(false);
  });

  it("fails on an injected sibling-skill pointer or a truncated committer statement", () => {
    // Injected offenders: the pre-rework pointer text for each site, plus
    // statements stripped of the facts their reader needs.
    expect(SIBLING_OWNER_POINTER.test("The convention is owned by the `committer-checkpoint` skill.")).toBe(true);
    expect(SIBLING_OWNER_POINTER.test("The `committer-checkpoint` skill's hook-failure handoff step owns the relay.")).toBe(true);
    expect(SIBLING_OWNER_POINTER.test("Reference the committer-checkpoint skill's concern-separation rule.")).toBe(true);
    expect(missingFacts("## Semantic Commit Convention\n\nUse conventional commits.\n", CLEANUP_CONVENTION_FACTS)).not.toEqual([]);
    expect(missingFacts("## Principles\n\n- **Hook-failure relay**: escalate when a hook fails.\n", COMMITTER_RELAY_FACTS)).not.toEqual([]);
    expect(missingFacts("## Constraints\n\n- Stage the files this task changed.\n", COMMITTER_CONSTRAINT_FACTS)).not.toEqual([]);
  });

  // The auto-injected rule layers every agent's rule arrives in: AGENTS.md, each
  // agent definition, and each skill. A rule reaches its audience by injection,
  // so each file states its rules whole rather than handing them to a sibling
  // config file the reader would have to open.
  function sweptLayerFiles() {
    const skillFiles = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(ROOT, "skills", entry.name, "SKILL.md"))
      .filter((path) => existsSync(path));
    return [join(ROOT, "AGENTS.md"), ...agentFiles().map((name) => join(AGENTS_DIR, name)), ...skillFiles];
  }

  // A rule's authority or home deferred to a sibling config layer: a path into
  // agents/ or skills/, a section anchor, or a "see <sibling> skill for <rule>"
  // clause. A load instruction ("load the <name> skill") and a data path (a KD
  // path or a template file name) name the mechanism or the artifact the reader
  // handles directly, so the predicate leaves them alone.
  const LAYER_DEFERRAL =
    /agents\/[a-z-]+\.md|skills\/[a-z-]+\/SKILL\.md|§|see\s+(?:the\s+)?[a-z]+(?:-[a-z]+)*\s+skill\s+for\b/i;

  it("keeps every swept config layer free of a cross-file rule reference", () => {
    const offenders = sweptLayerFiles().filter((file) => LAYER_DEFERRAL.test(readFileSync(file, "utf8")));
    expect(offenders, "these layers hand their rules to a sibling config file").toEqual([]);
  });

  it("fails on an injected cross-file rule reference or a truncated rule", () => {
    // Offenders: an agent-definition path, a section anchor, and a "see
    // <sibling> skill for <rule>" clause each defer a rule to a file the reader
    // does not load.
    expect(LAYER_DEFERRAL.test("Severity follows the rubric in `agents/habit-builder.md`.")).toBe(true);
    expect(LAYER_DEFERRAL.test("See `agents/inspector.md` §Verdict Rules for the verdicts.")).toBe(true);
    expect(LAYER_DEFERRAL.test("See verification-gates skill for the matrix format.")).toBe(true);
    // Non-offenders: a load instruction and a data path state the mechanism or
    // the artifact, so the predicate leaves them alone.
    expect(LAYER_DEFERRAL.test("Load the escalation-protocol skill and escalate.")).toBe(false);
    expect(LAYER_DEFERRAL.test("Write the KD at `knowledge/impl-M1-x-ses_1-gen0.md`.")).toBe(false);
    expect(LAYER_DEFERRAL.test("Use the `template-checkpoint.md` template from the kd-system skill.")).toBe(false);
    expect(missingFacts("### Step 5: Process Friction\n\n- [ ] Add a friction table.\n", ["low", "medium", "high"]))
      .not.toEqual([]);
  });

  it("states the friction severity scale in the kd-system skill itself", () => {
    const step = headingRegion(
      readRoot(join("skills", "kd-system", "SKILL.md")),
      "### Step 5: Process Friction",
      "\n## Post-Creation Verification"
    );
    expect(step, "kd-system must carry the Process Friction step").not.toBe("");
    expect(missingFacts(step, ["low", "medium", "high"])).toEqual([]);
    expect(LAYER_DEFERRAL.test(step), "severity scale states its rule without a pointer").toBe(false);
  });

  it("states the traceability shape in the code-review skill itself", () => {
    const region = headingRegion(
      readRoot(join("skills", "code-review-skill", "SKILL.md")),
      "### V-Model Traceability",
      "\n### Review Decision Framework"
    );
    expect(region, "code-review-skill must carry the V-Model Traceability section").not.toBe("");
    expect(missingFacts(region, ["Req ID", "Declared Gate", "Actually-Run Gate", "Status"])).toEqual([]);
    expect(LAYER_DEFERRAL.test(region), "traceability shape states its rule without a pointer").toBe(false);
  });

  // A review criterion judges the change in front of the reviewer. One worded
  // around a single role's grants stops applying the moment that role's
  // permission block moves, and reads as a fact about that role rather than a
  // rule the reviewer applies to whatever diff it is handed.
  const reviewSkill = readRoot(join("skills", "code-review-skill", "SKILL.md"));
  const permissionCoherence = headingRegion(reviewSkill, "### Permission Coherence", "\n### ");
  const instructionFraming = headingRegion(reviewSkill, "### Instruction Framing", "\n### ");

  it("states the permission-coherence criterion without naming a role", () => {
    expect(permissionCoherence, "code-review-skill must carry the Permission Coherence section").not.toBe("");
    expect(missingFacts(permissionCoherence, ["grant", "`ask`", "`question`"])).toEqual([]);
    expect(
      roleNamePattern().test(permissionCoherence),
      `Permission Coherence names a role: ${permissionCoherence}`
    ).toBe(false);
  });

  it("names the reviewed change as the Instruction Framing subject", () => {
    expect(instructionFraming, "code-review-skill must carry the Instruction Framing section").not.toBe("");
    expect(instructionFraming).toContain("reviewed change");
  });

  it("fails a criterion worded around one role or left without a subject", () => {
    // Injected offenders: the role-specific wording the criterion used to carry,
    // and a criterion that names no subject at all. Both pass the fact checks
    // above, so these assertions are what the section's shape actually rests on.
    const roleBound = `${permissionCoherence}- [ ] Verify each \`ask\` on the Artisan's install entries.`;
    expect(roleNamePattern().test(roleBound), "a role name must red").toBe(true);
    expect("Every behavioral instruction states the expected action directly").not.toContain("reviewed change");
  });

  // A request to explain why asks for the choice the solution encodes. The
  // criterion judges the produced comment in the carrier's own vocabulary, so
  // the reviewer approves what the writer's rule produced; a role-body copy of
  // the clause is the duplication this pin no longer holds.
  const ALTERNATIVE_PROPERTY_FACTS = ["chosen option", "plausible alternative", "deciding property"];

  // The criterion is named for the artifact it judges, so a reviewer reading the
  // comment section finds the comment standard there and the documentation facts
  // in the documentation section beside it.
  const reviewComments = headingRegion(reviewSkill, "### Comments", "\n### ");

  it("states the alternative-and-property clause at the reviewed site", () => {
    expect(reviewComments, "code-review-skill Comments must carry the section").not.toBe("");
    expect(missingFacts(reviewComments, ALTERNATIVE_PROPERTY_FACTS), "the criterion states the clause whole").toEqual([]);
  });

  it("fails the criterion stripped of the clause", () => {
    // Injected offender: the wording the criterion used to carry — "rationale
    // (why)" and a bare "WHY" label — satisfies a check that asks for the word
    // alone, so the three-part list is what this pin rests on.
    const stripped = reviewComments.split("plausible alternative").join("");
    expect(missingFacts(stripped, ALTERNATIVE_PROPERTY_FACTS)).toEqual(["plausible alternative"]);
  });

  // Process documentation is read against the revision the lifecycle pins, so it
  // cites the location it observed as a plain file:line beside the actual and the
  // expected state. The as-of is held once by the lifecycle identity — the KD
  // filename's session and generation — so a per-finding capture date restates
  // what the reader already holds; the date facts below are the drift this set
  // reds on, matched by their own patterns so a site that regrows either form
  // names the form it regrew.
  const PROCESS_EVIDENCE_FACTS = ["file:line"];
  const RETIRED_DATE_FACTS = [
    { token: "capture date", pattern: /capture date/i },
    { token: "captured evidence", pattern: /captured evidence/i },
    { token: "captured <date>", pattern: /captured (?:\d{4}-\d{2}-\d{2}|\{\{YYYY-MM-DD\}\})/ },
  ];
  const CONTENT_ANCHOR_FACTS = ["heading", "symbol", "API name"];

  function retiredDateFacts(content) {
    return RETIRED_DATE_FACTS.filter((fact) => fact.pattern.test(content)).map((fact) => fact.token);
  }

  const analyzerAgent = readAgent("analyzer.md");
  const inspectorAgent = readAgent("inspector.md");
  const gatesSkill = readRoot(join("skills", "verification-gates", "SKILL.md"));
  const reviewTemplateSkill = readRoot(join("skills", "template-review", "SKILL.md"));

  const analyzerProtocol = headingRegion(analyzerAgent, "## Protocol", "## Principles");
  const analyzerPrinciples = headingRegion(analyzerAgent, "## Principles", "## Constraints");
  const inspectorCore = headingRegion(inspectorAgent, "## Core Responsibility", "## Identity");
  const inspectorProtocol = headingRegion(inspectorAgent, "### Standard Protocol", "### Audit Protocol");
  const inspectorPrinciples = headingRegion(inspectorAgent, "## Principles", "## Verdict Rules");
  const inspectorConstraints = headingRegion(inspectorAgent, "## Constraints", "## Context Marker");
  const gatesProtocol = headingRegion(gatesSkill, "## Gate Protocol", "### VERIFY Acceptance Proof");
  const reviewFindingsIntro = headingRegion(reviewTemplateSkill, "## Review Findings", "### F001:");
  const reviewFindingShape = headingRegion(reviewTemplateSkill, "### F001:", "### F002:");
  const reviewDocumentationSite = headingRegion(reviewSkill, "### Documentation", "\n### ");
  const reviewCommentFormat = headingRegion(
    reviewSkill,
    "### Structured Review Comment Format",
    "\n### "
  );

  // Every process-evidence site states the file and the line it read. The comment
  // format is the site whose cell is the line example itself, so it states the
  // coordinate without restating the anchor taxonomy the joined prose carries. The
  // documentation criterion holds the anchor alone, so it left this set for the
  // durable-anchor set below: the reader of a review criterion judges a document
  // against the tree it moves with.
  const PROCESS_EVIDENCE_SITES = [
    ["agents/analyzer.md Protocol step 4", analyzerProtocol],
    ["agents/analyzer.md Principles", analyzerPrinciples],
    ["agents/inspector.md Core Responsibility", inspectorCore],
    ["agents/inspector.md Standard Protocol", inspectorProtocol],
    ["agents/inspector.md Principles", inspectorPrinciples],
    ["agents/inspector.md Constraints", inspectorConstraints],
    ["verification-gates Gate Protocol", gatesProtocol],
    ["template-review Review Findings", reviewFindingsIntro],
    ["code-review-skill Structured Review Comment Format", reviewCommentFormat],
  ];
  // The anchor rule holds at every fixed-snapshot site whose claim reads as
  // durable, and the documentation criterion is held here explicitly: it states
  // the anchor and nothing else, so it is in this set and out of the evidence set.
  const CONTENT_ANCHOR_SITES = [
    ...PROCESS_EVIDENCE_SITES.filter(([, region]) => region !== reviewCommentFormat),
    ["code-review-skill Documentation", reviewDocumentationSite],
  ];

  it("states the observed location as a plain file-and-line at every evidence site", () => {
    for (const [site, region] of PROCESS_EVIDENCE_SITES) {
      expect(region, `${site} must carry the section`).not.toBe("");
      expect(missingFacts(region, PROCESS_EVIDENCE_FACTS), `${site} cites the file and the line it read`).toEqual([]);
      expect(retiredDateFacts(region), `${site} carries no capture date`).toEqual([]);
    }
    // The rendered finding field is the shape a repair reads, so it carries the
    // same file-and-line: a placeholder date there reds this assertion.
    expect(reviewFindingShape, "the finding shape must carry File").toContain("**File**");
    expect(reviewFindingShape, "the finding field carries the file and the line").toMatch(
      /\*\*File\*\*: \{\{[^}]+\}\}:\{\{[^}]+\}\}/
    );
    expect(retiredDateFacts(reviewFindingShape), "the finding field carries no date").toEqual([]);
  });

  it("states the content anchor beside the observed location", () => {
    for (const [site, region] of CONTENT_ANCHOR_SITES) {
      expect(missingFacts(region, CONTENT_ANCHOR_FACTS), `${site} anchors durable prose by content`).toEqual([]);
    }
  });

  it("keeps the mandatory finding-citation duty at both protocols", () => {
    // The split moves the line into the evidence cell; the duty that a finding
    // carries its evidence stays where it was stated.
    expect(analyzerProtocol).toContain("Document every finding with evidence");
    expect(inspectorCore).toContain("Document findings with evidence");
    expect(inspectorConstraints).toContain("Evidence is mandatory for every finding");
    expect(gatesProtocol).toContain("requirement code and plan-step code");
  });

  it("reds an evidence site into which a capture date is reintroduced", () => {
    // Each site takes the injection on its own, so a report names the site that
    // regrew a date rather than the whole sweep. The injection is the retired
    // construct whole, so a prose reintroduction and a rendered date both red.
    for (const [site, region] of PROCESS_EVIDENCE_SITES) {
      const offender = `${region} (captured evidence cell with its capture date, captured 2026-12-14)`;
      expect(retiredDateFacts(offender), `${site} reds on a reintroduced capture date`).toEqual([
        "capture date",
        "captured evidence",
        "captured <date>",
      ]);
    }
  });

  // A commit message carries its subject and the design decision the commit
  // lands. One dispatch loads one committer mode skill, so each mode states the
  // content rule whole at the step that writes the message and again in the
  // convention it applies: a rule left in a neighbouring mode strands the
  // committer that loaded this one. The body states the semantic effect, a
  // non-obvious approach names the alternative and the deciding property, and
  // the process trace stays in the KDs that hold the record of the work.
  const COMMIT_CONTENT_FACTS = [
    "<type>(<scope>): <imperative description>",
    "72 characters",
    "semantic effect",
    "alternative",
    "deciding property",
  ];

  const checkpointSkill = readRoot(join("skills", "committer-checkpoint", "SKILL.md"));
  const cleanupSkill = readRoot(join("skills", "committer-cleanup", "SKILL.md"));
  const checkpointProtocol = headingRegion(
    checkpointSkill,
    "## Protocol",
    "\n## Semantic Commit Convention"
  );
  const checkpointConvention = headingRegion(
    checkpointSkill,
    "## Semantic Commit Convention",
    "\n## Exit"
  );
  const cleanupProtocol = headingRegion(cleanupSkill, "## Commit Protocol", "\n## Post-Commit Verification");
  const committerContentPrinciples = headingRegion(
    readAgent("committer.md"),
    "## Principles",
    "\n## Constraints"
  );

  const COMMIT_CONTENT_SITES = [
    ["committer-checkpoint Protocol", checkpointProtocol],
    ["committer-checkpoint Semantic Commit Convention", checkpointConvention],
    ["committer-cleanup Commit Protocol", cleanupProtocol],
    ["committer-cleanup Semantic Commit Convention", cleanupConvention],
    ["committer.md Principles", committerContentPrinciples],
  ];

  it("states the commit content rule whole at every committer site", () => {
    for (const [site, region] of COMMIT_CONTENT_SITES) {
      expect(region, `${site} must carry the section`).not.toBe("");
      expect(missingFacts(region, COMMIT_CONTENT_FACTS), `${site} states the content rule whole`).toEqual([]);
      expect(region.toLowerCase(), `${site} keeps the process trace in the KDs`).toContain("process trace");
    }
  });

  it("loads the commit carrier at both committer modes", () => {
    for (const [site, content] of [
      ["committer-checkpoint", checkpointSkill],
      ["committer-cleanup", cleanupSkill],
    ]) {
      expect(content, `${site} carries the load instruction`).toContain(
        `Load the \`${COMMIT_MESSAGE_GUIDANCE}\` skill`
      );
    }
  });

  it("keeps both committer conventions free of a sibling-skill pointer", () => {
    for (const [site, region] of [
      ["committer-checkpoint convention", checkpointConvention],
      ["committer-cleanup convention", cleanupConvention],
    ]) {
      expect(SIBLING_OWNER_POINTER.test(region), `${site} states its rule without a pointer`).toBe(false);
    }
  });

  it("reds a committer site stripped of the content rule", () => {
    // Injected offender: the wording each site used to carry — "what changed and
    // why" — asks for the delta, which names the edit rather than the decision.
    // The strip removes the clause that states the deciding property, so a site
    // reduced to a change narration reports the fact it lost.
    for (const [site, region] of COMMIT_CONTENT_SITES) {
      const stripped = region.split("deciding property").join("");
      expect(stripped, `${site} must carry the clause to strip`).not.toBe(region);
      expect(missingFacts(stripped, COMMIT_CONTENT_FACTS), `${site} reds without the clause`).toEqual([
        "deciding property",
      ]);
    }
  });
});

// A criterion written by restating the artifact cannot judge it: the artifact's
// current wording becomes the standard, so the criterion greens the change it was
// meant to catch, and no gate sees the defect because the criterion carries it.
// The rule that ends the class sits above the checklist's first criterion
// section, in the introduction a reviewer reads before applying any bullet below
// it, and it names the property, the artifact, and the restatement it refuses.
describe("review criteria are authored as properties, not restatements", () => {
  function headingRegion(content, startHeading, endHeading) {
    const start = content.indexOf(startHeading);
    if (start === -1) return "";
    const end = content.indexOf(endHeading, start + startHeading.length);
    return content.slice(start, end === -1 ? undefined : end);
  }

  const CRITERION_AUTHORING_FACTS = [
    "property the requirement asks for",
    "names the artifact it judges",
    "restates the artifact's current wording judges nothing",
  ];

  function missingCriterionAuthoringFacts(content) {
    return CRITERION_AUTHORING_FACTS.filter((fact) => !content.includes(fact));
  }

  const reviewSkillContent = readRoot(join("skills", "code-review-skill", "SKILL.md"));
  const criteriaIntroduction = headingRegion(reviewSkillContent, "## CHECKLIST", "\n### ");

  it("states the criterion-authoring rule above the criteria list", () => {
    expect(criteriaIntroduction, "code-review-skill must carry the checklist introduction").not.toBe("");
    expect(missingCriterionAuthoringFacts(criteriaIntroduction), "the rule states all three parts").toEqual([]);
    // The rule governs the list, so it stands outside it: a bullet in this region
    // would be one more criterion for the reviewer to apply rather than the
    // standard the criteria are written to.
    expect(criteriaIntroduction, "the introduction carries no criterion bullet").not.toContain("- [ ]");
  });

  it("reds the introduction hollowed of the rule", () => {
    expect(
      criteriaIntroduction,
      "the skill must carry the introduction to hollow — an empty read makes the hollow check vacuous"
    ).not.toBe("");
    const hollowed = reviewSkillContent.replace(criteriaIntroduction, "## CHECKLIST\n\n");
    expect(hollowed, "the introduction must be replaceable to hollow").not.toEqual(reviewSkillContent);
    expect(
      missingCriterionAuthoringFacts(headingRegion(hollowed, "## CHECKLIST", "\n### ")),
      "an introduction emptied of the rule reds at every part of it"
    ).toEqual(CRITERION_AUTHORING_FACTS);
  });

  it("reds the rule stripped of any one fact", () => {
    for (const fact of CRITERION_AUTHORING_FACTS) {
      const stripped = criteriaIntroduction.split(fact).join("the requirement");
      expect(stripped, `the introduction must carry ${fact} to strip`).not.toEqual(criteriaIntroduction);
      expect(missingCriterionAuthoringFacts(stripped), `the rule must red without ${fact}`).toEqual([fact]);
    }
  });

  it("reds an introduction that states the artifact's wording instead of the rule", () => {
    // Injected offender: the shape the rule exists to catch — a sentence about
    // criteria that repeats what the artifact currently says. It reads as prose
    // about criteria, so the fact set is what separates it from the rule.
    const restated = "## CHECKLIST\n\nEach criterion restates the wording the artifact carries today.\n\n";
    expect(missingCriterionAuthoringFacts(restated), "a restatement-shaped introduction reds").toEqual(
      CRITERION_AUTHORING_FACTS
    );
  });
});

// The milestone registry serves two readers from one file: the plan table a
// Pathfinder writes carries identity and planning fields, while the fenced YAML
// block carries state under one writer. A state cell in the table would become a
// second state surface, so the Writing Rules state which carrier holds which.
describe("milestone registry carries one status surface", () => {
  const milestonesSkill = readRoot(join("skills", "template-milestones", "SKILL.md"));
  const MILESTONE_TABLE_FACTS = [
    "identity and planning fields",
    "title, owning role, dependencies, plan steps, completion condition",
    "fenced `## Milestone States` YAML carries state",
    "carries no state cell",
    "single writer",
  ];

  function missingMilestoneTableFacts(content) {
    return MILESTONE_TABLE_FACTS.filter((fact) => !content.includes(fact));
  }

  const writingRules = headingSection(milestonesSkill, "## Writing Rules");

  it("states the YAML state surface and the state-free milestone table in Writing Rules", () => {
    expect(writingRules, "template-milestones must carry the Writing Rules section").not.toBe("");
    expect(missingMilestoneTableFacts(writingRules), "Writing Rules states every part of the split").toEqual(
      []
    );
  });

  it("reds Writing Rules hollowed of the rule", () => {
    expect(
      writingRules,
      "the skill must carry the region to hollow — an empty read makes the hollow check vacuous"
    ).not.toBe("");
    const hollowed = milestonesSkill.replace(
      writingRules,
      "## Writing Rules\n\n- One row per plan milestone.\n"
    );
    expect(hollowed, "Writing Rules must be replaceable to hollow").not.toEqual(milestonesSkill);
    expect(
      missingMilestoneTableFacts(headingSection(hollowed, "## Writing Rules")),
      "Writing Rules emptied of the rule reds at every part of it"
    ).toEqual(MILESTONE_TABLE_FACTS);
  });

  it("reds the rule stripped of any one fact", () => {
    for (const fact of MILESTONE_TABLE_FACTS) {
      const stripped = writingRules.split(fact).join("the row");
      expect(stripped, `Writing Rules must carry ${fact} to strip`).not.toEqual(writingRules);
      expect(missingMilestoneTableFacts(stripped), `the rule must red without ${fact}`).toEqual([fact]);
    }
  });
});

// The advance gate reads an artifact's body, so the write that creates a
// terminal artifact carries its whole body. A later rewrite is a repair that
// restates its closure evidence, and the dispatcher composes a terminal
// artifact in a single dispatch, naming a corrective dispatch as a repair.
// These pins read the two carriers that state the rule.
describe("terminal artifacts are written in one pass and repairs restate their closure evidence", () => {
  const kdSystemSkill = readRoot(join("skills", "kd-system", "SKILL.md"));
  const overseerAgent = readAgent("overseer.md");
  const DOCTRINE_FACTS = [
    "written in one pass",
    "the write that creates the file carries the full body",
    "the advance gate reads the body beyond the frontmatter fence",
    "A rewrite is a repair",
    "restates its closure evidence",
    "what changed, why, and what a reader who consumed the earlier version must re-read",
  ];
  const DISPATCHER_FACTS = [
    "One dispatch owns the full write of a terminal artifact",
    "assembles a terminal artifact in a single dispatch",
    "A correction is a second dispatch that names itself a repair",
  ];

  const verification = headingSection(kdSystemSkill, "## Post-Creation Verification");
  const discipline = headingSection(overseerAgent, "### Dispatch Discipline");

  function missingRuleFacts(content, facts) {
    return facts.filter((fact) => !content.includes(fact));
  }

  it("states the one-pass write and repair-evidence rule in Post-Creation Verification", () => {
    expect(verification, "kd-system must carry the Post-Creation Verification section").not.toBe("");
    expect(missingRuleFacts(verification, DOCTRINE_FACTS), "the section states every part of the rule").toEqual(
      []
    );
  });

  it("states the single-dispatch rule in Dispatch Discipline", () => {
    expect(discipline, "overseer must carry the Dispatch Discipline section").not.toBe("");
    expect(missingRuleFacts(discipline, DISPATCHER_FACTS), "the section states every part of the rule").toEqual([]);
  });

  it("reds each region hollowed of its rule", () => {
    expect(
      verification,
      "the skill must carry the region to hollow — an empty read makes the hollow check vacuous"
    ).not.toBe("");
    const hollowedDoctrine = kdSystemSkill.replace(
      verification,
      "## Post-Creation Verification\n\n**Complete all checks before concluding your task.**\n\n"
    );
    expect(hollowedDoctrine, "the section must be replaceable to hollow").not.toEqual(kdSystemSkill);
    expect(
      missingRuleFacts(headingSection(hollowedDoctrine, "## Post-Creation Verification"), DOCTRINE_FACTS),
      "the section emptied of the rule reds at every part of it"
    ).toEqual(DOCTRINE_FACTS);

    expect(
      discipline,
      "the agent must carry the region to hollow — an empty read makes the hollow check vacuous"
    ).not.toBe("");
    const hollowedDiscipline = overseerAgent.replace(discipline, "### Dispatch Discipline\n\n");
    expect(hollowedDiscipline, "the section must be replaceable to hollow").not.toEqual(overseerAgent);
    expect(
      missingRuleFacts(headingSection(hollowedDiscipline, "### Dispatch Discipline"), DISPATCHER_FACTS),
      "the section emptied of the rule reds at every part of it"
    ).toEqual(DISPATCHER_FACTS);
  });

  it("reds each rule stripped of any one fact", () => {
    for (const fact of DOCTRINE_FACTS) {
      const stripped = verification.split(fact).join("the rule");
      expect(stripped, `Post-Creation Verification must carry ${fact} to strip`).not.toEqual(verification);
      expect(missingRuleFacts(stripped, DOCTRINE_FACTS), `the rule must red without ${fact}`).toEqual([fact]);
    }
    for (const fact of DISPATCHER_FACTS) {
      const stripped = discipline.split(fact).join("the rule");
      expect(stripped, `Dispatch Discipline must carry ${fact} to strip`).not.toEqual(discipline);
      expect(missingRuleFacts(stripped, DISPATCHER_FACTS), `the rule must red without ${fact}`).toEqual([fact]);
    }
  });
});

// Runtime KDs are cleanup targets at lifecycle end, so a claim that has to
// outlive the lifecycle names a durable substitute beside it: a commit, an
// issue record, a memory entry, a report, or a tracked file. The rule lives
// once in the kd-system skill and as an instruction at the References field of
// every travelling template, because each of those KDs is written by a
// producer that reads its own template. A References block that cites only
// runtime KDs leaves the claim inside the cleanup target; the predicate reds
// that block and keeps a durable-cited record green.
const DURABLE_SUBSTITUTE_FACTS = [
  "cleanup targets",
  "durable substitute",
  "a commit",
  "an issue record",
  "a memory entry",
  "a report",
  "a tracked file",
];

const DURABLE_SUBSTITUTE_CITATIONS = [
  /\b[0-9a-f]{7,40}\b/i,
  /knowledge\/issues\//i,
  /\bissue-\d+\.md\b/i,
  /knowledge\/memory\//i,
  /\bMEM-\d{3,}\b/i,
  /\breport-[^\s`)]+\.md\b/i,
  /\btracked file\b/i,
];

function citesDurableSubstitute(text) {
  return DURABLE_SUBSTITUTE_CITATIONS.some((pattern) => pattern.test(text));
}

const TRAVELLING_TEMPLATES = ["spec", "plan", "impl", "review", "composed", "process"];

describe("durable substitutes and supersession are stated where a KD claim is authored", () => {
  const kdSystem = readRoot(join("skills", "kd-system", "SKILL.md"));
  const storage = headingSection(kdSystem, "## Storage");
  const amending = headingSection(kdSystem, "## Amending and Replacing a KD");

  function missingSubstituteFacts(content) {
    return DURABLE_SUBSTITUTE_FACTS.filter((fact) => !content.includes(fact));
  }

  it("states the durable-substitute rule in the Storage section", () => {
    expect(storage, "kd-system must carry the Storage section").not.toBe("");
    expect(missingSubstituteFacts(storage), "Storage names every durable substitute").toEqual([]);
  });

  it("states the supersession rule beside Amending and Replacing a KD", () => {
    const facts = [
      "substitutes its claim in place",
      "records the supersession",
      "superseded_by",
      "what changed",
      "not left live beside the new one",
    ];
    expect(amending, "kd-system must carry the Amending and Replacing section").not.toBe("");
    expect(facts.filter((fact) => !amending.includes(fact)), "the section states every part").toEqual([]);
  });

  it("carries the durable-substitute instruction at the References field of every travelling template", () => {
    for (const name of TRAVELLING_TEMPLATES) {
      const template = readRoot(join("skills", `template-${name}`, "SKILL.md"));
      const references = headingSection(template, "## References");
      expect(references, `template-${name} must carry ## References`).not.toBe("");
      expect(missingSubstituteFacts(references), `template-${name} References states the rule`).toEqual([]);
    }
  });

  it("reds a References block whose citations are all runtime KDs and keeps a durable-cited record green", () => {
    const runtimeOnly =
      "- Intent: `knowledge/intent-auth-ses_abc-gen0.md`\n- Review: `knowledge/review-auth-ses_abc-gen0.md`\n";
    expect(
      citesDurableSubstitute(runtimeOnly),
      "runtime-KD-only citations leave the claim inside the cleanup target"
    ).toBe(false);
    const compliant =
      "- Commit: `c57e9fa` — durable record\n- Intent: `knowledge/intent-auth-ses_abc-gen0.md`\n";
    expect(citesDurableSubstitute(compliant), "a durable citation keeps the record green").toBe(true);
  });

  it("reds a template References block hollowed of the rule", () => {
    for (const name of TRAVELLING_TEMPLATES) {
      const template = readRoot(join("skills", `template-${name}`, "SKILL.md"));
      const references = headingSection(template, "## References");
      const hollowed = template.replace(references, "## References\n\n- `knowledge/intent-auth-ses_abc-gen0.md`\n");
      expect(hollowed, `template-${name} must be replaceable to hollow`).not.toEqual(template);
      expect(
        missingSubstituteFacts(headingSection(hollowed, "## References")),
        `template-${name} References hollowed of the rule reds at every part`
      ).toEqual(DURABLE_SUBSTITUTE_FACTS);
    }
  });
});

// The review gate judges a traceability matrix in which one row can be a
// curator-owned store write: that write lands in the phase that owns the store,
// so the row records the route instead of a check this session ran. The gate
// admits that one row shape and keeps the FAIL standing for every other
// unchecked or deferred row, because an exemption wide enough to cover
// unverified work would read as a pass nobody earned. These pins read the two
// carriers that judge the row and the matrix that states the row vocabulary.
const DEFERRAL_PROVENANCE_FACTS = [
  "curator-owned store write",
  "`Habit Builder`",
  "`Scribe`",
  "`EVOLVE`",
  "`EXTRACT`",
  "routing note",
];

// The pointer shapes a review criterion could reintroduce into the region it
// lands in: a path into another layer, a section anchor, and a "see <sibling>
// skill for" clause. The layer sweep owns the file-wide predicate; this one
// narrows it to a single region, so a pointer added there names the region
// rather than failing the whole file.
const CRITERION_POINTER =
  /agents\/[a-z-]+\.md|skills\/[a-z-]+\/SKILL\.md|§|see\s+(?:the\s+)?[a-z]+(?:-[a-z]+)*\s+skill\s+for\b/i;

// A numbered rule from an enforcement list, read as the rule and any wrapped
// continuation lines up to the next numbered item, blank line, or heading.
function numberedRule(region, number) {
  const lines = region.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^${number}\\. `).test(line));
  if (start === -1) return "";
  const body = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === "" || /^\d+\. /.test(lines[i]) || lines[i].startsWith("#")) break;
    body.push(lines[i]);
  }
  return body.join("\n");
}

function enforcementRegion(content) {
  return sectionBetween(content, "### Enforcement Rules", "\n## Gate Locations");
}

// A rule 4 or rule 6 that states the qualifying row's provenance admits that
// row and keeps the FAIL for the rest. One that drops a provenance fact, or the
// FAIL, is the widening this pin exists to catch; so is a sentence added beside
// the facts that widens the exemption to deferred rows generally, because a
// rule can keep every provenance fact and still admit unverified rows.
const GENERAL_EXEMPTION_PATTERNS = [
  /\b(?:any|every|all)\s+deferred\s+rows?[^.\n]*\b(?:stand|stands|exempt|excused|admitted|accepted|pass|passes|green)\b/i,
  /\bdeferred\s+rows?\s+(?:generally|as a class)\b/i,
  /\bexempts?\s+deferred\s+rows?\b/i,
];

function generalExemptionFindings(content) {
  return GENERAL_EXEMPTION_PATTERNS.filter((pattern) => pattern.test(content)).map(String);
}

function missingDeferralFacts(content, extras) {
  return [...DEFERRAL_PROVENANCE_FACTS, ...extras].filter((fact) => !content.includes(fact));
}

function deferralRuleFindings(region) {
  const rule4 = numberedRule(region, 4);
  const rule6 = numberedRule(region, 6);
  const findings = [];
  if (rule4 === "") findings.push("rule 4 is missing");
  if (rule6 === "") findings.push("rule 6 is missing");
  if (!rule4.includes("deferred")) findings.push("rule 4 does not name the deferred row status");
  for (const [rule, label] of [
    [rule4, "rule 4"],
    [rule6, "rule 6"],
  ]) {
    for (const fact of DEFERRAL_PROVENANCE_FACTS) {
      if (!rule.includes(fact)) findings.push(`${label} does not name the ${fact}`);
    }
    if (!rule.includes("FAIL")) findings.push(`${label} does not state the FAIL`);
    if (!/every other/i.test(rule)) findings.push(`${label} does not keep the FAIL for every other row`);
  }
  for (const hit of generalExemptionFindings(region)) {
    findings.push(`the exemption widens past the qualifying row: ${hit}`);
  }
  return findings;
}

describe("review-gate deferral provenance", () => {
  const gates = readRoot(join("skills", "verification-gates", "SKILL.md"));
  const review = readRoot(join("skills", "code-review-skill", "SKILL.md"));
  const rules = enforcementRegion(gates);
  const matrix = sectionBetween(gates, "### Traceability Matrix", "\n### Enforcement Rules");
  const checklist = sectionBetween(review, "### Testing and Traceability", "\n### ");

  it("admits one qualifying deferred store-write row and keeps the FAIL for every other unchecked row", () => {
    expect(rules, "verification-gates must carry an Enforcement Rules section").not.toBe("");
    expect(deferralRuleFindings(rules)).toEqual([]);
  });

  it("judges that row on the vocabulary the matrix already states", () => {
    expect(matrix, "verification-gates must carry a Traceability Matrix section").not.toBe("");
    expect(matrix).toContain("PASS / FAIL / deferred");
  });

  it("reds a rule that drops one provenance fact or the standing FAIL", () => {
    for (const fact of DEFERRAL_PROVENANCE_FACTS) {
      const stripped = rules.split(fact).join("the route");
      expect(stripped, `the rules must carry ${fact} to strip`).not.toBe(rules);
      expect(deferralRuleFindings(stripped), `the rules must red without ${fact}`).not.toEqual([]);
    }
    const rule6 = numberedRule(rules, 6);
    const withoutFail = rules.replace(rule6, rule6.split("FAIL").join("verdict"));
    expect(deferralRuleFindings(withoutFail), "rule 6 must red once the standing FAIL is removed").not.toEqual([]);
  });

  it("states the same provenance criterion in the review checklist", () => {
    expect(checklist, "code-review-skill must carry a Testing and Traceability section").not.toBe("");
    expect(
      missingDeferralFacts(checklist, ["every other unchecked row is a FAIL"]),
      "the criterion states the provenance facts and the FAIL"
    ).toEqual([]);
  });

  it("bounds the exemption to the qualifying row at the rules and the checklist criterion", () => {
    for (const [site, text, extras] of [
      ["verification-gates rules", rules, ["FAIL", "Every other"]],
      ["code-review checklist", checklist, ["every other unchecked row is a FAIL"]],
    ]) {
      expect(text, `${site} must be readable — an empty read makes the boundary check vacuous`).not.toBe("");
      expect(generalExemptionFindings(text), `${site} keeps the exemption bounded`).toEqual([]);
      const widened = `${text}\n\nAny deferred row stands as recorded and passes.`;
      expect(generalExemptionFindings(widened), `${site} reds on an added general-exemption sentence`).not.toEqual(
        []
      );
      expect(
        missingDeferralFacts(widened, extras),
        `${site} still states every provenance fact in the widened text, so the added sentence is what reds`
      ).toEqual([]);
    }
    const widenedRules = `${rules}\n\nAny deferred row stands as recorded and passes.`;
    expect(deferralRuleFindings(widenedRules), "the rule findings red on the widened exemption").not.toEqual([]);
  });

  it("states the criterion in the reviewer's own words", () => {
    expect(CRITERION_POINTER.test(checklist), `the criterion defers to another layer: ${checklist}`).toBe(false);
    expect(checklist).not.toContain("curator-managed");
  });

  it("reds a checklist criterion stripped of a provenance fact", () => {
    for (const fact of DEFERRAL_PROVENANCE_FACTS) {
      const stripped = checklist.split(fact).join("the route");
      expect(stripped, `the checklist must carry ${fact} to strip`).not.toBe(checklist);
      expect(DEFERRAL_PROVENANCE_FACTS.filter((value) => !stripped.includes(value))).not.toEqual([]);
    }
  });
});

// A guard pin that reads one operand of its requirement, or whose presence
// assertion residual content already satisfies, greens the change it exists to
// catch. The criterion names both failure directions under the checklist's
// Testing and Traceability section so a reviewer checks the pin's shape rather
// than its presence. The operand list stays in the requirement, so the
// criterion carries the property alone.
const PIN_SHAPE_FACTS = [
  "each operand its requirement names",
  "one fixed expectation",
  "injected-offender case reds one operand at a time",
  "derived from a single operand is incomplete",
  "satisfied by residual content leaves the property unread",
];

describe("review criteria judge a guard pin's shape", () => {
  const review = readRoot(join("skills", "code-review-skill", "SKILL.md"));
  const checklist = sectionBetween(review, "### Testing and Traceability", "\n### ");

  function missingPinShapeFacts(content) {
    return PIN_SHAPE_FACTS.filter((fact) => !content.includes(fact));
  }

  it("states the operand-completeness and residual-satisfaction criterion under Testing and Traceability", () => {
    expect(checklist, "code-review-skill must carry a Testing and Traceability section").not.toBe("");
    expect(missingPinShapeFacts(checklist), "the criterion names both failure directions").toEqual([]);
  });

  it("reds the criterion stripped of any one fact", () => {
    for (const fact of PIN_SHAPE_FACTS) {
      const stripped = checklist.split(fact).join("the pin");
      expect(stripped, `the checklist must carry ${fact} to strip`).not.toBe(checklist);
      expect(missingPinShapeFacts(stripped), `the criterion reds without ${fact}`).toEqual([fact]);
    }
  });

  it("reds a presence-only criterion that checks the pin's existence instead of its shape", () => {
    // Injected offender: the wording the section carried before the criterion —
    // it asks for tests at the appropriate level and names nothing about the
    // operands or the residual-satisfaction case, so the fact set is what
    // separates the criterion from a coverage sentence.
    const presenceOnly = "Every guard pin has a test at the appropriate level.";
    expect(missingPinShapeFacts(presenceOnly), "a presence-only criterion reds at every fact").toEqual(
      PIN_SHAPE_FACTS
    );
  });
});

// The escalation route names the skill the Overseer reaches for, so the
// instruction and the skill allow list are one contract: an instruction the
// grant does not admit strands the role at the block it is told to handle, and
// a grant with no instruction admits a skill nothing tells the role to load.
// The grant is read from the permission block; the instruction is read from
// the delegation-step section that carries it.
// The canonical impl-KD naming rule. The check-off prefix `impl-<milestoneId>-`
// is a machine stake: a per-step impl KD named without the milestone token
// silently stalls the registry check-off, and one named with it prematurely
// checks off an unfinished milestone. The rule therefore lands once per dispatch
// at milestone close, per-step evidence rides the CHECKPOINT KDs the Committer
// writes, and this pin stakes both changed homes while the unconditional
// per-step Committer-dispatch sentence stays where the checkpoint machinery
// reads it.
describe("canonical milestone-scoped impl-KD naming", () => {
  const implTemplate = readRoot(join("skills", "template-impl", "SKILL.md"));
  const artisan = readAgent("artisan.md");

  it("names the milestone token in the impl template's filename contract", () => {
    expect(implTemplate).toContain("impl-{{milestone_id}}");
    expect(implTemplate).toContain("milestone {{milestone ID}}");
  });

  it("keeps the per-step impl-KD instruction out of the Artisan layer", () => {
    expect(artisan).not.toContain("implementation summary per step");
    expect(artisan).not.toContain("After each plan step: create an impl KD");
  });

  it("keeps the milestone-close timing and the unconditional per-step checkpoint dispatch in place", () => {
    expect(artisan).toContain("one milestone-scoped implementation summary per dispatch");
    expect(artisan).toContain("This dispatch is unconditional");
  });
});

// The kd-system skill is the single home for the two rules a dispatcher and a KD
// writer apply when a dispatch targets an existing artifact: the amend-versus-
// replace basis for the update, and the artifact-identity test that decides
// dispatch continuity. Chosen option: state both rules in this one carrier,
// because the teaching sites in the dispatcher layers keep their own continuity
// facts and a second home would drift from the canonicalization vocabulary.
// Plausible alternative: repeat the identity test beside each dispatcher layer's
// continuity list, which would keep those self-containment pins green while the
// identity test diverged. Deciding property: one loaded skill carries the whole
// rule, and the identity test keys on the canonical artifact because a literal
// path string matches neither a name variant nor a superseded or abandoned file.
const AMEND_REPLACE_FACTS = [
  "most of the existing artifact stays valid",
  "targeted edits",
  "preserved sections",
  "bump the `version` field",
  "when the majority of the existing artifact is invalid or superseded",
  "record the basis and the version bump",
  "share the fixed naming path",
  "in place on the same file",
  "no duplicate file",
];

const ARTIFACT_IDENTITY_FACTS = [
  "`RESULT KD`",
  "existing current-session/current-generation artifact",
  "registry row",
  "PLAN-named artifact path",
  "a path alone cannot carry identity",
  "scope delta is not an identity input",
  "`same`",
  "`fresh: new-task`",
  "abandoned",
  "`status: superseded`",
  "`superseded_by`",
];

function kdSkillSection(content, heading) {
  return sectionBetween(content, heading, "\n## ");
}

function missingSectionFacts(section, facts) {
  return facts.filter((fact) => !section.includes(fact));
}

// The identity test's boundary decides continuity from the canonical artifact's
// live state: a path string alone carries no identity, and an abandoned or
// superseded artifact is retired rather than live. A sentence added beside the
// stated facts that widens either side — a matching path string deciding
// identity, or a superseded artifact counting as live — makes the test admit a
// wrong continuity value, so the boundary pin reds on it.
const IDENTITY_BOUNDARY_FACTS = [
  "Record continuity `same` when a live artifact exists at that canonical name",
  "Record continuity `fresh: new-task` when the canonical artifact is absent",
  "explicitly marked abandoned or superseded",
];

const IDENTITY_BOUNDARY_OFFENDERS = [
  {
    label: "a matching path string decides identity",
    sentence: "A matching path string is the identity.",
    pattern: /matching path strings? (?:is|are|decides|carries) (?:the )?identity/i,
  },
  {
    label: "a superseded artifact counts as live",
    sentence: "A superseded artifact counts as a live artifact.",
    pattern: /(?:superseded|abandoned) artifact counts as (?:a )?(?:live|current)/i,
  },
];

function identityBoundaryFindings(section) {
  const findings = missingSectionFacts(section, IDENTITY_BOUNDARY_FACTS);
  for (const offender of IDENTITY_BOUNDARY_OFFENDERS) {
    if (offender.pattern.test(section)) findings.push(offender.label);
  }
  return findings;
}

describe("kd-system amend and identity doctrine", () => {
  const kdSystem = readRoot(join("skills", "kd-system", "SKILL.md"));
  const amendSection = kdSkillSection(kdSystem, "## Amending and Replacing a KD");
  const identitySection = kdSkillSection(kdSystem, "## Artifact Identity Test");

  it("states the amend-versus-replace basis in the amendment section", () => {
    expect(amendSection, "kd-system must carry the Amending and Replacing a KD section").not.toBe("");
    expect(missingSectionFacts(amendSection, AMEND_REPLACE_FACTS)).toEqual([]);
  });

  it("reds the amendment section hollowed of any required fact", () => {
    expect(amendSection, "the section must be readable — an empty read makes the hollow check vacuous").not.toBe("");
    for (const fact of AMEND_REPLACE_FACTS) {
      const hollowed = amendSection.split(fact).join("the write");
      expect(missingSectionFacts(hollowed, [fact]), `the section must red without ${fact}`).not.toEqual([]);
    }
  });

  it("states the artifact-identity test in the identity section", () => {
    expect(identitySection, "kd-system must carry the Artifact Identity Test section").not.toBe("");
    expect(missingSectionFacts(identitySection, ARTIFACT_IDENTITY_FACTS)).toEqual([]);
  });

  it("reds the identity section hollowed of any required fact", () => {
    expect(identitySection, "the section must be readable — an empty read makes the hollow check vacuous").not.toBe("");
    for (const fact of ARTIFACT_IDENTITY_FACTS) {
      const hollowed = identitySection.split(fact).join("the artifact");
      expect(missingSectionFacts(hollowed, [fact]), `the section must red without ${fact}`).not.toEqual([]);
    }
  });

  it("states the canonicalization terms in the identity section", () => {
    for (const term of ["registry row", "scope delta", "abandoned"]) {
      expect(identitySection, `the identity section states ${term}`).toContain(term);
    }
  });

  it("states the boundary outcomes that decide continuity", () => {
    expect(identitySection, "the section must be readable — an empty read makes the boundary check vacuous").not.toBe(
      ""
    );
    expect(
      missingSectionFacts(identitySection, IDENTITY_BOUNDARY_FACTS),
      "the identity section states both continuity outcomes and the retirement exemption"
    ).toEqual([]);
    expect(identityBoundaryFindings(identitySection), "the identity boundary holds as stated").toEqual([]);
  });

  it("reds the identity section hollowed of a boundary outcome", () => {
    for (const fact of IDENTITY_BOUNDARY_FACTS) {
      const hollowed = identitySection.split(fact).join("the artifact");
      expect(missingSectionFacts(hollowed, [fact]), `the identity section must red without ${fact}`).toEqual([fact]);
    }
  });

  it("reds a widened identity claim appended beside the stated facts", () => {
    // Injected offender: each sentence keeps every stated fact present, so the
    // boundary patterns are what red when the identity test is widened to a
    // raw path comparison or a retired artifact counted as live.
    for (const offender of IDENTITY_BOUNDARY_OFFENDERS) {
      const widened = `${identitySection}\n${offender.sentence}`;
      expect(
        missingSectionFacts(widened, ARTIFACT_IDENTITY_FACTS),
        "the stated identity facts stay present when the claim is added"
      ).toEqual([]);
      expect(identityBoundaryFindings(widened), `the boundary pin reds on ${offender.label}`).toContain(
        offender.label
      );
    }
  });
});

// The three continuity teaching sites keep their own continuity and resume facts
// and name the loaded kd-system skill as the home of the artifact-identity test.
// Chosen option: one carrier sentence at each site that names the skill and its
// section heading, because each site's reader records the continuity value the
// test decides and reaches the rule through the loaded skill. Plausible
// alternative: repeat the identity test beside each site's reuse and fresh
// lists, which would create three homes that drift from the kd-system section.
// Deciding property: one loaded skill carries the whole test, so the sites name
// the carrier while the canonicalization vocabulary stays at that one section.
const CONTINUITY_CARRIER_FACTS = [
  "artifact-identity test in the loaded `kd-system` skill",
  "`## Artifact Identity Test`",
];

const CONTINUITY_CANONICALIZATION_TERMS = ["registry row", "scope delta", "abandoned"];

function continuityTeachingSites() {
  return [
    ["swarm template (rendered template)", renderedTemplate("swarm")],
    [
      "overseer redispatch",
      sectionBetween(readAgent("overseer.md"), "### Redispatch Preference Rules", "\n### "),
    ],
    [
      "artisan redispatch",
      sectionBetween(readAgent("artisan.md"), "### Same-Instance Redispatch", "\n### "),
    ],
  ];
}

describe("continuity teaching sites name the kd-system carrier", () => {
  it("names the loaded kd-system skill as the artifact-identity carrier at every teaching site", () => {
    for (const [site, text] of continuityTeachingSites()) {
      expect(text, `${site} must be readable — an empty read makes the check vacuous`).not.toBe("");
      expect(
        missingSectionFacts(text, CONTINUITY_CARRIER_FACTS),
        `${site} must name the kd-system skill as the identity-test carrier`
      ).toEqual([]);
    }
  });

  it("keeps the canonicalization terms out of the three teaching sites", () => {
    for (const [site, text] of continuityTeachingSites()) {
      expect(text, `${site} must be readable — an empty read makes the check vacuous`).not.toBe("");
      for (const term of CONTINUITY_CANONICALIZATION_TERMS) {
        expect(
          text,
          `${site} must leave the canonicalization term "${term}" to the kd-system skill`
        ).not.toContain(term);
      }
    }
  });

  it("reds a site that drops the carrier reference or copies a canonicalization term", () => {
    for (const [site, text] of continuityTeachingSites()) {
      const stripped = text.split("`## Artifact Identity Test`").join("the identity section");
      expect(
        missingSectionFacts(stripped, CONTINUITY_CARRIER_FACTS),
        `${site} must redden without the carrier reference`
      ).not.toEqual([]);
      const copied = `${text}\nThe registry row names the artifact this dispatch reworks.`;
      expect(
        CONTINUITY_CANONICALIZATION_TERMS.some((term) => copied.includes(term)),
        `${site} must redden on a copied canonicalization term`
      ).toBe(true);
    }
  });
});

// A dispatcher applies the artifact-identity test from the loaded kd-system
// skill, so the skill is loaded before the continuity choice is made: a site
// that names the skill as the carrier while leaving its load to recall assumes
// a skill the dispatcher may hold unloaded. The load sentence is identical at
// both teaching sites, and the carrier sentence naming the skill stays
// byte-identical across both sites and the swarm template.
const KD_SYSTEM_LOAD_SENTENCE = "Load the `kd-system` skill before the continuity choice";
const CONTINUITY_CARRIER_SENTENCE =
  "Apply the artifact-identity test in the loaded `kd-system` skill under its `## Artifact Identity Test` heading: that section holds the criterion that decides whether the dispatch targets an existing artifact or a new task.";

// The framing aim lives in two homes: the review criterion a reviewer applies
// to the change, and the writing guidance a documenter follows before writing
// it. Both state the expected-action property, and the guidance home carries
// why negative framing fails — a prohibition leaves the action to be inferred.
const FRAMING_CRITERION_FACTS = [
  "behavioral instruction as the expected action",
  "a prohibition is restated as the behavior it wants performed",
];
const FRAMING_GUIDANCE_FACTS = [
  "Frame each behavioral instruction as the expected action",
  "leaves the action the reader performs to be inferred",
];

function missingFramingFacts(region, facts) {
  return facts.filter((fact) => !region.includes(fact));
}

describe("the framing aim is carried by the review criterion and the guidance home", () => {
  const review = readRoot(join("skills", "code-review-skill", "SKILL.md"));
  const guidance = readRoot(join("skills", "documentation-guidance", "SKILL.md"));
  const framing = sectionBetween(review, "### Instruction Framing", "\n### ");
  const guidanceBody = sectionBetween(guidance, "## Documentation", "\n## ");

  it("states the expected-action criterion in the review skill", () => {
    expect(framing, "code-review-skill must carry the Instruction Framing section").not.toBe("");
    expect(missingFramingFacts(framing, FRAMING_CRITERION_FACTS), "the criterion states the aim").toEqual([]);
  });

  it("states why negative framing fails at the writing-guidance home", () => {
    expect(guidanceBody, "documentation-guidance must carry the Documentation section").not.toBe("");
    expect(missingFramingFacts(guidanceBody, FRAMING_GUIDANCE_FACTS), "the guidance states why").toEqual([]);
  });

  it("reds each home hollowed of the fact that carries the aim", () => {
    for (const fact of FRAMING_CRITERION_FACTS) {
      const hollowed = framing.split(fact).join("the behavior");
      expect(missingFramingFacts(hollowed, FRAMING_CRITERION_FACTS), `the criterion reds without ${fact}`).not.toEqual(
        []
      );
    }
    for (const fact of FRAMING_GUIDANCE_FACTS) {
      const hollowed = guidanceBody.split(fact).join("the action");
      expect(missingFramingFacts(hollowed, FRAMING_GUIDANCE_FACTS), `the guidance reds without ${fact}`).not.toEqual(
        []
      );
    }
  });

  it("reds a guidance sentence that restates the prohibition instead of the action", () => {
    // Injected offender: a sentence describing only what to stop carries none
    // of the property or the why, so the fact set separates it from the rule.
    const prohibitionOnly = "Write the documentation without negative phrasing.";
    expect(missingFramingFacts(prohibitionOnly, FRAMING_GUIDANCE_FACTS)).toEqual(FRAMING_GUIDANCE_FACTS);
  });
});

describe("the continuity teaching sites load the kd-system skill before the choice", () => {
  function redispatchTeachingSites() {
    return [
      [
        "overseer redispatch",
        sectionBetween(readAgent("overseer.md"), "### Redispatch Preference Rules", "\n### "),
      ],
      [
        "artisan redispatch",
        sectionBetween(readAgent("artisan.md"), "### Same-Instance Redispatch", "\n### "),
      ],
    ];
  }

  it("states the load sentence ahead of the continuity record at both sites", () => {
    for (const [site, text] of redispatchTeachingSites()) {
      expect(text, `${site} must be readable — an empty read makes the check vacuous`).not.toBe("");
      expect(text, `${site} must state the kd-system load step`).toContain(KD_SYSTEM_LOAD_SENTENCE);
      expect(
        text.indexOf(KD_SYSTEM_LOAD_SENTENCE) < text.indexOf("**Reuse the same instance**"),
        `${site} must place the load step ahead of the reuse-or-fresh choice`
      ).toBe(true);
    }
  });

  it("states the load sentence once at each site", () => {
    for (const [site, text] of redispatchTeachingSites()) {
      expect(text, `${site} must carry the load step to count`).toContain(KD_SYSTEM_LOAD_SENTENCE);
      const count = text.split(KD_SYSTEM_LOAD_SENTENCE).length - 1;
      expect(count, `${site} states the load step once`).toBe(1);
    }
  });

  it("keeps the carrier sentence byte-identical across both sites and the swarm template", () => {
    for (const [site, text] of [
      ...redispatchTeachingSites(),
      ["swarm template (rendered template)", renderedTemplate("swarm")],
    ]) {
      expect(text, `${site} must carry the carrier sentence`).toContain(CONTINUITY_CARRIER_SENTENCE);
    }
  });

  it("reds a site that drops the load step", () => {
    for (const [site, text] of redispatchTeachingSites()) {
      const stripped = text.split(KD_SYSTEM_LOAD_SENTENCE).join("Apply the continuity choice");
      expect(stripped, `${site} must be replaceable to hollow`).not.toEqual(text);
      expect(stripped, `${site} must redden without the load step`).not.toContain(KD_SYSTEM_LOAD_SENTENCE);
    }
  });
});

// The checkpoint dispatch is a work-in-progress save: it runs inside a plan
// slice, so the milestone's impl KD and its registry row are written after the
// checkpoint. The template names the commit payload and the checkpoint KD as
// its scoring surface and states the later artifacts' absence as the expected
// state; the unbounded count rule sits on the same surface a reader of the
// checkpoint dispatch reaches, the template and the checkpoint template skill.
const CHECKPOINT_TEMPLATE_FACTS = [
  "commit payload — tracked, non-gitignored changes",
  "plus the CHECKPOINT KD this dispatch writes",
  "written after the checkpoint",
  "expected state",
  "reopened milestone",
  "without becoming a precondition",
  "A milestone may have several steps, hence several Committers and several checkpoint KDs",
  "the count is unknown before the act",
  "Milestone evidence is the impl KD",
  "unbounded work-in-progress",
];
const CHECKPOINT_WIP_SAVE_FACTS = [
  "A milestone may have several steps, hence several Committers and several checkpoint KDs",
  "the count is unknown before the act",
  "Milestone evidence is the impl KD",
  "unbounded work-in-progress",
];
// Compared against lowercased text, so the probe carries the lowercased form.
const RETIRED_CHECKPOINT_SENTENCE = "the impl kd plus the registry row are the scoring surface on disk";

describe("checkpoint dispatch names its own scoring surface and the unbounded count", () => {
  const template = renderedTemplate("checkpoint");
  const skill = readRoot(join("skills", "template-checkpoint", "SKILL.md"));

  function missingCheckpointFacts(text, facts) {
    return facts.filter((fact) => !text.includes(fact));
  }

  it("names the commit payload plus the checkpoint KD as the scoring surface", () => {
    expect(template, "the checkpoint template must be readable — an empty read makes the check vacuous").not.toBe("");
    expect(missingCheckpointFacts(template, CHECKPOINT_TEMPLATE_FACTS), "the template states every fact").toEqual([]);
    expect(template.toLowerCase(), "the retired scoring-surface sentence is gone").not.toContain(
      RETIRED_CHECKPOINT_SENTENCE
    );
  });

  it("states the unbounded work-in-progress count on the checkpoint-dispatch surface", () => {
    expect(missingCheckpointFacts(skill, CHECKPOINT_WIP_SAVE_FACTS), "the skill states the count rule").toEqual([]);
  });

  it("reds the template that drops one fact or carries the retired sentence again", () => {
    for (const fact of CHECKPOINT_TEMPLATE_FACTS) {
      const hollowed = template.split(fact).join("");
      expect(hollowed, `the template must be replaceable to drop ${fact}`).not.toEqual(template);
      expect(
        missingCheckpointFacts(hollowed, CHECKPOINT_TEMPLATE_FACTS),
        `the template must redden without ${fact}`
      ).not.toEqual([]);
    }
    const reinstated = `${template} The impl KD plus the registry row are the scoring surface on disk.`;
    expect(reinstated.toLowerCase(), "the retired sentence reds the guard").toContain(RETIRED_CHECKPOINT_SENTENCE);
  });

  it("reds the template-checkpoint skill hollowed of the unbounded-count rule", () => {
    for (const fact of CHECKPOINT_WIP_SAVE_FACTS) {
      const hollowed = skill.split(fact).join("");
      expect(hollowed, `the skill must be replaceable to drop ${fact}`).not.toEqual(skill);
      expect(
        missingCheckpointFacts(hollowed, CHECKPOINT_WIP_SAVE_FACTS),
        `the skill must redden without ${fact}`
      ).not.toEqual([]);
    }
  });
});

describe("Overseer escalation skill grant", () => {
  const overseer = readAgent("overseer.md");
  const allowedSkills = actionEntries(overseer, "skill")
    .filter((entry) => entry.mode === "allow")
    .map((entry) => entry.pattern);

  function delegationSteps(content) {
    const start = content.indexOf("### Delegation Steps");
    if (start === -1) return "";
    const end = content.indexOf("### Redispatch Preference Rules", start);
    return content.slice(start, end === -1 ? undefined : end);
  }

  it("admits the escalation protocol skill to the Overseer role", () => {
    expect(allowedSkills).toContain("escalation-protocol");
  });

  it("instructs loading that skill with the procedure it reaches for", () => {
    const steps = delegationSteps(overseer);
    expect(steps, "overseer.md must carry the delegation steps").not.toBe("");
    expect(steps).toContain("load the `escalation-protocol` skill");
    expect(steps).toContain("Blocked Path Procedure");
  });

  it("fails on a dropped grant or a pointer that names no skill to load", () => {
    const withoutGrant = allowedSkills.filter((name) => name !== "escalation-protocol");
    expect(withoutGrant).not.toContain("escalation-protocol");
    const pointer =
      "### Delegation Steps\n\n7. **On escalation** — follow the Blocked Path Procedure in the escalation protocol.\n";
    expect(delegationSteps(pointer)).not.toContain("load the `escalation-protocol` skill");
  });
});

// The resume handle travels only as the subagent call's `sessionID` argument.
// Every layer that used to teach a prompt-level resume field now teaches the
// argument instead, and a later edit that reintroduces the field would pass
// every other guard in this file — no template, hint, or section pin reads the
// retired key. This sweep is that pin.
describe("retired prompt-level resume field", () => {
  const TEMPLATES_DIR = join(ROOT, "plugins", "delegation-gate", "templates");

  function sweptSurface() {
    const skillFiles = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(ROOT, "skills", entry.name, "SKILL.md"))
      .filter((path) => existsSync(path));
    const templateFiles = readdirSync(TEMPLATES_DIR)
      .filter((name) => name.endsWith(".json"))
      .map((name) => join(TEMPLATES_DIR, name));
    return [
      ...agentFiles().map((name) => join(AGENTS_DIR, name)),
      ...skillFiles,
      join(ROOT, "plugins", "delegation-gate", "index.js"),
      ...templateFiles,
    ];
  }

  it("appears nowhere on the configuration surface", () => {
    const offenders = sweptSurface().filter((file) => RETIRED_RESUME_FIELD.test(readFileSync(file, "utf8")));
    expect(offenders, "these files teach the retired prompt-level resume field").toEqual([]);
  });

  it("recognizes each field form a later edit would reintroduce", () => {
    // A predicate that cannot match the old text would make the sweep vacuous.
    for (const line of ["TASK ID: ses_prior_handle", "task_id: ses_prior_handle", "TASK ID: {task_id}"]) {
      expect(RETIRED_RESUME_FIELD.test(line), `unmatched form: ${line}`).toBe(true);
    }
    expect(RETIRED_RESUME_FIELD.test("SESSION ID is the lifecycle session")).toBe(false);
  });
});

// The self-session resume-handle guard. A handle equal to the dispatching
// SESSION ID is the lifecycle session standing where a resume handle belongs,
// and the equality compare plus refusal is the only in-tree defense — a later
// edit that neutralizes the compare or drops the refusal would leave nothing
// here that tells a live handle apart from a dead one. The behavioral suite
// exercises the refusal end to end; this source-shape pin keeps the mechanism
// itself from disappearing behind a reworded path that still passes those
// tests by another route.
describe("self-session resume-handle guard", () => {
  const gateSource = readRoot(join("plugins", "delegation-gate", "index.js"));

  // The facts the guard is built from: the handle read off the subagent call,
  // the dispatching session it is compared against, the compare itself, and
  // the refusal that stops the dispatch before rendering.
  const GUARD_FACTS = [
    "const resumeHandle = output.args?.sessionID;",
    "const dispatchSessionId = fields.session_id || sessionID;",
    "resumeHandle === dispatchSessionId",
    "throw new DelegationGateError(ERRORS.INVALID_TASK_ID.code",
  ];

  function missingGuardFacts(source) {
    return GUARD_FACTS.filter((fact) => !source.includes(fact));
  }

  it("carries the self-session refusal in the gate source", () => {
    expect(missingGuardFacts(gateSource), "the gate must refuse a handle equal to its dispatching session").toEqual(
      []
    );
  });

  it("reds the pin on each mutation that removes the guard", () => {
    // One mutation per fact: dropping the handle read, dropping the
    // dispatching-session read, neutralizing the compare, and dropping the
    // refusal each leave a dispatch that would forward its own session as a
    // resume handle without a word.
    const mutations = [
      gateSource.replace("const resumeHandle = output.args?.sessionID;", ""),
      gateSource.replace("const dispatchSessionId = fields.session_id || sessionID;", ""),
      gateSource.replace("resumeHandle === dispatchSessionId", "resumeHandle !== dispatchSessionId"),
      gateSource.replace("throw new DelegationGateError(ERRORS.INVALID_TASK_ID.code", "// refusal removed"),
    ];
    for (const mutated of mutations) {
      expect(mutated, "each mutation must alter the source").not.toBe(gateSource);
      expect(missingGuardFacts(mutated), "the pin must redden when the guard is removed").not.toEqual([]);
    }
  });
});

describe("inspector rebuild parity and overseer disk-check scope", () => {
  // A docs grant pattern names one markdown artifact family beneath knowledge/;
  // a blanket `knowledge/*.md` or an escaped path is outside the docs scope.
  function docsScopeEscapes(patterns) {
    return patterns.filter((p) => !/^knowledge\/[a-z-]+\*\.md$/.test(p));
  }

  it("resolves the rebuild-class shell capabilities for the verifier role", () => {
    const inspector = readAgent("inspector.md");
    for (const target of ["make build", "cargo --version"]) {
      expect(
        effectiveCapability(inspector, "shell", target),
        `inspector must resolve ${target}`
      ).toBe("granted");
    }
  });

  it("covers the three artifact families in the overseer glob scope and no others", () => {
    const overseer = readAgent("overseer.md");
    const allows = actionEntries(overseer, "glob")
      .filter((e) => e.mode === "allow")
      .map((e) => e.pattern);
    expect(docsScopeEscapes(allows)).toEqual([]);
    for (const target of Object.values(OVERSEER_DOC_ARTIFACT_TARGETS)) {
      expect(effectiveCapability(overseer, "glob", target), `overseer must glob ${target}`).toBe(
        "granted"
      );
    }
    for (const target of [
      "knowledge/impl-example-ses_demo-gen6.md",
      "knowledge/checkpoint-example-ses_demo-gen6.md",
      "knowledge/anything.md",
    ]) {
      expect(effectiveCapability(overseer, "glob", target), `${target} is outside the glob scope`).toBe(
        "blocked"
      );
    }
  });

  it("keeps the rebuild capability under a rule reframe and reports it blocked when dropped", () => {
    const reframed = syntheticPermissionsDocument([
      { action: "shell", resource: "cargo --version*", effect: "allow" },
      { action: "shell", resource: "make build*", effect: "allow" },
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    const dropped = syntheticPermissionsDocument([
      { action: "shell", resource: "*", effect: "deny" },
    ]);
    expect(effectiveCapability(reframed, "shell", "make build")).toBe("granted");
    expect(effectiveCapability(reframed, "shell", "cargo --version")).toBe("granted");
    expect(effectiveCapability(dropped, "shell", "make build")).toBe("blocked");
  });

  it("holds deny-by-default with family-scoped shell and docs-scoped reads", () => {
    expect(overseerScopeFindings(readAgent("overseer.md"))).toEqual([]);
  });

  it("admits a legitimate scoped grant without tripping the invariants", () => {
    const extended = permissionRules(
      syntheticPermissionsDocument([
        { action: "read", resource: "*", effect: "deny" },
        { action: "read", resource: "knowledge/extra-*.md", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "shell", resource: "mkdir scratch-*", effect: "allow" },
        { action: "glob", resource: "*", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
      ])
    );
    expect(overseerScopeFindingsFor(extended)).toEqual([]);
  });

  it("fails closed on an unscoped grant", () => {
    const wildcardShell = permissionRules(
      syntheticPermissionsDocument([
        { action: "read", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "allow" },
      ])
    );
    expect(overseerScopeFindingsFor(wildcardShell)).not.toEqual([]);
    const outsideDocs = permissionRules(
      syntheticPermissionsDocument([
        { action: "read", resource: "*", effect: "deny" },
        { action: "read", resource: "src/*.ts", effect: "allow" },
      ])
    );
    expect(overseerScopeFindingsFor(outsideDocs)).not.toEqual([]);
  });
});

describe("harmless version-probe class", () => {
  it("resolves the toolchain version probes for the implementation role", () => {
    const artisan = readAgent("artisan.md");
    for (const target of ["cargo --version", "rustc --version", "node --version"]) {
      expect(
        effectiveCapability(artisan, "shell", target),
        `artisan must resolve ${target}`
      ).toBe("granted");
    }
  });

  it("holds the idiomatic build target as a scoped capability for the implementation role", () => {
    const artisan = readAgent("artisan.md");
    expect(effectiveCapability(artisan, "shell", "make build")).toBe("granted");
    expect(effectiveCapability(artisan, "shell", "make install")).toBe("blocked");
  });

  it("requires green-gate evidence with a denial delta row before dispatch", () => {
    const artisan = readAgent("artisan.md");
    const rule = artisan.slice(
      artisan.indexOf("6. **Gate-Verification Rule"),
      artisan.indexOf("7. Implement incrementally")
    );
    expect(rule, "gate-verification rule block must exist").not.toBe("");
    for (const label of ["declared gate", "attempted alternatives", "actually-run gate", "run status"]) {
      expect(rule).toContain(label);
    }
    expect(rule).toContain("precondition");
    expect(rule).toMatch(/re-run.*green/);
  });
});

describe("local-contract guardrail", () => {
  it("states the local contract in the implementation and testing docs", () => {
    const artisan = readAgent("artisan.md");
    const testing = readFileSync(join(ROOT, "skills", "testing-skill", "SKILL.md"), "utf8");
    for (const content of [artisan, testing]) {
      expect(content).toContain("local contract");
    }
  });

  it("keeps the commit convention docs-only with an unchanged hook", () => {
    expect(readAgent("artisan.md")).toContain("Commit messages");
    const hook = readRoot(".githooks/pre-commit");
    expect(hook).toContain("npx vitest run");
    expect(hook).toContain("npx eslint -c eslint.security.config.mjs");
    expect(hook).not.toContain("commit-msg");
    expect(hook).not.toContain("commitlint");
  });

  it("holds the prose scope without the dead commands glob", () => {
    const config = readRoot("eslint.security.config.mjs");
    for (const surface of ["agents/**/*.md", "skills/**/*.md", "AGENTS.md"]) {
      expect(config).toContain(surface);
    }
    expect(config).not.toContain("commands/");
  });

  it("retires the prohibition lexicon rule and its data with no replacement word list", () => {
    // The word list checked wording presence, not behavior, and any list is
    // non-exhaustive; the property criteria in the review skill judge the same
    // aim, so the config carries no lexical rule data, helper, or wiring.
    const config = readRoot("eslint.security.config.mjs");
    for (const retired of [
      "prohibition-lexicon",
      "prohibitionLexicon",
      "LEXICON",
      "LINE_ALLOWLIST",
      "findFirstLimiter",
      "rulesLayerConfig",
    ]) {
      expect(config, `the config must retire ${retired}`).not.toContain(retired);
    }
  });
});

// Consolidation home for the removed audit-fix suite's short-term channel
// group: the bare memory_note name is the compaction-resume path, so its
// registration name, skill wording, and prompt-wide absence of the prefixed
// form stay pinned here while the behavioral half lives with the
// knowledge-gate suite.
describe("short-term memory bare channel", () => {
  function readResumeSkill() {
    return readFileSync(join(ROOT, "skills", "resume-protocol", "SKILL.md"), "utf8");
  }

  function readKnowledgeGateSource() {
    return readFileSync(join(ROOT, "plugins", "knowledge-gate", "index.js"), "utf8");
  }

  function markdownFilesRecursive(dir) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...markdownFilesRecursive(full));
      else if (entry.name.endsWith(".md")) out.push(full);
    }
    return out;
  }

  it("states the bare write invocation in the resume skill", () => {
    const skill = readResumeSkill();
    const section = skill.slice(skill.indexOf("### Short-Term Layer"));
    expect(section).toContain("memory_note");
    expect(section).toContain("tools.memory_note");
  });

  it("carries the bare invocation in exactly one description home", () => {
    const source = readKnowledgeGateSource();
    // The bare-invocation contract itself is pinned behaviorally by the
    // plugin suite's tool.definition output-shape case (the definition
    // output must contain both plain substrings). Here the static
    // occurrence count guards single-homing: the call-as sentence lives in
    // the tool map once — a second literal copy is the drift-prone mirror
    // the definition hook replaces by sourcing the map entry.
    const occurrences = source.split("tools.memory_note").length - 1;
    expect(occurrences).toBe(1);
    expect(source).toContain("Callable as memory_note, or through Code Mode as tools.memory_note.");
  });

  it("keeps prompts and sources free of the prefixed channel name", () => {
    const offenders = [];
    const targets = [
      ...markdownFilesRecursive(join(ROOT, "agents")),
      ...markdownFilesRecursive(join(ROOT, "skills")),
      join(ROOT, "plugins", "knowledge-gate", "index.js"),
    ];
    for (const file of targets) {
      if (readFileSync(file, "utf8").includes("default.memory_note")) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("grants the implementation role the bare memory channel", () => {
    expect(readAgent("artisan.md")).toContain("- action: memory_note");
  });
});

// The delete channel is scoped to short-term notes only: ownership rules
// live with the knowledge-gate suite, this pins the blast radius of the
// handler itself.
describe("short-term note deletion scope", () => {
  it("bounds the note-delete channel to short-term notes", () => {
    const source = readFileSync(join(ROOT, "plugins", "knowledge-gate", "index.js"), "utf8");
    // Single-home contract: the note-delete description lives in its tool-map
    // entry, so the slice anchors on that home rather than a definition-hook
    // literal — the blast-radius assertions below are unchanged.
    const home = source.indexOf("      memory_note_delete: {");
    expect(home, "the tool map carries a memory_note_delete home").toBeGreaterThanOrEqual(0);
    const deleteSection = source.slice(home);
    expect(deleteSection).toContain("short-term");
    expect(deleteSection).not.toContain("byproduct");
    expect(deleteSection).not.toContain("/tmp/opencode");
  });
});

// Verification verbs stay routed to the role that owns them: doc-lint and
// format-check verbs never landed as grants, the dependency scan sits with
// the reviewer, supply-chain mutation is denied everywhere, and the ignore
// probe stays with the holders that verify ignore status as part of their
// remit (the three read roles plus the git-lifecycle agent).
describe("verification verb routing", () => {
  const DOC_LINT_VERB = "make lint-docs";
  const FORMAT_CHECK_VERB = "make fmt-check";
  const DEPENDENCY_SCAN_TARGET = "cargo audit";
  const SUPPLY_MUTATION_TARGET = "cargo update";
  const IGNORE_PROBE_TARGET = "git check-ignore README.md";
  const IGNORE_PROBE_HOLDERS = ["analyzer.md", "committer.md", "explorer.md", "inspector.md"];
  // Reading arbitrary source and echoing text are outside the commit role's
  // remit: source reads belong to a read role, and echo carries no filesystem
  // semantics of its own.
  const COMMITTER_WITHHELD_VERBS = ["cat", "echo"];

  function shellAllows(content) {
    return permissionRules(content).filter((r) => r.action === "shell" && r.effect === "allow");
  }

  // A grant's verb shape strips trailing wildcards and padding so quoting or
  // wildcard-count reframes leave the classification unchanged.
  function grantVerb(pattern) {
    return pattern.replace(/\*+$/, "").trim();
  }

  function namesVerb(verb, target) {
    return verb === target || verb.startsWith(`${target} `);
  }

  it("leaves doc-lint and format-check verbs ungranted", () => {
    const offenders = [];
    for (const file of agentFiles()) {
      const content = readAgent(file);
      for (const rule of shellAllows(content)) {
        const verb = grantVerb(rule.resource);
        if (namesVerb(verb, DOC_LINT_VERB) || namesVerb(verb, FORMAT_CHECK_VERB)) {
          offenders.push(`${file}: ${rule.resource}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the dependency scan with the reviewer role", () => {
    expect(effectiveCapability(readAgent("inspector.md"), "shell", DEPENDENCY_SCAN_TARGET)).toBe(
      "granted"
    );
    expect(effectiveCapability(readAgent("artisan.md"), "shell", DEPENDENCY_SCAN_TARGET)).toBe(
      "blocked"
    );
  });

  it("leaves supply-chain mutation denied everywhere", () => {
    const offenders = [];
    for (const file of agentFiles()) {
      const content = readAgent(file);
      if (effectiveCapability(content, "shell", SUPPLY_MUTATION_TARGET) === "granted") {
        offenders.push(`${file}: ${SUPPLY_MUTATION_TARGET}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the ignore probe with its holders", () => {
    const holders = agentFiles().filter(
      (file) => effectiveCapability(readAgent(file), "shell", IGNORE_PROBE_TARGET) === "granted"
    );
    expect(holders.sort()).toEqual(IGNORE_PROBE_HOLDERS);
  });

  it("keeps withheld read and echo verbs off the committer grant", () => {
    const offenders = shellAllows(readAgent("committer.md"))
      .map((r) => grantVerb(r.resource))
      .filter((verb) => COMMITTER_WITHHELD_VERBS.some((withheld) => namesVerb(verb, withheld)));
    expect(offenders).toEqual([]);
  });
});

// Dispatch-discipline anchors stay greppable in the overseer delegation docs:
// the fault-recovery pair names the rewrite and escalation rules, the shape
// trio names the dispatch contract, and the tone pair names the phrasing
// contract. Store-number close references stay out so a title-cited issue
// can never resolve to an unrelated store record.
// The Entry Point's first act follows the message it reads: a task specification
// initializes the lifecycle, while a critique addresses work the current phase has
// already produced and holds that phase open for amendment. The two facts below are
// the conduct rule's operative words, so the pin reads the region by heading and
// reds when either is hollowed out rather than when the surrounding wording moves.
const ENTRY_POINT_CONDUCT_FACTS = ["review-in-progress", "open for amendment"];

function missingEntryPointConductFacts(region) {
  return ENTRY_POINT_CONDUCT_FACTS.filter((fact) => !region.includes(fact));
}

describe("overseer dispatch-discipline anchors", () => {
  it("carries the fault-recovery anchors", () => {
    const overseer = readAgent("overseer.md");
    expect(overseer).toContain("rewrite-dont-stop");
    expect(overseer).toContain("escalate-with-exact-phase");
  });

  it("carries the dispatch-shape and phrasing anchors", () => {
    const overseer = readAgent("overseer.md");
    for (const anchor of ["WHAT-only", "diagnose-first", "cleanup-if-required", "expert-tone", "exact-issue-verbatim"]) {
      expect(overseer).toContain(anchor);
    }
  });

  it("cites issues by title without store-number close references", () => {
    const overseer = readAgent("overseer.md");
    expect(overseer).not.toContain("swarm/11");
    expect(overseer).not.toContain("swarm/12");
  });

  it("holds a critique open for amendment instead of opening a lifecycle", () => {
    const entryPoint = sectionBetween(readAgent("overseer.md"), "### Entry Point", "### Status Surface");
    expect(entryPoint, "overseer.md must carry the Entry Point section").not.toBe("");
    expect(missingEntryPointConductFacts(entryPoint), "the Entry Point states the critique conduct").toEqual([]);
    // Either fact carries the rule on its own, so a region hollowed of one is read
    // as the conduct rule's absence and the report names the word that left.
    for (const fact of ENTRY_POINT_CONDUCT_FACTS) {
      const hollowed = entryPoint.replace(fact, "");
      expect(missingEntryPointConductFacts(hollowed), `a region hollowed of ${fact} reds`).toEqual([fact]);
    }
  });
});

// The dispatcher's turn ends where nothing is left for it to send: no dispatch
// pending, and the next step a disk write another agent owes. A pending dispatch
// or a walk queue naming the next hop is work done in that same turn, and the
// queue settles that hop where a stop would otherwise ask permission — that
// difference is what the clause states, since a reader holding only the halt
// routes would end the turn at every hop boundary the queue already answers. The
// halt routes keep their own homes and wording, so this pin also reds if the
// Entry Point restates one of them.
const TURN_CRITERIA = [
  "turn ends when no dispatch is pending and the next step belongs to disk evidence another agent will write",
  "when a dispatch is pending or the authoritative walk queue names the next hop",
  "in that same turn and continue",
  "past a point that would otherwise stop to ask permission",
];
const HALT_ROUTE_PHRASES = [
  "Wait for user input before proceeding.",
  "hold while awaiting that override",
  "rewrite-dont-stop",
];

// Each halt route lives in the section that owns its procedure. An absence-only
// pin over the Entry Point kept the split but left a deleted route undetected,
// so the presence side reads each route in its own home beside that absence.
const HALT_ROUTE_HOMES = [
  {
    phrase: "Wait for user input before proceeding.",
    label: "Failure Handling wait route",
    read: (overseer) => sectionBetween(overseer, "### Failure Handling", "\n**Wrong-agent rejection**"),
  },
  {
    phrase: "hold while awaiting that override",
    label: "User pushback hold route",
    read: (overseer) => sectionBetween(overseer, "**User pushback**", "\n## Delegation Rules"),
  },
  {
    phrase: "rewrite-dont-stop",
    label: "Dispatch Discipline rewrite route",
    read: (overseer) => sectionBetween(overseer, "### Dispatch Discipline", "\n## Context Marker"),
  },
];

function haltRouteFindings(overseer) {
  const findings = [];
  for (const route of HALT_ROUTE_HOMES) {
    const home = route.read(overseer);
    if (!home) findings.push(`${route.label} section is missing`);
    else if (!home.includes(route.phrase)) findings.push(`${route.label} section does not state ${route.phrase}`);
  }
  return findings;
}

function entryPointRegion(overseer) {
  return sectionBetween(overseer, "### Entry Point", "### Status Surface");
}

function missingTurnCriteria(region) {
  return TURN_CRITERIA.filter((criterion) => !region.includes(criterion));
}

describe("entry-point turn criterion", () => {
  it("ends the turn on no pending dispatch and disk evidence another agent writes", () => {
    const region = entryPointRegion(readAgent("overseer.md"));
    expect(region, "overseer.md must carry the Entry Point section").not.toBe("");
    expect(region, "the Entry Point states where the turn ends").toContain(TURN_CRITERIA[0]);
  });

  it("continues in the same turn on a pending dispatch or a queue-named hop", () => {
    const region = entryPointRegion(readAgent("overseer.md"));
    expect(region, "the Entry Point names both continue conditions").toContain(TURN_CRITERIA[1]);
    expect(region, "the dispatch happens in that same turn").toContain(TURN_CRITERIA[2]);
  });

  it("lets the queue settle the step a stop would ask permission for", () => {
    const region = entryPointRegion(readAgent("overseer.md"));
    expect(region, "the queue carries the turn past a permission-seeking stop").toContain(TURN_CRITERIA[3]);
  });

  it("reds a region hollowed of any turn criterion", () => {
    const region = entryPointRegion(readAgent("overseer.md"));
    for (const criterion of TURN_CRITERIA) {
      expect(region, `the region must carry the criterion to strip: ${criterion}`).toContain(criterion);
      const hollowed = region.replace(criterion, "");
      expect(missingTurnCriteria(hollowed), `a region hollowed of ${criterion} reds`).toEqual([criterion]);
    }
  });

  it("keeps the conduct facts and the raw-request discriminator beside the clause", () => {
    const region = entryPointRegion(readAgent("overseer.md"));
    expect(missingEntryPointConductFacts(region), "the Entry Point states the critique conduct").toEqual([]);
    expect(region, "the raw-request discriminator stays stated").toMatch(TASK_SPECIFICATION);
    expect(region).toContain("would a downstream agent need these exact words to do its job");
    expect(unqualifiedCopySentences(region), "the clause states no unqualified copy demand").toEqual([]);
  });

  it("leaves each halt route in its own section", () => {
    const region = entryPointRegion(readAgent("overseer.md"));
    for (const phrase of HALT_ROUTE_PHRASES) {
      expect(region, `the Entry Point restates ${phrase}`).not.toContain(phrase);
    }
  });

  it("keeps each halt route present in its own section beside the Entry Point absence case", () => {
    const overseer = readAgent("overseer.md");
    expect(HALT_ROUTE_HOMES.map((route) => route.phrase), "every halted route has a home entry").toEqual(
      HALT_ROUTE_PHRASES
    );
    expect(haltRouteFindings(overseer), "each halt route stands in its own section").toEqual([]);
    const region = entryPointRegion(overseer);
    for (const route of HALT_ROUTE_HOMES) {
      expect(region, `the Entry Point leaves ${route.phrase} to its own section`).not.toContain(route.phrase);
    }
  });

  it("reds a halt route removed from its own section while the Entry Point stays free of it", () => {
    const overseer = readAgent("overseer.md");
    for (const route of HALT_ROUTE_HOMES) {
      const removed = overseer.replace(route.phrase, "the route");
      expect(removed, `overseer.md must carry ${route.phrase} to remove`).not.toEqual(overseer);
      expect(entryPointRegion(removed), `the Entry Point still leaves ${route.phrase} out`).not.toContain(
        route.phrase
      );
      expect(haltRouteFindings(removed), `a ${route.label} removed from its section reds`).toEqual([
        `${route.label} section does not state ${route.phrase}`,
      ]);
    }
  });
});

// The raw-request rule's axis is the kind of message, not its position: a task
// specification addressed to the swarm is copied verbatim, a discussion about
// process becomes its gist, and conduct or status messages are dispositions.
// Every site is read by section marker rather than by line number, so wording
// can move while the guard keeps holding. The issue-text rule (`exact-issue-
// verbatim`) is a different rule and lives outside these sections.
const VERBATIM_DEMAND = /verbatim|word for word|copy exactly/i;
const TASK_SPECIFICATION = /task specification/i;

function rawRequestSentences(text) {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function unqualifiedCopySentences(text) {
  return rawRequestSentences(text).filter(
    (sentence) => VERBATIM_DEMAND.test(sentence) && !TASK_SPECIFICATION.test(sentence)
  );
}

function sectionBetween(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  if (start === -1) return "";
  if (!endMarker) return text.slice(start);
  const end = text.indexOf(endMarker, start + startMarker.length);
  return end === -1 ? text.slice(start) : text.slice(start, end);
}

// The rationale comment immediately above a code anchor. A code anchor can
// repeat in the file, so a `preferMarker` selects the block that names the
// behaviour under guard.
function commentAbove(text, codeMarker, preferMarker) {
  const lines = text.split("\n");
  const isComment = (line) => line.trimStart().startsWith("//");
  const blocks = [];
  for (let anchor = 0; anchor < lines.length; anchor++) {
    if (!lines[anchor].includes(codeMarker)) continue;
    let start = anchor;
    while (start > 0 && isComment(lines[start - 1])) start--;
    const block = lines
      .slice(start, anchor)
      .filter(isComment)
      .map((line) => line.replace(/^\s*\/\/\s?/, ""))
      .join(" ")
      .trim();
    if (block) blocks.push(block);
  }
  if (preferMarker) {
    const preferred = blocks.find((block) => block.includes(preferMarker));
    if (preferred) return preferred;
  }
  return blocks[blocks.length - 1] || "";
}

function protocolGateSource() {
  return readRoot(join("plugins", "protocol-gate", "index.js"));
}

function rawIntentInjectionStrings() {
  return [...protocolGateSource().matchAll(/`(\[Protocol Gate\][^`]*)`/g)].map((match) => match[1]);
}

const RAW_REQUEST_SITES = [
  {
    id: "S1",
    file: "skills/template-intent/SKILL.md",
    text: () =>
      sectionBetween(readRoot(join("skills", "template-intent", "SKILL.md")), "<!-- Template has no decision points", "-->"),
  },
  {
    id: "S2",
    file: "skills/template-intent/SKILL.md",
    text: () =>
      sectionBetween(readRoot(join("skills", "template-intent", "SKILL.md")), "## Raw Request", "## Triage Notes"),
  },
  {
    id: "S3",
    file: "agents/overseer.md",
    text: () => sectionBetween(readAgent("overseer.md"), "### Entry Point", "### Status Surface"),
  },
  {
    id: "S4",
    file: "plugins/protocol-gate/phases.js",
    text: () => protocolPhases.PHASE_INSTRUCTIONS.INTENT,
  },
  {
    id: "S5",
    file: "plugins/protocol-gate/index.js",
    text: () => rawIntentInjectionStrings().find((string) => string.includes("Earliest user message")) || "",
  },
  {
    id: "S6",
    file: "plugins/protocol-gate/index.js",
    text: () =>
      rawIntentInjectionStrings().find((string) => string.includes("[Protocol Gate] Follow-up message")) || "",
  },
];

describe("raw-request discriminator", () => {
  it("states the three classes and the discriminating test at every site", () => {
    for (const site of RAW_REQUEST_SITES) {
      const text = site.text();
      expect(text, `${site.id} not found in ${site.file}`).not.toBe("");
      expect(text, site.id).toMatch(TASK_SPECIFICATION);
      expect(text, site.id).toMatch(/discussion with (?:the Overseer|you) about process|discussion about process/i);
      expect(text, site.id).toContain("Triage Notes");
      expect(text, site.id).toMatch(/disposition/i);
      expect(text, site.id).toContain("would a downstream agent need these exact words to do its job");
    }
  });

  it("demands a copy only inside the task-specification branch", () => {
    for (const site of RAW_REQUEST_SITES) {
      const text = site.text();
      expect(text, site.id).toMatch(VERBATIM_DEMAND);
      expect(unqualifiedCopySentences(text), site.id).toEqual([]);
      expect(text, site.id).not.toContain("Raw user request (verbatim)");
      expect(text, site.id).not.toContain("Do not paraphrase or summarize");
    }
  });

  it("keeps position a tie-breaker and lets a later message become the request", () => {
    for (const site of RAW_REQUEST_SITES) {
      expect(site.text(), site.id).toMatch(/tie-breaker/i);
    }
  });

  it("S7 states the semantic rule and carries no positional copy demand", () => {
    const rationale = commentAbove(protocolGateSource(), "if (phase === STATES.INTENT && sessionID)", "raw-intent injection");
    expect(rationale).not.toBe("");
    expect(rationale).toMatch(TASK_SPECIFICATION);
    expect(rationale).toMatch(/not its position|tie-breaker/i);
    expect(rationale).toContain("Triage Notes");
    expect(rationale).not.toMatch(/only entry 0/i);
    expect(unqualifiedCopySentences(rationale)).toEqual([]);
  });
});

// The issue-text rule is a different rule: a dispatch quotes the triggering
// issue word for word. It and its anchor stay byte-identical, so a global
// verbatim sweep can never be mistaken for the raw-request guard.
describe("issue-text verbatim anchor untouched", () => {
  const ISSUE_TEXT_SENTENCE =
    "Quote the triggering issue in exact-issue-verbatim form and cite it by title rather than number, so the scope carries the requester's words with no store-number close hazard.";

  it("keeps the issue-text sentence byte-identical", () => {
    expect(readAgent("overseer.md")).toContain(ISSUE_TEXT_SENTENCE);
  });

  it("keeps the dispatch-discipline anchor list byte-identical", () => {
    // Read the anchor array out of the guard that owns it, so the expected
    // list below cannot satisfy itself from this file's own text.
    const source = readRoot(join("tests", "config-guard.test.js"));
    const block = sectionBetween(source, 'it("carries the dispatch-shape and phrasing anchors"', "});");
    expect(block).not.toBe("");
    const match = block.match(/for \(const anchor of (\[[^\]]*\])\)/);
    expect(match).not.toBeNull();
    expect(match[1]).toBe(
      '["WHAT-only", "diagnose-first", "cleanup-if-required", "expert-tone", "exact-issue-verbatim"]'
    );
  });

  it("scopes the raw-request guard away from the issue-text rule", () => {
    // The sentence carries a verbatim demand and no task-specification token,
    // so only the section scope keeps the raw-request guard off it.
    expect(ISSUE_TEXT_SENTENCE).toMatch(/verbatim/i);
    expect(ISSUE_TEXT_SENTENCE).not.toMatch(TASK_SPECIFICATION);
    for (const site of RAW_REQUEST_SITES) {
      expect(site.text(), site.id).not.toContain("exact-issue-verbatim");
    }
  });
});

// Durable prose survives the scribe: lasting decisions live in the body,
// downstream trace stops at its source, and the commit hook stays scoped to
// the suite plus security lint.
describe("composed-docs durability", () => {
  it("states that durable content lives in the composed body", () => {
    expect(readAgent("scribe.md")).toContain("Durable content lives in the body");
  });

  it("honors the source stop-line when composing downstream", () => {
    expect(readAgent("scribe.md")).toContain("Downstream trace stops at the source");
  });

  it("keeps the commit hook scoped to the suite plus security lint", () => {
    const hook = readRoot(".githooks/pre-commit");
    expect(hook).toContain("npx vitest run");
    expect(hook).toContain("npx eslint -c eslint.security.config.mjs");
    expect(hook).not.toContain("knowledge");
  });
});

// The phase gate enforces a tool-id allowlist and advertises the same set back
// to the model. Both surfaces must derive from one table each — TOOL_ALLOWLIST
// for the phase-legal logical tools, TRANSPORT_TOOLS for the carriers
// (`execute` Code Mode, `subagent` delegation) the gate passes through without
// a phase decision of its own. A second in-tree copy of either set, or a
// per-site carve-out, re-opens the advertised-vs-enforced identity split this
// guard closes.
describe("protocol-gate tool-identity single source of truth", () => {
  const PHASE_NAMES = Object.keys(protocolPhases.STATES);

  it("declares the carrier and the delegator as the transport set", () => {
    expect(protocolPhases.TRANSPORT_TOOLS).toContain("execute");
    expect(protocolPhases.TRANSPORT_TOOLS).toContain("subagent");
  });

  it("derives admission from the transport set plus the phase allowlist", () => {
    for (const phase of PHASE_NAMES) {
      const allowed = protocolPhases.TOOL_ALLOWLIST[phase] || [];
      for (const tool of [...allowed, ...protocolPhases.TRANSPORT_TOOLS]) {
        expect(protocolPhases.admitTool(phase, tool), `${phase}:${tool}`).toBe(true);
      }
      // A transport tool is admitted in every phase without a phase decision.
      expect(protocolPhases.admitTool(phase, "execute"), `${phase}:execute`).toBe(true);
      expect(protocolPhases.admitTool(phase, "subagent"), `${phase}:subagent`).toBe(true);
    }
  });

  it("fails closed for a permitted and a forbidden inner tool per phase class", () => {
    // A permitted inner tool reaches the carrier's phase-legal set.
    expect(protocolPhases.admitTool("INTENT", "memory_search")).toBe(true);
    expect(protocolPhases.admitTool("EXPLORE", "memory_search")).toBe(true);
    // A phase-forbidden inner tool is refused rather than silently carried.
    expect(protocolPhases.admitTool("INTENT", "glob")).toBe(false);
    expect(protocolPhases.admitTool("EXPLORE", "read")).toBe(false);
    // An unknown id is refused — the predicate is allowlist-closed.
    expect(protocolPhases.admitTool("INTENT", "frobnicate")).toBe(false);
  });

  it("binds the memory_search advertisement to every phase allowlist", () => {
    const missing = PHASE_NAMES.filter((p) => !(protocolPhases.TOOL_ALLOWLIST[p] || []).includes("memory_search"));
    expect(missing).toEqual([]);
  });

  // The web family lives in the host's permission layer, not the phase layer:
  // this table polices and advertises for the overseer session only, and a
  // subagent's web call passes through to the host, where the role's ordered
  // grants and the configured search provider settle it without a prompt.
  // Admitting the family here would widen the overseer's phase surface for a
  // condition that never passed through this gate, so every entry stays free
  // of the ids and admission fails in every phase.
  it("keeps the web family out of every phase allowlist", () => {
    for (const phase of PHASE_NAMES) {
      const allowed = protocolPhases.TOOL_ALLOWLIST[phase] || [];
      expect(allowed, phase).not.toContain("webfetch");
      expect(allowed, phase).not.toContain("websearch");
      expect(protocolPhases.admitTool(phase, "webfetch"), `${phase}:webfetch`).toBe(false);
      expect(protocolPhases.admitTool(phase, "websearch"), `${phase}:websearch`).toBe(false);
    }
  });

  it("keeps the knowledge-gate memory_search hint emitted for every agent", () => {
    const knowledgeGate = readFileSync(join(ROOT, "plugins", "knowledge-gate", "index.js"), "utf8");
    expect(knowledgeGate).toContain("memory_search tool");
  });

  it("derives every gate decision from the tables — no per-site subagent carve-out", () => {
    const gate = readFileSync(join(ROOT, "plugins", "protocol-gate", "index.js"), "utf8");
    expect(gate).toContain("TRANSPORT_TOOLS");
    expect(gate).toContain("admitTool");
    // The three admission sites (permission.ask, tool.execute.before,
    // tool.definition) and the context adapter no longer branch on a literal
    // subagent comparison.
    expect(gate).not.toContain(`tool !== "subagent" && !allowedTools.includes(tool)`);
    expect(gate).not.toContain(`if (toolID === "subagent") return;`);
    expect(gate).not.toContain(`canonicalToolName(toolID) === "subagent"`);
  });
});

// The short-term note family is the durable carrier for in-flight state, and
// the knowledge-gate advertises its resume read to every agent on every call.
// The phase table and the gate's tool contract are separate surfaces, so this
// group binds them: a phase that admits the write but not the read strands the
// note, and a resume hint naming a channel no phase admits strands the agent.
describe("short-term memory family phase legality (swarm/67)", () => {
  const PHASE_NAMES = Object.keys(protocolPhases.STATES);
  const MEMORY_FAMILY = [
    "memory_note",
    "memory_note_read",
    "memory_notes_list",
    "memory_note_delete",
    "memory_search",
  ];

  function readKnowledgeGateSource() {
    return readFileSync(join(ROOT, "plugins", "knowledge-gate", "index.js"), "utf8");
  }

  function phasesMissing(family, allowlist) {
    return PHASE_NAMES.filter((p) => family.some((tool) => !(allowlist[p] || []).includes(tool)));
  }

  it("registers every family member against its schema in the knowledge-gate contract", () => {
    const source = readKnowledgeGateSource();
    const missing = MEMORY_FAMILY.filter((name) => !source.includes(`args: V2_SCHEMAS.${name}`));
    expect(missing).toEqual([]);
  });

  it("admits the whole family in every phase", () => {
    expect(phasesMissing(MEMORY_FAMILY, protocolPhases.TOOL_ALLOWLIST)).toEqual([]);
  });

  it("keeps the resume read phase-legal for the Overseer in every phase", () => {
    const notLegal = PHASE_NAMES.filter((p) => !protocolPhases.admitTool(p, "memory_note_read"));
    expect(notLegal).toEqual([]);
    // The hint names memory_note_read, so the phase table must admit the name
    // the hint instructs the agent to call.
    expect(readKnowledgeGateSource()).toContain("Read them with memory_note_read to resume in-flight state");
  });

  it("keeps SWARM able to write, read, and list a note — the cross-phase carrier", () => {
    for (const tool of ["memory_note", "memory_note_read", "memory_notes_list"]) {
      expect(protocolPhases.TOOL_ALLOWLIST.SWARM).toContain(tool);
    }
  });

  it("fails on the pre-fix state where no phase admitted the family", () => {
    const preFix = Object.fromEntries(
      PHASE_NAMES.map((p) => [p, (protocolPhases.TOOL_ALLOWLIST[p] || []).filter((t) => !MEMORY_FAMILY.includes(t))])
    );
    expect(phasesMissing(MEMORY_FAMILY, preFix)).toEqual(PHASE_NAMES);
  });

  it("fails when a single phase drops one family member", () => {
    const dropped = {
      ...protocolPhases.TOOL_ALLOWLIST,
      SWARM: protocolPhases.TOOL_ALLOWLIST.SWARM.filter((t) => t !== "memory_note_read"),
    };
    expect(phasesMissing(MEMORY_FAMILY, dropped)).toEqual(["SWARM"]);
  });
});

// The INTENT stop-edit boundary (swarm/57) has a behavioural half the plugin
// owns and a compliance half owned by the Overseer's own instructions. The
// boundary refusal points the agent at the recovery; these guards keep both
// halves greppable as prose and source drift — the three overseer section
// headings that carry the advance/stop rules, and the boundary-specific
// refusal text distinct from the generic wrong-phase message.
describe("INTENT stop-edit boundary (swarm/57)", () => {
  it("keeps the swarm/57 instruction sections in the overseer definition", () => {
    const overseer = readAgent("overseer.md");
    for (const heading of ["### Phase Transition Rules", "### Failure Handling", "### Dispatch Discipline"]) {
      expect(overseer, `overseer.md must carry the ${heading} section`).toContain(heading);
    }
  });

  it("raises a boundary-specific refusal naming the phase and the /phase INTENT recovery", () => {
    const gate = readFileSync(join(ROOT, "plugins", "protocol-gate", "index.js"), "utf8");
    expect(gate).toContain("INTENT BOUNDARY CLOSED");
    expect(gate).toContain("INTENT_BOUNDARY_CLOSED");
    expect(gate).toContain("/phase INTENT");
  });

  it("keeps the presence-based INTENT advance — the first intent-KD write is the boundary", () => {
    const gate = readFileSync(join(ROOT, "plugins", "protocol-gate", "index.js"), "utf8");
    // The non-override branch keeps the presence exemption: a session-matching
    // intent KD advances regardless of mtime. Reintroducing a freshness gate
    // here would re-open the write→stop stall the advance was added to close.
    expect(gate).toContain("presence exemption (a session-matching intent KD advances regardless of");
  });
});

// Under an override walk a hop advances on evidence the phase itself owns: its
// own KD-prefix artifact, written or edited at or after the hop's anchor. Both
// prose sites must name that artifact — the serial-execution bullet and the
// manual-override hop sentence — because a reader who learns only "evidence at
// or after the anchor" would take any fresh KD for a hop's evidence, while the
// gate accepts only the artifact the phase's prefix maps to. The three named
// exceptions and the anchor reversion stay stated beside the rule, so the hop
// sentence does not read as absolute against the CLEANUP identity check, the
// terminal SWARM verdict and the later-hop window the walk already carries.
const HOP_ARTIFACT_TERM = "the phase's own KD-prefix artifact";
const HOP_ARTIFACT_SYMBOL = "KD_TYPE_PREFIXES";

function phaseTransitionRegion(overseer) {
  return sectionBetween(overseer, "### Phase Transition Rules", "\n## Delegation Rules");
}

function serialExecutionBullet(overseer) {
  return sectionBetween(
    phaseTransitionRegion(overseer),
    "- **Serial execution**",
    "\n- **Verification failure**"
  );
}

function manualOverrideHopParagraph(overseer) {
  return sectionBetween(
    phaseTransitionRegion(overseer),
    "**Manual override**",
    "\nThat rule carries exactly three named exceptions"
  );
}

function exceptionParagraph(overseer) {
  return sectionBetween(
    phaseTransitionRegion(overseer),
    "That rule carries exactly three named exceptions",
    "\nAn omitted phase is skipped"
  );
}

function anchorReversionParagraph(overseer) {
  return sectionBetween(phaseTransitionRegion(overseer), "An omitted phase is skipped", "\nREPORT is the terminal hop");
}

function missingHopArtifactTerm(region) {
  return [HOP_ARTIFACT_TERM, HOP_ARTIFACT_SYMBOL].filter((term) => !region.includes(term));
}

describe("override-walk hop phase term", () => {
  const overseer = readAgent("overseer.md");
  const bullet = serialExecutionBullet(overseer);
  const hop = manualOverrideHopParagraph(overseer);
  const exceptions = exceptionParagraph(overseer);
  const reversion = anchorReversionParagraph(overseer);

  it("names the phase's own KD-prefix artifact in the serial-execution bullet", () => {
    expect(bullet, "overseer.md must carry the serial-execution bullet").not.toBe("");
    expect(missingHopArtifactTerm(bullet), "the bullet states which artifact advances a hop").toEqual([]);
  });

  it("names the phase's own KD-prefix artifact in the manual-override hop sentence", () => {
    expect(hop, "overseer.md must carry the manual-override hop paragraph").not.toBe("");
    expect(missingHopArtifactTerm(hop), "the hop sentence states which artifact completes a hop").toEqual([]);
  });

  it("reds either region hollowed of the phase-artifact term", () => {
    for (const [label, region] of [
      ["serial-execution bullet", bullet],
      ["manual-override hop sentence", hop],
    ]) {
      expect(region, `the ${label} must carry the term to strip`).toContain(HOP_ARTIFACT_TERM);
      const hollowed = region.split(HOP_ARTIFACT_TERM).join("evidence");
      expect(missingHopArtifactTerm(hollowed), `a ${label} hollowed of the term reds`).not.toEqual([]);
    }
  });

  it("keeps the three named exceptions, the anchor reversion and the DECOMPOSE dual gate stated", () => {
    expect(exceptions, "overseer.md must carry the exception paragraph").not.toBe("");
    expect(reversion, "overseer.md must carry the anchor-reversion paragraph").not.toBe("");
    for (const fact of [
      "E1 a terminal SWARM hop completes on the registry's completed verdict alone",
      "E2 the CLEANUP hop completes on the cleanup KD's identity",
      "E3 the REPORT terminal hop completes on arrival",
    ]) {
      expect(exceptions, `the exception paragraph must keep ${fact}`).toContain(fact);
    }
    expect(reversion, "the anchor reversion stays stated").toContain(
      "the anchor returns to the override instant so an artifact written earlier in the same walk still counts for a later hop"
    );
    expect(bullet, "the DECOMPOSE dual-KD gate stays stated").toContain(
      "dual-KD presence for DECOMPOSE, requiring the plan KD and a parseable milestone registry"
    );
  });
});

// The Committer's remit at the CLEANUP authoring site: the CLEANUP dispatch
// scope is Overseer-authored free text, so the remit clause lives in the
// Overseer definition where that scope is written — the git closeout belongs to
// the Committer, while gate and test execution belongs to the implementing and
// verifying agents. The pin reads the agent file and asserts the clause text is
// present, so a later edit that drops it fails the suite rather than silently
// re-opening the defect the clause closes.
describe("CLEANUP committer-remit clause (overseer scope authoring)", () => {
  it("keeps the git-closeout remit clause in the overseer CLEANUP guidance", () => {
    expect(readAgent("overseer.md"), "overseer.md must carry the committer-remit clause").toContain(
      "The CLEANUP scope covers the git closeout"
    );
  });

  it("keeps gate and test execution with the implementing and verifying agents", () => {
    expect(readAgent("overseer.md")).toContain(
      "gate and test execution stays with Artisan (implementation) and Inspector (verification)"
    );
  });
});

// The working-directory boundary: the swarm configuration carries no
// OS-specific or literal external path prefix, and every role keeps a blanket
// external-directory deny. The scan is grant-shaped and covers the agent
// permission blocks, the plugin sources and templates, the suites (bar this
// guard file, which hosts the predicate along with its injected negative
// fixtures), and the ground rules. Runtime transcripts under plugins/logs are
// excluded — they are log output, not configuration.
describe("working-directory boundary (no external literals)", () => {
  const SURFACE_SKIP = [join(ROOT, "plugins", "logs"), join(ROOT, "tests", "config-guard.test.js")];

  function surfaceFiles() {
    return [
      ...agentFiles().map((f) => join(AGENTS_DIR, f)),
      join(ROOT, "AGENTS.md"),
      ...sourceFilesRecursive(join(ROOT, "plugins"), [".js", ".json", ".md"], SURFACE_SKIP),
      ...sourceFilesRecursive(join(ROOT, "tests"), [".js", ".json"], SURFACE_SKIP),
    ];
  }

  it("keeps the boundary predicate catch the external grant shapes", () => {
    expect(hasExternalLiteral('    resource: "~/.local/share/opencode/log/*"')).toBe(true);
    expect(hasExternalLiteral('    resource: "/tmp/opencode/*"')).toBe(true);
    expect(hasExternalLiteral('{ "external_directory": { "~/.local/share/opencode/log/*": "allow" } }')).toBe(true);
    expect(hasExternalLiteral('    resource: "plugins/logs/**"')).toBe(false);
    expect(hasExternalLiteral('    expect(x).not.toContain("/tmp/opencode")')).toBe(false);
  });

  it("carries no external path literal outside the enumerated exception", () => {
    const offenders = [];
    for (const file of surfaceFiles()) {
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        if (!hasExternalLiteral(line)) return;
        if (EXTERNAL_LITERAL_EXCEPTIONS.some((ex) => line.includes(ex))) return;
        offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("carries no external path literal exception — the scratch surface is workspace-relative", () => {
    expect(EXTERNAL_LITERAL_EXCEPTIONS).toEqual([]);
    const holders = agentFiles().filter((f) => hasExternalLiteral(readAgent(f)));
    expect(holders).toEqual([]);
  });

  it("keeps a blanket external-directory deny with no allow in any role", () => {
    const offenders = [];
    for (const f of agentFiles()) {
      const ext = actionEntries(readAgent(f), "external_directory");
      if (!ext.some((e) => e.pattern === "*" && e.mode === "deny")) {
        offenders.push(`${f}: missing external_directory "*" deny`);
      }
      for (const e of ext) {
        if (e.mode === "allow") offenders.push(`${f}: external allow ${e.pattern}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(agentFiles()).toHaveLength(10);
  });

  it("leaves the Overseer docs-only scope unchanged", () => {
    const overseer = readAgent("overseer.md");
    const readAllows = actionEntries(overseer, "read").filter((e) => e.mode === "allow").map((e) => e.pattern);
    const globAllows = actionEntries(overseer, "glob").filter((e) => e.mode === "allow").map((e) => e.pattern);
    for (const p of [...readAllows, ...globAllows]) {
      expect(p.startsWith("knowledge/"), `${p} must stay in the docs scope`).toBe(true);
      expect(/^knowledge\/[a-z-]+\*\.md$/.test(p), `${p} must name one docs family`).toBe(true);
    }
    expect(overseerScopeFindings(overseer)).toEqual([]);
  });

  it("redirects external evidence requests to workspace-local targets in the project documentation", () => {
    // The ground rules carried this guidance until that layer stopped naming
    // repository paths. The architecture home is the layer that carries it now,
    // so the boundary rule keeps its stated remedy as well as its predicate.
    expect(readRoot("README.md")).toContain("the working directory is the boundary");
  });
});

// The advertised-vs-granted seam (A2): the phase layer advertises a tool by
// NAME while the acting agent's permission block grants it by RESOURCE SCOPE.
// The two derivations live in different files, so nothing but a guard keeps
// them in step — a phase that lists a resource-scoped tool must advertise that
// scope through TOOL_RESTRICTIONS, and the advertised scope must match what the
// agent is actually granted. The Overseer's docs-only glob reach is the
// by-design limit this binds; widening the grant to satisfy the advertisement
// is the failure mode, not the remedy.
const OVERSEER_GLOB_PHASES = Object.keys(protocolPhases.STATES).filter((p) =>
  (protocolPhases.TOOL_ALLOWLIST[p] || []).includes("glob")
);

function overseerGlobGrantPatterns() {
  return actionEntries(readAgent("overseer.md"), "glob")
    .filter((e) => e.mode === "allow")
    .map((e) => e.pattern);
}

// The resource tokens an advertised scope names. The binding reads the paths
// back out of the advertisement text instead of trusting its prose, so a
// dropped pattern and a widened one are both visible: the text carries no other
// dotted token, which makes the extraction unambiguous.
function advertisedScopeTokens(text) {
  return [...new Set(text.match(/[-A-Za-z0-9_.*\/]+\.[A-Za-z0-9]+/g) || [])].sort();
}

// Scope-level comparison of an advertised restriction table against a grant.
// Empty means every phase that advertises glob names exactly the granted
// resource set; a missing entry, a dropped pattern, or an extra one is drift.
function globScopeFindings(restrictions, grantPatterns) {
  const findings = [];
  const granted = [...grantPatterns].sort().join(", ");
  for (const phase of OVERSEER_GLOB_PHASES) {
    const advertised = restrictions[phase]?.glob;
    if (typeof advertised !== "string" || advertised.length === 0) {
      findings.push(`${phase}: glob is advertised with no scope`);
      continue;
    }
    const tokens = advertisedScopeTokens(advertised).sort().join(", ");
    if (tokens !== granted) {
      findings.push(`${phase}: advertised "${tokens}" != granted "${granted}"`);
    }
  }
  return findings;
}

describe("advertised-vs-granted seam — Overseer glob scope (A2)", () => {
  it("carries a glob restriction entry in every phase that advertises glob", () => {
    // Coverage, not mere presence: a partial table re-creates the asymmetry
    // that opened the seam. glob is listed everywhere except INTENT and REPORT,
    // where the tool is blocked outright and no scope is advertised.
    expect(OVERSEER_GLOB_PHASES).toHaveLength(10);
    expect(OVERSEER_GLOB_PHASES).not.toContain("INTENT");
    expect(OVERSEER_GLOB_PHASES).not.toContain("REPORT");
    const missing = OVERSEER_GLOB_PHASES.filter(
      (p) => typeof protocolPhases.TOOL_RESTRICTIONS[p]?.glob !== "string"
    );
    expect(missing).toEqual([]);
  });

  it("binds the advertised glob scope to the Overseer's granted glob scope", () => {
    const granted = overseerGlobGrantPatterns();
    expect(granted.length).toBeGreaterThan(0);
    for (const pattern of granted) {
      expect(pattern.startsWith("knowledge/"), `${pattern} must stay in the docs scope`).toBe(true);
    }
    expect(globScopeFindings(protocolPhases.TOOL_RESTRICTIONS, granted)).toEqual([]);
  });

  it("fails closed when an advertised scope drops, widens, or omits a granted pattern", () => {
    const granted = overseerGlobGrantPatterns();
    const live = protocolPhases.TOOL_RESTRICTIONS;
    const withSwarmGlob = (text) => ({ ...live, SWARM: { ...live.SWARM, glob: text } });
    // Advertised narrower than granted (a dropped pattern).
    expect(
      globScopeFindings(withSwarmGlob(`ONLY ${granted[0]} — docs-scoped`), granted)
    ).not.toEqual([]);
    // Advertised wider than granted (an extra resource).
    expect(
      globScopeFindings(
        withSwarmGlob(`ONLY ${granted.join(", ")}, src/*.ts — docs-scoped`),
        granted
      )
    ).not.toEqual([]);
    // No entry at all for a glob-advertising phase.
    expect(globScopeFindings({ ...live, SWARM: { read: "ONLY milestone registry KDs" } }, granted)).not.toEqual([]);
    // The grant narrowed without the advertisement following.
    expect(globScopeFindings(live, granted.slice(1))).not.toEqual([]);
  });

  it("advertises an allowed tool's scope through the generic restriction path", () => {
    // No per-tool branch: an allowlisted glob picks up its entry through the
    // same lookup read already uses, so a scope entry needs no index.js edit.
    const gate = readFileSync(join(ROOT, "plugins", "protocol-gate", "index.js"), "utf8");
    expect(gate).toContain("TOOL_RESTRICTIONS[phaseName]?.[toolID]");
    expect(gate).toContain("phase restriction: ${restriction}");
  });

  it("keeps the Overseer docs-only scope and its watchdog unchanged", () => {
    // The seam closes on the advertisement side; the grant itself stands.
    expect(overseerScopeFindings(readAgent("overseer.md"))).toEqual([]);
    for (const pattern of overseerGlobGrantPatterns()) {
      expect(pattern.startsWith("knowledge/"), `${pattern} must stay in the docs scope`).toBe(true);
    }
  });
});

// The read-side twin of the glob seam above, and the pin on the Overseer's
// status-only scope. The Overseer authors INTENT and REPORT KDs and tracks the
// milestone registry, so its reach is those three families: it reads back what
// it wrote and the record it dispatches from, and nothing else. The advertised
// classes and the parsed read grants are compared against each other in both
// directions, so advertisement and grant cannot drift apart: a class the
// definition's read capability cannot back breaks an advertisement that names
// it, and a parsed allow that backs no advertised class is reach granted for a
// phase that never asked for it.
const OVERSEER_READ_PHASES = Object.keys(protocolPhases.STATES).filter((p) =>
  (protocolPhases.TOOL_ALLOWLIST[p] || []).includes("read")
);

// Each advertisement names a resource class in prose, and the class is what the
// grant has to cover. The class entry names a concrete example artifact rather
// than the grant pattern, so the parsed definition's capabilities decide the
// match and a rule reframe leaves the seam green.
const READ_SCOPE_CLASSES = [
  { id: "intent KDs", scope: /ONLY intent KDs/i, target: OVERSEER_DOC_ARTIFACT_TARGETS.intent },
  {
    id: "milestone registry KDs",
    scope: /ONLY milestone registry KDs/i,
    target: OVERSEER_DOC_ARTIFACT_TARGETS.milestones,
  },
  { id: "report KDs", scope: /ONLY report KDs/i, target: OVERSEER_DOC_ARTIFACT_TARGETS.report },
];

function overseerReadGrantPatterns() {
  return actionEntries(readAgent("overseer.md"), "read")
    .filter((e) => e.mode === "allow")
    .map((e) => e.pattern);
}

// Whether one parsed read allow covers an advertised class's concrete artifact
// target. The resolver holds the modeled matching semantics, so the seam reads
// its verdict instead of re-deriving pattern matching beside it.
function readGrantCovers(pattern, target) {
  return (
    effectiveCapability(
      syntheticPermissionsDocument([{ action: "read", resource: pattern, effect: "allow" }]),
      "read",
      target
    ) === "granted"
  );
}

// Compared in both directions, because either one alone hides a failure: an
// advertised class the definition's read capability cannot back promises a
// read the host refuses, and a parsed allow that backs no advertised class is
// reach granted for a phase that never asked for it.
function readScopeFindings(restrictions, content) {
  const findings = [];
  const readAllows = actionEntries(content, "read")
    .filter((e) => e.mode === "allow")
    .map((e) => e.pattern);
  const required = [];
  for (const phase of OVERSEER_READ_PHASES) {
    const advertised = restrictions[phase]?.read;
    if (typeof advertised !== "string" || advertised.length === 0) {
      findings.push(`${phase}: read is advertised with no scope`);
      continue;
    }
    const backing = READ_SCOPE_CLASSES.find((klass) => klass.scope.test(advertised));
    if (!backing) {
      findings.push(`${phase}: advertised scope names no known resource class`);
      continue;
    }
    required.push(backing);
    if (effectiveCapability(content, "read", backing.target) !== "granted") {
      findings.push(`${phase}: advertised "${backing.id}" is not backed by ${backing.target}`);
    }
  }
  for (const pattern of readAllows) {
    if (!required.some((klass) => readGrantCovers(pattern, klass.target))) {
      findings.push(`grant carries ${pattern}, which no advertised read scope names`);
    }
  }
  return findings;
}

describe("advertised-vs-granted seam — Overseer status scope", () => {
  it("carries a read restriction entry in every phase that advertises read", () => {
    expect(OVERSEER_READ_PHASES).toEqual(["INTENT", "DECOMPOSE", "SWARM", "VERIFY", "REPORT"]);
    const missing = OVERSEER_READ_PHASES.filter(
      (phase) => typeof protocolPhases.TOOL_RESTRICTIONS[phase]?.read !== "string"
    );
    expect(missing).toEqual([]);
  });

  it("keeps every Overseer read allow inside the docs family scope", () => {
    const patterns = overseerReadGrantPatterns();
    expect(patterns.length).toBeGreaterThan(0);
    for (const pattern of patterns) {
      expect(pattern.startsWith("knowledge/"), `${pattern} must stay in the docs scope`).toBe(true);
      expect(/^knowledge\/[a-z-]+\*\.md$/.test(pattern), `${pattern} must name one docs family`).toBe(true);
    }
  });

  it("binds the advertised read scope to the Overseer's granted read scope", () => {
    expect(
      readScopeFindings(protocolPhases.TOOL_RESTRICTIONS, readAgent("overseer.md"))
    ).toEqual([]);
  });

  it("fails closed when the grant drops a pattern, adds one, or a phase loses its scope entry", () => {
    const live = protocolPhases.TOOL_RESTRICTIONS;
    const classPattern = (klass) => klass.target.replace(/-example.*\.md$/, "-*.md");
    const withGrants = (classes, extra = []) =>
      syntheticPermissionsDocument([
        { action: "read", resource: "*", effect: "deny" },
        ...classes.map((klass) => ({
          action: "read",
          resource: classPattern(klass),
          effect: "allow",
        })),
        ...extra.map((resource) => ({ action: "read", resource, effect: "allow" })),
      ]);
    const baseline = withGrants(READ_SCOPE_CLASSES);
    expect(readScopeFindings(live, baseline)).toEqual([]);
    // A dropped pattern: the grant narrowed without the advertisement following.
    expect(readScopeFindings(live, withGrants(READ_SCOPE_CLASSES.slice(1)))).not.toEqual([]);
    // A fourth pattern: reach the advertisements never asked for.
    expect(
      readScopeFindings(live, withGrants(READ_SCOPE_CLASSES, ["knowledge/spec-*.md"]))
    ).not.toEqual([]);
    // An advertised read with no scope entry behind it.
    expect(readScopeFindings({ ...live, SWARM: { glob: live.SWARM.glob } }, baseline)).not.toEqual([]);
    // The reach the narrowing removed: an impl or checkpoint pattern is now
    // unbacked, so re-adding either to the grant reds the seam.
    expect(
      readScopeFindings(live, withGrants(READ_SCOPE_CLASSES, ["knowledge/impl-*.md"]))
    ).not.toEqual([]);
  });

  it("states the status surface, the vocabulary and the read-back in the Overseer body", () => {
    const body = bodyRegion(readAgent("overseer.md"));
    expect(body).toContain("status surface");
    for (const noun of ["phase", "milestone state", "agent outcome", "succeeded", "failed"]) {
      expect(body.toLowerCase(), `the status vocabulary must name ${noun}`).toContain(noun);
    }
    expect(body).toMatch(/read from the dispatch result/);
    expect(body).toContain("read back the INTENT and REPORT KDs you author");
  });

  it("keeps phase scope, disk checks and plugin internals out of the body", () => {
    // The body states what the role tracks, never the gate mechanics behind it:
    // a phase-scope enumeration, a disk-check evidence model, a glob-scope
    // sentence or a plugin internal in this layer is a rule its reader cannot act
    // on. The four residue rows that carried these facts have their own entries
    // in `audit residue absent`; this case holds the rest of the class.
    const body = bodyRegion(readAgent("overseer.md"));
    for (const phrase of ["permitted in", "blocked in", "disk-check", "glob scope", "glob-scope"]) {
      expect(body, `the body must carry no "${phrase}"`).not.toContain(phrase);
    }
    expect(purityFindings(body, "agents/overseer.md")).toEqual([]);
  });

  it("keeps the Overseer docs-only scope and the glob seam unchanged", () => {
    // The read grant stays inside the docs scope, and the glob group's parsed
    // grant stays confined to the same docs family scope.
    const overseer = readAgent("overseer.md");
    expect(overseerScopeFindings(overseer)).toEqual([]);
    for (const pattern of overseerGlobGrantPatterns()) {
      expect(pattern.startsWith("knowledge/"), `${pattern} must stay in the docs scope`).toBe(true);
    }
  });
});

// Runtime transcripts under plugins/logs are produced by every lifecycle and
// are never configuration. Coverage is asked of git rather than inferred from
// the rule text: an anchored pattern, a negation or a later re-inclusion all
// change the answer, and only the matcher knows which. Status 1 means "not
// ignored"; any other outcome means git could not answer, which fails the
// guard instead of passing it, so a machine without git cannot turn a broken
// ignore set into a green run.
function gitIgnored(path, gitBinary = "git") {
  const result = spawnSync(gitBinary, ["check-ignore", "-q", path], { cwd: ROOT });
  if (result.error) {
    throw new Error(`git check-ignore ${path} could not run: ${result.error.message}`);
  }
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git check-ignore ${path} exited ${result.status}: ${String(result.stderr).trim()}`);
}

// Tracked paths under a directory, read from git rather than the working tree:
// an ignore rule leaves an already-tracked file tracked, so emptiness here is
// the assertion that the rule hides nothing the repository carries. `cwd` is a
// parameter because the answer is only falsifiable against a repository that
// does carry such a file, and a caller holding one must be able to say so.
function trackedUnder(dir, cwd = ROOT) {
  const result = spawnSync("git", ["ls-files", dir], { cwd });
  if (result.error) {
    throw new Error(`git ls-files ${dir} could not run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`git ls-files ${dir} exited ${result.status}: ${String(result.stderr).trim()}`);
  }
  return String(result.stdout).split("\n").filter(Boolean);
}

const LOGS_DIR = join("plugins", "logs");

describe("plugin logs ignore coverage", () => {
  // Probes are path strings, never created files: a created probe would make
  // the guard observe the suite's own output and leave residue in the directory
  // it is asserting about.
  it("ignores a probe path with an extension no rule names", () => {
    // Extension-independent by construction — the directory rule covers the
    // next artifact type without a new line, which the enumerated set could not
    // do and decayed twice by failing to.
    expect(gitIgnored(join(LOGS_DIR, "probe.xyz"))).toBe(true);
  });

  it("ignores the artifact shapes a run leaves behind", () => {
    for (const name of ["protocol-gate.log", "vitest.json", ".head-index.js"]) {
      expect(gitIgnored(join(LOGS_DIR, name)), `${name} must be ignored`).toBe(true);
    }
  });

  it("tracks nothing under the directory", () => {
    const tracked = trackedUnder(LOGS_DIR);
    expect(tracked, `tracked under ${LOGS_DIR}: ${tracked.join(", ")}`).toEqual([]);
  });

  it("leaves a path outside the directory unignored", () => {
    // The paired positive is what keeps this from being a tautology: the same
    // machinery answers true for a path the rule catches, so a false here is a
    // scope fact rather than a matcher that always answers no.
    expect(gitIgnored(join(LOGS_DIR, "probe.xyz"))).toBe(true);
    expect(gitIgnored(join("plugins", "probe-outside.txt"))).toBe(false);
  });

  it("carries no re-inclusion of a path inside the directory", () => {
    const negations = readRoot(".gitignore")
      .split("\n")
      .filter((line) => line.trim().startsWith("!plugins/logs"));
    expect(negations).toEqual([]);
  });

  it("states the directory rule and keeps the root log rule", () => {
    const lines = readRoot(".gitignore")
      .split("\n")
      .map((line) => line.trim());
    expect(lines).toContain("plugins/logs/");
    expect(lines).toContain("*.log");
    expect(lines).not.toContain("plugins/logs/*.status");
  });

  it("fails rather than skips when git cannot answer", () => {
    // A skip would let a machine without git report the ignore set as healthy.
    expect(() => gitIgnored(join(LOGS_DIR, "probe.xyz"), "git-absent-probe")).toThrow(/could not run/);
  });

  // The assertion above asks whether *this* repository tracks anything under
  // plugins/logs, which a repository that never tracked a file there satisfies
  // by construction — it cannot tell "the rule hides nothing" from "there is
  // nothing to hide". The pair below reads an index that does carry such a
  // file, so the helper's answer is falsifiable in both directions.
  describe("against a repository that tracks a file under the ignored directory", () => {
    let repo;

    // Setup fails loudly rather than leaving a half-built repository that would
    // make the assertions below red for a staging reason instead of the
    // helper's answer.
    const gitIn = (args) => {
      const result = spawnSync("git", args, { cwd: repo });
      if (result.error) {
        throw new Error(`git ${args.join(" ")} could not run: ${result.error.message}`);
      }
      if (result.status !== 0) {
        throw new Error(`git ${args.join(" ")} exited ${result.status}: ${String(result.stderr).trim()}`);
      }
      return String(result.stdout);
    };

    beforeAll(() => {
      repo = mkdtempSync(join(tmpdir(), "config-guard-tracked-"));
      gitIn(["init", "-q"]);
      writeFileSync(join(repo, ".gitignore"), "plugins/logs/\n");
      mkdirSync(join(repo, "plugins", "logs"), { recursive: true });
      writeFileSync(join(repo, "plugins", "logs", "probe.log"), "");
      // -f is required: the ignore rule written above would otherwise keep the
      // path out of the index, and the positive half would red for a staging
      // failure rather than for the helper's answer.
      gitIn(["add", "-f", "plugins/logs/probe.log"]);
    });

    afterAll(() => {
      rmSync(repo, { recursive: true, force: true });
    });

    it("reads the index of the repository it is handed, not this one", () => {
      // The fixture's own index is proven non-empty before the helper is asked
      // anything, so a failure below can only be the helper answering about a
      // different tree.
      expect(gitIn(["ls-files", LOGS_DIR]).split("\n").filter(Boolean)).toEqual([
        "plugins/logs/probe.log",
      ]);
      expect(trackedUnder(LOGS_DIR, repo)).toEqual(["plugins/logs/probe.log"]);
      // Without the negative half a helper that returned every tracked path in
      // the repository it was handed would pass the positive.
      expect(trackedUnder(join("plugins", "absent"), repo)).toEqual([]);
    });
  });
});

// The shipped config arrives as two tracked templates rather than one live
// file: the zen template carries the upstream default verbatim, the local
// template carries a machine-local provider setup written entirely from
// placeholder constants. A clone therefore holds no live config until its
// operator copies one template, and provider values stay on the machine that
// owns them. The contract below is the whitelist itself: each template must
// equal its declared structure exactly, so anything outside the declared
// shape — including any value an operator might later write into their own
// config — is unrepresentable in a passing template.
const ZEN_TEMPLATE = "opencode.json.zen.template";
const LOCAL_TEMPLATE = "opencode.json.local.template";

const AGENTS_DISABLED = {
  build: { disabled: true },
  plan: { disabled: true },
  general: { disabled: true },
  explore: { disabled: true },
  scout: { disabled: true },
};

const SHARED_SKELETON = {
  $schema: "https://opencode.ai/config.json",
  plugins: ["./plugins/protocol-gate", "./plugins/delegation-gate", "./plugins/knowledge-gate"],
  experimental: { subagent_depth: 2 },
  default_agent: "overseer",
  websearch: { provider: "random" },
  agents: AGENTS_DISABLED,
};

const ZEN_STRUCTURE = {
  ...SHARED_SKELETON,
  model: "opencode/deepseek-v4.1-flash-free",
};

const LOCAL_STRUCTURE = {
  ...SHARED_SKELETON,
  model: "local/local-model",
  compaction: { auto: true, buffer: 131072 },
  providers: {
    local: {
      name: "Local Provider",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://example.invalid/v1", apiKey: "REPLACE_ME" },
      models: {
        "local-model": { name: "Local Model", tool_call: true, reasoning: true },
      },
    },
  },
};

describe("config template guards", () => {
  it("tracks two config templates at the repo root, each parseable", () => {
    for (const name of [ZEN_TEMPLATE, LOCAL_TEMPLATE]) {
      expect(existsSync(join(ROOT, name)), `${name} must exist at the repo root`).toBe(true);
      expect(() => JSON.parse(readRoot(name))).not.toThrow();
    }
  });

  it("ships the zen template as its declared structure exactly", () => {
    expect(JSON.parse(readRoot(ZEN_TEMPLATE))).toEqual(ZEN_STRUCTURE);
  });

  it("ships the local template as its declared placeholder structure exactly", () => {
    expect(JSON.parse(readRoot(LOCAL_TEMPLATE))).toEqual(LOCAL_STRUCTURE);
  });

  it("settles the websearch provider so a granted search never prompts", () => {
    // The host opens a provider-selection prompt on the first search when no
    // provider is configured. Naming one in the shipped skeleton skips it;
    // "random" resolves from whatever providers the machine connects and needs
    // no key the repo could guess, so the prompt condition is removed for
    // every copy of either template.
    for (const name of [ZEN_TEMPLATE, LOCAL_TEMPLATE]) {
      expect(JSON.parse(readRoot(name)).websearch, name).toEqual({ provider: "random" });
    }
  });

  it("states the copy-step workflow in README and keeps it out of role bodies", () => {
    const gitSection = headingSection(readRoot("README.md"), "## The Git Contract");
    expect(gitSection).toContain(ZEN_TEMPLATE);
    expect(gitSection).toContain(LOCAL_TEMPLATE);
    expect(gitSection).toMatch(/copy one template to `opencode\.json`/);
    // README is the only prose surface allowed to name the live config: the
    // audience sweep that keeps role bodies project-neutral covers the
    // absence half, and this names the copy step itself.
    const liveConfig = /(?<![A-Za-z0-9_-])opencode\.json(?![A-Za-z0-9_-])/i;
    expect(liveConfig.test(readRoot("AGENTS.md")), "AGENTS.md must not name the live config").toBe(false);
    for (const file of agentFiles()) {
      expect(liveConfig.test(bodyRegion(readAgent(file))), `agents/${file} must not name the live config`).toBe(false);
    }
  });
});

// Coverage of the live-config ignore, asked of git at runtime like the plugin
// logs block above: the rule and the untracking must answer together, since an
// ignore rule over a still-tracked path changes nothing. The template pair is
// the scoped negative — the same matcher answers no for the paths the
// repository does ship, so the yes cannot be a wildcard.
describe("config-file ignore coverage", () => {
  it("ignores the live config", () => {
    expect(gitIgnored("opencode.json")).toBe(true);
  });

  it("tracks nothing at the live config path", () => {
    const tracked = trackedUnder("opencode.json");
    expect(tracked, `tracked at opencode.json: ${tracked.join(", ")}`).toEqual([]);
  });

  it("leaves both shipped templates unignored", () => {
    for (const name of [ZEN_TEMPLATE, LOCAL_TEMPLATE]) {
      expect(gitIgnored(name), `${name} must not be swallowed by the live-config rule`).toBe(false);
    }
  });

  it("states the live-config rule in .gitignore", () => {
    const lines = readRoot(".gitignore")
      .split("\n")
      .map((line) => line.trim());
    expect(lines).toContain("opencode.json");
  });

  it("fails rather than skips when git cannot answer", () => {
    expect(() => gitIgnored("opencode.json", "git-absent-probe")).toThrow(/could not run/);
  });
});

// Project-internal scratch: `.swarm/tmp/` is the single scratch surface, so its
// ignore rule is asked of git at runtime beside the rule text — an anchored
// pattern, a negation or a later re-inclusion changes the answer and only the
// matcher knows which. The sibling path under the parent directory is the
// scoped negative: the rule covers the scratch directory alone.
const SCRATCH_DIR = join(".swarm", "tmp");

describe("project-internal scratch ignore coverage", () => {
  it("reports the rule for a scratch probe path", () => {
    const result = spawnSync("git", ["check-ignore", "-v", join(SCRATCH_DIR, "probe")], { cwd: ROOT });
    expect(result.error, "git check-ignore -v must run").toBeUndefined();
    expect(result.status, "the scratch probe must be ignored").toBe(0);
    expect(String(result.stdout)).toContain(".gitignore");
    expect(String(result.stdout)).toContain(".swarm/tmp/");
  });

  it("states the scratch rule in .gitignore", () => {
    const lines = readRoot(".gitignore")
      .split("\n")
      .map((line) => line.trim());
    expect(lines).toContain(".swarm/tmp/");
  });

  it("tracks nothing under the scratch directory", () => {
    expect(trackedUnder(SCRATCH_DIR)).toEqual([]);
  });

  it("leaves a path outside the scratch directory unignored", () => {
    expect(gitIgnored(join(SCRATCH_DIR, "probe"))).toBe(true);
    expect(gitIgnored(join(".swarm", "probe-outside.txt"))).toBe(false);
  });
});

// The git-spawning legs wait on synchronous child processes whose runtime is
// what the environment owes them under concurrent agent git activity — these
// are correctness guards, so a framework-default wall-clock ceiling buys the
// repo nothing and gets crossed under load. The budget is therefore a chosen
// value at the single config site; this pin keeps it explicit so the suites
// never silently inherit an implicit default again.
describe("vitest timeout budget", () => {
  it("declares test and hook timeout budgets of thirty seconds at the config site", () => {
    const config = readRoot("vitest.config.mjs");
    expect(config, "vitest.config.mjs must state testTimeout explicitly").toMatch(/\btestTimeout:\s*30_000\b/);
    expect(config, "vitest.config.mjs must state hookTimeout explicitly").toMatch(/\bhookTimeout:\s*30_000\b/);
  });
});

// A rule names no technology stack. Verification gates are project-owned: a
// project declares them in its own manifests, task definitions and project
// documentation, so a rule that names one ecosystem's binary, command or
// manifest file reads as unrunnable in the next project. The sweep reads the
// prose body only — a shell grant necessarily names a concrete binary because
// the allowlist is prefix-based, so the permission block is mechanism and stays
// outside the rule surface.
describe("stack-neutral agent rules", () => {
  const MANIFEST_NAMES = /\b(?:Makefile|Cargo\.toml|package\.json|go\.mod|pyproject\.toml|pom\.xml)\b/g;
  const STACK_COMMAND =
    /\b(?:make|cargo|go|pip|npm|npx|yarn|pnpm|bun|cmake|pytest|mvn|gradle|dotnet|poetry|rustc)\s+(?:-{1,2}[\w-]+|build|test|check|clippy|fmt|vet|audit|install|verify|mod|get|ci|lint|metadata|lock|update|add|show|list|freeze|outdated)\b/g;
  const PACKAGE_MANAGER_RUN = /\b(?:npm|npx|yarn|pnpm|bun|poetry|uv)\s+(?:run|exec)\b/g;
  const SWEEP = [MANIFEST_NAMES, STACK_COMMAND, PACKAGE_MANAGER_RUN];

  // Matched fragments rather than a boolean: the failure message names what
  // tripped, so the repair site is visible from the run output alone.
  function stackTokens(text) {
    return SWEEP.flatMap((pattern) => text.match(pattern) ?? []);
  }

  function bodyOffenders() {
    return agentFiles()
      .map((name) => ({ name, tokens: stackTokens(bodyRegion(readAgent(name))) }))
      .filter((row) => row.tokens.length > 0)
      .map((row) => `${row.name}: ${row.tokens.join(", ")}`);
  }

  it("sweeps every agent prose body clean", () => {
    expect(bodyOffenders(), "agent rules naming a build system or its manifest").toEqual([]);
  });

  it("bites on a stack-specific rule injected into any agent body", () => {
    const injected = "Run the make build-wasm-tests target.";
    for (const name of agentFiles()) {
      const body = `${bodyRegion(readAgent(name))}\n${injected}`;
      expect(stackTokens(body), `${name} must be swept`).not.toEqual([]);
    }
  });

  it("bites on each command-shaped form a later edit would reintroduce", () => {
    for (const line of [
      "Run the make build-wasm-tests target.",
      "cargo test",
      "the build reads Cargo.toml",
      "npm audit",
      "go vet ./...",
    ]) {
      expect(stackTokens(line), `unmatched stack rule: ${line}`).not.toEqual([]);
    }
  });

  it("stays green on ordinary English and the generic stack phrase", () => {
    for (const line of [
      "make the test pass",
      "detect the tech stack",
      "the project's declared test command",
      "go through the dispatch fields",
      "the toolchain probe",
    ]) {
      expect(stackTokens(line), `false positive: ${line}`).toEqual([]);
    }
  });

  it("reads the rule text and never the permission block", () => {
    // Both directions in one file: the inspector's grants carry stack binaries,
    // and the sweep over that same file's body must not see them.
    const inspector = readAgent("inspector.md");
    expect(stackTokens(inspector).length, "the permission block carries grants").toBeGreaterThan(0);
    expect(stackTokens(bodyRegion(inspector))).toEqual([]);
  });

  it("states the declared-gate discovery method in the audit protocol", () => {
    const body = bodyRegion(readAgent("inspector.md"));
    expect(body).toContain("declares its verification gates");
    expect(body).toContain("declared-vs-run delta");
    expect(body).toContain("matching grant");
    expect(body).not.toContain("tech stack's");
  });
});

// A layer's audience decides what its prose may name. The ground rules reach
// every agent in every project and a role body reaches every project that role
// runs in, so a repo path, a plugin internal or this stack's tooling named there
// is one project's fact leaking into all of them. Matching is per whole token, so
// an ordinary English word that contains one stays clean, and each finding names
// the class, the token and the file.
const PURITY_CLASSES = [
  {
    id: "P1",
    label: "repo path",
    tokens: [
      "plugins/",
      "tests/",
      "agents/",
      "skills/",
      "opencode.json",
      "package.json",
      "service.json",
      "eslint.security.config.mjs",
      ".githooks",
      ".head-index",
      "README.md",
      "AGENTS.md",
      "eslint.config",
    ],
  },
  {
    id: "P2",
    label: "plugin internal",
    tokens: [
      "protocol-gate",
      "delegation-gate",
      "knowledge-gate",
      "TOOL_ALLOWLIST",
      "TOOL_RESTRICTIONS",
      "PHASE_INSTRUCTIONS",
      "admitTool",
      "checkAllMilestonesCheckedOff",
      "gateRecordEvent",
      "lifecycle.json",
      "WRONG_AGENT",
      "SAFETY_STUCK",
      "SAFETY_ESCAPE",
      "REOPEN_TARGET_INVALID",
      "VERDICT_MISSING",
      "STALE_PASS",
      "MISSING_STRUCTURED_FIELDS",
      "all-checked-off",
      "disk-advance",
    ],
  },
  {
    id: "P3",
    label: "stack tooling",
    tokens: ["vitest", "eslint", "npm", "npx", "pnpm", "yarn", "node", "pre-commit", "core.hooksPath"],
  },
];

// A whole-token match for one token: no letter, digit, underscore or hyphen
// bounded before it, and none after it when the token ends in one of those. A
// token ending in a separator (`plugins/`) keeps its tail open, because the
// path it names continues past the separator.
function purityPattern(token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tail = /\w$/.test(token) ? "(?![A-Za-z0-9_-])" : "";
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}${tail}`, "i");
}

// One finding per token that survived in the text, so a red run names the
// offending class, token and file rather than only a count.
function purityHits(text) {
  const hits = [];
  for (const klass of PURITY_CLASSES) {
    for (const token of klass.tokens) {
      if (purityPattern(token).test(text)) hits.push({ klass, token });
    }
  }
  return hits;
}

function purityFindings(text, file) {
  return purityHits(text).map(
    ({ klass, token }) => `${file} carries ${klass.id} ${klass.label} token "${token}"`
  );
}

// A rule stated for every project names no role of this swarm either. The role
// set is read from the definitions on disk, so a definition added later joins
// the sweep instead of leaving a name the pin never learned.
function roleNamePattern() {
  const forms = agentFiles().flatMap((file) => {
    const name = file.replace(/\.md$/, "");
    return [name, name.replace(/-/g, " ")];
  });
  return new RegExp(`(?<![A-Za-z0-9-])(?:${forms.join("|")})(?![A-Za-z0-9-])`, "i");
}

// Level-two section text, from its heading to the next one. An absent heading
// reads as an empty region, so a deleted section cannot pass by matching prose
// further down the file.
function headingSection(content, heading) {
  const start = content.indexOf(heading);
  if (start === -1) return "";
  const end = content.indexOf("\n## ", start + heading.length);
  return content.slice(start, end === -1 ? undefined : end);
}

// The skill ratchet's recorded baseline: each skill that names a forbidden
// token on the day the ratchet landed, with the tokens it already names. Growth
// is what fails here — a recorded token may stay, an unrecorded one reds, and a
// burn-down narrows the baseline without reddening it.
const SKILL_TOKEN_BASELINE = {
  "committer-checkpoint": ["protocol-gate"],
  "committer-cleanup": ["protocol-gate"],
  // The workspace-critical definition names the live config, the one repository
  // path the skill body carries.
  "committer-preflight": ["protocol-gate", "opencode.json"],
  "kd-system": ["protocol-gate"],
  "plan-validation-skill": ["node"],
  "resume-protocol": ["protocol-gate", "knowledge-gate"],
  "security-audit-skill": ["npm"],
  "template-analysis": ["protocol-gate"],
  "template-checkpoint": ["protocol-gate"],
  "template-cleanup": ["protocol-gate"],
  "template-composed": ["protocol-gate"],
  "template-exploration": ["protocol-gate"],
  "template-impl": ["protocol-gate"],
  "template-intent": ["protocol-gate"],
  "template-milestones": [
    "protocol-gate",
    "checkAllMilestonesCheckedOff",
    "SAFETY_STUCK",
    "SAFETY_ESCAPE",
  ],
  "template-plan": ["protocol-gate"],
  "template-preflight": ["protocol-gate"],
  "template-process": ["protocol-gate"],
  "template-report": ["protocol-gate"],
  "template-review": ["protocol-gate", "REOPEN_TARGET_INVALID", "npm"],
  "template-spec": ["protocol-gate"],
  "testing-skill": ["vitest"],
  "verification-gates": ["REOPEN_TARGET_INVALID", "npm"],
};

describe("audience purity", () => {
  // The ground rules carry no frontmatter, so the body region is the file.
  const groundRules = readRoot("AGENTS.md");

  // A role definition's body is the region an agent reads as its rules; the
  // metadata block above it is the entitlement layer, where a stack command is
  // a grant rather than a leaked fact.
  function agentBodySites() {
    return agentFiles().map((file) => [`agents/${file}`, bodyRegion(readAgent(file))]);
  }

  // Skill bodies load with the task rather than with the session, so each one
  // is swept whole: a skill has no entitlement layer to except.
  function skillBodySites() {
    return readdirSync(join(ROOT, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .map((name) => [`skills/${name}/SKILL.md`, readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf8")])
      .map(([site, content]) => [site, bodyRegion(content)]);
  }

  // A skill may keep what its baseline records and take nothing new: the
  // finding names the site and the class of the token it added.
  function ratchetFindings(sites) {
    const findings = [];
    for (const [site, text] of sites) {
      const skill = site.slice("skills/".length, site.indexOf("/SKILL.md"));
      const recorded = SKILL_TOKEN_BASELINE[skill] || [];
      for (const { klass, token } of purityHits(text)) {
        if (!recorded.includes(token)) {
          findings.push(`${site} carries an unrecorded ${klass.id} ${klass.label} token "${token}"`);
        }
      }
    }
    return findings;
  }

  it("sweeps the ground rules free of repo, plugin and stack facts", () => {
    expect(purityFindings(bodyRegion(groundRules), "AGENTS.md")).toEqual([]);
  });

  it("names the offending class, token and file for an injected token", () => {
    const samples = [
      ["P1", "Write the sweep output under `plugins/logs/`.", "plugins/"],
      ["P2", "The verdict comes from protocol-gate.", "protocol-gate"],
      ["P3", "Run `npx vitest` before dispatch.", "npx"],
    ];
    for (const [id, sentence, token] of samples) {
      const klass = PURITY_CLASSES.find((entry) => entry.id === id);
      const findings = purityFindings(`${bodyRegion(groundRules)}\n${sentence}\n`, "AGENTS.md");
      expect(findings).toContain(`AGENTS.md carries ${id} ${klass.label} token "${token}"`);
    }
  });

  it("keeps a token fragment inside an ordinary word clean", () => {
    // "nodes" holds "node": a sweep that matched fragments would red on
    // ordinary prose and earn its own deletion.
    expect(purityFindings("Every agent tracks the nodes it hands work to.", "AGENTS.md")).toEqual([]);
  });

  it("sweeps every role body free of repo, plugin and stack facts", () => {
    const findings = agentBodySites().flatMap(([site, text]) => purityFindings(text, site));
    expect(findings).toEqual([]);
  });

  it("exempts the metadata block and reads the body region alone", () => {
    // The block carries the grants, and a grant is a stack command this layer is
    // entitled to name. The split is what keeps the sweep from demanding the
    // grants be deleted to pass.
    const content = readAgent("analyzer.md");
    expect(purityFindings(content, "agents/analyzer.md")).not.toEqual([]);
    expect(purityFindings(bodyRegion(content), "agents/analyzer.md")).toEqual([]);
  });

  it("fails a role body that carries a repo, plugin or stack fact", () => {
    const body = bodyRegion(readAgent("analyzer.md"));
    const findings = purityFindings(`${body}\nThe plan is decided by plugins/protocol-gate.\n`, "agents/analyzer.md");
    expect(findings).toContain('agents/analyzer.md carries P1 repo path token "plugins/"');
    expect(findings).toContain('agents/analyzer.md carries P2 plugin internal token "protocol-gate"');

    const stackFindings = purityFindings(`${body}\nRun \`npx vitest\` before dispatch.\n`, "agents/analyzer.md");
    expect(stackFindings).toContain('agents/analyzer.md carries P3 stack tooling token "npx"');
    expect(stackFindings).toContain('agents/analyzer.md carries P3 stack tooling token "vitest"');
  });

  it("holds the skill ratchet at its recorded baseline", () => {
    expect(ratchetFindings(skillBodySites())).toEqual([]);
  });

  it("keys the baseline to the skills on disk", () => {
    const names = readdirSync(join(ROOT, "skills"));
    const phantom = Object.keys(SKILL_TOKEN_BASELINE).filter((name) => !names.includes(name));
    expect(phantom, "a baseline entry for a skill that no longer exists").toEqual([]);
  });

  it("admits a recorded skill token and fails an unrecorded one", () => {
    const recorded = ratchetFindings([
      ["skills/verification-gates/SKILL.md", "Run `npm audit` before the verdict."],
    ]);
    expect(recorded).toEqual([]);

    const narrowed = ratchetFindings([["skills/testing-skill/SKILL.md", "Detect the project's framework."]]);
    expect(narrowed, "a baseline token that stops appearing narrows the baseline").toEqual([]);

    const grown = ratchetFindings([["skills/testing-skill/SKILL.md", "The verdict comes from protocol-gate."]]);
    expect(grown).toContain(
      'skills/testing-skill/SKILL.md carries an unrecorded P2 plugin internal token "protocol-gate"'
    );

    const fresh = ratchetFindings([["skills/backend-skill/SKILL.md", "Run `npx vitest` before dispatch."]]);
    expect(fresh).toContain(
      'skills/backend-skill/SKILL.md carries an unrecorded P3 stack tooling token "npx"'
    );
    expect(fresh).toContain(
      'skills/backend-skill/SKILL.md carries an unrecorded P3 stack tooling token "vitest"'
    );
  });
});

// The layer policy's fact is the audience each layer reaches. It is asserted in
// the one layer that reaches maintainers alone, in the table's own order: a
// deleted row shifts its neighbours and a reassigned audience lands in another
// row, so both are visible without pinning the prose around them.
const LAYER_HEADING = "## Layers";
const AUDIENCE_ROWS = [
  { layer: "AGENTS.md", audience: /swarm method[\s\S]*every agent[\s\S]*every project/i },
  { layer: "agent definition body", audience: /rules exclusive to that role[\s\S]*every project/i },
  { layer: "agent definition frontmatter", audience: /entitlements[\s\S]*mechanism/i },
  { layer: "skill body", audience: /guidance that loads with the task/i },
  { layer: "README.md", audience: /this repository's architecture/i },
];

// Position-based parse of the layer table: the header row and the alignment row
// are the table's furniture, and every other three-cell row is one layer.
function layerRows(content) {
  return headingSection(content, LAYER_HEADING)
    .split("\n")
    .filter((line) => line.trim().startsWith("|"))
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim())
    )
    .filter((cells) => cells.length === 3 && cells[0] !== "Layer" && !/^:?-+:?$/.test(cells[0]))
    .map((cells) => ({
      layer: cells[0].replace(/`/g, ""),
      content: cells[1],
      audience: cells[2],
      text: `${cells[1]} ${cells[2]}`,
    }));
}

function audienceLayerFindings(readme, groundRules = readRoot("AGENTS.md")) {
  const rows = layerRows(readme);
  const findings = [];
  if (rows.length !== AUDIENCE_ROWS.length) {
    findings.push(`README layers table carries ${rows.length} rows, not ${AUDIENCE_ROWS.length}`);
  }
  AUDIENCE_ROWS.forEach((expected, index) => {
    const row = rows[index];
    if (!row) {
      findings.push(`README layers table omits row ${index + 1}: ${expected.layer}`);
      return;
    }
    if (row.layer !== expected.layer) {
      findings.push(`README layers table row ${index + 1} is "${row.layer}", not "${expected.layer}"`);
    }
    if (!expected.audience.test(row.text)) {
      findings.push(`README layers table row ${index + 1} reassigns the ${expected.layer} audience`);
    }
  });
  // The policy left the always-injected layer for this one; a placement section
  // reappearing in the ground rules is a second home for the same fact.
  if (/^##\s+Rule Placement\s*$/m.test(groundRules)) {
    findings.push("AGENTS.md carries a Rule Placement section again");
  }
  return findings;
}

describe("audience layers", () => {
  const readme = readRoot("README.md");

  it("states the five layers and the audience each one reaches, in order", () => {
    expect(audienceLayerFindings(readme)).toEqual([]);
    expect(layerRows(readme).map((row) => row.layer)).toEqual(AUDIENCE_ROWS.map((row) => row.layer));
  });

  it("fails when a layer row is deleted", () => {
    const deleted = readme.replace(/\n\| skill body \|.*\n/, "\n");
    expect(audienceLayerFindings(deleted)).toContain("README layers table carries 4 rows, not 5");
    expect(audienceLayerFindings(deleted)).toContain(
      'README layers table row 4 is "README.md", not "skill body"'
    );
  });

  it("fails when a row's audience is reassigned", () => {
    const reassigned = readme.replace(
      "| `AGENTS.md` | Swarm method | Binds every agent, in every project |",
      "| `AGENTS.md` | Swarm method | Reaches maintainers of this repository |"
    );
    expect(audienceLayerFindings(reassigned)).toContain(
      "README layers table row 1 reassigns the AGENTS.md audience"
    );
  });

  it("fails when a placement section returns to the ground rules", () => {
    const placement = `${readRoot("AGENTS.md")}\n## Rule Placement\n\nA rule lives in one layer.\n`;
    expect(audienceLayerFindings(readme, placement)).toContain(
      "AGENTS.md carries a Rule Placement section again"
    );
  });
});

// The rule-count principle advises whoever writes the next rule, so it belongs
// where maintainers read it. Stated in the ground rules it would spend always-on
// context on every agent to reach an audience of maintainers, so the guard holds
// it in the maintainer layer and keeps it from drifting back.
const FEWER_RULES_TOKEN = /\bFewer Rules\b/i;
const RULE_COUNT_FACTS = [
  { id: "the rule-count effect", pattern: /more rules degrade compliance/i },
  { id: "the focused-agent remedy", pattern: /focused agent/i },
  { id: "the refinement-loop remedy", pattern: /refinement loop/i },
];

function ruleCountFindings(maintainerLayer, groundRules) {
  const findings = [];
  if (FEWER_RULES_TOKEN.test(groundRules)) findings.push("AGENTS.md carries a Fewer Rules item");
  const guidance = headingSection(maintainerLayer, LAYER_HEADING);
  for (const fact of RULE_COUNT_FACTS) {
    if (!fact.pattern.test(guidance)) findings.push(`README maintenance guidance omits ${fact.id}`);
  }
  return findings;
}

describe("rule-count layering", () => {
  const groundRules = readRoot("AGENTS.md");
  const readme = readRoot("README.md");

  it("states the principle in the maintainer layer and not in the ground rules", () => {
    expect(ruleCountFindings(readme, groundRules)).toEqual([]);
  });

  it("fails when the item returns to the ground rules", () => {
    const restored = `${groundRules}\n- ⚠ Fewer Rules — More rules degrade compliance.\n`;
    expect(ruleCountFindings(readme, restored)).toEqual(["AGENTS.md carries a Fewer Rules item"]);
  });

  it("fails when the maintainer layer drops the principle", () => {
    const stripped = readme.replace(/more rules degrade compliance/gi, "rule count is a metric");
    expect(stripped).not.toEqual(readme);
    expect(ruleCountFindings(stripped, groundRules)).toContain(
      "README maintenance guidance omits the rule-count effect"
    );
  });
});

// README states facts the tree can disprove, so each one is compared against the
// source that owns it: the manifest names the scripts, the configuration names
// the plugin set, and the Inspector's body owns the gate runs. A finding names
// the fact that drifted, so the repair site is the README rather than the guard.
const GLOBAL_CONFIG_FACT = /global OpenCode config directory/i;
const README_ARCHITECTURE_SECTIONS = [
  ["plugin roles", "## Plugins Enforce the Architecture Structurally"],
  ["test run", "## Running the Tests"],
  ["security gate", "## Running the Security Gate"],
  ["debug logging", "## Debug Logging"],
  ["git contract", "## The Git Contract"],
];
const MOVED_GUIDANCE_FACTS = [
  ["the gitignored trees the search reaches", /node_modules\//],
  ["the log directory", /plugins\/logs\//],
  ["the explicit include for log files", /\*\.log/],
  ["the working-directory boundary", /working directory is the boundary/i],
];

function readmeFactsFindings({ readme, pkg, config, inspector }) {
  const findings = [];
  if (!GLOBAL_CONFIG_FACT.test(readme)) {
    findings.push("README does not state that this directory is the global OpenCode config directory");
  }

  const runSection = headingSection(readme, "## Running the Tests");
  for (const name of Object.keys(pkg.scripts || {})) {
    if (!runSection.includes(`\`${name}\``)) {
      findings.push(`README test-run section omits the "${name}" script package.json declares`);
    }
  }

  const pluginSection = headingSection(readme, "## Plugins Enforce the Architecture Structurally");
  for (const entry of config.plugins || []) {
    const name = entry.split("/").filter(Boolean).pop();
    if (!pluginSection.includes(name)) {
      findings.push(`README plugin-roles section omits the "${name}" plugin opencode.json loads`);
    }
  }

  const gitSection = headingSection(readme, "## The Git Contract");
  if (!/\bInspector\b/.test(gitSection)) {
    findings.push("README git contract does not assign manual gate runs to the Inspector");
  }
  if (!inspector.includes("declares its verification gates")) {
    findings.push("agents/inspector.md no longer states that it runs the declared gates");
  }

  for (const [id, heading] of README_ARCHITECTURE_SECTIONS) {
    if (headingSection(readme, heading) === "") {
      findings.push(`README carries no ${id} section`);
    }
  }
  for (const [id, pattern] of MOVED_GUIDANCE_FACTS) {
    if (!pattern.test(readme)) findings.push(`README omits the moved investigation guidance: ${id}`);
  }
  return findings;
}

describe("README facts", () => {
  const readme = readRoot("README.md");
  const pkg = JSON.parse(readRoot("package.json"));
  const config = JSON.parse(readRoot(ZEN_TEMPLATE));
  const inspector = readAgent("inspector.md");
  const findingsFor = (overrides = {}) =>
    readmeFactsFindings({ readme, pkg, config, inspector, ...overrides });

  it("states the global-config fact, the moved guidance and the architecture sections", () => {
    expect(findingsFor()).toEqual([]);
  });

  it("fails when the global-config statement is missing", () => {
    const edited = readme.replace(/global OpenCode config directory/gi, "configuration directory");
    expect(findingsFor({ readme: edited })).toContain(
      "README does not state that this directory is the global OpenCode config directory"
    );
  });

  it("fails when a declared script goes unstated", () => {
    const edited = readme.replace("`prepare`", "`setup`");
    expect(findingsFor({ readme: edited })).toContain(
      'README test-run section omits the "prepare" script package.json declares'
    );
  });

  it("fails when a loaded plugin goes unnamed", () => {
    const edited = readme.replace("**knowledge-gate**", "**issue surfacing**");
    expect(findingsFor({ readme: edited })).toContain(
      'README plugin-roles section omits the "knowledge-gate" plugin opencode.json loads'
    );
  });

  it("fails when the git contract hands manual gate runs to another role", () => {
    const edited = readme.replace(
      "manual gate runs belong to the Inspector",
      "manual gate runs belong to the Committer"
    );
    expect(findingsFor({ readme: edited })).toContain(
      "README git contract does not assign manual gate runs to the Inspector"
    );
  });

  it("fails when the moved investigation guidance leaves", () => {
    const edited = readme.replace("`node_modules/`", "the dependency tree");
    expect(findingsFor({ readme: edited })).toContain(
      "README omits the moved investigation guidance: the gitignored trees the search reaches"
    );
  });

  it("fails when an architecture section is deleted", () => {
    const edited = readme.replace("## Plugins Enforce the Architecture Structurally", "## Plugins");
    expect(findingsFor({ readme: edited })).toContain("README carries no plugin roles section");
  });

  it("fails when the layer table loses a row", () => {
    const edited = readme.replace(/\n\| skill body \|.*\n/, "\n");
    expect(audienceLayerFindings(edited)).not.toEqual([]);
  });

  it("compares each fact against the source that owns it", () => {
    // The sources drifting is the other half: a new script, a new plugin or a
    // gate-less Inspector body makes the README stale without touching it.
    const widened = { ...pkg, scripts: { ...pkg.scripts, coverage: "vitest run --coverage" } };
    expect(findingsFor({ pkg: widened })).toContain(
      'README test-run section omits the "coverage" script package.json declares'
    );

    const grown = { ...config, plugins: [...config.plugins, "./plugins/new-gate"] };
    expect(findingsFor({ config: grown })).toContain(
      'README plugin-roles section omits the "new-gate" plugin opencode.json loads'
    );

    const narrowed = inspector.replace(
      "The project declares its verification gates in its own manifests, task definitions and project documentation.",
      "The project declares its gates."
    );
    expect(findingsFor({ inspector: narrowed })).toContain(
      "agents/inspector.md no longer states that it runs the declared gates"
    );
  });
});

// The narrowing rule every entitlement change follows: a claim broader than the
// privilege behind it narrows to that privilege. The pin holds the rule's facts
// as normalized tokens, and holds the section free of names — no role, file or
// tool — because the rule is method shared by every project rather than a fact
// about this one.
const GOVERNING_HEADING = "## Governing Disposition";
const GOVERNING_FACTS = [
  { id: "the mismatch", pattern: /a mismatch between a broad claim and a narrow entitlement/i },
  { id: "the narrowing direction", pattern: /resolves by narrowing the broad side/i },
  { id: "the three broad sides", pattern: /expertise[\s\S]+advertisement[\s\S]+executor check/i },
  { id: "the entitlement as the boundary", pattern: /to the entitlement/i },
  { id: "privilege held in place", pattern: /privilege does not grow to meet a claim/i },
];

function governingFindings(content) {
  const section = headingSection(content, GOVERNING_HEADING);
  if (section === "") return ["AGENTS.md carries no Governing Disposition section"];
  const findings = GOVERNING_FACTS.filter((fact) => !fact.pattern.test(section)).map(
    (fact) => `AGENTS.md Governing Disposition is missing ${fact.id}`
  );
  return [...findings, ...purityFindings(section, "AGENTS.md Governing Disposition")];
}

describe("governing disposition", () => {
  const groundRules = readRoot("AGENTS.md");

  it("states the narrowing rule between dispatch shaping and focused execution", () => {
    expect(governingFindings(groundRules)).toEqual([]);
    const order = ["## Delegation Integrity", GOVERNING_HEADING, "## Focused Execution"].map((heading) =>
      groundRules.indexOf(heading)
    );
    expect(order.every((index) => index >= 0), "all three headings must be present").toBe(true);
    expect(order, "the rule reads where a rule about placement used to sit").toEqual(
      [...order].sort((a, b) => a - b)
    );
  });

  it("fails when the section is removed", () => {
    expect(governingFindings(groundRules.replace(GOVERNING_HEADING, "## Disposition Notes"))).not.toEqual([]);
  });

  it("fails when the direction reverses", () => {
    const widened = groundRules.replace(
      "resolves by narrowing the broad side",
      "resolves by widening the narrow side"
    );
    expect(governingFindings(widened)).not.toEqual([]);
  });

  it("fails when privilege grows to meet a claim", () => {
    const grown = groundRules.replace(
      "Privilege does not grow to meet a claim",
      "Privilege grows to meet a claim"
    );
    expect(governingFindings(grown)).not.toEqual([]);
  });

  it("names no role, file or tool in the rule", () => {
    const section = headingSection(groundRules, GOVERNING_HEADING);
    expect(roleNamePattern().test(section), "the rule binds every project").toBe(false);
    expect(roleNamePattern().test(`${section}\nThe Artisan narrows its claim.`), "a named role must red").toBe(
      true
    );
    expect(purityFindings(section, "AGENTS.md Governing Disposition")).toEqual([]);
  });
});

// The compound-command rule reaches every role that runs a shell, so the
// always-injected layer states the invariant alone: the failure mode, the
// recovery and the outcome. An ordering of alternatives that depends on which
// grants a caller holds belongs beside those grants, and the example that names
// one role's evasion belongs in that role's own definition — a rule stated for
// every project names no role of this swarm.
const COMPOUND_ITEM = "⚠ Compound Commands";
const COMPOUND_FACTS = [
  { id: "the segment-allowlist invariant", pattern: /passes iff every segment is allowlisted/ },
  { id: "the denial naming the command", pattern: /denial is feedback about the named command/ },
  { id: "the scoped segment isolated and re-run", pattern: /isolate the scoped segment by re-running each segment alone/ },
  { id: "the directory passed through workdir", pattern: /`workdir` parameter/ },
  { id: "the dedicated-tool outcome", pattern: /dedicated tool instead of shell/ },
];
const COMPOUND_LADDER = ["idiomatic target family", "role's runners", "where held"];

// The prohibition the ground rules cannot carry: a role's own definition is
// where its restrictions read as that role's. The doctrine itself lives on the
// always-injected layer, so the role's fact is the refusal sentence as written
// — the route this role will not take, not the wall the ground rules describe.
const OVERSEER_BYPASS_FACTS = [
  {
    id: "the subagent route it refuses",
    pattern: /routing that read or write through a subagent spends a grant that is not yours/,
  },
];

function compoundRuleFindings(groundRules, overseerBody = bodyRegion(readAgent("overseer.md"))) {
  const findings = [];
  if (roleNamePattern().test(groundRules)) findings.push("AGENTS.md names a role");
  const item = groundRules.split("\n").find((line) => line.includes(COMPOUND_ITEM));
  if (!item) {
    findings.push(`AGENTS.md carries no "${COMPOUND_ITEM}" item`);
  } else {
    for (const fact of COMPOUND_FACTS) {
      if (!fact.pattern.test(item)) findings.push(`the compound-command item is missing ${fact.id}`);
    }
    for (const phrase of COMPOUND_LADDER) {
      if (item.includes(phrase)) {
        findings.push(`the compound-command item orders a per-role alternative ("${phrase}")`);
      }
    }
  }
  for (const fact of OVERSEER_BYPASS_FACTS) {
    if (!fact.pattern.test(overseerBody)) findings.push(`agents/overseer.md is missing ${fact.id}`);
  }
  return findings;
}

describe("compound-command layering", () => {
  const groundRules = readRoot("AGENTS.md");

  it("states the invariant on the always-injected layer and the prohibition in the role definition", () => {
    expect(compoundRuleFindings(groundRules)).toEqual([]);
  });

  it("fails when the item is deleted", () => {
    expect(compoundRuleFindings(groundRules.replace(COMPOUND_ITEM, "⚠ Shell Calls"))).toContain(
      `AGENTS.md carries no "${COMPOUND_ITEM}" item`
    );
  });

  it("fails when a role name returns to the ground rules", () => {
    const named = `${groundRules}\nThe Artisan narrows its claim.\n`;
    expect(compoundRuleFindings(named)).toContain("AGENTS.md names a role");
  });

  it("fails when a per-role alternative ladder returns", () => {
    const laddered = groundRules.replace(
      "and report each attempted command",
      "and take the caller's idiomatic target family where held, then report each attempted command"
    );
    expect(laddered).not.toEqual(groundRules);
    expect(compoundRuleFindings(laddered)).not.toEqual([]);
  });

  it("fails when the role definition drops the prohibition", () => {
    const body = bodyRegion(readAgent("overseer.md"));
    const stripped = body.replace(
      /routing that read or write through a subagent spends a grant that is not yours to reach past your scope/,
      "routing that read or write through any other route"
    );
    expect(stripped).not.toEqual(body);
    expect(compoundRuleFindings(readRoot("AGENTS.md"), stripped)).not.toEqual([]);
  });
});

// The report is a status delivery: it states what the lifecycle reached and who
// produced what, and it points at the artifacts instead of restating them. The
// template is the shape a report is written into, so its sections are the
// contract; the two prose sites that instruct the report are measured by the
// same token list, because an instruction asking for a narrative undoes the
// template it renders into.
const REPORT_TEMPLATE = join("skills", "template-report", "SKILL.md");
const REPORT_STATUS_SECTIONS = ["## Lifecycle Result", "## Agent Outcomes", "## References", "## Correction"];

// The rule the two sources that assemble a report must both state: the list
// is built from the KDs the lifecycle put on disk, every entry is checked to
// resolve there before the write completes, and a slot with no artifact
// behind it is omitted rather than filled from the template's phase
// sequence. Measured in the template's References section and in the phase
// instruction — the Overseer bullet is neither, so the clause is not
// demanded of it.
const REPORT_REFERENCE_RULE = [
  { id: "the list built from the lifecycle's KDs on disk", pattern: /lifecycle's KDs on disk/ },
  { id: "the resolution check for every entry", pattern: /resolve on\s+disk/ },
  { id: "the existence check before the write completes", pattern: /existence[- ]check/ },
  { id: "the unproduced slot kept out of the list", pattern: /stays out of the list/ },
];

// Facts a section owns. A heading that survives with its fact deleted is the
// narrowing this list detects: the section would still render, and the report
// would say nothing.
const REPORT_TEMPLATE_FACTS = [
  { id: "the phase reached", section: "## Lifecycle Result", pattern: /phase reached/i },
  {
    id: "the milestone total, checked-off and failed counts",
    section: "## Lifecycle Result",
    pattern: /milestones[\s\S]*total[\s\S]*checked[- ]off[\s\S]*failed/i,
  },
  { id: "the session", section: "## Lifecycle Result", pattern: /\bsession\b/i },
  { id: "the generation", section: "## Lifecycle Result", pattern: /\bgeneration\b/i },
  { id: "the phase column", section: "## Agent Outcomes", pattern: /\bphase\b/i },
  { id: "the agent column", section: "## Agent Outcomes", pattern: /\bagent\b/i },
  { id: "the outcome vocabulary", section: "## Agent Outcomes", pattern: /succeeded[\s\S]*failed/i },
  { id: "the artifact KD path column", section: "## Agent Outcomes", pattern: /artifact KD path/i },
  { id: "the composed KD pointer", section: "## References", pattern: /composed/i },
  { id: "the review KD pointer", section: "## References", pattern: /review/i },
  { id: "the process KD pointer", section: "## References", pattern: /process/i },
  { id: "the intent KD pointer", section: "## References", pattern: /intent/i },
  ...REPORT_REFERENCE_RULE.map((fact) => ({ ...fact, section: "## References" })),
];

// Text that asks for a synthesis rather than a status. Matched as a normalized
// substring so a re-cased or reflowed copy still names the retired instruction.
const REPORT_SYNTHESIS_PHRASES = [
  "what was built",
  "what changed",
  "acceptance criteria",
  "summarizing lifecycle results",
];

// The shape both instructing sites state: the three status sections' facts in
// prose. Hyphens read as spaces, so "checked-off" and "checked off" are one
// token and a reworded copy is still measured.
const REPORT_SHAPE_TOKENS = [
  "phase reached",
  "milestones",
  "checked off",
  "succeeded",
  "failed",
  "agent outcomes",
  "artifact kd path",
  "references",
  "composed",
  "review",
  "process",
  "intent",
];

function normalizeReportProse(text) {
  return text.toLowerCase().replace(/[-–—]/g, " ").replace(/\s+/g, " ");
}

function reportSynthesisFindings(text, site) {
  const normalized = normalizeReportProse(text);
  return REPORT_SYNTHESIS_PHRASES.filter((phrase) => normalized.includes(normalizeReportProse(phrase))).map(
    (phrase) => `${site} still asks for "${phrase}"`
  );
}

function reportTemplateFindings(content) {
  const findings = [];
  for (const heading of REPORT_STATUS_SECTIONS) {
    if (headingSection(content, heading) === "") findings.push(`report template omits ${heading}`);
  }
  for (const fact of REPORT_TEMPLATE_FACTS) {
    const section = headingSection(content, fact.section);
    if (section !== "" && !fact.pattern.test(section)) {
      findings.push(`report template ${fact.section} omits ${fact.id}`);
    }
  }
  return [...findings, ...reportSynthesisFindings(content, "report template")];
}

function reportInstructionFindings(text, site) {
  const normalized = normalizeReportProse(text);
  const missing = REPORT_SHAPE_TOKENS.filter((token) => !normalized.includes(token)).map(
    (token) => `${site} omits ${token}`
  );
  return [...missing, ...reportSynthesisFindings(text, site)];
}

// The reference rule measured against one instructing source on its own, so a
// clause the Overseer bullet was never pinned to is not dragged in with it.
function reportReferenceFindings(text, site) {
  return REPORT_REFERENCE_RULE.filter((fact) => !fact.pattern.test(text)).map(
    (fact) => `${site} omits ${fact.id}`
  );
}

// The Overseer's phase-12 bullet, sliced from the body so a sentence elsewhere
// in the file cannot satisfy the shape on its behalf.
const OVERSEER_REPORT_BULLET = /^- \*\*Phase 12 \(REPORT\)\*\*:.*$/m;

function overseerReportBullet(content = readAgent("overseer.md")) {
  const match = bodyRegion(content).match(OVERSEER_REPORT_BULLET);
  return match ? match[0] : "";
}

function reportProseSites() {
  return [
    ["the Overseer REPORT bullet", () => overseerReportBullet()],
    ["the REPORT phase instruction", () => protocolPhases.PHASE_INSTRUCTIONS.REPORT],
  ];
}

describe("report status delivery", () => {
  const template = readRoot(REPORT_TEMPLATE);

  it("carries the status sections, each with the facts it owns", () => {
    expect(reportTemplateFindings(template)).toEqual([]);
  });

  it("fails when a status section is deleted", () => {
    for (const heading of REPORT_STATUS_SECTIONS) {
      expect(reportTemplateFindings(template.replace(heading, "")), `${heading} must be pinned`).not.toEqual(
        []
      );
    }
  });

  it("fails when a section survives without its facts", () => {
    const hollow = template.replace(/Artifact KD path/g, "Outcome");
    expect(reportTemplateFindings(hollow)).toEqual([
      "report template ## Agent Outcomes omits the artifact KD path column",
    ]);
  });

  it("fails when ## What Changed is restored", () => {
    const restored = template.replace(
      "## References",
      "## What Changed\n\n- {{file}} — {{change}}\n\n## References"
    );
    expect(reportTemplateFindings(restored)).toContain('report template still asks for "what changed"');
  });

  it("fails when What was built, at a high level is restored", () => {
    const restored = template.replace(
      "## Lifecycle Result",
      "## Summary\n\n{{What was built, at a high level}}\n\n## Lifecycle Result"
    );
    expect(reportTemplateFindings(restored)).toContain('report template still asks for "what was built"');
  });

  it("states the same shape in the Overseer bullet and the REPORT phase instruction", () => {
    for (const [site, read] of reportProseSites()) {
      expect(reportInstructionFindings(read(), site)).toEqual([]);
    }
  });

  it("fails when the phase instruction keeps asking for a synthesis", () => {
    const retired = `Write a report KD summarizing lifecycle results. Include any corrections from the lifecycle.`;
    expect(reportInstructionFindings(retired, "instruction")).toContain(
      'instruction still asks for "summarizing lifecycle results"'
    );
  });

  it("fails when the Overseer bullet drops the outcome vocabulary", () => {
    const narrowed = overseerReportBullet().replace("succeeded", "completed");
    expect(reportInstructionFindings(narrowed, "bullet")).not.toEqual([]);
  });

  it("scopes each site to its own text", () => {
    // The template's status sections must not satisfy the prose sites: a report
    // written into the template while both instructions still ask for prose is
    // the drift this separation detects.
    expect(reportInstructionFindings(REPORT_STATUS_SECTIONS.join("\n"), "bare headings")).not.toEqual([]);
  });

  it("states the reference rule in the phase instruction", () => {
    expect(reportReferenceFindings(protocolPhases.PHASE_INSTRUCTIONS.REPORT, "the REPORT phase instruction")).toEqual(
      []
    );
  });

  it("fails when a source drops the reference rule", () => {
    const dropRuleLead = (text) => text.replace(/Build the list from the lifecycle's KDs on disk/, "");
    const hollowTemplate = dropRuleLead(template);
    expect(hollowTemplate).not.toEqual(template);
    expect(reportTemplateFindings(hollowTemplate)).toContain(
      "report template ## References omits the list built from the lifecycle's KDs on disk"
    );
    const hollowInstruction = dropRuleLead(protocolPhases.PHASE_INSTRUCTIONS.REPORT);
    expect(hollowInstruction).not.toEqual(protocolPhases.PHASE_INSTRUCTIONS.REPORT);
    expect(reportReferenceFindings(hollowInstruction, "the REPORT phase instruction")).toContain(
      "the REPORT phase instruction omits the list built from the lifecycle's KDs on disk"
    );
  });
});

// A user instruction that lands after the INTENT window closed is a correction:
// the window on the request is shut, so the correction is recorded on the
// delivered report rather than folded into the request, and a change to the
// binding request routes back to the user for `/phase INTENT`. The report
// template carries the section and the Overseer's follow-up rule names where
// the record lands.
const CORRECTION_TEMPLATE_FACTS = [
  "after the INTENT window closed",
  "disposition",
  "whether the delivered artifact complies",
];

const CORRECTION_CLAUSE_FACTS = [
  "annotating follow-up that arrives after the INTENT window closed",
  "REPORT `## Correction`",
  "disposition",
  "whether the delivered artifact complies",
  "asks the user for `/phase INTENT`",
];

describe("corrections after the INTENT window closed", () => {
  const reportTemplate = readRoot(REPORT_TEMPLATE);
  const correctionSection = headingSection(reportTemplate, "## Correction");
  const entryPoint = sectionBetween(readAgent("overseer.md"), "### Entry Point", "### Status Surface");

  function missingCorrectionFacts(content, facts) {
    return facts.filter((fact) => !content.includes(fact));
  }

  it("carries a Correction section in the report template", () => {
    expect(correctionSection, "template-report must carry ## Correction").not.toBe("");
    expect(missingCorrectionFacts(correctionSection, CORRECTION_TEMPLATE_FACTS), "the section states every part").toEqual(
      []
    );
  });

  it("states the annotating-follow-up clause in the Overseer Entry Point", () => {
    expect(entryPoint, "overseer.md must carry the Entry Point section").not.toBe("");
    expect(missingCorrectionFacts(entryPoint, CORRECTION_CLAUSE_FACTS), "the clause states every part").toEqual([]);
  });

  it("reds the Correction section hollowed of its one line", () => {
    const hollow = reportTemplate.replace(correctionSection, "## Correction\n\n- {{instruction}}\n");
    expect(hollow, "the template must be replaceable to hollow").not.toEqual(reportTemplate);
    expect(
      missingCorrectionFacts(headingSection(hollow, "## Correction"), CORRECTION_TEMPLATE_FACTS),
      "the hollow section reds at every fact"
    ).toEqual(CORRECTION_TEMPLATE_FACTS);
  });

  it("reds the Overseer clause stripped of its routing rule", () => {
    const stripped = entryPoint.replace(CORRECTION_CLAUSE_FACTS[4], "routes the change");
    expect(stripped).not.toEqual(entryPoint);
    expect(missingCorrectionFacts(stripped, CORRECTION_CLAUSE_FACTS)).toEqual([CORRECTION_CLAUSE_FACTS[4]]);
  });
});

// The prefix rule's home is the ground rules, so a definition's Context Marker
// section carries that role's marker value and nothing else. The imperative
// restated in each definition teaches the same rule twice, and a value that
// drifts out of its section, repeats in the file, or vanishes breaks the
// one-value contract the marker exists to keep.
const CONTEXT_MARKER_HEADING = "\n## Context Marker";
const CONTEXT_MARKER_IMPERATIVE = "Start every response with";

function contextMarkerSection(content) {
  const start = content.indexOf(CONTEXT_MARKER_HEADING);
  if (start === -1) return null;
  const rest = content.slice(start + CONTEXT_MARKER_HEADING.length);
  const end = rest.indexOf("\n## ");
  return end === -1 ? rest : rest.slice(0, end);
}

function contextMarkerGlyph(section) {
  const match = section.match(/\p{Extended_Pictographic}/u);
  return match === null ? null : match[0];
}

function contextMarkerFindings(name, content = readAgent(name)) {
  const section = contextMarkerSection(content);
  if (section === null) return [`${name}: carries no Context Marker section`];
  const findings = [];
  if (section.includes(CONTEXT_MARKER_IMPERATIVE)) {
    findings.push(`${name}: Context Marker section restates the prefix imperative`);
  }
  const glyph = contextMarkerGlyph(section);
  if (glyph === null) {
    findings.push(`${name}: Context Marker section carries no marker value`);
    return findings;
  }
  const sectionGlyphs = [...section.matchAll(/\p{Extended_Pictographic}/gu)];
  if (sectionGlyphs.length !== 1) {
    findings.push(
      `${name}: Context Marker section carries ${sectionGlyphs.length} marker values, not one`
    );
    return findings;
  }
  const occurrences = content.split(glyph).length - 1;
  if (occurrences !== 1) {
    findings.push(`${name}: marker ${glyph} appears ${occurrences} times in the file, not once`);
  }
  return findings;
}

describe("context marker value only", () => {
  it("keeps the prefix imperative out of every agent definition", () => {
    const findings = agentFiles().flatMap((name) => contextMarkerFindings(name));
    expect(findings).toEqual([]);
  });

  it("reds a restated imperative, a repeated value and a vanished value", () => {
    // Mutation cases against a value-only reconstruction of one definition:
    // the corrected shape passes, and each break of it reds through the same
    // detector rather than a detector the corrected tree never runs.
    const name = agentFiles()[0];
    const content = readAgent(name);
    const section = contextMarkerSection(content);
    expect(section, "every definition keeps a Context Marker section").not.toBeNull();
    const glyph = contextMarkerGlyph(section);
    expect(glyph, "the section carries its marker value").toBeTruthy();
    const head = content.slice(0, content.indexOf(CONTEXT_MARKER_HEADING));
    const corrected = `${head}${CONTEXT_MARKER_HEADING}\n\n${glyph}\n`;
    expect(contextMarkerFindings(name, corrected), "the value-only shape passes").toEqual([]);

    const restated = corrected.replace(
      `${glyph}\n`,
      `${CONTEXT_MARKER_IMPERATIVE} ${glyph}.\n`
    );
    expect(contextMarkerFindings(name, restated)).not.toEqual([]);

    const repeated = `${head}${glyph}\n${CONTEXT_MARKER_HEADING}\n\n${glyph}\n`;
    expect(contextMarkerFindings(name, repeated)).not.toEqual([]);

    const vanished = `${head}${CONTEXT_MARKER_HEADING}\n\n`;
    expect(contextMarkerFindings(name, vanished)).not.toEqual([]);
  });
});

// Residue the audit's corrections replaced. Each entry names one phrase the
// old text carried and the file that carried it; a correction replaces the
// phrase, so a surviving copy is the regression this table detects. Scoping is
// per file because a phrase can be legitimate elsewhere — the point is that the
// corrected site no longer states it, not that the words are banned everywhere.
const RESIDUE_FORBIDDEN = [
  { phrase: "always pushed forward", file: join("plugins", "protocol-gate", "index.js") },
  { phrase: "FR-15", file: join("plugins", "protocol-gate", "index.js") },
  // Operator messages: the cause the record asserted without support, and the
  // remedy the parked state forecloses.
  { phrase: "prior or abandoned lifecycles", file: join("plugins", "protocol-gate", "index.js") },
  { phrase: "land a row transition", file: join("plugins", "protocol-gate", "index.js") },
  // Plugin comments: a growth bound no code in the tree establishes, and an
  // attribution that points the framing rule at another layer.
  { phrase: "log rotation bounds growth", file: join("plugins", "delegation-gate", "index.js") },
  { phrase: "Positive framing per AGENTS.md", file: join("plugins", "protocol-gate", "phases.js") },
  // The registry-read enumeration that stopped at SWARM: the phase table scopes
  // read in VERIFY too, and a FAIL verdict reopens rows there. The corrected
  // sentence joins its phases with commas and a trailing conjunction, so this
  // phrase cannot match it.
  { phrase: "DECOMPOSE (phase 6) and SWARM (phase 7)", file: join("agents", "overseer.md") },
  // The status-only body: a phase-scope enumeration, the disk-check evidence
  // model that scoped glob reads, a plugin-surfaced issue input and a
  // store-inspection route the role has no entitlement for. The body states what
  // the role tracks and reads back; the gate keeps the phase scope, and the issue
  // records stay with their curator.
  { phrase: "permitted in DECOMPOSE (phase 6), SWARM (phase 7) and VERIFY (phase 8)", file: join("agents", "overseer.md") },
  { phrase: "The scoped disk-check evidence model applies", file: join("agents", "overseer.md") },
  { phrase: "issue files surfaced by the Knowledge Gate plugin", file: join("agents", "overseer.md") },
  { phrase: "inspect the issue stores directly", file: join("agents", "overseer.md") },
  // Ground rules that stated this repository's architecture: the layer policy,
  // the investigation walk through the repo's own paths, and an agent-exclusive
  // grant the shared principles have no business carrying.
  { phrase: "A rule lives in the layer that reaches its audience", file: "AGENTS.md" },
  { phrase: "The dedicated Grep tool searches every tree on disk", file: "AGENTS.md" },
  { phrase: "the Committer holds the git reset grant", file: "AGENTS.md" },
  // The Committer's remit sentence: it named staging and committing as the whole
  // operation while the body ran three git-lifecycle modes. The sentence now
  // names the lifecycle those modes are.
  { phrase: "Stage and commit changes as the sole operation", file: join("agents", "committer.md") },
  // The synthesis report: the phase instruction and the template that rendered
  // it asked for a narrative of the lifecycle. Both sites state the status
  // delivery now, so a surviving copy is the old instruction coming back.
  { phrase: "Write a report KD summarizing lifecycle results", file: join("plugins", "protocol-gate", "phases.js") },
  { phrase: "What was built, at a high level", file: join("skills", "template-report", "SKILL.md") },
  // README's three false process claims: a mechanism that keeps no audit trail,
  // a manifest that ships three scripts rather than one, and an owner the git
  // contract assigns to the verifying role. Each forbidden phrase and its
  // correction cannot both be true of the same repository.
  { phrase: "records the full dispatch text as the audit trail", file: "README.md" },
  { phrase: "audit script only", file: "README.md" },
  { phrase: "manual gate runs are the Artisan's job", file: "README.md" },
  // The staging-contract claim: it promised a guarantee the guard does not
  // implement, and the corrected sentence describes the checks that do run, so
  // the old wording returning would restate the disproved contract.
  { phrase: "intended tracked files enter a commit", file: "README.md" },
  // The Context Marker restatements: each definition repeated the ground
  // rules' prefix imperative beside its marker value. The value stays in the
  // definition, so a returning imperative in any definition is the duplicate
  // rule landing again.
  ...["analyzer", "artisan", "committer", "explorer", "habit-builder", "inspector", "overseer", "pathfinder", "scribe", "spec-weaver"].map(
    (name) => ({ phrase: "Start every response with", file: join("agents", `${name}.md`) })
  ),
  // The restatements this audit retired: the compound-command doctrine now
  // lives only on the always-injected layer, and the checkpoint dispatch's
  // gate-renders step now lives only in the Dispatching Committer section, so
  // either wording returning to its old home is the duplicate rule landing
  // again.
  { phrase: "bypasses a by-design wall", file: join("agents", "overseer.md") },
  { phrase: "The gate renders the dispatch prompt from the checkpoint template", file: join("agents", "artisan.md") },
  // The Explorer's second description sentence: the frontmatter description
  // carries the mapping purpose in its leading clause, so the overlapping
  // restatement at the end of the sentence is the duplicate landing again.
  { phrase: "Perform analysis to create comprehensive project maps", file: join("agents", "explorer.md") },
];

// The inventory the corrections leave, counted per file. The table above is what
// the detectors read; this one is what a completeness claim needs, because a row
// deleted from the table would otherwise leave a smaller table that still passes
// every case it runs. A count that no longer matches names the file a row left.
const RESIDUE_INVENTORY = [
  [join("plugins", "protocol-gate", "index.js"), 4],
  [join("plugins", "delegation-gate", "index.js"), 1],
  [join("plugins", "protocol-gate", "phases.js"), 2],
  [join("agents", "overseer.md"), 7],
  ["AGENTS.md", 3],
  [join("agents", "committer.md"), 2],
  [join("skills", "template-report", "SKILL.md"), 1],
  ["README.md", 4],
  [join("agents", "analyzer.md"), 1],
  [join("agents", "artisan.md"), 2],
  [join("agents", "explorer.md"), 2],
  [join("agents", "habit-builder.md"), 1],
  [join("agents", "inspector.md"), 1],
  [join("agents", "pathfinder.md"), 1],
  [join("agents", "scribe.md"), 1],
  [join("agents", "spec-weaver.md"), 1],
];

// Process commentary is residue of the same kind and is judged the same way, with
// one difference: it is scoped to a comment block instead of a whole file. A
// plugin file may keep a history note none of this audit's edits touched, so a
// file-wide entry would report prose that is deliberately deferred. Each entry
// names the code marker whose comment block it reads.
const PROCESS_COMMENTARY = ["previously", "used to", "no longer"].flatMap((phrase) =>
  [
    [join("plugins", "protocol-gate", "phases.js"), "export const PHASE_INSTRUCTIONS = {"],
    [join("plugins", "delegation-gate", "index.js"), "debug(`RAW PROMPT"],
    [join("plugins", "protocol-gate", "index.js"), "function noWalkFallback"],
  ].map(([file, anchor]) => ({ phrase, file, anchor }))
);

// The framing above the phase table: the table states what each phase does, so
// the comment says what the table is and nothing about the list it replaced. A
// claim about a superseded mechanism reads as a fact about this one.
const PHASE_TABLE_FRAMING = {
  anchor: "export const PHASE_INSTRUCTIONS = {",
  states: "injected into the system prompt per phase",
  retired: "instead of a tool list",
  directive: "Each instruction states the expected action",
};

// Normalized match: case-insensitive, with whitespace collapsed and the
// markdown wrappers dropped, so a reflowed, re-cased or re-wrapped copy of a
// phrase is still that phrase. Code-span backticks and template braces carry no
// prose meaning — an edit that wraps the same words in backticks changes the
// rendering, not the fact the phrase states.
function normalizeResidueProse(text) {
  return text.toLowerCase().replace(/[{}`]/g, "").replace(/\s+/g, " ");
}

// Returns one finding per entry whose phrase survives in the content. Entries
// are filtered by file by the caller, so a phrase legal in another layer never
// reds the group.
function residueFindings(content, entries) {
  const normalized = normalizeResidueProse(content);
  return entries
    .filter((entry) => normalized.includes(normalizeResidueProse(entry.phrase)))
    .map((entry) => `${entry.file} still carries "${entry.phrase}"`);
}

// The comment block immediately above a code marker: the contiguous run of `//`
// lines that ends on the line before the anchor. A null return means the anchor
// left the file, which is a finding rather than a pass — a moved anchor would
// otherwise silence every entry scoped to it.
function commentRegionAbove(content, anchor) {
  const lines = content.split("\n");
  const index = lines.findIndex((line) => line.includes(anchor));
  if (index === -1) return null;
  let start = index;
  while (start > 0 && lines[start - 1].trim().startsWith("//")) start -= 1;
  return lines.slice(start, index).join("\n");
}

function processCommentaryFindings(content, entries) {
  return entries.flatMap((entry) => {
    const region = commentRegionAbove(content, entry.anchor);
    if (region === null) return [`${entry.file} carries no "${entry.anchor}" anchor`];
    return residueFindings(region, [entry]).map(
      (finding) => `${finding}, in the comment above "${entry.anchor}"`
    );
  });
}

function phaseTableFramingFindings(content) {
  const region = commentRegionAbove(content, PHASE_TABLE_FRAMING.anchor);
  if (region === null) return [`phases.js carries no "${PHASE_TABLE_FRAMING.anchor}" anchor`];
  const normalized = normalizeResidueProse(region);
  const findings = [];
  if (!normalized.includes(normalizeResidueProse(PHASE_TABLE_FRAMING.states))) {
    findings.push("phases.js carries no statement of what the phase table is");
  }
  if (normalized.includes(normalizeResidueProse(PHASE_TABLE_FRAMING.retired))) {
    findings.push(
      `phases.js describes the tool list it replaced, in the comment above "${PHASE_TABLE_FRAMING.anchor}"`
    );
  }
  if (!content.includes(PHASE_TABLE_FRAMING.directive)) {
    findings.push("phases.js carries no corrected directive over its phase instructions");
  }
  return findings;
}

describe("audit residue absent", () => {
  it("carries no listed phrase in the file that carried it", () => {
    const files = [...new Set(RESIDUE_FORBIDDEN.map((entry) => entry.file))];
    const findings = files.flatMap((file) =>
      residueFindings(readRoot(file), RESIDUE_FORBIDDEN.filter((entry) => entry.file === file))
    );
    expect(findings).toEqual([]);
  });

  it("fails when a listed phrase is reintroduced", () => {
    // The mutation case: the same detector that passes on the corrected tree
    // must fire on a copy carrying the phrase, otherwise the group is a
    // tautology that cannot report a regression.
    const [entry] = RESIDUE_FORBIDDEN;
    const source = readRoot(entry.file);
    expect(residueFindings(source, [entry])).toEqual([]);
    expect(residueFindings(`${source}\n// ${entry.phrase}\n`, [entry])).not.toEqual([]);
  });

  it("matches a re-cased or reflowed copy of a listed phrase", () => {
    const [entry] = RESIDUE_FORBIDDEN;
    const recased = entry.phrase.toUpperCase();
    const reflowed = entry.phrase.replace(/ /g, "\n\t ");
    expect(residueFindings(recased, [entry])).not.toEqual([]);
    expect(residueFindings(reflowed, [entry])).not.toEqual([]);
  });

  it("fails for every listed phrase reintroduced into the file that carried it", () => {
    // One case per table row rather than per group: a row added without a
    // working detector would otherwise pass unproven.
    for (const entry of RESIDUE_FORBIDDEN) {
      const source = readRoot(entry.file);
      expect(residueFindings(source, [entry])).toEqual([]);
      expect(residueFindings(`${source}\n// ${entry.phrase}\n`, [entry])).toEqual([
        `${entry.file} still carries "${entry.phrase}"`,
      ]);
    }
  });

  it("scopes each entry to its own file", () => {
    // A phrase listed for one file stays legal in another: the table asserts
    // the corrected sites, not a repository-wide word ban.
    const [entry] = RESIDUE_FORBIDDEN;
    const otherFile = "plugins/delegation-gate/index.js";
    expect(residueFindings(`${entry.phrase}`, [{ ...entry, file: otherFile }])).toEqual([
      `${otherFile} still carries "${entry.phrase}"`,
    ]);
    expect(residueFindings("unrelated prose", [entry])).toEqual([]);
  });

  it("holds the thirty-four rows the corrections leave, each under its own file", () => {
    // Completeness is its own fact: the detectors above prove each row works,
    // and these assertions prove the table still carries every row.
    expect(RESIDUE_FORBIDDEN).toHaveLength(34);
    for (const [file, count] of RESIDUE_INVENTORY) {
      const rows = RESIDUE_FORBIDDEN.filter((entry) => entry.file === file);
      expect(rows, `${file} carries ${rows.length} rows, not ${count}`).toHaveLength(count);
    }
    const distinct = new Set(RESIDUE_FORBIDDEN.map((entry) => `${entry.file}::${entry.phrase}`));
    expect(distinct.size).toBe(RESIDUE_FORBIDDEN.length);
    const files = [...new Set(RESIDUE_FORBIDDEN.map((entry) => entry.file))].sort();
    expect(files).toEqual(RESIDUE_INVENTORY.map(([file]) => file).sort());
  });

  it("keeps the corrected comment regions free of process commentary", () => {
    const files = [...new Set(PROCESS_COMMENTARY.map((entry) => entry.file))];
    const findings = files.flatMap((file) =>
      processCommentaryFindings(
        readRoot(file),
        PROCESS_COMMENTARY.filter((entry) => entry.file === file)
      )
    );
    expect(findings).toEqual([]);
  });

  it("reds a history note reintroduced above an anchored marker", () => {
    const entry = PROCESS_COMMENTARY[0];
    const source = readRoot(entry.file);
    const injected = source.replace(
      entry.anchor,
      `// Previously the table stated this inline.\n${entry.anchor}`
    );
    expect(injected, "the anchor must be present to inject above").not.toBe(source);
    expect(processCommentaryFindings(injected, [entry])).toEqual([
      `${entry.file} still carries "previously", in the comment above "${entry.anchor}"`,
    ]);
  });

  it("leaves a deferred history note outside the anchored region legal", () => {
    // The protocol gate keeps a history note this audit does not own, so a
    // file-wide entry would report deferred prose. The anchored entries pass on
    // the same file that a file-wide match would red.
    const file = join("plugins", "protocol-gate", "index.js");
    const source = readRoot(file);
    const anchored = PROCESS_COMMENTARY.filter((entry) => entry.file === file);
    expect(anchored.length).toBeGreaterThan(0);
    expect(processCommentaryFindings(source, anchored)).toEqual([]);
    expect(residueFindings(source, [{ phrase: "previously", file }])).not.toEqual([]);
  });

  it("describes the phase table as it stands, not the list it replaced", () => {
    const source = readRoot(join("plugins", "protocol-gate", "phases.js"));
    expect(phaseTableFramingFindings(source)).toEqual([]);
  });

  it("reds a replaced tool list described above the phase table", () => {
    const source = readRoot(join("plugins", "protocol-gate", "phases.js"));
    const framed = source.replace(
      PHASE_TABLE_FRAMING.anchor,
      `// The Overseer sees these instead of a tool list.\n${PHASE_TABLE_FRAMING.anchor}`
    );
    expect(framed, "the anchor must be present to inject above").not.toBe(source);
    expect(phaseTableFramingFindings(framed)).toEqual([
      `phases.js describes the tool list it replaced, in the comment above "${PHASE_TABLE_FRAMING.anchor}"`,
    ]);
  });

  it("reds a phase table stripped of its framing and its corrected directive", () => {
    const source = readRoot(join("plugins", "protocol-gate", "phases.js"));
    const unframed = source
      .replace(PHASE_TABLE_FRAMING.states, "phase scoped")
      .replace(PHASE_TABLE_FRAMING.directive, "Each instruction is a directive.");
    expect(unframed).not.toBe(source);
    expect(phaseTableFramingFindings(unframed)).toEqual([
      "phases.js carries no statement of what the phase table is",
      "phases.js carries no corrected directive over its phase instructions",
    ]);
  });
});

// The Committer's remit sentence summarises the role, and the mode list below it
// is what it summarises. A sentence narrowing the whole operation to staging and
// committing contradicted the three git-lifecycle modes the body runs, so the
// sentence and the modes are read together and neither can drift alone.
const COMMITTER_REMIT_MODES = [/pre flight setup/, /checkpoint commit/, /final commit and push/];

function normalizeRemitProse(text) {
  return text.toLowerCase().replace(/[-–—]/g, " ").replace(/\s+/g, " ");
}

function committerRemitFindings(content = readAgent("committer.md")) {
  const remit = headingSection(content, "## Core Responsibility");
  if (remit === "") return ["committer.md carries no Core Responsibility section"];
  const normalized = normalizeRemitProse(remit);
  const findings = [];
  if (!normalized.includes("git lifecycle management")) {
    findings.push("committer.md Core Responsibility does not name git lifecycle management");
  }
  if (!normalized.includes("sole operation")) {
    findings.push("committer.md Core Responsibility does not name it the sole operation");
  }
  COMMITTER_REMIT_MODES.forEach((pattern, index) => {
    if (!pattern.test(normalized)) {
      findings.push(`committer.md Core Responsibility omits mode ${index + 1}`);
    }
  });
  return findings;
}

describe("committer remit", () => {
  const committer = readAgent("committer.md");

  it("names git lifecycle management as the sole operation and all three modes", () => {
    expect(committerRemitFindings(committer)).toEqual([]);
  });

  it("fails when a mode leaves the remit", () => {
    const narrowed = committer.replace("final commit and push", "final cleanup");
    expect(narrowed).not.toBe(committer);
    expect(committerRemitFindings(narrowed)).not.toEqual([]);
  });

  it("fails when the operation narrows to staging and committing", () => {
    const narrowed = committer.replace(
      "Git lifecycle management is the sole operation",
      "Stage and commit changes as the sole operation"
    );
    expect(narrowed).not.toBe(committer);
    expect(committerRemitFindings(narrowed)).not.toEqual([]);
  });
});

// The Protocol is one list. The steps run 1..10 without a break, and the blocks
// that explain a step sit after the list rather than between two steps, so a
// reader counts one sequence instead of resuming a count inside another step's
// block.
const PROTOCOL_STEPS = Array.from({ length: 10 }, (_, index) => index + 1);

function protocolStepNumbers(section) {
  const lines = section.split("\n");
  const firstBlock = lines.findIndex((line) => line.startsWith("### "));
  const listLines = firstBlock === -1 ? lines : lines.slice(0, firstBlock);
  return listLines
    .map((line) => line.match(/^(\d+)\.\s/))
    .filter(Boolean)
    .map((match) => Number(match[1]));
}

function protocolNumberingFindings(content = readAgent("artisan.md")) {
  const section = headingSection(content, "## Protocol");
  if (section === "") return ["artisan.md carries no Protocol section"];
  const numbers = protocolStepNumbers(section);
  const expected = PROTOCOL_STEPS.join(",");
  if (numbers.join(",") !== expected) {
    return [`artisan.md Protocol numbers read ${numbers.join(",")} instead of ${expected}`];
  }
  return [];
}

describe("artisan protocol numbering", () => {
  const artisan = readAgent("artisan.md");

  it("numbers the Protocol steps 1..10 contiguously above the step blocks", () => {
    expect(protocolNumberingFindings(artisan)).toEqual([]);
  });

  it("fails on an injected gap", () => {
    const gapped = artisan.replace(/^9\. .*\n/m, "");
    expect(gapped).not.toBe(artisan);
    expect(protocolNumberingFindings(gapped)).not.toEqual([]);
  });

  it("fails on a duplicated step number", () => {
    const duplicated = artisan.replace(/^8\. /m, "7. ");
    expect(duplicated).not.toBe(artisan);
    expect(protocolNumberingFindings(duplicated)).not.toEqual([]);
  });

  it("fails when a block splits the list", () => {
    const split = artisan.replace(/^10\. /m, "### Notes\n\n10. ");
    expect(split).not.toBe(artisan);
    expect(protocolNumberingFindings(split)).not.toEqual([]);
  });
});

// The registry-read scope is a phase-table fact. The Overseer body names the
// registry as its status surface without enumerating phases, so the table is the
// one place the scope is stated and this group derives it from the shipped
// restriction strings rather than restating them: a phase that gains or loses
// the scope moves the derived set, and a phase that scopes read without
// advertising the tool is drift in the other direction.
function registryReadPhases(restrictions = protocolPhases.TOOL_RESTRICTIONS) {
  return Object.keys(protocolPhases.STATES).filter((phase) =>
    /milestone[- ]registry/i.test(restrictions[phase]?.read || "")
  );
}

describe("registry read phase set", () => {
  const PHASE_SET = ["DECOMPOSE", "SWARM", "VERIFY"];

  it("derives the milestone-registry scope from the phase table", () => {
    expect(registryReadPhases()).toEqual(PHASE_SET);
    // A phase that scopes read must also advertise read, or the restriction
    // describes a tool the phase cannot call.
    const unadvertised = registryReadPhases().filter(
      (phase) => !(protocolPhases.TOOL_ALLOWLIST[phase] || []).includes("read")
    );
    expect(unadvertised).toEqual([]);
  });

  it("fails when the phase table drops the scope VERIFY relies on", () => {
    const live = protocolPhases.TOOL_RESTRICTIONS;
    const narrowed = { ...live, VERIFY: { glob: live.VERIFY.glob } };
    expect(registryReadPhases(narrowed)).not.toEqual(PHASE_SET);
    expect(registryReadPhases(narrowed)).toEqual(["DECOMPOSE", "SWARM"]);
  });

  it("fails when a fourth phase gains the scope", () => {
    const live = protocolPhases.TOOL_RESTRICTIONS;
    const widened = { ...live, INTENT: { ...live.INTENT, read: "ONLY milestone registry KDs" } };
    expect(registryReadPhases(widened)).toEqual(["INTENT", "DECOMPOSE", "SWARM", "VERIFY"]);
  });
});

// A fact this configuration deliberately states at more than one site. Each
// pair names both sites, the token set both must carry, and a reader per site;
// one table drives one group, so a statement added at one site without the
// other is a red run rather than a silent disagreement.
//
// The completion obligation is acted on the moment a round starts, with no
// skill file open, and taught to whichever reviewer loads the gate skill next,
// so both sites state it whole rather than pointing at each other.
const REVIEW_COMPLETION_ID = "review completion obligation";

// One token per half of the obligation: the verdict is written before the
// round ends, and a review that cannot reach a finding still writes a verdict
// naming what blocked it. Each fact carries its own pattern so a reader
// extracts what a site actually says.
const REVIEW_COMPLETION_FACTS = [
  { token: "writes the REVIEW KD frontmatter verdict", pattern: /writes the REVIEW KD frontmatter verdict/i },
  { token: "before it ends", pattern: /before it ends/i },
  { token: "cannot reach a finding", pattern: /cannot reach a finding/i },
  { token: "naming the blocking reason", pattern: /naming the blocking reason/i },
];

// The DECOMPOSE pass keeps a plan internally consistent. The planner runs it
// while decomposing and its completeness step is where the obligation is
// stated; the reviewer adjudicating a contradiction reads the same obligation
// in the verdict section it writes.
const PLAN_SELF_CONSISTENCY_ID = "plan self-consistency pass";

const PLAN_SELF_CONSISTENCY_FACTS = [
  { token: "mutually unsatisfiable", pattern: /mutually unsatisfiable/i },
  { token: "read from the tree", pattern: /read from the tree/i },
  { token: "self-consistency pass", pattern: /self-consistency pass/i },
  { token: "recorded in the PLAN", pattern: /recorded in the PLAN/i },
];

// The tokens one site carries, matched by the fact's own pattern rather than
// read off the table, so a site that loses half the obligation reports the half
// it lost instead of reporting nothing.
function factTokens(facts, text) {
  return facts.filter((fact) => fact.pattern.test(text)).map((fact) => fact.token);
}

function completionTokens(text) {
  return factTokens(REVIEW_COMPLETION_FACTS, text);
}

function planSelfConsistencyTokens(text) {
  return factTokens(PLAN_SELF_CONSISTENCY_FACTS, text);
}

// The Inspector's Protocol step list, above the two protocol blocks it splits
// into. The narrower region matters: the VERIFY paragraph below the list also
// speaks of a frontmatter verdict, and a site that matched that sentence would
// stay green after the step itself left.
function inspectorProtocol(content = readAgent("inspector.md")) {
  return sectionBetween(content, "## Protocol", "At VERIFY, the REVIEW KD");
}

function gatesVerdictSection(content = readRoot(join("skills", "verification-gates", "SKILL.md"))) {
  return headingSection(content, "## Verdicts");
}

// The Pathfinder's completeness step closes the protocol list, so the region
// runs from the step to the next section. An empty region means the step left,
// which the pair reports as every token missing.
function pathfinderSelfConsistencyStep(content = readAgent("pathfinder.md")) {
  return sectionBetween(content, "8. Verify completeness", "\n## Principles");
}

function reviewVerdictAdjudication(content = readRoot(join("skills", "template-review", "SKILL.md"))) {
  return headingSection(content, "## Verdict");
}

// The README's three corrected facts are the one pair whose sites live in
// different files: the document that states them and the sources that own them.
// Each side is read as one token per fact, so a claim dropped from the document
// and a fact added to a source both name the fact that drifted.
const README_FACTS_ID = "README three facts";

function declaredScriptFacts(pkg) {
  return Object.keys(pkg.scripts || {});
}

function declaredPluginFacts(config) {
  return (config.plugins || []).map((entry) => entry.split("/").filter(Boolean).pop());
}

// What the document claims, read from the section that makes each claim.
function readmeClaimTokens(readme = readRoot("README.md")) {
  const tokens = [];
  const runSection = headingSection(readme, "## Running the Tests");
  for (const name of declaredScriptFacts(JSON.parse(readRoot("package.json")))) {
    if (runSection.includes(`\`${name}\``)) tokens.push(`script:${name}`);
  }
  const pluginSection = headingSection(readme, "## Plugins Enforce the Architecture Structurally");
  for (const name of declaredPluginFacts(JSON.parse(readRoot(ZEN_TEMPLATE)))) {
    if (pluginSection.includes(name)) tokens.push(`plugin:${name}`);
  }
  if (/\bInspector\b/.test(headingSection(readme, "## The Git Contract"))) {
    tokens.push("gate runs:Inspector");
  }
  return tokens;
}

// What the sources declare: the manifest's scripts, the loaded plugin set, and
// the role whose body states that it runs the declared gates.
function sourceFactTokens(
  pkg = JSON.parse(readRoot("package.json")),
  config = JSON.parse(readRoot(ZEN_TEMPLATE)),
  inspector = readAgent("inspector.md")
) {
  return [
    ...declaredScriptFacts(pkg).map((name) => `script:${name}`),
    ...declaredPluginFacts(config).map((name) => `plugin:${name}`),
    ...(inspector.includes("declares its verification gates") ? ["gate runs:Inspector"] : []),
  ];
}

const AGREEMENT_PAIRS = [
  {
    id: README_FACTS_ID,
    tokens: sourceFactTokens(),
    sites: [
      ["README claims", () => readmeClaimTokens()],
      ["declaring sources", () => sourceFactTokens()],
    ],
  },
  {
    id: REVIEW_COMPLETION_ID,
    tokens: REVIEW_COMPLETION_FACTS.map((fact) => fact.token),
    sites: [
      ["inspector protocol", () => completionTokens(inspectorProtocol())],
      ["gate verdicts section", () => completionTokens(gatesVerdictSection())],
    ],
  },
  {
    id: EVIDENCE_SHAPE_ID,
    tokens: EVIDENCE_SHAPE_FACTS.map((fact) => fact.token),
    sites: [
      ["gate evidence clause", () => evidenceShapeTokens(gatesEvidenceClause())],
      ["review evidence clause", () => evidenceShapeTokens(reviewEvidenceClause())],
    ],
  },
  {
    id: PLAN_SELF_CONSISTENCY_ID,
    tokens: PLAN_SELF_CONSISTENCY_FACTS.map((fact) => fact.token),
    sites: [
      ["pathfinder completeness step", () => planSelfConsistencyTokens(pathfinderSelfConsistencyStep())],
      ["review verdict", () => planSelfConsistencyTokens(reviewVerdictAdjudication())],
    ],
  },
];

// One finding per token a site states and its partner does not, so a red run
// names the side that drifted rather than only the pair. Overrides are keyed
// "<pair id>:<site>" and let a mutation case edit one site in isolation.
function agreementFindings(pairs, overrides = {}) {
  return pairs.flatMap((pair) =>
    pair.sites.flatMap(([site, read]) => {
      const tokens = overrides[`${pair.id}:${site}`] || read();
      const missing = pair.tokens.filter((token) => !tokens.includes(token));
      const extra = tokens.filter((token) => !pair.tokens.includes(token));
      return [
        ...missing.map((token) => `${pair.id}: ${site} omits ${token}`),
        ...extra.map((token) => `${pair.id}: ${site} names ${token}`),
      ];
    })
  );
}

// A synthetic pair with the table's shape, read entirely from fixtures. The
// detector is exercised here independently of what the table registers, so a
// reader that agrees with its own site cannot hide a broken comparison, and the
// token-vocabulary cases below stay provable whatever the table holds.
function syntheticPair() {
  const sites = {
    left: ["ALPHA", "BETA"],
    right: ["ALPHA", "BETA"],
  };
  return [
    {
      id: "synthetic fact",
      tokens: ["ALPHA", "BETA"],
      sites: [
        ["left", () => sites.left],
        ["right", () => sites.right],
      ],
    },
  ];
}

describe("duplicated rules agree", () => {
  it("holds exactly the four pairs the corrections leave", () => {
    // The set, not only its members: a fifth pair, or a re-registered retired
    // one, would pass a presence check and pass every case it runs.
    expect(AGREEMENT_PAIRS.map((pair) => pair.id).sort()).toEqual(
      [README_FACTS_ID, REVIEW_COMPLETION_ID, EVIDENCE_SHAPE_ID, PLAN_SELF_CONSISTENCY_ID].sort()
    );
  });

  it("keeps the retired pairs out of the table", () => {
    // Both retired with the entitlements they matched: the Overseer's
    // registry-read prose, and the issue-read grants. Named so a later
    // re-registration reds rather than silently returning.
    const registered = AGREEMENT_PAIRS.map((pair) => pair.id);
    for (const retired of ["registry read phase set", "issue_read reachability"]) {
      expect(registered).not.toContain(retired);
    }
  });

  it("states every registered fact at both of its sites", () => {
    expect(agreementFindings(AGREEMENT_PAIRS)).toEqual([]);
  });

  it("fails when either site of a pair is edited alone", () => {
    for (const pair of AGREEMENT_PAIRS) {
      for (const [site, read] of pair.sites) {
        for (const token of pair.tokens) {
          const dropped = read().filter((value) => value !== token);
          expect(
            agreementFindings(AGREEMENT_PAIRS, { [`${pair.id}:${site}`]: dropped }),
            `${pair.id}: dropping ${token} from ${site} must red the pair`
          ).not.toEqual([]);
        }
      }
    }
  });

  it("reds a registered pair the moment one site drops a token", () => {
    // Falsifiable with the table empty: a dropped token at either site, and a
    // token list wider than the sites, each report the drifting side by name.
    const pair = syntheticPair();
    expect(agreementFindings(pair)).toEqual([]);
    for (const site of ["left", "right"]) {
      expect(agreementFindings(pair, { [`synthetic fact:${site}`]: ["ALPHA"] })).toEqual([
        `synthetic fact: ${site} omits BETA`,
      ]);
    }
    expect(agreementFindings(pair, { "synthetic fact:left": ["ALPHA", "BETA", "GAMMA"] })).toEqual([
      "synthetic fact: left names GAMMA",
    ]);
    const widened = pair.map((entry) => ({ ...entry, tokens: ["ALPHA", "BETA", "GAMMA"] }));
    expect(agreementFindings(widened)).toEqual([
      "synthetic fact: left omits GAMMA",
      "synthetic fact: right omits GAMMA",
    ]);
  });

  it("reds the pair when a site's prose loses the obligation", () => {
    // Both halves in one edit: the strip removes the write-before-the-end
    // clause and the reader reports the tokens that clause carried. The strip
    // is asserted to have landed, so a reworded site reds on the next line
    // rather than turning this case into a no-op.
    const live = inspectorProtocol();
    const stripped = live.replace("writes the REVIEW KD frontmatter verdict before it ends", "");
    expect(stripped, "the Inspector Protocol must carry the obligation to strip").not.toBe(live);
    expect(
      agreementFindings(AGREEMENT_PAIRS, {
        [`${REVIEW_COMPLETION_ID}:inspector protocol`]: completionTokens(stripped),
      })
    ).not.toEqual([]);
  });

  it("reds the pair when the gate skill loses the obligation", () => {
    const live = gatesVerdictSection();
    const stripped = live.replace("a review that cannot reach a finding", "an incomplete review");
    expect(stripped, "the gate verdicts section must carry the obligation to strip").not.toBe(live);
    expect(
      agreementFindings(AGREEMENT_PAIRS, {
        [`${REVIEW_COMPLETION_ID}:gate verdicts section`]: completionTokens(stripped),
      })
    ).not.toEqual([]);
  });

  it("reds the README pair when a claim leaves the document", () => {
    const live = readRoot("README.md");
    const stripped = live.replace("`prepare` points", "`setup` points");
    expect(stripped, "the test-run section must state the prepare script to strip").not.toBe(live);
    expect(
      agreementFindings(AGREEMENT_PAIRS, {
        [`${README_FACTS_ID}:README claims`]: readmeClaimTokens(stripped),
      })
    ).toEqual([`${README_FACTS_ID}: README claims omits script:prepare`]);
  });

  it("reds the README pair when a source gains a fact the document does not state", () => {
    // The other direction: the document is untouched and a source grows, which
    // makes the claim stale without an edit to the file that makes it.
    const grown = [...sourceFactTokens(), "script:coverage"];
    expect(
      agreementFindings(AGREEMENT_PAIRS, { [`${README_FACTS_ID}:declaring sources`]: grown })
    ).toEqual([`${README_FACTS_ID}: declaring sources names script:coverage`]);
  });
});

// The ignore-file commit contract the preflight skill carries: one protocol
// step stages and commits both ignore files before any exit path, staging never
// bypasses the ignore rules, and the exit evidence records the tracked state.
// Every detector reads its file as an argument, so each one can be proved
// against an edited copy rather than only passing on the current tree.
describe("preflight ignore-file commit contract", () => {
  function skillText(name) {
    return readRoot(join("skills", name, "SKILL.md"));
  }

  function headingRegion(content, startHeading, endHeading) {
    const start = content.indexOf(startHeading);
    if (start === -1) return "";
    const end = content.indexOf(endHeading, start + startHeading.length);
    return content.slice(start, end === -1 ? undefined : end);
  }

  // Top-level numbered steps of a section: an unindented `N. ` line opens a
  // step, so indented sub-steps stay inside the step that owns them.
  function numberedSteps(content, heading) {
    return headingRegion(content, heading, "\n## ").split(/\n(?=\d+\. )/);
  }

  function missingFacts(content, facts) {
    return facts.filter((fact) => !content.includes(fact));
  }

  // A staging flag the guard rejects at the tool layer, in either spelling a
  // reader reaches for. The trailing lookalikes stay legal: `--ff-only` and
  // other hyphenated options are not a bare `-f`.
  const FORCE_STAGING = /--force|(?:^|\s)-f(?![\w-])/m;

  // The step that both names the ignore files and performs the staging, so the
  // creation steps (one file each) and the exit prose cannot satisfy it alone.
  function stageCommitSteps(content) {
    return numberedSteps(content, "## Protocol").filter(
      (step) =>
        step.includes(".gitignore") &&
        step.includes(".ignore") &&
        /stage/i.test(step) &&
        /commit/i.test(step)
    );
  }

  // The three repository states the step has to distinguish: both files
  // tracked, a file present but untracked, and a file the ignore rules exclude.
  const IGNORE_COMMIT_FACTS = [
    ".gitignore",
    ".ignore",
    "no empty commit",
    "untracked",
    "conflict",
    "PREFLIGHT KD",
  ];

  function exitEvidenceFindings(content) {
    const exit = headingRegion(content, "## Exit", "\n## ");
    if (!exit) return ["the preflight skill carries no Exit section"];
    const findings = [];
    if (!exit.includes("git ls-files --error-unmatch .gitignore .ignore")) {
      findings.push("the exit evidence omits the ignore-tracked check");
    }
    if (!exit.includes("`## Verification`")) {
      findings.push("the exit evidence names no Verification section");
    }
    return findings;
  }

  // The gitignore staging step of one mode: the step that tells the mode which
  // files reach the index.
  function gitignoreStep(skill) {
    const heading = skill === "committer-cleanup" ? "## Commit Protocol" : "## Protocol";
    return numberedSteps(skillText(skill), heading).find((step) => step.includes("Check gitignore")) || "";
  }

  function untrackedIgnoreFindings(skill, content = skillText(skill)) {
    const heading = skill === "committer-cleanup" ? "## Commit Protocol" : "## Protocol";
    const step = numberedSteps(content, heading).find((candidate) => candidate.includes("Check gitignore")) || "";
    if (!step) return [`${skill} carries no gitignore staging step`];
    const findings = [];
    if (!step.includes(".gitignore")) findings.push(`${skill} staging step does not name .gitignore`);
    if (!step.includes(".ignore")) findings.push(`${skill} staging step does not name .ignore`);
    if (!/untracked/i.test(step)) findings.push(`${skill} staging step does not cover untracked files`);
    return findings;
  }

  // The sentence that carries a mode's ignore-file coverage, so the two modes
  // can be compared word for word instead of both passing on one shared line.
  function coverageSentence(skill) {
    return (
      gitignoreStep(skill)
        .split(/(?<=[.!?])\s+/)
        .find((sentence) => sentence.includes(".ignore")) || ""
    );
  }

  it("stages and commits both ignore files in one protocol step", () => {
    const steps = stageCommitSteps(skillText("committer-preflight"));
    expect(steps, "the protocol must carry exactly one stage-and-commit step").toHaveLength(1);
    expect(missingFacts(steps[0], IGNORE_COMMIT_FACTS)).toEqual([]);
  });

  it("keeps staging flags the guard rejects out of the preflight skill", () => {
    expect(skillText("committer-preflight")).not.toMatch(FORCE_STAGING);
  });

  it("records the ignore-tracked check in the exit evidence", () => {
    expect(exitEvidenceFindings(skillText("committer-preflight"))).toEqual([]);
  });

  it("covers untracked ignore files in the two modes that stage for a task", () => {
    expect(untrackedIgnoreFindings("committer-checkpoint")).toEqual([]);
    expect(untrackedIgnoreFindings("committer-cleanup")).toEqual([]);
  });

  it("words each mode's ignore-file coverage its own way", () => {
    const checkpoint = coverageSentence("committer-checkpoint");
    const cleanup = coverageSentence("committer-cleanup");
    expect(checkpoint, "checkpoint must state its own ignore-file coverage").not.toBe("");
    expect(cleanup, "cleanup must state its own ignore-file coverage").not.toBe("");
    expect(checkpoint, "the two modes must not share one coverage sentence").not.toBe(cleanup);
  });

  it("fails a protocol that names only one file or only describes the step", () => {
    const oneFile = "## Protocol\n\n5. **Stage** — stage `.gitignore` and commit it.\n";
    expect(stageCommitSteps(oneFile)).toEqual([]);
    const describeOnly = "## Protocol\n\n5. **Handle files** — create `.gitignore` and `.ignore` if missing.\n";
    expect(stageCommitSteps(describeOnly)).toEqual([]);
    expect(stageCommitSteps("## Protocol\n\n1. **Prepare repository** — check `.git/`.\n")).toEqual([]);
  });

  it("fails a skill that force-stages and passes one that does not", () => {
    expect("Stage the file with `git add -f`.\n").toMatch(FORCE_STAGING);
    expect("Stage the file with `git add --force`.\n").toMatch(FORCE_STAGING);
    expect("Fast-forward with `git pull --ff-only`.\n").not.toMatch(FORCE_STAGING);
  });

  it("fails an exit section that drops the tracked-state check", () => {
    const withCheck =
      "## Exit\n\n2. **Write PREFLIGHT KD** — record `git ls-files --error-unmatch .gitignore .ignore` under `## Verification`.\n";
    expect(exitEvidenceFindings(withCheck)).toEqual([]);
    const stripped = withCheck.replace("git ls-files --error-unmatch .gitignore .ignore", "");
    expect(exitEvidenceFindings(stripped)).toEqual(["the exit evidence omits the ignore-tracked check"]);
    expect(exitEvidenceFindings("## Protocol\n\n1. **Prepare repository** — check `.git/`.\n")).toEqual([
      "the preflight skill carries no Exit section",
    ]);
  });

  it("fails a mode that stages without covering the untracked ignore files", () => {
    const covered =
      "## Protocol\n\n5. **Check gitignore** — stage the tracked changes and the untracked `.gitignore`/`.ignore` files.\n";
    expect(untrackedIgnoreFindings("committer-checkpoint", covered)).toEqual([]);
    expect(untrackedIgnoreFindings("committer-checkpoint", covered.replace(/untracked/gi, ""))).toEqual([
      "committer-checkpoint staging step does not cover untracked files",
    ]);
    expect(untrackedIgnoreFindings("committer-checkpoint", "## Protocol\n\n1. **Survey repo** — read the log.\n")).toEqual([
      "committer-checkpoint carries no gitignore staging step",
    ]);
  });
});

// A merge can remove or rename a workspace-critical file — one that is
// workspace-present, index-absent, gitignored, user/operator-visible, and
// runtime-affecting — and an index inventory stays blind to it because no index
// entry tracks the live copy. The preflight skill carries the definition, the
// pre-merge diff against HEAD restricted to those paths, the consequence-line
// form, the restore route, and the statement that the skill is the enforcement
// home; no plugin matcher on `git merge` exists, because a shell-hook matcher
// inside a compound command is fragile.
const WORKSPACE_CRITICAL_HEADING = "## Workspace-Critical Inventory";
const WORKSPACE_CRITICAL_FACTS = [
  "workspace-present",
  "index-absent",
  "gitignored",
  "user/operator-visible",
  "runtime-affecting",
  "opencode.json",
  "git merge-tree",
  "HEAD",
  "removal",
  "rename",
  "what changes",
  "what breaks",
  "restore",
  "enforcement home",
];

function workspaceCriticalSectionFindings(content) {
  const section = sectionBetween(content, WORKSPACE_CRITICAL_HEADING, "\n## ");
  if (section === "") return [`the preflight skill carries no "${WORKSPACE_CRITICAL_HEADING}" section`];
  const findings = [];
  for (const fact of WORKSPACE_CRITICAL_FACTS) {
    if (!section.includes(fact)) findings.push(`${WORKSPACE_CRITICAL_HEADING} omits "${fact}"`);
  }
  return findings;
}

describe("workspace-critical pre-merge inventory contract", () => {
  const skill = readRoot(join("skills", "committer-preflight", "SKILL.md"));

  it("carries the workspace-critical definition and the pre-merge diff step", () => {
    expect(workspaceCriticalSectionFindings(skill)).toEqual([]);
  });

  it("reds the section hollowed of any one fact", () => {
    const section = sectionBetween(skill, WORKSPACE_CRITICAL_HEADING, "\n## ");
    expect(section, "the skill must carry the section to hollow").not.toBe("");
    for (const fact of WORKSPACE_CRITICAL_FACTS) {
      expect(section, `"${fact}" must appear in the section to strip`).toContain(fact);
      const hollowed = section.split(fact).join("the rule");
      const hollowedSkill = skill.replace(section, hollowed);
      expect(
        workspaceCriticalSectionFindings(hollowedSkill),
        `the section must red without "${fact}"`
      ).toContain(`${WORKSPACE_CRITICAL_HEADING} omits "${fact}"`);
    }
  });

  it("states the skill as the enforcement home and keeps a merge matcher out of the plugins", () => {
    const section = sectionBetween(skill, WORKSPACE_CRITICAL_HEADING, "\n## ");
    expect(section).toContain("enforcement home");
    const pluginFiles = sourceFilesRecursive(join(ROOT, "plugins"), [".js", ".json"], [join(ROOT, "plugins", "logs")]);
    const offenders = pluginFiles.filter((file) => readFileSync(file, "utf8").includes("git merge"));
    expect(offenders).toEqual([]);
  });
});

// The scratch contract names one project-internal directory: the preflight
// residue guidance points at `.swarm/tmp/` and the cleanup close assertion
// names the directory plus the two git queries that show a tree carrying no
// residue. Each detector takes its skill text as an argument so the pin can
// red on a hollowed copy rather than only on the current tree.
const SCRATCH_CONTRACT_FACTS = [
  ".swarm/tmp/",
  "git status --porcelain",
  "git ls-files --others --exclude-standard",
];

describe("scratch directory contract in the committer skills", () => {
  const preflight = readRoot(join("skills", "committer-preflight", "SKILL.md"));
  const cleanup = readRoot(join("skills", "committer-cleanup", "SKILL.md"));

  function stepWith(content, heading, needle) {
    const region = sectionBetween(content, heading, "\n## ");
    return region.split(/\n(?=\d+\. )/).find((step) => step.includes(needle)) || "";
  }

  function scratchContractFindings(preflightText = preflight, cleanupText = cleanup) {
    const findings = [];
    const residue = stepWith(preflightText, "## Protocol", "Gitignore management");
    if (!residue.includes(".swarm/tmp/")) {
      findings.push("preflight gitignore step does not name .swarm/tmp/");
    }
    const close = stepWith(cleanupText, "## Commit Protocol", "Check gitignore");
    for (const fact of SCRATCH_CONTRACT_FACTS) {
      if (!close.includes(fact)) findings.push(`cleanup gitignore step omits "${fact}"`);
    }
    return findings;
  }

  it("names the scratch directory in the preflight residue guidance and the cleanup close assertion", () => {
    expect(scratchContractFindings()).toEqual([]);
  });

  it("reds the preflight residue guidance when it stops naming the scratch directory", () => {
    const step = stepWith(preflight, "## Protocol", "Gitignore management");
    expect(step, "the preflight skill must carry the gitignore step to hollow").toContain(".swarm/tmp/");
    const hollowed = step.split(".swarm/tmp/").join("the scratch directory");
    const hollowedPreflight = preflight.replace(step, hollowed);
    expect(scratchContractFindings(hollowedPreflight, cleanup)).toContain(
      "preflight gitignore step does not name .swarm/tmp/"
    );
  });

  it("reds the cleanup close assertion hollowed of each fact", () => {
    const close = stepWith(cleanup, "## Commit Protocol", "Check gitignore");
    expect(close, "the cleanup skill must carry the gitignore step to hollow").not.toBe("");
    for (const fact of SCRATCH_CONTRACT_FACTS) {
      expect(close, `"${fact}" must appear in the cleanup step to strip`).toContain(fact);
      const hollowed = close.split(fact).join("the check");
      const hollowedCleanup = cleanup.replace(close, hollowed);
      expect(scratchContractFindings(preflight, hollowedCleanup)).toContain(
        `cleanup gitignore step omits "${fact}"`
      );
    }
  });
});

// Each doctrine sentence has one authoritative home in the ground rules, so the
// same wording landing in a definition or a skill teaches the rule twice on a
// layer that can drift from the original. The tokens are the wording the ground
// rules own; AGENTS.md is the home, so its copy is exempt from the sweep.
const RULE_HOME_DOCTRINE_TOKENS = [
  "Compound Commands",
  "by-design wall",
  "curator-managed",
  "Start every response with",
];

function ruleHomeEntries() {
  const skills = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `skills/${entry.name}/SKILL.md`)
    .filter((relative) => existsSync(join(ROOT, relative)));
  return [
    ["AGENTS.md", readRoot("AGENTS.md")],
    ...agentFiles().map((name) => [`agents/${name}`, readAgent(name)]),
    ...skills.map((relative) => [relative, readRoot(relative)]),
  ];
}

function ruleHomeFindings(entries) {
  const findings = [];
  for (const [label, content] of entries) {
    if (label === "AGENTS.md") continue;
    for (const token of RULE_HOME_DOCTRINE_TOKENS) {
      if (content.includes(token)) findings.push(`${label} restates the ground rules' "${token}"`);
    }
  }
  return findings;
}

describe("rule home exclusions", () => {
  it("keeps the doctrine wording out of every definition and skill body", () => {
    expect(ruleHomeFindings(ruleHomeEntries())).toEqual([]);
  });

  it("reds each doctrine token reintroduced below the ground rules", () => {
    for (const token of RULE_HOME_DOCTRINE_TOKENS) {
      expect(ruleHomeFindings([["agents/analyzer.md", `a rule that re-teaches: ${token}`]])).toEqual([
        `agents/analyzer.md restates the ground rules' "${token}"`,
      ]);
      expect(ruleHomeFindings([["skills/kd-system/SKILL.md", `guidance that re-teaches: ${token}`]])).toEqual([
        `skills/kd-system/SKILL.md restates the ground rules' "${token}"`,
      ]);
    }
    expect(ruleHomeFindings(ruleHomeEntries())).toEqual([]);
  });

  it("leaves the ground rules' own copy exempt as the doctrine's home", () => {
    // The home layer carries the doctrine (or the exemption would be vacuous),
    // and the sweep reports nothing for it because the label never enters below.
    const ground = readRoot("AGENTS.md");
    expect(ground).toContain("Compound Commands");
    expect(ruleHomeFindings([["AGENTS.md", ground]])).toEqual([]);
  });
});

// The shared principle bodies are agent-layer rules tailoring the shared
// principles to each role's work, so two definitions carrying the same body is
// copy-paste the layer rule exists to prevent. Presence per agent is not
// required — only that a body appearing under one name is that role's own text.
const SHARED_PRINCIPLE_NAMES = ["Active Partner", "User Purpose Check", "Escalate when stuck"];

function principleBody(content, name) {
  const match = content.match(new RegExp(`^- \\*\\*${name}\\*\\*: *(.*)$`, "m"));
  if (match === null) return null;
  return match[1].replace(/\s+/g, " ").trim().toLowerCase();
}

function principleDistinctnessFindings(entries = agentFiles().map((name) => [name, readAgent(name)])) {
  const findings = [];
  for (const name of SHARED_PRINCIPLE_NAMES) {
    const holdersByBody = new Map();
    for (const [label, content] of entries) {
      const body = principleBody(content, name);
      if (body === null || body === "") continue;
      const holders = holdersByBody.get(body) ?? [];
      holders.push(label);
      holdersByBody.set(body, holders);
    }
    for (const holders of holdersByBody.values()) {
      if (holders.length > 1) {
        findings.push(`the "${name}" principle body is identical in ${holders.join(" and ")}`);
      }
    }
  }
  return findings;
}

describe("principle bodies role-tailored", () => {
  it("keeps each shared principle body distinct across the definitions", () => {
    expect(principleDistinctnessFindings()).toEqual([]);
  });

  it("reds a principle body copied from one definition into another", () => {
    const donor = principleBody(readAgent("analyzer.md"), "Active Partner");
    expect(donor, "the donor definition must carry the principle").toBeTruthy();
    const source = readAgent("artisan.md");
    const copied = source.replace(/^- \*\*Active Partner\*\*: .*$/m, () => `- **Active Partner**: ${donor}`);
    expect(copied, "the recipient must carry its own principle body").not.toBe(source);
    expect(
      principleDistinctnessFindings([
        ["analyzer.md", readAgent("analyzer.md")],
        ["artisan.md", copied],
      ])
    ).toEqual(['the "Active Partner" principle body is identical in analyzer.md and artisan.md']);
  });

  it("stays silent on a definition that carries no shared principle", () => {
    // Presence per agent is not the contract, so a file without the section
    // contributes no body and no finding.
    expect(principleBody(readAgent("overseer.md"), "Active Partner")).toBeNull();
    expect(
      principleDistinctnessFindings([
        ["analyzer.md", readAgent("analyzer.md")],
        ["overseer.md", readAgent("overseer.md")],
      ])
    ).toEqual([]);
  });
});

// The frontmatter description overlaps itself: the leading clause already maps
// the codebase, and the trailing sentences repeat that purpose two more ways.
// Consolidation keeps the purpose stated once, so both surviving together is the
// pre-correction state and neither surviving is the sentence dropped instead of
// consolidated.
const EXPLORER_OVERLAPPING_DESCRIPTIONS = [
  "Provides context reports for planning",
  "Perform analysis to create comprehensive project maps",
];

function explorerDescriptionFindings(content = readAgent("explorer.md")) {
  const match = content.match(/^description:\s*"(.*)"\s*$/m);
  if (match === null) return ["explorer.md carries no frontmatter description"];
  const description = match[1];
  const stated = EXPLORER_OVERLAPPING_DESCRIPTIONS.filter((sentence) => description.includes(sentence));
  if (stated.length > 1) return ["explorer.md description states the planning and mapping sentences twice"];
  if (stated.length === 0) return ["explorer.md description carries neither the planning nor the mapping sentence"];
  if (!/\bmap/i.test(description)) return ["explorer.md description states no mapping purpose"];
  return [];
}

describe("explorer description stated once", () => {
  it("states the overlapping description purpose exactly once", () => {
    expect(explorerDescriptionFindings()).toEqual([]);
  });

  it("reds both overlapping sentences surviving the consolidation", () => {
    const both =
      'description: "Explores codebases to map structure. Provides context reports for planning. Perform analysis to create comprehensive project maps."\n';
    expect(explorerDescriptionFindings(both)).toEqual([
      "explorer.md description states the planning and mapping sentences twice",
    ]);
  });

  it("reds a description that drops the pair instead of consolidating it", () => {
    const dropped = 'description: "Reads files."\n';
    expect(explorerDescriptionFindings(dropped)).toEqual([
      "explorer.md description carries neither the planning nor the mapping sentence",
    ]);
    const noPurpose = 'description: "Provides context reports for planning."\n';
    expect(explorerDescriptionFindings(noPurpose)).toEqual(["explorer.md description states no mapping purpose"]);
    expect(explorerDescriptionFindings("mode: subagent\n")).toEqual(["explorer.md carries no frontmatter description"]);
  });
});

// A fresh clone carries only tracked artifacts: the two templates and no live
// config. The fixtures that read the shipped configuration must run against a
// tree of that shape, so a read site reaching for the live file reds in this
// suite rather than erroring on the first checkout without a local config.
describe("fresh-clone integrity", () => {
  const SHIPPED = [
    ZEN_TEMPLATE,
    LOCAL_TEMPLATE,
    ".gitignore",
    "README.md",
    "package.json",
    join("agents", "inspector.md"),
  ];

  let clone;

  // Setup fails loudly, same discipline as the tracked-index fixture above: a
  // half-built tree would redden the assertions below for a staging reason
  // rather than for the read site's behavior.
  const gitIn = (args) => {
    const result = spawnSync("git", args, { cwd: clone });
    if (result.error) {
      throw new Error(`git ${args.join(" ")} could not run: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} exited ${result.status}: ${String(result.stderr).trim()}`);
    }
    return String(result.stdout);
  };

  const readClone = (rel) => readFileSync(join(clone, rel), "utf8").replace(/\r\n/g, "\n");

  beforeAll(() => {
    clone = mkdtempSync(join(tmpdir(), "config-guard-clone-"));
    for (const rel of SHIPPED) {
      const dest = join(clone, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(join(ROOT, rel)));
    }
    gitIn(["init", "-q"]);
    // -f keeps staging deterministic: the tracked set is exactly the shipped
    // files, independent of any ignore rule in the fixture tree or the host.
    gitIn(["add", "-f", "--", ...SHIPPED]);
  });

  afterAll(() => {
    rmSync(clone, { recursive: true, force: true });
  });

  it("carries the templates and no live config", () => {
    expect(existsSync(join(clone, "opencode.json")), "a clone must not arrive with a live config").toBe(false);
    const tracked = gitIn(["ls-files"]).split("\n").filter(Boolean);
    expect(tracked).toContain(ZEN_TEMPLATE);
    expect(tracked).toContain(LOCAL_TEMPLATE);
    expect(tracked).not.toContain("opencode.json");
  });

  it("reads the config fixture and the plugin facts from the template alone", () => {
    const config = JSON.parse(readClone(ZEN_TEMPLATE));
    expect(config.plugins.length).toBe(3);
    expect(declaredPluginFacts(config)).toEqual(["protocol-gate", "delegation-gate", "knowledge-gate"]);
  });

  it("derives the same source fact tokens as this tree without a live config", () => {
    const pkg = JSON.parse(readClone("package.json"));
    const config = JSON.parse(readClone(ZEN_TEMPLATE));
    const inspector = readClone(join("agents", "inspector.md"));
    expect(sourceFactTokens(pkg, config, inspector)).toEqual(sourceFactTokens());
  });
});

// Writing guidance ships one carrier per artifact, so a role loads the rules for
// the artifact it produces and reads them whole. Three properties hold that
// shape: every load instruction resolves to a skill on disk, each carrier states
// the facts its artifact needs, and the clauses shared across artifacts read
// identically in each carrier. A renamed or deleted carrier reds at the
// instruction that names it, a hollowed carrier reds at the fact it dropped, and
// a drifted shared clause reds at the carrier that changed it.
//
// Every assertion below names a carrier through these constants, so a rename
// moves one line here and the producer map keeps its meaning. The retired
// bundle's name lives in `RETIRED_GUIDANCE_SKILL` alone, which is the one name a
// retirement deliberately removes from every other site.
const COMMENTS_GUIDANCE = "code-comment-guidance";
const DOCUMENTATION_GUIDANCE = "documentation-guidance";
const COMMIT_MESSAGE_GUIDANCE = "commit-message-guidance";
const CARRIER_SKILLS = [COMMENTS_GUIDANCE, DOCUMENTATION_GUIDANCE, COMMIT_MESSAGE_GUIDANCE];
const RETIRED_GUIDANCE_SKILL = "comment-doc-commit-guidance";

const CARRIER_FACTS = {
  "code-comment-guidance": [
    "chosen option",
    "plausible alternative",
    "deciding property",
    "current design",
    "non-trivial block",
    "vocabulary of the domain",
    "symbol",
    "file path",
    "API name",
  ],
  "documentation-guidance": [
    "describes the artifact as it stands",
    "current behavior",
    "heading",
    "symbol",
    "file path",
    "API name",
    "deviation rationale",
    "document that owns the contract",
  ],
  "commit-message-guidance": [
    "<type>(<scope>): <imperative description>",
    "72 characters",
    "semantic effect",
    "alternative",
    "deciding property",
    "process trace",
  ],
};

// The load instruction that names a skill, in the form every producer line
// carries. Case-insensitive because a role writes the instruction mid-sentence.
const LOAD_INSTRUCTION = /load the `([a-z0-9-]+)` skill/gi;

function loadTargets(content) {
  return [...content.matchAll(LOAD_INSTRUCTION)].map((match) => match[1]);
}

function declaredSkillName(content) {
  const match = content.match(/^name:\s*(\S+)\s*$/m);
  return match === null ? "" : match[1];
}

// A carrier body, or the empty string when the carrier is absent: the assertions
// below name the missing carrier rather than failing on a read error.
function carrierText(name) {
  const path = join(ROOT, "skills", name, "SKILL.md");
  return existsSync(path) ? bodyRegion(readFileSync(path, "utf8").replace(/\r\n/g, "\n")) : "";
}

function carrierSites() {
  return Object.keys(CARRIER_FACTS).map((name) => [name, carrierText(name)]);
}

// Every site that tells a role or a skill to load another skill: the role
// definitions and the skill bodies a dispatch reads.
function loadSites() {
  const skills = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(ROOT, "skills", name, "SKILL.md")))
    .map((name) => [`skills/${name}/SKILL.md`, readRoot(join("skills", name, "SKILL.md"))]);
  return [...agentFiles().map((file) => [`agents/${file}`, readAgent(file)]), ...skills];
}

function defaultSkillLookup(target) {
  const path = join(ROOT, "skills", target, "SKILL.md");
  return existsSync(path) ? declaredSkillName(readFileSync(path, "utf8")) : null;
}

// One finding per instruction that names a skill the tree does not carry under
// that name. `lookup` returns the declared frontmatter name, or null when no
// directory carries the skill; the injected lookup in the offender case proves
// the mismatch branch reds without a fixture file on disk.
function loadResolutionFindings(sites, lookup = defaultSkillLookup) {
  const findings = [];
  for (const [site, content] of sites) {
    for (const target of loadTargets(content)) {
      const declared = lookup(target);
      if (declared === null) findings.push(`${site} loads \`${target}\` and no skill directory carries it`);
      else if (declared !== target)
        findings.push(`${site} loads \`${target}\` and its frontmatter names \`${declared}\``);
    }
  }
  return findings;
}

// The artifact a role produces decides which carriers it loads: the role that
// writes comments reads the comment rules, both roles that write documentation
// read the documentation rules, and the two committer writing modes read the
// commit-message rules. Keying the expectation on the site rather than on the
// carrier name is what makes a role told to load a carrier for an artifact it
// does not produce a finding, and what makes a missing load a finding too.
const PRODUCER_CARRIER_LOADS = [
  ["agents/artisan.md", [COMMENTS_GUIDANCE, DOCUMENTATION_GUIDANCE]],
  ["agents/scribe.md", [DOCUMENTATION_GUIDANCE]],
  ["skills/committer-checkpoint/SKILL.md", [COMMIT_MESSAGE_GUIDANCE]],
  ["skills/committer-cleanup/SKILL.md", [COMMIT_MESSAGE_GUIDANCE]],
];

function producerLoadFindings(sites, expected = PRODUCER_CARRIER_LOADS) {
  const owed = new Map(expected);
  const findings = [];
  for (const [site, content] of sites) {
    const loaded = loadTargets(content).filter((target) => CARRIER_SKILLS.includes(target));
    const wanted = owed.get(site) ?? [];
    for (const target of loaded) {
      if (!wanted.includes(target)) findings.push(`${site} loads \`${target}\`, which its artifact does not cover`);
    }
    for (const target of wanted) {
      if (!loaded.includes(target)) findings.push(`${site} omits \`${target}\`, which its artifact needs`);
    }
  }
  return findings;
}

// A retirement lands in two halves, and either half left standing reads as a
// finished job: a directory that still carries the bundle, and a prose site that
// still names it. Both are read here, because a load instruction that resolves
// to a surviving directory passes every resolution check.
function retiredGuidanceFindings(sites, retiredExists = existsSync(join(ROOT, "skills", RETIRED_GUIDANCE_SKILL))) {
  const findings = retiredExists ? [`skills/${RETIRED_GUIDANCE_SKILL} survives the retirement`] : [];
  for (const [site, content] of sites) {
    if (content.includes(RETIRED_GUIDANCE_SKILL))
      findings.push(`${site} names the retired skill \`${RETIRED_GUIDANCE_SKILL}\``);
  }
  return findings;
}

describe("guidance carriers by artifact", () => {
  function headingRegion(content, startHeading, endHeading) {
    const start = content.indexOf(startHeading);
    if (start === -1) return "";
    const end = content.indexOf(endHeading, start + startHeading.length);
    return content.slice(start, end === -1 ? undefined : end);
  }

  function missingFacts(content, facts) {
    return facts.filter((fact) => !content.includes(fact));
  }

  it("resolves every load instruction to a skill on disk", () => {
    const sites = loadSites();
    expect(
      sites.flatMap(([, content]) => loadTargets(content)).length,
      "the sweep must read the load instructions it pins"
    ).toBeGreaterThan(0);
    expect(loadResolutionFindings(sites)).toEqual([]);
  });

  it("reds a load instruction whose skill is missing or misnamed", () => {
    expect(loadResolutionFindings([["agents/example.md", "Load the `absent-carrier` skill"]])).toEqual([
      "agents/example.md loads `absent-carrier` and no skill directory carries it",
    ]);
    expect(
      loadResolutionFindings(
        [["agents/example.md", "Load the `documentation-guidance` skill"]],
        () => "other-guidance"
      )
    ).toEqual(["agents/example.md loads `documentation-guidance` and its frontmatter names `other-guidance`"]);
  });

  it("states each carrier's required facts", () => {
    for (const [name, facts] of Object.entries(CARRIER_FACTS)) {
      const body = carrierText(name);
      expect(body, `${name} exists with a body`).not.toBe("");
      expect(missingFacts(body, facts), `${name} states its artifact's facts`).toEqual([]);
      expect(body.split("**Exemplar:**").length - 1, `${name} carries one worked exemplar`).toBe(1);
    }
  });

  it("reds a carrier hollowed of one required fact", () => {
    // One fact at a time, so a red run names the fact the carrier lost.
    for (const [name, facts] of Object.entries(CARRIER_FACTS)) {
      const body = carrierText(name);
      for (const fact of facts) {
        expect(missingFacts(body.split(fact).join(""), [fact]), `${name} reds without "${fact}"`).toEqual([fact]);
      }
    }
  });

  // The clauses every carrier states the same way: the three-part definition of
  // the why referent and the three language rules that hold across artifacts.
  // The language rule that scopes its detection target per artifact stays out.
  function sharedClauses(content) {
    const referent = headingRegion(content, '## The "Why" Referent', "\n## ");
    const language = headingRegion(content, "## Technical Language", "\n## ");
    return {
      definition: referent
        .split("\n")
        .filter((line) => /^\| (Chosen option|Plausible alternative|Deciding property) \|/.test(line)),
      language: language.split("\n").filter((line) => /^[234]\. /.test(line)),
    };
  }

  function sharedClauseDrift(carriers) {
    const [[firstName, firstBody], ...rest] = carriers;
    const reference = sharedClauses(firstBody);
    const findings = [];
    for (const key of ["definition", "language"]) {
      if (reference[key].length !== 3)
        findings.push(`${firstName} states ${reference[key].length} of 3 shared ${key} clauses`);
    }
    for (const [name, body] of rest) {
      const block = sharedClauses(body);
      for (const key of ["definition", "language"]) {
        if (block[key].length !== reference[key].length) {
          findings.push(`${name} states ${block[key].length} shared ${key} clauses against ${reference[key].length}`);
          continue;
        }
        reference[key].forEach((line, index) => {
          if (block[key][index] !== line) findings.push(`${name} drifts on the shared ${key} clause: ${line}`);
        });
      }
    }
    return findings;
  }

  it("states the shared clauses identically across the carriers", () => {
    expect(sharedClauseDrift(carrierSites())).toEqual([]);
  });

  it("reds a carrier stripped of a shared clause or drifted from one", () => {
    const carriers = carrierSites();
    const withoutLanguageRule = (body) =>
      body
        .split("\n")
        .filter((line) => !/^3\. /.test(line))
        .join("\n");
    const withoutDefinitionRow = (body) =>
      body
        .split("\n")
        .filter((line) => !line.startsWith("| Plausible alternative |"))
        .join("\n");
    for (const mutate of [withoutLanguageRule, withoutDefinitionRow]) {
      const mutated = carriers.map(([name, body], index) => [name, index === 1 ? mutate(body) : body]);
      expect(sharedClauseDrift(mutated), "a removed shared clause must red").not.toEqual([]);
    }
  });

  it("loads each carrier at the sites its artifact belongs to", () => {
    expect(producerLoadFindings(loadSites())).toEqual([]);
  });

  it("reds a site that loads a carrier its artifact does not cover", () => {
    const sites = loadSites();
    const withExtraLoad = (site, line) =>
      sites.map(([name, content]) => (name === site ? [name, `${content}\n\n${line}`] : [name, content]));
    expect(
      producerLoadFindings(
        withExtraLoad("agents/scribe.md", `Load the \`${COMMENTS_GUIDANCE}\` skill before writing a comment`)
      )
    ).toEqual([`agents/scribe.md loads \`${COMMENTS_GUIDANCE}\`, which its artifact does not cover`]);
    expect(
      producerLoadFindings([["skills/example-guidance/SKILL.md", `Load the \`${COMMIT_MESSAGE_GUIDANCE}\` skill`]])
    ).toEqual([
      `skills/example-guidance/SKILL.md loads \`${COMMIT_MESSAGE_GUIDANCE}\`, which its artifact does not cover`,
    ]);
  });

  it("reds a producer that drops a carrier its artifact needs", () => {
    // The instruction writes the carrier name mid-sentence, so the strip removes
    // the name itself: a load instruction left with an empty target names no
    // carrier, which is the shape of a dropped load.
    const withoutDocumentation = loadSites()
      .filter(([site]) => site === "agents/artisan.md")
      .map(([site, content]) => [site, content.split(DOCUMENTATION_GUIDANCE).join("")]);
    expect(producerLoadFindings(withoutDocumentation)).toEqual([
      `agents/artisan.md omits \`${DOCUMENTATION_GUIDANCE}\`, which its artifact needs`,
    ]);
  });

  it("retires the shared bundle it replaced", () => {
    expect(retiredGuidanceFindings(loadSites())).toEqual([]);
  });

  it("reds a surviving bundle directory or a lingering name", () => {
    expect(retiredGuidanceFindings([], true)).toEqual([`skills/${RETIRED_GUIDANCE_SKILL} survives the retirement`]);
    expect(
      retiredGuidanceFindings([["agents/example.md", `Load the \`${RETIRED_GUIDANCE_SKILL}\` skill`]], false)
    ).toEqual([`agents/example.md names the retired skill \`${RETIRED_GUIDANCE_SKILL}\``]);
  });
});

// A line citation belongs to a process record: the finding states the position
// the observer read beside the actual and the expected state, because the record
// is read against the revision the lifecycle pins. Durable text is read against
// a tree that moves under it, so its reference names a heading, a symbol, a file
// path, or an API name. Three properties hold that split where the writer and
// the reviewer each stand: no durable site carries the dated cell or demonstrates
// a line coordinate, the documentation carrier and its criterion state the
// anchor taxonomy, and the comment standard reads the same at the carrier and
// the criterion that judges a comment.
describe("moving-tree guidance sites", () => {
  function headingRegion(content, startHeading, endHeading) {
    const start = content.indexOf(startHeading);
    if (start === -1) return "";
    const end = content.indexOf(endHeading, start + startHeading.length);
    return content.slice(start, end === -1 ? undefined : end);
  }

  function missingFacts(content, facts) {
    return facts.filter((fact) => !content.includes(fact));
  }

  function presentFacts(content, facts) {
    return facts.filter((fact) => content.includes(fact));
  }

  const CAPTURED_CELL_FACTS = ["captured evidence", "capture date"];
  const COMMENT_FACTS = ["chosen option", "plausible alternative", "deciding property", "current design"];
  const ANCHOR_FACTS = ["heading", "symbol", "API name"];

  const reviewSkillText = readRoot(join("skills", "code-review-skill", "SKILL.md"));
  const scribeDurableDocumentation = headingRegion(readAgent("scribe.md"), "### Durable Documentation", "\n## Identity");
  const artisanCommentCheck = headingRegion(
    readAgent("artisan.md"),
    "10. **Code Quality Check**",
    "\n### Dispatching Committer"
  );
  const reviewDocumentationCriterion = headingRegion(reviewSkillText, "### Documentation", "\n### ");
  const reviewCommentsCriterion = headingRegion(reviewSkillText, "### Comments", "\n### ");

  // Every site whose reader holds the current tree: the three carriers, the
  // documentation rule the Scribe applies, and both review criteria. A reference
  // that resolves by content in the carrier resolves the same way where the role
  // and the reviewer apply it.
  const MOVING_TREE_SITES = [
    ["code-comment-guidance carrier", carrierText(COMMENTS_GUIDANCE)],
    ["documentation-guidance carrier", carrierText(DOCUMENTATION_GUIDANCE)],
    ["commit-message-guidance carrier", carrierText(COMMIT_MESSAGE_GUIDANCE)],
    ["agents/scribe.md Durable Documentation", scribeDurableDocumentation],
    ["code-review-skill Documentation", reviewDocumentationCriterion],
    ["code-review-skill Comments", reviewCommentsCriterion],
    ["agents/artisan.md Code Quality Check", artisanCommentCheck],
  ];

  const ANCHOR_SITES = [
    ["documentation-guidance carrier", carrierText(DOCUMENTATION_GUIDANCE)],
    ["code-review-skill Documentation", reviewDocumentationCriterion],
  ];

  const COMMENT_STANDARD_SITES = [
    ["code-comment-guidance carrier", carrierText(COMMENTS_GUIDANCE)],
    ["code-review-skill Comments", reviewCommentsCriterion],
  ];

  it("keeps the process-record evidence cell out of durable guidance", () => {
    for (const [site, region] of MOVING_TREE_SITES) {
      expect(region, `${site} must carry the section`).not.toBe("");
      expect(presentFacts(region, CAPTURED_CELL_FACTS), `${site} resolves durable text by content`).toEqual([]);
    }
  });

  it("names the durable site that reintroduces the evidence cell", () => {
    // Injected offender: the sentence the durable sites used to carry, appended
    // to each in turn, so the finding names the site that took the cell back.
    for (const [site, region] of MOVING_TREE_SITES) {
      const offender = `${region}\nThe finding records file:line in the captured evidence cell with its capture date.\n`;
      expect(presentFacts(offender, CAPTURED_CELL_FACTS), `${site} reds on a reintroduced cell`).toEqual(
        CAPTURED_CELL_FACTS
      );
    }
  });

  // A durable reference names the thing rather than a position in the tree. Each
  // pattern matches a demonstrated coordinate — a value a reader could copy out
  // of the text — so the rationale that names a line number as the form it
  // avoids keeps its place while a real example reds.
  const POSITIONAL_CITATION_FACTS = [
    { token: "path with line", pattern: /\b[\w./-]+\.\w+:\d+\b/ },
    { token: "Line <number>", pattern: /\bLine \d+\b/ },
    { token: "Line <n>", pattern: /\bLine <[^>]*>/ },
    { token: "path:line", pattern: /\bpath:line\b/ },
  ];

  function positionalCitationFacts(content) {
    return POSITIONAL_CITATION_FACTS.filter((fact) => fact.pattern.test(content)).map((fact) => fact.token);
  }

  it("keeps a demonstrated line coordinate out of durable guidance", () => {
    for (const [site, region] of MOVING_TREE_SITES) {
      expect(region, `${site} must carry the section`).not.toBe("");
      expect(positionalCitationFacts(region), `${site} anchors durable text by content`).toEqual([]);
    }
  });

  it("names the durable site that demonstrates a line coordinate", () => {
    // One rendered coordinate, appended to each site in turn, so the finding
    // names the site a reader could copy a position out of.
    for (const [site, region] of MOVING_TREE_SITES) {
      const offender = `${region}\nThe review comment cites src/services/order.ts:45 beside the change.\n`;
      expect(positionalCitationFacts(offender), `${site} reds on a demonstrated coordinate`).toEqual([
        "path with line",
      ]);
    }
  });

  it("states the content anchor at every documentation site", () => {
    for (const [site, region] of ANCHOR_SITES) {
      expect(region, `${site} must carry the section`).not.toBe("");
      expect(missingFacts(region, ANCHOR_FACTS), `${site} states the anchor taxonomy`).toEqual([]);
    }
  });

  it("reds a documentation site stripped of the anchor taxonomy", () => {
    // One taxonomy fact at a time, so a red run names the fact the site lost.
    for (const fact of ANCHOR_FACTS) {
      for (const [site, region] of ANCHOR_SITES) {
        const stripped = region.split(fact).join("");
        expect(missingFacts(stripped, [fact]), `${site} reds without "${fact}"`).toEqual([fact]);
      }
    }
  });

  // The anchor facts a site states, reported as a finding that names the site
  // and the fact it dropped. The agreement assertions below run this over each
  // operand, so a writer-side drift reds exactly as a reviewer-side one does.
  function anchorAgreementFindings(sites) {
    const findings = [];
    for (const [site, region] of sites) {
      for (const fact of ANCHOR_FACTS) {
        if (!region.includes(fact)) findings.push(`${site} omits the anchor fact "${fact}"`);
      }
    }
    return findings;
  }

  it("states one comment standard and one anchor standard at the writer and reviewer sites", () => {
    for (const [site, region] of COMMENT_STANDARD_SITES) {
      expect(region, `${site} must carry the section`).not.toBe("");
      expect(missingFacts(region, COMMENT_FACTS), `${site} carries the comment standard`).toEqual([]);
    }
    // The anchor rule binds the same two operands at both ends of the review:
    // the documentation carrier and the reviewer's criterion state one fact set,
    // so a documented reference and a reviewed one resolve the same way.
    expect(anchorAgreementFindings(ANCHOR_SITES)).toEqual([]);
  });

  it("names each site that judges a different standard than its counterpart", () => {
    // Injected offender: the alternative dropped in favour of an outcome label,
    // which leaves a believable comment rule that no longer matches the writer's.
    for (const [site, region] of COMMENT_STANDARD_SITES) {
      const drifted = region.split("plausible alternative").join("expected outcome");
      expect(missingFacts(drifted, COMMENT_FACTS), `${site} reds when its standard drifts`).toEqual([
        "plausible alternative",
      ]);
    }
    // One operand at a time and one fact at a time: the documentation carrier
    // and the reviewer criterion each lose an anchor term in turn, so a
    // writer-side drift reds the agreement as surely as a reviewer-side one, and
    // the finding names the site that drifted.
    for (const [site, region] of ANCHOR_SITES) {
      for (const fact of ANCHOR_FACTS) {
        const stripped = region.split(fact).join("");
        expect(anchorAgreementFindings([[site, stripped]]), `${site} reds without "${fact}"`).toEqual([
          `${site} omits the anchor fact "${fact}"`,
        ]);
      }
    }
  });
});

// The permission model has one home: the `permission-model` skill. Five facts
// live there — the whitelist the harness enforces, the loop that settles a
// missing allowance across lifecycles, the distinction between role grants and
// lifecycle lists, the compound-command denial semantics, and the procedure any
// role follows for a missing grant. The README keeps its short architectural
// statement and points at that home, and the five roles that load the skill
// carry the grant by name. Chosen option: one skill carries the model and the
// README links it. Plausible alternative: restate the loop in the README beside
// the architectural statement, which would give the model a second home free to
// drift from the skill. Deciding property: the roles load the skill, so the
// skill is the carrier every reader reaches and the README stays an architecture
// overview.
const PERMISSION_MODEL_SKILL = "permission-model";
const PERMISSION_MODEL_PATH = join("skills", PERMISSION_MODEL_SKILL, "SKILL.md");
const PERMISSION_MODEL_GRANTED_ROLES = [
  "overseer.md",
  "habit-builder.md",
  "artisan.md",
  "inspector.md",
  "committer.md",
];
const PERMISSION_MODEL_SECTIONS = [
  {
    heading: "## The Whitelist",
    facts: ["Deny by default", "Allow gradually", "cannot be exhaustive", "whitelist"],
  },
  {
    heading: "## The Missing-Grant Loop",
    facts: [
      "process friction",
      "Habit Builder",
      "issue tool",
      "injected into the Overseer's INTENT",
      "Permit",
      "Deny",
      "arbitrary code execution, arbitrary deletion",
    ],
  },
  {
    heading: "## Role Grants and Lifecycle Lists",
    facts: ["Role grants", "Lifecycle lists", "Across lifecycles", "phase by phase", "neither is derived from the other"],
  },
  {
    heading: "## Compound Shell Commands",
    facts: ["denied as a unit", "every segment is allowed", "names the segment that was denied", "what to do instead", "`workdir`"],
  },
  {
    heading: "## Missing-Grant Procedure",
    facts: ["Read the denial", "dedicated tool", "Record the friction", "process-friction row", "observed allow or deny outcome", "Load the `escalation-protocol` skill"],
  },
];

// The loop's own step wording and section names: the sweep below holds each one
// to the skill, so the loop cannot take up a second home in a carrier that
// loads without the task.
const PERMISSION_MODEL_LOOP_HOME_TERMS = [
  "Missing-Grant Loop",
  "Missing-Grant Procedure",
  "injected into the Overseer's INTENT",
];

function permissionModelSectionFindings(content) {
  const findings = [];
  for (const { heading, facts } of PERMISSION_MODEL_SECTIONS) {
    const section = sectionBetween(content, heading, "\n## ");
    if (section === "") {
      findings.push(`permission-model skill carries no "${heading}" section`);
      continue;
    }
    for (const fact of facts) {
      if (!section.includes(fact)) findings.push(`${heading} omits "${fact}"`);
    }
  }
  return findings;
}

function permissionModelGrantFindings(read = readAgent) {
  const findings = [];
  for (const role of PERMISSION_MODEL_GRANTED_ROLES) {
    if (effectiveCapability(read(role), "skill", PERMISSION_MODEL_SKILL) !== "granted") {
      findings.push(`${role} carries no skill grant for ${PERMISSION_MODEL_SKILL}`);
    }
  }
  return findings;
}

function permissionModelLoopHomeFindings(sites) {
  const findings = [];
  for (const [site, content] of sites) {
    for (const term of PERMISSION_MODEL_LOOP_HOME_TERMS) {
      if (content.includes(term)) findings.push(`${site} restates the permission loop's "${term}"`);
    }
  }
  return findings;
}

describe("permission model home and role grants", () => {
  const skillPath = join(ROOT, PERMISSION_MODEL_PATH);
  const skill = existsSync(skillPath) ? readRoot(PERMISSION_MODEL_PATH) : "";

  it("carries the model in the permission-model skill", () => {
    expect(skill, "the permission-model skill must exist on disk").not.toBe("");
    expect(skill).toMatch(/^name:\s*permission-model\s*$/m);
    expect(skill.slice(0, skill.indexOf("\n---", 3))).toContain("description:");
    expect(permissionModelSectionFindings(skill)).toEqual([]);
  });

  it("reds each section hollowed of its facts", () => {
    expect(skill, "the skill must be readable — an empty read makes the hollow check vacuous").not.toBe("");
    for (const { heading, facts } of PERMISSION_MODEL_SECTIONS) {
      const section = sectionBetween(skill, heading, "\n## ");
      expect(section, `the skill must carry the "${heading}" section`).not.toBe("");
      for (const fact of facts) {
        const hollowed = section.split(fact).join("the rule");
        expect(hollowed, `"${fact}" must appear in ${heading} to strip`).not.toEqual(section);
        const hollowedSkill = skill.replace(section, hollowed);
        expect(
          permissionModelSectionFindings(hollowedSkill),
          `${heading} must red without "${fact}"`
        ).toContain(`${heading} omits "${fact}"`);
      }
    }
  });

  it("grants the skill by name to the five roles that load it", () => {
    expect(permissionModelGrantFindings()).toEqual([]);
  });

  it("reds a role whose grant for the skill is dropped", () => {
    // Mutation fixtures are synthetic definitions: one role shape grants skill
    // broadly, the other denies it by default and relies on an explicit allow.
    // Removing a redundant explicit allow from the blanket shape stays granted,
    // while a definition with no skill capability blocks in either finding.
    const blanketWithRedundant = syntheticPermissionsDocument([
      { action: "skill", resource: "*", effect: "allow" },
      { action: "skill", resource: PERMISSION_MODEL_SKILL, effect: "allow" },
    ]);
    const blanketWithoutRedundant = syntheticPermissionsDocument([
      { action: "skill", resource: "*", effect: "allow" },
    ]);
    const denyByDefaultDropped = syntheticPermissionsDocument([
      { action: "skill", resource: "*", effect: "deny" },
    ]);
    const blanketDropped = syntheticPermissionsDocument([
      { action: "read", resource: "*", effect: "allow" },
    ]);
    expect(effectiveCapability(blanketWithRedundant, "skill", PERMISSION_MODEL_SKILL)).toBe("granted");
    expect(effectiveCapability(blanketWithoutRedundant, "skill", PERMISSION_MODEL_SKILL)).toBe("granted");
    expect(effectiveCapability(denyByDefaultDropped, "skill", PERMISSION_MODEL_SKILL)).toBe("blocked");
    expect(effectiveCapability(blanketDropped, "skill", PERMISSION_MODEL_SKILL)).toBe("blocked");
    for (const role of PERMISSION_MODEL_GRANTED_ROLES) {
      expect(
        permissionModelGrantFindings((file) => (file === role ? denyByDefaultDropped : readAgent(file)))
      ).toEqual([`${role} carries no skill grant for ${PERMISSION_MODEL_SKILL}`]);
    }
  });

  it("keeps the README statement and points at the skill", () => {
    const readme = readRoot("README.md");
    expect(readme).toContain("Permissions are limited by design");
    expect(readme).toContain(PERMISSION_MODEL_SKILL);
    expect(readme).toContain(PERMISSION_MODEL_PATH);
  });

  it("keeps the loop in the skill alone", () => {
    const sites = [
      ["README.md", readRoot("README.md")],
      ["AGENTS.md", readRoot("AGENTS.md")],
      ...agentFiles().map((file) => [`agents/${file}`, readAgent(file)]),
    ];
    expect(permissionModelLoopHomeFindings(sites)).toEqual([]);
    const offender = permissionModelLoopHomeFindings([
      ["README.md", `${readRoot("README.md")}\ninjected into the Overseer's INTENT`],
    ]);
    expect(offender).toEqual([
      `README.md restates the permission loop's "injected into the Overseer's INTENT"`,
    ]);
  });
});

// The guarded-surface contract names one plugin's hook, its registered tool
// surfaces, its curator-route handlers and the bound that every other channel
// sits outside that hook by construction. A hook, a tool surface or a handler
// is a plugin internal that no agent needs to follow a ground rule, so the
// contract lives on the knowledge-gate plugin's own documented surface — the
// header comment a reader of the plugin meets first — while AGENTS.md carries
// the all-agent ground rule alone. The AGENTS.md section is read whole between
// its heading and the next, and the plugin surface is its leading comment
// block, so neither read can match prose elsewhere in the file.
const STORE_ROUTING_HEADING = "## Store Routing";
const STORE_ROUTING_GROUND_RULE_FACTS = [
  { id: "the curator-managed record fact", pattern: /curator-managed records/i },
  { id: "the gate-tool write route", pattern: /through the gate's issue and memory tools/i },
  { id: "the phase that owns the work", pattern: /route it to the phase that owns the work/i },
  { id: "the direct-edit consequence", pattern: /changes the bytes and leaves the issue unchanged/i },
];
const STORE_ROUTING_PLUGIN_INTERNALS = [
  {
    id: "the hook event",
    pattern: /tool\.execute\.before/,
    sample: "The `tool.execute.before` hook refuses direct store writes.",
  },
  {
    id: "the registered tool surfaces",
    pattern: /registered tool surfaces/i,
    sample: "It covers the registered tool surfaces.",
  },
  {
    id: "the curator-route handler path",
    pattern: /curator-route tools write through their own handlers/i,
    sample: "Curator-route tools write through their own handlers.",
  },
  {
    id: "the hook bound",
    pattern: /\bhook\b/i,
    sample: "Every other channel is outside the hook by construction.",
  },
  {
    id: "the plugin mechanism",
    pattern: /\bplugin\b/i,
    sample: "The plugin owns the guard.",
  },
];
const GUARDED_SURFACE_FACTS = [
  { id: "the tool hook event", pattern: /`tool\.execute\.before` hook/ },
  { id: "the registered tool surfaces", pattern: /registered tool surfaces/i },
  {
    id: "the curator-route handler path",
    pattern: /curator-route tools write through their own handlers/i,
  },
  { id: "the outside-hook bound", pattern: /every other channel is outside the hook by construction/i },
];

function storeRoutingFindings(content) {
  const section = sectionBetween(content, STORE_ROUTING_HEADING, "\n## ");
  if (section === "") return ["AGENTS.md carries no Store Routing section"];
  const findings = STORE_ROUTING_GROUND_RULE_FACTS.filter((fact) => !fact.pattern.test(section)).map(
    (fact) => `AGENTS.md Store Routing is missing ${fact.id}`
  );
  for (const internal of STORE_ROUTING_PLUGIN_INTERNALS) {
    if (internal.pattern.test(section)) {
      findings.push(`AGENTS.md Store Routing carries plugin internal ${internal.id}`);
    }
  }
  return [...findings, ...purityFindings(section, "AGENTS.md Store Routing")];
}

// The plugin's documented surface: its leading comment block, joined into one
// prose region so a wrapped comment line reads as the sentence it carries.
function pluginDocumentedSurface(name) {
  const source = readRoot(join("plugins", name, "index.js"));
  const lines = [];
  for (const line of source.split("\n")) {
    if (!line.startsWith("//")) break;
    lines.push(line.replace(/^\/\/\s?/, ""));
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

function guardedSurfaceFindings(surface) {
  if (surface === "") return ["knowledge-gate plugin carries no documented surface"];
  return GUARDED_SURFACE_FACTS.filter((fact) => !fact.pattern.test(surface)).map(
    (fact) => `knowledge-gate documented surface is missing ${fact.id}`
  );
}

describe("store-routing guarded surface contract", () => {
  const groundRules = readRoot("AGENTS.md");
  const documentedSurface = pluginDocumentedSurface("knowledge-gate");

  it("keeps the all-agent routing ground rule in AGENTS.md with no plugin internals", () => {
    expect(storeRoutingFindings(groundRules)).toEqual([]);
  });

  it("states the hook event, the registered tool surfaces, the curator-route handler path and the outside-hook bound on the plugin's documented surface", () => {
    expect(documentedSurface, "the plugin header must be readable").not.toBe("");
    expect(guardedSurfaceFindings(documentedSurface)).toEqual([]);
  });

  it("fails when the AGENTS.md section is deleted, hollowed of a fact, or takes back a plugin internal", () => {
    expect(
      storeRoutingFindings(groundRules.replace(STORE_ROUTING_HEADING, "## Store Notes"))
    ).toContain("AGENTS.md carries no Store Routing section");

    const section = sectionBetween(groundRules, STORE_ROUTING_HEADING, "\n## ");
    expect(section, "AGENTS.md must carry the Store Routing section to hollow").not.toBe("");
    for (const fact of STORE_ROUTING_GROUND_RULE_FACTS) {
      const match = section.match(fact.pattern);
      expect(match, `"${fact.id}" must appear in Store Routing to strip`).not.toBeNull();
      const hollowed = section.replace(match[0], "the record");
      expect(
        storeRoutingFindings(groundRules.replace(section, hollowed)),
        `Store Routing must red without ${fact.id}`
      ).toContain(`AGENTS.md Store Routing is missing ${fact.id}`);
    }
    for (const internal of STORE_ROUTING_PLUGIN_INTERNALS) {
      const injected = `${section}\n${internal.sample}\n`;
      expect(
        storeRoutingFindings(groundRules.replace(section, injected)),
        `Store Routing must red when it takes back ${internal.id}`
      ).toContain(`AGENTS.md Store Routing carries plugin internal ${internal.id}`);
    }
  });

  it("reds the plugin documented surface hollowed of any guarded-surface fact or with the bound reversed", () => {
    expect(documentedSurface, "the plugin header must be readable").not.toBe("");
    for (const fact of GUARDED_SURFACE_FACTS) {
      const match = documentedSurface.match(fact.pattern);
      expect(match, `"${fact.id}" must appear on the documented surface to strip`).not.toBeNull();
      const hollowed = documentedSurface.replace(match[0], "the guard scope");
      expect(
        guardedSurfaceFindings(hollowed),
        `the documented surface must red without ${fact.id}`
      ).toContain(`knowledge-gate documented surface is missing ${fact.id}`);
    }
    const reversed = documentedSurface.replace(
      "every other channel is outside the hook by construction",
      "every other channel is inside the hook by construction"
    );
    expect(reversed).not.toEqual(documentedSurface);
    expect(guardedSurfaceFindings(reversed)).toContain(
      "knowledge-gate documented surface is missing the outside-hook bound"
    );
  });
});
