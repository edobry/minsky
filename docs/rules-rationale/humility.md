# Design Principle: Humility — extended rationale

> Extracted from `.minsky/rules/humility.mdc` (corpus trim). This file holds
> connecting narrative trimmed around the directive text.
>
> Both escalation-packaging checklists (content + form) live in the **`/escalation-packaging`**
> skill, which carries them verbatim. `humility.mdc §Escalation packaging` carries the policy
> statement and an invoke-pointer. The verbatim-preservation constraint binds the SKILL rather
> than the rule, because that is where the checklists live. Nothing here changes agent behavior;
> the rule plus the skill it points to are the complete behavioral contract.

## Escalation packaging

The "Mechanical checklist" (5 items: state the question in plain language, inline full option
content, list decision drivers, make a recommendation, name what's not needed) is the
manual-discipline form of stage 4 (Packaging) in the Ask subsystem. Until that subsystem makes packaging structural, it is checklist-driven.
The failure it prevents: a decision correctly identified as principal-level but packaged in a form
(referent-only options, no inline content) that forces the user to round-trip for context.

## Form

The "Form" checklist (6 items: lead with what you need, name concrete objects, link the destination,
no agent jargon, ~120-word body budget, options-are-the-buttons) addresses a distinct failure
mode from completeness: an escalation can satisfy every Mechanical-checklist item and still be
unusable if it reads badly. The failure it prevents: an escalation routed to the right
decision-maker and packaged with complete content, but written in a form (role-labeled objects,
buried action, no direct link) the principal cannot act on without further digging.

## Cross-references

The Ask subsystem (stage 4, Packaging) · `communication-contract.mdc §Judgment calls are
load-bearing` (the sibling discipline for reports rather than escalations) · `humility.mdc`
(the compiled rule this document extends).
