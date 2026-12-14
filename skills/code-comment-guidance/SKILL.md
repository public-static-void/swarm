---
name: code-comment-guidance
description: "Writing guidance for code comments: the decision a comment states, the plausible alternative it names, the property that decided between the two, and the content anchor a reference uses. Trigger on: comment, code comment, inline comment."
---

# Code Comment Guidance

## Overview

A code comment states the design decision a block of code leaves implicit: a rounding strategy, a deliberate ordering, a workaround for a boundary condition, a cache key picked for its invalidation behavior, a retry budget set by an upstream quota.

The comment describes the current design. Version control holds the edit history, so the comment reads the same after the tenth edit as it did on the first day.

This carrier serves the role that writes comments while it changes code. It states the why referent, the comment's own content, the language a comment uses, one worked exemplar, and the checklist that closes the artifact.

## The "Why" Referent

A request to explain why a non-obvious solution was chosen asks for the choice the artifact encodes. Three parts carry it:

| Part | Content |
|---|---|
| Chosen option | The option the artifact takes. |
| Plausible alternative | The option a competent reader would otherwise expect. |
| Deciding property | The property that makes the chosen option the right one here: correctness, exactness, cost, or compatibility. |

A reader arrives with the alternative already in mind — the obvious loop, the default rounding mode, the usual cache key. The alternative names that expectation, and the deciding property states which fact separates the two.

## Code Comments

- **The comment describes the current design.** Version control holds the edit history, so the comment states what the code does and which decision it encodes.
- **Self-evident code states its behavior through its name.** A named function, a named constant, and a typed signature carry the mechanics on their own, and a reader follows them from the name alone. The comment spends its words on the decision the name leaves open.
- **A non-trivial block earns its comment.** The places worth writing about are the ones a careful reader pauses at: an unusual algorithm, an order that matters, a boundary the code treats specially.
- **The comment states the deciding property in the vocabulary of the domain.** Exactness for money, idempotence for retries, linear cost for a hot path, wire compatibility for a protocol.
- **A comment that points elsewhere names the symbol, the function, the file path, or the API name.** A reference that names the thing it points at resolves after the code around it shifts, because the name travels with the thing.

## Technical Language

Four rules cover the language of a comment.

1. **Match the artifact's language.** Detect the predominant language of the existing comments, then write the new comment in that language. A German project's comments are German.
2. **Keep a concept's established term in its written form.** A technical term that names the concept in the project's working language stays as the project writes it, so `Cache`, `Branch`, `Repository`, `Commit`, and `Deployment` appear in the project's spelling.
3. **Use the established native term where the language has one.** A language with a settled technical vocabulary supplies its own word for a concept, and that word carries the concept in the sentence.
4. **Write a multi-word concept in the community's form.** The technical community of that language writes the concept in an established way, and its compound form is part of how the term reads.

**Language example — a German project writing a comment with English technical terms:**

```text
// Cache-Einträge werden nach dem Commit invalidiert; der Branch-Name bildet den Cache-Key.
```

The prose is German. `Cache`, `Commit`, `Branch`, and `Cache-Key` keep the form the project already writes, and the German sentence carries the reasoning.

## Exemplar

**Exemplar:**

```js
// Choice vs alternative: order totals accumulate through BigNumber, because
// float addition loses cents once a total is edited at volume, and exactness
// decides between the two.
```

The label names the structure. The chosen option is `BigNumber`; the plausible alternative is float addition; the deciding property is exactness under volume.

## Checklist

Read the comment once against these statements before delivering it.

- [ ] The comment names the chosen option, the plausible alternative, and the deciding property.
- [ ] The comment describes the current design, and version control holds the edit history.
- [ ] Self-evident code carries its behavior in its name, and each comment sits on a non-trivial block.
- [ ] A reference to another artifact names its symbol, function, file path, or API name.
- [ ] The comment uses the predominant language of the existing comments.
- [ ] Technical terms keep the written form the project's practitioners use, native terms included.
- [ ] Milestones, acceptance criteria, phases, and open questions appear in the knowledge documents rather than in the delivered artifact.
