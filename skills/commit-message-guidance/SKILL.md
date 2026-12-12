---
name: commit-message-guidance
description: "Writing guidance for commit messages: the subject form, the semantic effect the body states, the alternative a non-obvious approach names, and the language the message carries. Trigger on: commit message, commit subject, commit body."
---

# Commit Message Guidance

## Overview

A commit message names the change the commit lands. A reader skims the log as a list of effects and opens a body when the approach needs explaining.

The message describes the commit as it lands. The reader checks out this commit, and the subject and body match what the code does.

This carrier serves the role that writes messages in both of its writing modes: the checkpoint that lands a unit of work and the cleanup that finishes it. It states the why referent, the message's own content, the language the message uses, one worked exemplar, and the checklist that closes the artifact.

## The "Why" Referent

A request to explain why a non-obvious solution was chosen asks for the choice the artifact encodes. Three parts carry it:

| Part | Content |
|---|---|
| Chosen option | The option the artifact takes. |
| Plausible alternative | The option a competent reader would otherwise expect. |
| Deciding property | The property that makes the chosen option the right one here: correctness, exactness, cost, or compatibility. |

A reader arrives with the alternative already in mind — the obvious loop, the default rounding mode, the usual cache key. The alternative names that expectation, and the deciding property states which fact separates the two.

## Commit Messages

**Subject:** `<type>(<scope>): <imperative description>`, imperative present tense, at most 72 characters. The subject names the change the commit lands, so a reader skimming the log reads a list of effects.

**Body:** the semantic effect, written for a reader of the code. Where the approach is non-obvious, the body names the alternative the commit passes over and the property that decided between the two.

- **The message describes the commit as it lands.** The reader checks out this commit, and the body matches what the code does.
- **The body carries the design decision.** A reader who wonders why the change takes this shape finds the alternative and the deciding property in the body.
- **The process trace lives in the knowledge documents.** The message carries the subject and the design decision; the milestone, the acceptance criterion, the phase, and the review belong to the record the knowledge documents hold.

## Technical Language

Four rules cover the language of a commit subject and body.

1. **Match the artifact's language.** Detect the predominant language of the existing commit subjects, then write the new subject and body in that language. A German project's commit subjects are German.
2. **Keep a concept's established term in its written form.** A technical term that names the concept in the project's working language stays as the project writes it, so `Cache`, `Branch`, `Repository`, `Commit`, and `Deployment` appear in the project's spelling.
3. **Use the established native term where the language has one.** A language with a settled technical vocabulary supplies its own word for a concept, and that word carries the concept in the sentence.
4. **Write a multi-word concept in the community's form.** The technical community of that language writes the concept in an established way, and its compound form is part of how the term reads.

**Language example — a German project writing a commit subject and body with English technical terms:**

```text
fix(cache): invalidierte Einträge nach dem Deployment neu laden

Der Cache liest die Konfiguration beim Start; das Deployment invalidiert die
Einträge, und der Neustart lädt sie neu.
```

The subject and the prose are German. `Cache` and `Deployment` keep the form the project already writes, and the German sentence carries the reasoning.

## Exemplar

**Exemplar:**

```text
refactor(sync): batch index writes per transaction

Index updates now commit in batches per file. One transaction per entry spent
most of its time in durability waits, and write throughput decides between the
two at the volumes the sync job reaches.
```

The subject names the effect in the imperative within 72 characters. The body states the semantic effect for a reader of the code, names the alternative it passes over, and states the deciding property.

## Checklist

Read the message once against these statements before delivering it.

- [ ] The subject follows `<type>(<scope>): <imperative description>` in the imperative present tense, at most 72 characters.
- [ ] The body states the semantic effect, with the alternative and the deciding property where the approach is non-obvious.
- [ ] The message describes the commit as it lands, so the body matches what the code does.
- [ ] The subject and body use the predominant language of the existing commit subjects.
- [ ] Technical terms keep the written form the project's practitioners use, native terms included.
- [ ] Milestones, acceptance criteria, phases, and open questions appear in the knowledge documents rather than in the delivered message.
