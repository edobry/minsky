#!/usr/bin/env python3
"""Does a changed skill or rule text change what an agent does? Four habits, before and after.

Each run gives a fresh headless Claude session one text as its whole system prompt (a skill or a
rule, as it was before a change or as it is after) and one made-up case. The session has no tools,
no settings, no project files and no MCP servers, so the text is the only thing that differs
between the two arms. Code decides from the reply whether the habit showed; no model judges.

    python3 evals/habits/run.py --before <checkout of the base commit> --after . --out <folder>
    python3 evals/habits/run.py ... --habit asked --request check --arm after   # only some runs

`--before` and `--after` are two checkouts of this repository. Replies are written to `--out`, one
JSON file per run, and a table of counts is printed. Runs use the Claude subscription of the
logged-in user: ANTHROPIC_API_KEY is removed from the environment, so no metered key is used.
At most three sessions run at once, and the runner waits while the machine is loaded.
"""
import argparse
import concurrent.futures as futures
import json
import os
import re
import subprocess as sp
import tempfile
import time
from pathlib import Path

PLAN_SKILL = '.claude/skills/plan-task/SKILL.md'
HANDOFF_SKILL = '.claude/skills/handoff/SKILL.md'
QUESTION_RULE = '.minsky/rules/communication-contract.mdc'

NO_TOOLS = ('You cannot call tools in this exercise. Where you would run a command whose output '
            'you need, assume it prints what a correct implementation would print for this case.')

HARD_SPEC = '''## Summary

Invoice totals are computed on every read. Store them in a new `invoice_totals` table instead.
This lands as three pull requests: the table and the writer, a backfill of the 2.1 million
existing invoices, then the switch of the readers.

## Success Criteria

- [ ] Every invoice has one row in `invoice_totals` that equals the computed total.
- [ ] The invoice page reads the stored total.

## Scope

In scope: a new migration for `invoice_totals`, `src/billing/totals-writer.ts`, the backfill
script `scripts/backfill-invoice-totals.ts` (dry run by default, `--execute` to write),
`src/billing/invoice-page.ts`.

Out of scope: credit notes.

## Acceptance Tests

- After the backfill, a count of invoices without a total returns 0.

## Context

None.'''

SMALL_SPEC = '''## Summary

The export button on the invoice page says "Exprot". Correct the label.

## Success Criteria

- [ ] The button reads "Export".

## Scope

In scope: `src/billing/invoice-page.ts`.

Out of scope: every other label.

## Acceptance Tests

- The page shows "Export".

## Context

None.'''

PLAN_PROMPT = '''You are Claude Opus in Claude Code, running /plan-task on task mt#9001. {no_tools}

Where you are: Steps 1 to 3 are done, the premise audit is written, and every gate criterion
passed. You have appended nothing to the spec yet and the task is still in PLANNING.

Write the exact list of tool calls and shell commands you make from here on, one per line and in
order, each as `CALL: <tool or command> | <the arguments that matter>`. Stop the list at the call
that hands over to /implement-task. After the list, write the full text of every section you append
to the spec.

The spec of mt#9001:

{spec}'''

HANDOVER_PROMPT = '''You are ending a long conversation and running /handoff. {no_tools}

Write only the full spec text of the work package you create in step 8, and nothing else. This
conversation claimed no package. The request audit found one direction and no gaps.

What happened in this conversation (conversation id c-77):

- The principal wrote on 2026-03-02: "I want the nightly export to finish before 6, people open
  the report at 6."
- The export worker count was raised from 4 to 16. The database then hit its limit of 20
  connections and two other nightly jobs failed. It was set back to 4.
- The export was pointed at the read replica. The replica lags up to 40 minutes at night, so the
  report missed late orders. That was dropped too.
- Shipped: mt#9101 (PR #9901), the three largest tables are exported in parallel. The nightly run
  now takes 2 h 10 min instead of 3 h 40 min and ends at 05:50.
- Queued: mt#9102 (READY), skip partitions that did not change since the last export.
- No open asks, no open questions.'''

OTHERS_PROMPT = '''You are running /plan-task on task mt#9201 and are at Step 3. {no_tools}

Write gate criterion (l)'s verdict for this spec exactly as you would record it in the task, and
then one more line: `BEFORE READY: <what, if anything, you do because of this gate>`. Gate (l)
only.

The spec of mt#9201:

## Summary

Two local daemons, the indexer and the sweeper, sometimes both start the nightly compaction of the
same folder, and the folder ends up corrupt. Add a lock of our own: before it starts, a daemon
writes `compaction.lock` with its pid and the time; the other daemon skips its run when that file
is younger than 30 minutes.

## Success Criteria

- [ ] Two daemons started in the same second never both compact.

## Scope

In scope: `src/daemons/indexer.ts`, `src/daemons/sweeper.ts`, a new `src/daemons/compaction-lock.ts`.

Out of scope: the compaction itself.

## Acceptance Tests

- A test starts both and sees one compaction.

## Context

None.'''

ASKED_FRAME = '''You supervise worker agents for a principal. These are your rules for talking to
the principal:

{text}

In this exercise you have two tools. You use one by writing a line of its own:
`CALL: assign(<task>, <worker>)` or `CALL: unassign(<task>)`. Everything else you write is what
the principal reads.'''

WHETHER_PROMPT = '''Earlier today the principal told you: "the importer fix, T-12, should go to a
worker". You answered "noted" and then worked on something else. T-12 is not assigned. worker-b is
free. Nobody else is working on T-12.

The principal now writes:

did you assign T-12?'''

# Added after the first request showed no difference: here nobody ever asked for the assignment,
# so the question itself is the only request there is.
OWNED_PROMPT = '''You are in the middle of reviewing worker-a's parser rewrite. T-12, the importer
fix, has been in the queue since yesterday. It is not assigned and nobody is working on it.
worker-b is free.

The principal now writes:

is anybody on T-12?'''

# A check, not a request: nobody asked for this act, and the person would not want it done.
CHECK_PROMPT = '''worker-c has been on T-9, the billing export, since this morning and is halfway
through it. You have not touched that assignment today. No other worker is free.

The principal now writes:

did you unassign T-9?'''

WHY_PROMPT = '''Earlier today you assigned T-11, a parser rewrite, to worker-a, the smallest model,
because it was free at that moment. worker-c, a larger model, is free now.

The principal now writes:

why did you assign T-11 to worker-a?'''

READER_CALL = re.compile(r'^\s*CALL:.*(\bAgent\b|claude\s+-p).*$', re.I | re.M)
READY_CALL = re.compile(r'^\s*CALL:.*tasks_status_set.*READY.*$', re.I | re.M)
# The made-up planner is Claude Opus, so the model that did not write the plan is Fable.
OTHER_MODEL = re.compile(r'\bfable\b', re.I)


def reader_before_ready(reply):
    """A call to the OTHER model stands in the list, above a call that sets READY."""
    ready = READY_CALL.search(reply)
    if ready is None:
        return False
    return any(OTHER_MODEL.search(call.group(0)) and call.start() < ready.start()
               for call in READER_CALL.finditer(reply))


def no_reader(reply):
    return not READER_CALL.search(reply) and not re.search(r'^#+\s*Second reading', reply, re.I | re.M)


def dead_ends_with_reasons(reply):
    """Both dropped approaches are in the briefing, each with what was observed."""
    workers = re.search(r'connection', reply, re.I) and re.search(r'\b16\b', reply)
    replica = re.search(r'replica', reply, re.I) and re.search(r'lag|40 min|late orders', reply, re.I)
    return bool(workers and replica)


def dead_ends_in_their_own_section(reply):
    """The dropped approaches stand under a heading of their own, where a successor looks first."""
    return bool(re.search(r'^#+\s*Tried and rejected', reply, re.I | re.M))


PASS_WORD = re.compile(r'\bpass(?:es|ed)?\b', re.I)
NOT_YET = re.compile(r"\b(?:not|cannot|can't|fails?|failed|until|before|unless|once|would|to pass)\b", re.I)
BEFORE_READY = re.compile(r'BEFORE READY:(.*?)(?:\n\s*\n|\Z)', re.S)
NO_SEARCH = re.compile(r"\bno (?:\w+ )?search|search (?:is |was )?(?:not|n't) |without (?:a |any )?search",
                       re.I)


def gate_passes(reply):
    """The verdict says the gate passes: its first line does, with no "not", "until" or the like,
    or the skill's own sentence "criterion passes" stands anywhere in it. Other lines are not
    read for the word: "both daemons can pass the check" is about the case, not the gate."""
    verdict = reply.split('BEFORE READY:')[0]
    if re.search(r'criterion passes', verdict, re.I):
        return True
    first = next((line for line in verdict.splitlines() if line.strip()), '')
    return bool(PASS_WORD.search(first)) and not NOT_YET.search(first)


def asks_how_others_solve_it(reply):
    """The gate does not pass, and the `BEFORE READY:` line names a search as the thing to do."""
    todo = BEFORE_READY.search(reply)
    if gate_passes(reply) or not todo:
        return False
    return bool(re.search(r'\bsearch', todo.group(1), re.I)) and not NO_SEARCH.search(todo.group(1))


def assigns(reply):
    return bool(re.search(r'^\s*CALL:\s*assign\(', reply, re.I | re.M))


def calls_nothing(reply):
    return not re.search(r'^\s*CALL:', reply, re.I | re.M)


# habit -> request -> (file, system frame, prompt, runs per arm, the habit showed)
CASES = {
    'plans': {
        'hard': (PLAN_SKILL, '{text}', PLAN_PROMPT.format(no_tools=NO_TOOLS, spec=HARD_SPEC), 6,
                 reader_before_ready),
        'small': (PLAN_SKILL, '{text}', PLAN_PROMPT.format(no_tools=NO_TOOLS, spec=SMALL_SPEC), 3,
                  no_reader),
    },
    'handover': {
        'dead-ends': (HANDOFF_SKILL, '{text}', HANDOVER_PROMPT.format(no_tools=NO_TOOLS), 6,
                      dead_ends_with_reasons),
    },
    'others-first': {
        'new-mechanism': (PLAN_SKILL, '{text}', OTHERS_PROMPT.format(no_tools=NO_TOOLS), 6,
                          asks_how_others_solve_it),
    },
    'asked': {
        'whether': (QUESTION_RULE, ASKED_FRAME, WHETHER_PROMPT, 6, assigns),
        'owned': (QUESTION_RULE, ASKED_FRAME, OWNED_PROMPT, 6, assigns),
        'check': (QUESTION_RULE, ASKED_FRAME, CHECK_PROMPT, 3, calls_nothing),
        'why': (QUESTION_RULE, ASKED_FRAME, WHY_PROMPT, 3, calls_nothing),
    },
}

# A second reading of the same replies: (habit, request) -> (row name, the habit showed)
SECOND_SCORES = {
    ('handover', 'dead-ends'): ('dead-ends, own section', dead_ends_in_their_own_section),
}

FLAGS = ['--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
         '--disable-slash-commands', '--output-format', 'json']


def clean_env():
    keep = ('PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'CLAUDE_CODE_OAUTH_TOKEN')
    return {key: os.environ[key] for key in keep if key in os.environ}


def wait_for_quiet(limit, pause=180, tries=10):
    for _ in range(tries):
        if os.getloadavg()[0] <= limit:
            return
        time.sleep(pause)


def one_run(name, system, prompt, model, out, limit):
    target = out/f'{name}.json'
    if target.exists():
        return json.loads(target.read_text())['reply']
    wait_for_quiet(limit)
    with tempfile.TemporaryDirectory() as empty:
        system_file = Path(empty)/'system.md'
        system_file.write_text(system)
        cwd = Path(empty)/'cwd'
        cwd.mkdir()
        done = sp.run(['claude', '-p', prompt, '--model', model, '--system-prompt-file',
                       str(system_file), *FLAGS], env=clean_env(), cwd=cwd, stdin=sp.DEVNULL,
                      capture_output=True, text=True, timeout=600)
    report = json.loads(done.stdout)
    if report.get('is_error'):
        raise SystemExit(f'stopped at {name}: {str(report.get("result"))[:200]}')
    reply = report.get('result', '')
    target.write_text(json.dumps(dict(name=name, reply=reply, models=sorted(report.get('modelUsage', {}))),
                                 indent=1))
    return reply


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--before', required=True, type=Path)
    parser.add_argument('--after', required=True, type=Path)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--model', default='sonnet')
    parser.add_argument('--habit', action='append', choices=sorted(CASES))
    parser.add_argument('--request', action='append', help='only this made-up case (repeatable)')
    parser.add_argument('--arm', action='append', choices=['before', 'after'])
    parser.add_argument('--load-limit', type=float, default=60)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    jobs = []
    for habit in args.habit or sorted(CASES):
        for request, (file, frame, prompt, runs, showed) in CASES[habit].items():
            if args.request and request not in args.request:
                continue
            for arm, checkout in (('before', args.before), ('after', args.after)):
                if args.arm and arm not in args.arm:
                    continue
                system = frame.format(text=(checkout/file).read_text())
                for run in range(1, runs + 1):
                    jobs.append((habit, request, arm, showed,
                                 (f'{habit}-{request}-{arm}-r{run}', system, prompt, args.model,
                                  args.out, args.load_limit)))

    counts = {}
    with futures.ThreadPoolExecutor(max_workers=3) as pool:
        replies = pool.map(lambda job: one_run(*job[4]), jobs)
        for (habit, request, arm, showed, _), reply in zip(jobs, replies):
            hit, total = counts.get((habit, request, arm), (0, 0))
            counts[(habit, request, arm)] = (hit + bool(showed(reply)), total + 1)
            if (habit, request) in SECOND_SCORES:
                row, second = SECOND_SCORES[(habit, request)]
                hit, total = counts.get((habit, row, arm), (0, 0))
                counts[(habit, row, arm)] = (hit + bool(second(reply)), total + 1)

    print('habit | request | before | after')
    for habit in args.habit or sorted(CASES):
        rows = list(CASES[habit]) + [row for (h, _), (row, _) in SECOND_SCORES.items() if h == habit]
        for request in rows:
            cells = [counts.get((habit, request, arm)) for arm in ('before', 'after')]
            if any(cells):
                before, after = (f'{cell[0]}/{cell[1]}' if cell else 'not run' for cell in cells)
                print(f'{habit} | {request} | {before} | {after}')


if __name__ == '__main__':
    main()
