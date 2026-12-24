---
name: documentation-guidance
description: "Writing guidance for user-facing documentation: the current behavior a document states, the content anchor a durable reference uses, and the language the prose carries. Trigger on: documentation, docs, project documentation, user-facing documentation."
---

# Documentation Guidance

## Overview

A document describes the artifact as it stands. A reader opens it, reads the current contract, and uses the artifact without reconstructing a timeline.

The documentation states the current behavior in its own words. The reader learns the contract from the prose, so the prose is the contract's home.

This carrier serves both roles that write user-facing documentation: the role that documents the code it changes and the role that composes the project's knowledge. It states the why referent, the documentation's own content, the language the prose uses, one worked exemplar, and the checklist that closes the artifact.

## The "Why" Referent

A request to explain why a non-obvious solution was chosen asks for the choice the artifact encodes. Three parts carry it:

| Part | Content |
|---|---|
| Chosen option | The option the artifact takes. |
| Plausible alternative | The option a competent reader would otherwise expect. |
| Deciding property | The property that makes the chosen option the right one here: correctness, exactness, cost, or compatibility. |

A reader arrives with the alternative already in mind — the obvious loop, the default rounding mode, the usual cache key. The alternative names that expectation, and the deciding property states which fact separates the two.

## Documentation

- **The document describes the artifact as it stands.** A reader opens the document, reads the current contract, and uses the artifact without reconstructing a timeline.
- **The document states the current behavior in its own words.** The reader learns the contract from the document, so the contract is what the document says.
- **A durable reference anchors by content:** a heading, a symbol or function name, a file path, or an API name. A content anchor survives an insertion, a deletion, a move, and a rename inside the tree, because the reference names the thing rather than a position in it. A line number is a coordinate that resolves to different content after any insertion above it.
- **A deviation rationale belongs in the decision record**, which states the context, the decision, and the consequence.
- **A contract change lands in the document that owns the contract.** The document named for the contract states the new contract in full, and its readers find the current behavior there.
- **The documented subject stays the artifact.** The document speaks about the API, the module, the service; the work that produced it lives in the knowledge documents.
- **Frame each behavioral instruction as the expected action.** A prohibition names the conduct to stop and leaves the action the reader performs to be inferred; the stated expected action is the contract the reader follows directly.

## Technical Language

Four rules cover the language of documentation prose.

1. **Match the artifact's language.** Detect the predominant language of the existing documentation prose, then write the new documentation in that language. A German project's documentation is German.
2. **Keep a concept's established term in its written form.** A technical term that names the concept in the project's working language stays as the project writes it, so `Cache`, `Branch`, `Repository`, `Commit`, and `Deployment` appear in the project's spelling.
3. **Use the established native term where the language has one.** A language with a settled technical vocabulary supplies its own word for a concept, and that word carries the concept in the sentence.
4. **Write a multi-word concept in the community's form.** The technical community of that language writes the concept in an established way, and its compound form is part of how the term reads.

**Language example — a German project writing documentation prose with English technical terms:**

```text
Der Commit enthält die Migration für den bestehenden Cache; das Deployment
liest die neue Konfiguration beim Start und wärmt den Cache vor.
```

The prose is German. `Commit`, `Cache`, and `Deployment` keep the form the project already writes, and the German sentences carry the behavior the reader follows.

## Exemplar

**Exemplar:**

```md
Order totals round through the pricing service. The pricing API reference
documents the exactness guarantee under "Rounding".

### Rounding

Line totals accumulate as exact decimals; the service returns a decimal total
and the caller converts once, at display time.
```

Every reference resolves by heading and API name, and the paragraph reads the same after the file moves to another directory.

## Checklist

Read the documentation once against these statements before delivering it.

- [ ] The document describes the artifact as it stands and states the current behavior in its own words.
- [ ] Each durable reference resolves by heading, symbol, file path, or API name.
- [ ] A deviation rationale sits in the decision record, with its context, decision, and consequence.
- [ ] A contract change appears in the document that owns the contract.
- [ ] The documentation uses the predominant language of the existing documentation prose.
- [ ] Technical terms keep the written form the project's practitioners use, native terms included.
- [ ] Milestones, acceptance criteria, phases, and open questions appear in the knowledge documents rather than in the delivered artifact.
