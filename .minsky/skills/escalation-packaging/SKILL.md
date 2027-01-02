---
name: escalation-packaging
description: >-
  Package a principal-facing escalation so it can be decided from the message alone —
  content and form checklists. Use before an ask, an AskUserQuestion, or any turn-ending
  question handing the principal a decision.
user-invocable: true
---

# Escalation packaging

Before filing an operator Ask whose answer gates all remaining work, or that a Claude chat will act on, read and follow `work-completion.mdc §Blocking operator Asks` in full: tool check, receipt, wait, claim. For any other Ask, leave `blocking` off and keep the receipt; if it later blocks, wait for it as that section says.

Identifying a decision as principal-level is necessary but not sufficient — the _form_ of the escalation determines whether the user can act on it. An escalation message must be **self-contained**: the user should be able to decide from the message alone, without round-tripping for context.

Two checklists, both required. The first is about COMPLETENESS (does the message contain what a decision needs?), the second about FORM (can it be read and acted on?). A message can pass the first and fail the second — that is exactly what the originating incident was.

## Before submitting a permission request

Check the proposed fields together. Use explicit option values `approve` and `decline` with descriptive labels. An option labelled “Allow” with value `allow` fails validation. Put the concrete risk in both the question and `downsideIfWrong`.

From the repo root, pipe the proposed public fields as JSON on stdin to this local check. Leave out receipts, credentials and private records. Fix any reported field before filing. This runs the input checks only and grants nothing.

```bash
# Replace this synthetic example with the proposed public fields.
cat <<'JSON' | bun --preload reflect-metadata -e '
  import { validateAsksCreateParams, validateAuthorizationApproveOptions, validateFormLintNotViolated } from "./src/adapters/shared/commands/asks";
  import { validatePermissionQuestionNamesDownside } from "./src/adapters/shared/commands/asks-downside-check";
  import { operatorNeedFor } from "./src/adapters/shared/commands/asks-operator-need";
  import { validateWhyNotCovered } from "./src/adapters/shared/commands/asks-own-request";
  const input = await Bun.stdin.json();
  for (const check of [validateAsksCreateParams, validateAuthorizationApproveOptions, validatePermissionQuestionNamesDownside, validateFormLintNotViolated, operatorNeedFor, validateWhyNotCovered]) {
    try { check(input); }
    catch { console.error(check.name, "rejected the proposed request"); process.exitCode = 1; }
  }
'
{
  "kind": "authorization.approve",
  "title": "Allow one overlapping edit?",
  "question": "Allow one exception to the overlap guard? A merge conflict could discard the rollback fix.",
  "whyNotCovered": "The request was \"get the rollback fix merged today\" and does not mention the other change.",
  "whyOperator": "The exception lifts a protection that the operator set.",
  "whyNow": "The rollback fix is finished and waits only for this file.",
  "downsideIfWrong": "A merge conflict could discard the rollback fix.",
  "options": [
    {
      "label": "Allow one exception",
      "value": "approve"
    },
    {
      "label": "Wait for the other change",
      "value": "decline"
    }
  ]
}
JSON
```

## When filing fails

Keep the gated action paused. A permission refusal or an operator decline is binding. In Codex, inspect `isError` and retain the original diagnostic privately before parsing text as JSON. Prefer structured content. Never print the raw envelope, receipt or private request.

- **An Ask ID was returned.** Keep that ID, even with warnings. Creation grants no permission. If the Ask has an answer, claim it before editing. To correct a warning, pass your current `waiterId` to `asks_edit` on that ID. If validation rejects the edit before writing, correct it and retry that edit. A successful edit naming the title, question, options or context refs ends the old receipt, even if the value is unchanged. Use the replacement `waiterId` for waits and claims and the new `waitCommand` when returned. Keep the old receipt only if the edit left it valid. If a required replacement is missing or the edit outcome is uncertain, stop the gated action and report it.
- **The server rejected input before creation.** Require an explicit diagnostic identifying a field check that failed before any write. Correct the fields yourself. For example, shorten a long label, keeping the scope of consent in the label and moving the rationale to the description. Preserve the decision, risks, meaning of each choice, valid option values and original `waiterId` if present. Rerun the local checks above. When they pass, call `asks_create` with the corrected input and classify the response again. Skip receipt recovery for that rejection. Never switch to chat, override validation or retry unchanged input.
- **Filing is uncertain.** A timeout, transport error, unreadable reply or generic error flag alone cannot establish rejection. A local check cannot tell you whether the server stored the Ask. Never resubmit. Only a create timeout with a retained receipt permits one `asks_list` lookup using just `waiterId` (see `work-completion.mdc §Blocking operator Asks`). Resume only with a unique `matched` ID. In every other uncertain case, stop the gated action and report the uncertainty.

If a correction would change the decision or the same validation error persists after correction, stop retrying and diagnose it. Continue independent work.

## Content checklist

Run this before posting an escalation:

**Before anything else: did they already ask for this?** Find the principal's own words that started the work and read them against the step. If the request includes the step, do it and report it in one line; a real downside does not change that. A line such as "only after Eugene's yes" in a task, a brief or a memory is an agent's sentence until you find the principal's words behind it. If the step is not included, quote the request in `whyNotCovered` and say why, or say where you searched. `asks_create` refuses to file without it and shows the recorded words of the task. (2026-12-31, on ask#16516: _"Why do you need my permission for this? I explicitly asked you to get this working."_)

**Check the decision in this question first.** Before `asks_create` or `AskUserQuestion`, search for what the person would decide. A passing /plan-task gate (p) in the same pass does not discharge this check. It covered the spec's decision. The question may raise another.

- Search accepted records in `docs/architecture/adr-*.md`, Notion under the Minsky home page, and answered Asks. Search the subject and previous names, including related work outside the filing task. Do this before designing around an unsettled assumption too.
- For a `direction.decide` or `authorization.approve` with a task, run `bun scripts/asks-prior-decisions.ts --task 'mt#N'` with the actual task number. It lists questions on that task, its parent and the tasks their specs name, including Asks named in those specs. Inspect relevant records privately by ID or with `--details`. Read the choice, date, full reply and note together. Check scope, later changes and who answered. A link alone proves no match. A failed source or incomplete lookup remains unknown.
- If the answer still settles this question, carry it forward. If it is open, use the existing Ask and keep its owner and receipt. Never spend a prior approval again. Ask only for the part still undecided and say what changed. When a limit rules out an option, give the check and identify whose limit it is (vendor, our code or this machine). Call an untried option untried.
- In the question or `contextRefs`, cite the governing record and state **match / extend / deviate** for the recommendation. Lead with any departure already made. If neither corpus governs, say “searched both corpora, none governs” and include the Ask search result. Keep the evidence brief. Never paste private replies or a list of irrelevant hits.

1. **State the question in plain language**, not by referent. "Should I do A or B?" with A and B identified by label-only forces the user to look up what those labels mean. Restate the options inline.
2. **Inline the full content of every option**, not just its name. A bulleted shape with one sentence each is the floor. If the options live in a spec or memory, copy the relevant text into the escalation — don't link. Copying the text is right; copying a NORMATIVE marker (`(recommended)`, `preferred`, a ranking) without its source is not — see item 4.
3. **List the decision drivers** — the factors that distinguish the options. The user should see what _would_ tilt the choice, not infer it.
4. **Make a recommendation** (with a clear "you decide" caveat). Withholding a recommendation pushes synthesis onto the user; offering one anchors and accelerates. The user can always override. **Say whose it is (mt#4051).** Derived this turn, it is yours. Carried from an ask, memory, spec, or handoff another agent wrote, it is theirs — name that source in the same sentence: _"ask#8004 marks this recommended; that label is a prior agent's framing, not mine."_ A copied marker reads as YOUR endorsement no matter how faithfully you reproduced it, because in the new surface you are its only available referent. See `claim-confidence.mdc §The corpus is agent-authored`.
5. **Name what you do NOT need from the user** — what you can derive yourself from existing specs, code, or memory. Pruning the question reduces the response burden.
6. **An option that carves an EXCEPTION must state the rule it carves out of (mt#4148).** "Close on outside click, **except** on an entity ref" names the exception and leaves the rule implicit — outside of _what_? Write the rule, then the exception, and say where the exception set came from: **derived from the system's structure**, or **taken from the one case that prompted the ask**. The second is the failure mode, and it is invisible from inside: you enumerate the case you were just looking at, and the set reads complete because it covers everything you had in mind. Items 1–5 cannot catch it — they ask whether each option's content is PRESENT, never whether it is RIGHT. Originating incident: ask#8509 (2026-08-13) passed all five items, the form checklist, and the lint, and its recommended option still authorized a change that would have broken the feature; the principal caught it on read. `asks_create` warns when an option LABEL carries `except`, `unless`, `other than`, or `apart from` — but the warning only marks the moment, and its word list is NARROWER than this item deliberately. Your obligation covers "only Y" and any other carve-out phrasing; the lint excludes `only` because `\bonly\b` matches inside `read-only` and it cannot tell the two apart, where you can. A silent fire is not evidence the option is scoped right — the derivation is yours either way. See `mem#258` R7.
7. **A permission question names its downside, and carries its options.** A permission question is an ask of the kind `authorization.approve`, or of the kind `direction.decide` whose options are only a yes and a no. Fill in `downsideIfWrong`: one sentence on what goes wrong if the answer is yes and that turns out to be a mistake ("the old key stops working at once and every client is locked out until the new one is entered"). Say the same in the question, because the principal decides from the question. "None", "reversible" and "can be undone" name nothing, and `asks_create` refuses them: **when you can name no downside, do not ask.** Do the step and report in one line what you did and how to undo it (`humility.mdc §Stakes filter`). That section's list stays a question whatever you can name: deleting for good, damage to live data, spending money, keys and accounts, a change of scope, weakening a protection, GitHub settings, publishing or sending something to people outside. An `authorization.approve` ask also needs `options` with an approving and a declining value; without them it is refused. A notice that needs no answer is `coordination.notify`, a choice among alternatives is `direction.decide`.
8. **What a thing costs is yours to measure; whether it is worth paying is the principal's.** Give the figure, its assumptions and its sensitivity ("$100/month, assuming ~2,000 input tokens per call; ±50% on that moves it to $50–$150"), with no verdict on whether it is affordable: no trailing clause such as "negligible" or "well within budget". Compare it only to another MEASURED figure, never to a threshold you invented. A verdict you relay from an advisor is still a verdict. Say which KIND of cost it is before you say how much: work absorbed by a plan already paid for and work that mints a new charge are not two points on one scale. Write the purchase sentence, both halves: "$X buys <this>; $0 buys <that>." Ask when ANY of these holds, whatever your reading of relevance: (a) a non-metered path (a subscription, an already-paid plan, an in-repo gateway) may cover the same work. **Look before you bill**, and ask when the look finds one. Having looked and found none is a passing answer; not having looked is not. Check at decision time, not from what is written down or remembered. (b) The spend follows from a design choice you made rather than one the task specified. (c) It is avoidable by accepting a documented residual (a limitation the artifact already has somewhere to record). When one holds, surface the cost with the decision it bears on and ask; do not pre-resolve it. Prefer the non-metered path; when only the metered one is available, that is the choice to surface. Consent to an outcome is not consent to a means with a price.
9. **Before you ask for a go-ahead on a high-stakes operation on shared or production state, lead with a ranked table**: Risk / Magnitude / State / Evidence. It fires when two or more of these hold: irreversible, shared or production, multi-party; or on operator uncertainty alone. The table comes first, ahead of the line that form item 1 asks for. Detail: `docs/rules-rationale/claim-confidence.md §The risk-and-evidence ledger`.

The form checks in `asks_create` cover part of this; the content list is yours. Originating incident: mem#258 (mt#1316 shape A/B/C). Full narrative: `docs/rules-rationale/humility.md §Escalation packaging`.

## Several questions in one message

Put them into ONE numbered list. Each number is one question with its own ask, named by its link.
Write no second numbered list (options, steps) in the same message: options go as lettered or plain
lines under their question. A made-up example:

```
I need three decisions:

1. May I drop the old export format now? Scripts that still read it stop working. [ask#101](minsky://ask/00000000-0000-0000-0000-000000000101)
   a. Yes (recommended): there is one format to test from today.
   b. No: it stays for one more release.
2. May I delete the 40 test accounts on staging? The data saved in them is gone for good. [ask#102](minsky://ask/00000000-0000-0000-0000-000000000102)
   Recommended: yes.
3. May I move the mail service to the paid plan? It costs money every month. [ask#103](minsky://ask/00000000-0000-0000-0000-000000000103)
   Recommended: no, until the free limit is reached.
```

## Form checklist — completeness is not enough

1. **Lead with what you need.** Title and first line say it in the first person: "I need a decision on …", "I need permission to …", "Please …", "I can't go on until …", or a plain question. Never give an order ("Pick …", "Approve …", "Answer …"). Justification comes after, and gets at most one line; deep context goes in `contextRefs`, not the question body.
2. **Name concrete objects.** Real names ("the **minsky-ai** GitHub App"), never roles ("the implementer App"). If you don't know the object's name, look it up before writing the ask — a 15-second grep beats a round-trip.
3. **Link the destination.** If the action happens in a portal/UI, include the direct URL to the exact page, plus numbered click-steps. For a blocking wait, put mockup and read-this-first URLs in `metadata.operatorPresentation.readLinks` (`[{ label, href }]`) rather than only in `question`. Correct or clear them later with a metadata-only `asks_edit` (`readLinks: []` clears). Portal-action URLs stay in the question.
4. **No agent jargon.** Internal tool ids (`mcp__*`), harness terms, and inline-code permission strings don't belong in principal-facing text. Describe capabilities in plain words ("I'll file the request for you").
5. **Body budget ~120 words.** If it doesn't fit, you're including justification that belongs in contextRefs.
6. **Options are the buttons.** Don't restate option prose in the body under [a]/[b] labels AND in the options array with different wording — the body says how to act; the options are the possible replies.
7. **Every artifact the reader needs must be reachable by click.** Full URL for an external doc (`https://app.notion.com/p/<32-hex, no dashes>` for a Notion page — that form is what Notion's own API returns for a page, verified via a `notion-search` response rather than assumed, so re-derive it from a live response rather than this line if Notion ever changes shape; the GitHub URL for an issue or PR), `minsky://` deeplink for a Minsky entity. A bare id is a corpus citation, not a reader affordance — the convention that says "cross-link by page id, because titles drift" is correct for specs and memories and wrong here. This generalizes item 3, which covers only the portal-action case: the obligation is on every artifact the decision rests on, not just the one you are asking the principal to click through to. `asks_create` now appends the URL for a Notion page id you cue by name (mt#2918) and warns when it finds an artifact reference it cannot linkify — but it resolves only what it can recognize, so the obligation is still yours. Note what that warning does and does not say: it reports that a reference was not turned into a link, never that a destination was checked. Nothing probes reachability, deliberately (an HTTP status check returns 200 for any route-shaped URL on an SPA console, including a garbage id — see mt#2918's spec).

8. **A non-empty `formWarnings` array is fix-before-ship, not advisory.** Fix warnings on an existing Ask with `asks_edit` before the turn ends. If a blocking check rejected input before creation, correct it and retry creation as described in [When filing fails](#when-filing-fails). If creation is uncertain, never resubmit. The channel exists precisely because authors cannot self-assess their own form. `acknowledgeFormWarnings: true` is the sanctioned override for a genuinely long or complex ask — it is recorded for calibration review, not a silent bypass, so use it deliberately rather than to make a message go away.

## The cold-reader bar

**Canonical statement — other skills cite this section rather than restating it** (`calibration-review` Step 4b does). One bar, one place; a second copy is how it drifts.

Completeness and form are both self-assessed, and the author is the one person who cannot judge either — you are reading your own body with all the context that made it seem clear. So before `asks_create`, read the drafted body as a reader who has never seen this codebase, this skill, or these internal names. That reader must be able to, **from the body alone**:

1. State in one sentence what decision is being asked.
2. Predict what each option does if chosen, including any downstream consequence.
3. Reach every artifact the decision rests on by clicking.

If you cannot answer all three from the text, rewrite before creating — do not ship and hope the principal infers it.

**When to dispatch a real cold reader.** Reading it yourself catches the obvious cases; it does not catch the terms you no longer see as jargon. Dispatch a **fresh minimal-context agent** (never a `fork` — inherited context defeats the test) to role-play the principal reading it cold, and have it answer the three questions above plus flag any term it cannot resolve. It costs roughly 75 seconds. Do this when the ask's body **defines a term**, **names a mechanism the principal did not ask about**, or **runs past about a screen** — all three are signals you are explaining a world the reader is not in. A one-line yes/no ask does not need it.

Originating incidents: ask `6807fb14` (2026-07-15) — routed correctly, packaged completely, unusable in form. ask#6448 (2026-07-29) — a cold reader rated it not-actionable: seven undefined names, and a recommended option whose own precondition was unmet. ask#7591 (2026-08-10) — R3, and the one that put this section here: the bar existed, but only inside `calibration-review`, so an ask filed from `/plan-task` never met it and the principal replied _"I don't really understand the context of what this is all about."_ Detail: `docs/rules-rationale/humility.md §Form`; family record mem#760.

## When this fires

Also before spending money or a usage reset, or choosing a metered (pay-per-use) way to do work: content item 8 says when you must ask.

Before any of:

- `mcp__minsky__asks_create` — a routed principal decision
- `mcp__minsky__asks_edit` — a REWRITE of one. Everything above applies unchanged; an edited ask is exactly as principal-facing as a created one, and `asks_edit` appearing in form item 8 as the REPAIR tool does not exempt it from being checked as an ask.
- `AskUserQuestion` — an inline decision in chat
- Any turn-ending question that hands the principal a choice

**On the edit path specifically: a correction is not a lede.** The rewrite is reached because something was already wrong, so the sentence that wants to come first is about the ask's own history — _"Correction, 2026-08-24: this ask was filed on a misquote…"_. That is bookkeeping occupying the field that must carry the question. The body's first sentence is the question, always; never commentary on the prior wording or on why the ask changed. `asks_edit` preserves each pre-edit field under `metadata.originalContent` automatically, so narrating the change in the body buys the reader nothing and costs them the lede.

The word budget will not catch this. R4 (below) fired `over-word-budget`, the author trimmed to satisfy the count, and shipped — **a word budget is silent about whether the words are legible.** Re-run the cold-reader bar on the rewrite, not just the arithmetic.

Originating incident: ask#9864 (2026-08-24) — R4 of the form family. `/escalation-packaging` had been invoked earlier in the SAME session with its full text in context; the trigger list above named only `asks_create`, so by the skill's own terms it did not apply to the rewrite. The principal: _"i dont really understand that ask, help me out, simplify and properly contextualize."_ Near-verbatim R3. Family record: mem#760; the generalization is that **a checklist ported into a skill inherits that skill's trigger list, and nothing in a porting step re-examines it.**

## Related

- `humility.mdc` — the parent principle this operationalizes; it keeps the policy statement and points here for the checklists.
- `/classify-before-deferring` — runs BEFORE this one. It decides _whether_ the question is genuinely the principal's; this skill decides _how to package it_ once that answer is yes. Reaching for this skill on a question `/classify-before-deferring` would have resolved is a well-packaged escalation that should never have been sent.
