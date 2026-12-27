# Agent guidance mechanisms: what advises, what refuses, who permits

Minsky shapes what an agent does in several ways. **Rules, skills and agent roles advise. Only a
guard can refuse. For a serious step, a person permits.**

This page says how these kinds differ and which one to use. The reasoning and two traced examples
are in the position paper
[Rules advise, guards refuse, a person permits](https://app.notion.com/p/43e937f03cb4810f8660ea4160f6b8c1).

## The kinds

**Instructions** are written in advance and shape what an agent does:

| Kind                                     | What it is                                                                 | How it reaches the agent                                                                                      | Can it refuse?                                    |
| ---------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **Rule** (`.minsky/rules/`)              | Text saying what should hold                                               | At every start (`alwaysApply: true`), with matching files (`globs`), or only when someone asks for it by name | No                                                |
| **Skill** (`.minsky/skills/`)            | Steps for one kind of work                                                 | Its description is listed at the start. The steps load when the agent picks the skill or a person calls it    | No                                                |
| **Agent role** (`.minsky/agents/`)       | A separate worker with its own instructions and a **fresh context**        | A parent agent starts it and gets back only its result                                                        | No, but its definition can limit the tools it has |
| **Detector or injector** (a hook)        | A program that notices something, or adds a note, at one moment            | By itself, at that moment                                                                                     | No                                                |
| **Guard** (a hook, git hook or CI check) | A program that checks a step before it counts, such as a commit or a merge | By itself, where it is installed                                                                              | **Yes**                                           |

**Records** say what is true now:

| Kind       | What it holds                                                            |
| ---------- | ------------------------------------------------------------------------ |
| **Memory** | What was learned                                                         |
| **Task**   | What should be done, and how far it is                                   |
| **Ask**    | A question to a person, and the answer                                   |
| **Grant**  | One exception to a guard: for one thing, for a short time, with a reason |

Detectors, injectors and guards are together called **interceptors**.
[interceptors.md](./interceptors.md) is the model for them and settles their vocabulary. The word
"policy" is not used for any kind on this page. It is kept free for a possible later record of who
may allow what.

## Two questions, not one scale

An earlier version of this page put rules, skills, agent roles and hooks on one scale from weak to
strong. That scale is misleading. A skill is not a stronger rule: both are text, and an agent can
ignore both. A hook is not always stronger than an agent role: most hooks only notice or remind.

Ask two questions instead:

1. **Does it reach the agent in time?** Text that never loads changes nothing. A rule that loads by
   file path does so in Claude Code when the agent opens a matching file in the checkout where it
   started. Other clients, and workers in another workspace, have to read it by name.
2. **Can something refuse?** If not, the instruction is advice, however firmly it is worded.

## Which one to use

- **It must hold all the time, for any work** → a rule that always loads. These cost context on every
  turn, so keep them few. A rule that matters only for some files loads by path.
- **It is a way of doing one kind of work** → a skill. An agent opens it by its description, so the
  description decides whether it is used. A person does not have to start it, unless the skill says
  that only a person may (`disable-model-invocation`).
- **It needs a fresh view or a separate result** → an agent role.
- **Breaking it does real damage, and a program can recognise the case** → a guard, with the rule
  beside it that says what to do instead.
- **It needs somebody's permission** → a guard that looks up the recorded answer itself. Text cannot
  give permission, and neither can an agent's own statement that it has it.

If you write a rule that says "remember to check X after doing Y", ask first whether a fresh worker or
a guard should do that check.

## Checking belongs to someone else

An agent that did the work is inclined to believe that it is done. A fresh agent is not. So a check
that needs understanding goes to a separate worker, not into a reminder for the one who did the work:

- the **reviewer** reads each pull request against its task and posts the result;
- the **`auditor`** role checks work against a task when someone asks for it;
- the **`refactorer`** role is a partial case: it checks its own change, by a fixed list of questions
  that is part of the role.

## Who may permit an exception

How a guard is lifted depends on the guard. The common ways:

- **A switch**, usually set before the client starts. The guard's own message names it.
- **A grant**, written during the work with a reason and an end time
  ([ADR-028](./adr-028-guard-hook-dispatcher-consolidation.md), D8). Only guards that look for grants
  honour them.
- **A grant that rests on a person's answer.** The merge guard asks for this when the reviewer
  requested changes: it looks up the answer to the ask itself and accepts only an approval recorded
  for the operator
  ([how it works](./hooks/require-review-request-changes-override.md)).
- **A marker or declaration the agent writes itself**, for example `[unverified-tests]` in a pull
  request title. This is the weakest form: it records the exception and nobody has permitted it.

Some guards have no way around them. An approved ask can also allow one single command that Claude
Code would otherwise stop ([how it works](./hooks/ask-permission-bridge.md)); in the terms of
[interceptors.md](./interceptors.md), that bridge is itself a guard that allows.

Not solved yet: the name "operator" on an answer is not proof of who gave it, because the caller
supplies it.

## Where to look up what is really checked

- [`enforcement-mapping.ts`](../../packages/domain/src/rules/enforcement-mapping.ts) lists the
  automatic checks, the rules each one backs, and whether it works everywhere (`portable`) or only in
  one client (`harness-trapped`). The list is incomplete: a guard that runs through the dispatcher
  may be missing. So before calling a rule advice only, also look in `.minsky/hooks/registry*.ts`
  and `hooks/`. The tests beside it fail when a named rule or check does not exist.
- [`rule-bundles.ts`](../../packages/domain/src/rules/rule-bundles.ts) ties a few rules to their skill
  and checks, and reports whether each check is active in a given setup.
- [`rule-text-comparison.md`](../../evals/instructions/rule-text-comparison.md) shows, for some rules,
  what agents did with and without the text.
- [`hooks/`](./hooks/) has a page for many of the guards and detectors.

## What is decided and what is only proposed

| Statement                                                                                          | Status                                                                                       |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Skills may be written in TypeScript or Markdown; their source is in `.minsky/`                     | Accepted, [ADR-015](./adr-015-skill-authoring-format-policy.md)                              |
| A detector uses the cheapest method that is good enough: fixed text, then similarity, then a model | Accepted, [ADR-024](./adr-024-detection-mechanism-ladder-for-guidance-hooks.md)              |
| "Interceptor" is the word for whatever acts at a set point in an agent's work, a hook or not       | Decided, [interceptors.md](./interceptors.md)                                                |
| The kinds keep their names, and today's approvals are enough for one person                        | Accepted with the position paper, December 2026. A judgement from two examples, not a test   |
| A setting on each guard that says who may lift it                                                  | Not built. To be looked at again when a second person gives answers in the same project      |
| A lock that a project cannot remove, for a company                                                 | Not built. A guard is a file in the project, so whoever can change the project can remove it |

## Origin

The first version came from one failure: a narrow refactoring worker removed a class but left stale
comments, unused files and dead exports, because it forgot the instruction to check for them. The
lesson still holds: do not rely on the one who did the work to remember the check. The single scale
drawn from it does not. The original analysis is in Notion:
[rules → skills → subagents](https://www.notion.so/33b937f03cb481d5900ecfa84b3c44ff).
