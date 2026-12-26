---
name: research-sandwich
description: >-
  Plan, investigate and synthesize broad research, prior art or a landscape
  survey for a durable decision. Use independent workers when permitted or
  separate passes in one conversation. Skip single-fact lookups.
user-invocable: true
---

# Research Sandwich

Use this skill when a decision needs several independent lines of evidence and a
durable result. For example, deciding how to allocate workers might require reading
the scheduler, observing the UI, comparing other systems and checking the research.
For a question one source can settle, look it up directly.

**Write the plan first. Collect a memo for each question. Read the evidence again
before drawing conclusions.** Keep those three steps in that order, even when one
conversation does all the work.

## Choose by capability

Use the [four complexity tiers from LiteLLM](https://docs.litellm.ai/docs/proxy/auto_routing)
as a vocabulary for the work. Select an available model suited to the job. The table gives
examples for this skill. Providers define their own lineups and the models in a
row can differ in strength.

| Capability tier | Research job | [Claude](https://platform.claude.com/docs/en/models/overview) | [GPT](https://developers.openai.com/api/docs/models) | [Gemini](https://antigravity.google/docs/models/) |
| --- | --- | --- | --- | --- |
| Simple | Extract a fact from a known source | Haiku | Luna | Hydrogen |
| Medium | Investigate one bounded question | Sonnet | Terra | Helium |
| Complex | Trace a mechanism across systems or reconcile difficult sources | Opus | Sol | Carbon |
| Reasoning | Decompose the decision and challenge the final synthesis | Fable | Astra | Neon |

The tier describes the work. A model can cover several tiers. Reasoning effort is
a separate setting. Use model IDs offered by the active launcher. Keep the tier
names out of model parameters.

Before dispatch, check the user's instructions, the harness's delegation rules
and each worker's access to the tools it needs. Follow the project's subagent
routing and prompt generation rules. Check with Conductor before scaling up and
respect its current limits on starts and capacity. A recommendation alone cannot
authorize a launch. Do not change accounts, buy capacity or use a
reset to satisfy this skill.

- **Parallel.** With permission and room, use one Reasoning planner, fresh Medium
  collectors in parallel, then one Reasoning synthesizer. Use Complex for a
  collector that must reconcile difficult evidence. A Simple lookup may support a
  collector but cannot settle a disputed interpretation.
- **Limited concurrency.** Use the current conversation for planning and synthesis
  when suitable. Run only as many independent collectors as permitted. Check capacity
  before each further wave. A second wave can exhaust a shared allowance even if the
  first fit. Finish uncovered questions locally when possible.
- **One conversation.** If additional starts are unavailable, disallowed or uncertain,
  do each step here. Save the plan and each memo as you go so an investigation can
  outlast the context window. Reopen the key sources in a separate critical pass.
  Describe this as a self-check. Never claim independent review for it.

Explicit model, provider, source and independence requirements take precedence
over those choices. If one cannot be met, explain the gap and get approval before
substituting. Continue work that does not depend on that choice.

## 1. Plan

Give the planner the question, the decision it informs, the relevant Minsky
mechanisms and the intended deliverable. Write down the competing explanations
and what evidence would change the answer. Return the plan before gathering evidence.

For a broad survey, aim for four to seven independent questions. Use fewer when
they cover the decision. For each, specify the question, three to six promising
leads, where to look (web, code, live behavior or a combination), the local
mechanism to compare and the evidence the answer should return. Name the tensions
to resolve in synthesis. If a question needs another's answer, sequence it after
that result or redraw the boundary before launching collectors.

## 2. Collect

Give each collector its own brief and the memo format below. Use a fresh context
with one concern per worker. Split a brief that spans more than six to eight files. Keep collection
read-only. For web research, open primary sources and include direct links. For
claims about behavior, inspect the implementation and observe the behavior when
possible. Distinguish an offered feature from what is actually enabled here.

Return one compact memo per question, also when working alone.

- **Finding.** Answer the question and connect it to the named Minsky mechanism.
- **Evidence.** Give the primary URL or file and symbol, observation, and relevant
  date or version. Separate measured results from vendor claims and inference.
- **Challenge.** Give contrary evidence, limitations and what remains unknown.
- **Implication.** Say what the finding changes about the decision.

If a collector fails or lacks access, preserve its question. Try another permitted
source or investigate it directly. Mark any remaining gap and its consequence.
Never turn a missing memo into evidence of absence.

## 3. Synthesize

Read the plan and account for every question, including gaps. Reopen the primary
evidence for each material claim. If you cannot verify a claim, mark it as
unverified where it appears or omit it. Say what evidence is missing, and make
any recommendation that depends on it conditional. Never count a repeated
assertion as independent corroboration.

Try to disprove the leading interpretation. When sources conflict, compare
their scope, dates, definitions and measurements.
Explain which evidence decides the issue or leave it open. A collector's confidence
alone cannot establish a fact.

Resolve the tensions in the plan, distinguish established practice from emerging
work and connect the recommendation to the original decision. State trade-offs,
alternatives and what would change the recommendation. Offer candidate names as
options for the principal.

Save the result in the requested artifact or a suitable task's Findings section,
document or decision record. Follow the project's progress cadence and send a
short conclusion with a link. The result can feed `/draft-rfc`, `/draft-adr` or
`/orchestrate` when the user wants to proceed.
