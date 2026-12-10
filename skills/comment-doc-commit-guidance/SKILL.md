---
name: comment-doc-commit-guidance
description: "Writing guidance for the three text artifacts an agent delivers: code comments, project documentation, and commit messages. States what belongs in each, how to give the reason a non-obvious choice was made (chosen option, plausible alternative, deciding property), how to anchor a durable reference, and how to write in the project's own technical language. Trigger on: comment, code comment, documentation, docs, commit message, writing, technical language, terminology, project language."
---

# Comment, Documentation, and Commit-Message Guidance

## Overview

This skill carries the writing doctrine for the three artifacts an agent delivers as text: **code comments**, **project documentation**, and **commit messages**. Each section states what belongs in its artifact. The fourth section states which language the artifact uses.

The guidance is positive throughout: every sentence names the content a finished artifact carries, so a writer who follows the rules produces the artifact its reader needs.

An artifact carries its own subject — the design the code holds, the behavior the document describes, the change the commit lands. The work that produced it has its own home in the knowledge documents, where the identifiers a plan or a review carries hold the process trace.

## The "Why" Referent

A request to explain why a non-obvious solution was chosen asks for the choice the solution encodes. Three parts carry it:

| Part | Content |
|---|---|
| Chosen option | The option the code, document, or commit takes. |
| Plausible alternative | The option a competent reader would otherwise expect. |
| Deciding property | The property that makes the chosen option the right one here: correctness, exactness, cost, or compatibility. |

A reader arrives with the alternative already in mind — the obvious loop, the default rounding mode, the usual cache key. The alternative names that expectation, and the deciding property states which fact separates the two.

Three adjacent kinds of reasoning each have a home of their own, and each reads as a complete sentence there:

- **Edit history** — version control holds it. The artifact describes the current design, so the sentence stays true after the tenth edit as it was on the first day.
- **Process trace** — the knowledge documents hold it. A milestone, an acceptance criterion, a phase name, an open question, and a requirement code belong to the record of the work, which the plan, the review, and the knowledge documents carry.
- **Deviation rationale** — the decision record holds it, with the context, the decision, and the consequence in separate fields.

A comment or a commit body that reaches for one of these three carries the alternative-selection case from the table above in its place.

## Code Comments

A comment accompanies a choice the code leaves implicit: a rounding strategy, a deliberate ordering, a workaround for a boundary condition, a cache key picked for its invalidation behavior, a retry budget set by an upstream quota. The comment names the chosen option, the plausible alternative, and the property that decided between them.

- **The comment describes the current design.** Version control holds the edit history, so the comment states what the code does and which decision it encodes.
- **Self-evident code states its behavior through its name.** A named function, a named constant, and a typed signature carry the mechanics on their own, and a reader follows them from the name alone. The comment spends its words on the decision the name leaves open.
- **A non-trivial block earns its comment.** The places worth writing about are the ones a careful reader pauses at: an unusual algorithm, an order that matters, a boundary the code treats specially.
- **The comment states the deciding property in the vocabulary of the domain.** Exactness for money, idempotence for retries, linear cost for a hot path, wire compatibility for a protocol.

**Positive example — choice vs alternative:**

```js
// Choice vs alternative: order totals accumulate through BigNumber, because
// float addition loses cents once a line is edited at volume, and exactness
// decides between the two.
```

The label names the structure. The chosen option is `BigNumber`; the plausible alternative is float addition; the deciding property is exactness under volume.

## Documentation

Durable prose describes the artifact as it stands. A reader opens the document, reads the current contract, and uses it without reconstructing a timeline.

- **The document states the current behavior in its own words.** The reader learns the contract from the document, so the contract is what the document says.
- **A durable reference anchors by content:** a heading, a symbol or function name, a file path, or an API name. Each of these survives a reorganization, a refactor, and a shift of a few lines.
- **A line number belongs to the captured evidence cell** — the review or analysis row that observed the code — paired with its capture date. The row records a snapshot; the document carries the content anchor.
- **A deviation rationale belongs in the decision record**, which states the context, the decision, and the consequence.
- **A contract change belongs in the document that owns the contract.** The document named for the contract states the new contract in full, and its readers find the current behavior there.
- **The documented subject stays the artifact.** The document speaks about the API, the module, the service; the work that produced it lives in the knowledge documents.

**Positive example — durable anchor:**

```md
Order totals round through the pricing service. The pricing API reference
documents the exactness guarantee under "Rounding".

### Rounding

Line totals accumulate as exact decimals; the service returns a decimal total
and the caller converts once, at display time.
```

Every reference resolves by heading and API name. The paragraph reads the same after the file moves to another directory.

## Commit Messages

**Subject format:** `<type>(<scope>): <imperative description>`, imperative present tense, at most 72 characters. The subject names the change the commit lands, so a reader skimming the log reads a list of effects.

**Body:** the semantic effect, written for a reader of the code. Where the approach is non-obvious, the body names the alternative the commit passes over and the property that decided between them.

- **The message describes the commit as it lands.** The reader checks out this commit, and the body matches what the code does.
- **The body carries the design decision.** A reader who wonders why the change takes this shape finds the alternative and the deciding property in the body.
- **The process trace lives in the knowledge documents.** The message carries the subject and the design decision; the milestone, the acceptance criterion, the phase, and the review belong to the record the knowledge documents hold.

**Positive example — subject, semantic effect, alternative and property:**

```
fix(cart): sum line totals in exact decimal arithmetic

Cart totals now add through BigNumber. Float accumulation drops cents once a
line is edited at volume, and exactness decides between the two; the round-off
moves to display time.
```

The subject names the effect in the imperative within 72 characters. The body states the semantic effect for a reader of the code, names the alternative it passes over, and states the deciding property.

## Technical Language

Four rules cover comments, documentation prose, and commit subjects.

1. **Match the artifact's language.** Detect the predominant language of the existing comments, documentation prose, and commit subjects, then write the new artifact in that language. A German project's comments, documentation, and commit subjects are German.
2. **Keep a concept's established term in its written form.** A technical term that names the concept in the project's working language stays as the project writes it, so `Cache`, `Branch`, `Repository`, `Commit`, and `Deployment` appear in the project's spelling.
3. **Use the established native term where the language has one.** A language with a settled technical vocabulary supplies its own word for a concept, and that word carries the concept in the sentence.
4. **Write a multi-word concept in the community's form.** The technical community of that language writes the concept in an established way, and its compound form is part of how the term reads.

**Positive example — German project, English technical terms in their written form:**

```text
// Cache-Einträge werden nach dem Commit invalidiert; der Branch-Name bildet den Cache-Key.
// Die Ablaufsteuerung arbeitet mit dem bestehenden Deployment-Status des Services.
```

The prose is German. `Cache`, `Commit`, `Branch`, `Deployment`, and `Cache-Key` keep the form the project already writes, and the German sentence carries the reasoning.

## Examples

Positive exemplars, one per artifact class. Each one carries the content its class needs, so a writer can pattern-match against a finished shape.

**Code comment — choice and alternative on a non-trivial decision:**

```ts
// Choice vs alternative: the scheduler drains jobs in reverse priority order,
// because a failed high-priority job retries against a backlog that grows from
// the front, and starvation risk decides for the reverse order.
```

**Documentation — durable anchor instead of a line position:**

```md
Retry behavior lives in the queue client. The API reference documents the
backoff schedule under "Retry policy"; the implementation reads its caps from
the deployment configuration.
```

**Commit message — semantic effect with the design decision in the body:**

```
refactor(sync): batch index writes per transaction

Index updates now commit in batches per file. One transaction per line spent
most of its time in durability waits, and write throughput decides between the
two at the volumes the sync job reaches.
```

**Technical language — a German project writing mixed prose with English terms:**

```text
Der Commit enthält die Migration für den bestehenden Cache; das Deployment
liest die neue Konfiguration beim Start und wärmt den Cache vor.
```

## Checklist

Read the artifact once against these statements before delivering it.

- [ ] The comment names the chosen option, the plausible alternative, and the deciding property.
- [ ] The comment describes the current design, and version control holds the edit history.
- [ ] Self-evident code carries its behavior in its name, and each comment sits on a non-trivial choice.
- [ ] The document states the artifact as it stands, in its own words.
- [ ] Each durable reference resolves by heading, symbol, path, or API name.
- [ ] A captured line carries its capture date in the evidence cell that observed it.
- [ ] A contract change appears in the document that owns the contract.
- [ ] The commit subject follows `<type>(<scope>): <imperative description>` in the imperative present tense, at most 72 characters.
- [ ] The commit body states the semantic effect, with the alternative and the deciding property where the approach is non-obvious.
- [ ] Comments, documentation prose, and the commit subject use the predominant language of the existing artifact.
- [ ] Technical terms keep the written form the project's practitioners use, native terms included.
- [ ] Milestones, acceptance criteria, phases, and open questions appear in the knowledge documents rather than in the delivered artifact.
