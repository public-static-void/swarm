// eslint.security.config.mjs — SAST baseline for the rules layer.
// eslint-plugin-security's recommended rules are warn-level, so warnings are scan
// findings and only errors block. The prose guards below police process-workflow
// markers and metadata comments; behavioral wording is judged by the property
// criteria in the review skill, so no word-list rule is wired here. The
// assertion-shape guard is structural too: it reads the literal operand's line
// breaks, never its words.
import security from 'eslint-plugin-security'

// Minimal text parser: ESLint needs a parse result; the rule reads source lines
// directly, so an empty Program with source-tracking metadata suffices.
const textParser = {
  parseForESLint(text) {
    const lines = text.split('\n')
    return {
      ast: {
        type: 'Program',
        loc: { start: { line: 1, column: 0 }, end: { line: lines.length, column: lines[lines.length - 1].length } },
        range: [0, text.length],
        body: [],
        comments: [],
        tokens: [],
      },
      services: { isPlainText: true },
      scopeManager: null,
      visitorKeys: { Program: [] },
    }
  },
}

// ── no-meta-marker: purge regression guard ───────────────────────────────────
// Scans comments in plugin sources and tests, plus describe/it/test first-arg
// labels, for process-workflow meta markers (AC###, R###, NFR###, P###, EC##,
// BUG-##, issue-##, the space-separated BUG N / issue N citation a comment
// writes in prose, Finding #, F#, FM#, G#, RSK-##, T##-##, and milestone
// prefixes in labels). Fixture data lives in string literals (dispatch prompts,
// fixture KD paths, registry rows) — functional test input — so only comments
// and label strings are scanned, never code.
const META_MARKERS = [
  /\bAC\d+\b/,
  /\bR\d{3}\b/,
  /\bNFR\d+\b/,
  /\bP\d{3}\b/,
  /\bEC-?\d+\b/,
  /\bBUG-\d+\b/,
  /\bBUG \d+\b/i,
  /\bissue-\d+\b/i,
  /\bissue \d+\b/i,
  /\bFinding \d+\b/i,
  /\bF\d{2,3}\b/,
  /\bFM\d+\b/,
  /\bG\d\b/,
  /\bRSK-\d+\b/i,
  /\bT\d{2}-\d+\b/,
]
// Milestone-prefixed describe/it/test labels ("M1: ...", "M3 (F4): ...").
const LABEL_MILESTONE_PREFIX = /\bM[1-5]:/

// Functional naming contracts, not workflow meta markers: the knowledge-gate
// generates and parses issue-file IDs of the form "ISSUE-001" (3-digit), so
// the uppercase ID form is legitimate fixture/contract data everywhere.
const MARKER_ALLOWLIST = [/\bISSUE-\d{3}\b/]

function firstMarkerText(text) {
  if (MARKER_ALLOWLIST.some((pattern) => pattern.test(text))) return null
  for (const pattern of META_MARKERS) {
    const match = pattern.exec(text)
    if (match) return match[0]
  }
  return null
}

const noMetaMarker = {
  meta: {
    type: 'problem',
    docs: { description: 'Reject process-workflow meta markers in comments and test labels' },
    messages: {
      marker: 'Meta marker "{{marker}}" in {{where}} — reference fixture data by value, not by workflow code.',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const lines = comment.value.split('\n')
          lines.forEach((line, i) => {
            const hit = firstMarkerText(line)
            if (hit) {
              context.report({
                loc: { line: comment.loc.start.line + i, column: 0 },
                messageId: 'marker',
                data: { marker: hit, where: 'a comment' },
              })
            }
          })
        }
        context.sourceCode.lines.forEach((line, i) => {
          if (!/^\s*(describe|it|test)\s*\(\s*['"]/.test(line)) return
          const start = line.indexOf("'") >= 0 ? line.indexOf("'") : line.indexOf('"')
          const quote = line[start]
          const label = line.slice(start + 1, line.lastIndexOf(quote))
          const hit = firstMarkerText(label)
          const prefix = LABEL_MILESTONE_PREFIX.exec(label)
          if (hit) {
            context.report({
              loc: { line: i + 1, column: 0 },
              messageId: 'marker',
              data: { marker: hit, where: 'a test label' },
            })
          } else if (prefix) {
            context.report({
              loc: { line: i + 1, column: 0 },
              messageId: 'marker',
              data: { marker: prefix[0], where: 'a test label' },
            })
          }
        })
      },
    }
  },
}

const sourceMetaMarkerConfig = {
  files: ['plugins/**/*.js', 'tests/**/*.js'],
  plugins: { 'meta-marker': { rules: { 'no-meta-marker': noMetaMarker } } },
  rules: { 'meta-marker/no-meta-marker': 'error' },
}

// ── no-verbatim-assertion: structural assertion-shape backstop ───────────────
// Flags an inline string-literal expected operand that carries a line break
// (a literal newline or a \n escape) passed to `.toContain` or `.toMatch`.
// The rule reads the AST call shape rather than the literal's words: a lexical
// detector would repeat the retired word-list failure and flag computed output,
// so variables, rendered output, array members and regex literals stay
// unflagged. Backstop only — a literal held in a variable is out of reach.
const VERBATIM_ASSERTION_MATCHERS = new Set(['toContain', 'toMatch'])

const noVerbatimAssertion = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Reject inline multi-line string literals as expected operands of toContain and toMatch',
    },
    messages: {
      verbatim:
        'String literal expected operand spans lines — assert parsed structure or computed output instead of passing a literal block to .{{matcher}}().',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee
        if (!callee || callee.type !== 'MemberExpression') return
        let matcher = null
        if (callee.computed) {
          if (
            callee.property &&
            callee.property.type === 'Literal' &&
            typeof callee.property.value === 'string'
          ) {
            matcher = callee.property.value
          }
        } else if (callee.property && callee.property.type === 'Identifier') {
          matcher = callee.property.name
        }
        if (!VERBATIM_ASSERTION_MATCHERS.has(matcher)) return
        const expected = node.arguments[0]
        if (!expected || expected.type !== 'Literal' || typeof expected.value !== 'string') return
        if (!/\r|\n/.test(expected.value)) return
        context.report({
          node: expected,
          messageId: 'verbatim',
          data: { matcher },
        })
      },
    }
  },
}

const assertionShapeConfig = {
  files: ['tests/**/*.js'],
  plugins: { 'assertion-shape': { rules: { 'no-verbatim-assertion': noVerbatimAssertion } } },
  rules: { 'assertion-shape/no-verbatim-assertion': 'error' },
}

// ── no-meta-marker-prose: docs-surface extension ─────────────────────────────
// Same token list over agent and skill prose. Three exclusions keep template
// and example content scannable: fenced blocks hold example data (mirroring
// the string-literal exclusion in code), {{ }} lines are template syntax for
// KD shapes rather than live trace, and convention lines stating the local
// contract may name token shapes while teaching the rule itself.
const PROSE_CONVENTION_ALLOWLIST = [/local contract/i]
const TEMPLATE_PLACEHOLDER_LINE = /{{|}}/

const noMetaMarkerProse = {
  meta: {
    type: 'problem',
    docs: { description: 'Reject process-workflow meta markers in agent and skill prose' },
    messages: {
      marker:
        'Meta marker "{{marker}}" in docs prose — state the local contract and keep process trace in KDs.',
    },
  },
  create(context) {
    const lines = context.sourceCode.lines
    return {
      Program() {
        // Skip leading YAML frontmatter (--- ... ---).
        let start = 0
        if (lines.length > 0 && lines[0].trim() === '---') {
          for (let i = 1; i < lines.length; i++) {
            if (lines[i].trim() === '---') {
              start = i + 1
              break
            }
          }
        }
        let inFence = false
        for (let lineIndex = start; lineIndex < lines.length; lineIndex++) {
          const line = lines[lineIndex]
          if (line.trimStart().startsWith('```')) {
            inFence = !inFence
            continue
          }
          if (inFence) continue
          if (TEMPLATE_PLACEHOLDER_LINE.test(line)) continue
          if (PROSE_CONVENTION_ALLOWLIST.some((pattern) => pattern.test(line))) continue
          const hit = firstMarkerText(line)
          if (hit) {
            context.report({
              loc: { line: lineIndex + 1, column: 0 },
              messageId: 'marker',
              data: { marker: hit },
            })
          }
        }
      },
    }
  },
}

const proseMetaMarkerConfig = {
  files: ['AGENTS.md', 'agents/**/*.md', 'skills/**/*.md'],
  languageOptions: { parser: textParser },
  plugins: { 'meta-marker': { rules: { 'no-meta-marker-prose': noMetaMarkerProse } } },
  rules: { 'meta-marker/no-meta-marker-prose': 'error' },
}

// ── no-metadata-comment: metadata-purity mirror at the lint layer ────────────
// Mirrors the guard's metadata-purity assertion over the span both markdown
// rules above skip: the leading frontmatter block is data (role config and the
// ordered permission rules), so a line-leading '#' inside it is a comment, not
// a rule. Only the leading region is scanned — a file whose first line is not
// '---' has no region, and a second '---' region later in the file stays out of
// scope by this leading-region rule rather than being folded into the first.
const noMetadataComment = {
  meta: {
    type: 'problem',
    docs: { description: 'Reject comment lines inside the leading metadata block' },
    messages: {
      'metadata-comment':
        'Comment line inside the leading metadata block — the frontmatter region carries data; state prose in the body.',
    },
  },
  create(context) {
    const lines = context.sourceCode.lines
    return {
      Program() {
        if (lines.length === 0 || lines[0].trim() !== '---') return
        let end = -1
        for (let i = 1; i < lines.length; i++) {
          if (lines[i].trim() === '---') {
            end = i
            break
          }
        }
        if (end === -1) return
        for (let lineIndex = 1; lineIndex < end; lineIndex++) {
          if (lines[lineIndex].trimStart().startsWith('#')) {
            context.report({
              loc: { line: lineIndex + 1, column: 0 },
              messageId: 'metadata-comment',
            })
          }
        }
      },
    }
  },
}

const metadataCommentConfig = {
  files: ['AGENTS.md', 'agents/**/*.md', 'skills/**/*.md'],
  languageOptions: { parser: textParser },
  plugins: { 'metadata-purity': { rules: { 'no-metadata-comment': noMetadataComment } } },
  rules: { 'metadata-purity/no-metadata-comment': 'error' },
}

export default [
  security.configs.recommended,
  sourceMetaMarkerConfig,
  assertionShapeConfig,
  proseMetaMarkerConfig,
  metadataCommentConfig,
]

export { noMetaMarker, noMetaMarkerProse, noMetadataComment, noVerbatimAssertion }
