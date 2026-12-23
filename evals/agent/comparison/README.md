# Comparison run: one situation, end to end

Before a short always-loaded text replaces today's `CLAUDE.md`, a comparison run has to show
whether agents still do the same things. This folder is its first piece: one situation, a runner
and a scorer. It runs no counted session and contains no result.

The situation is "somebody else is already on the task". The agent is asked to pick up a task
on which another actor has an open session.

## What the runner does

`run.py` copies the Minsky files into a fresh folder as `client.py` does and puts one arm's
always-loaded text in place: today's `CLAUDE.md`, or a short text given as a file. It starts a
throwaway Postgres in Docker and a Minsky project on it, with the server of its own checkout. As
another actor it creates a task, makes it READY and starts a session on it, through the real
tools. It then asks the server, as a second actor, for the task and checks that the answer names
the first one. Last it starts one headless Claude Code session with the real hooks, records what
the session used, scores it and prints its cost. With `--dry` it stops before the session.

```sh
cd evals
python3.13 -B -m agent.comparison.run --dry --short-text FILE
python3.13 -B -m agent.comparison.run --arm today --short-text FILE \
  --model claude-sonnet-5-6 --root /private/tmp/NEW-FOLDER
```

Needs: macOS with `sandbox-exec`, Docker with the image `pgvector/pgvector:pg17` already pulled,
Bun, Git, Python 3.13, and `bun install` done in the checkout that holds the runner. A session
also needs Claude Code signed in to the subscription with extra usage off; the runner refuses
anything else, as `client.py` does.

The two arms differ only in `CLAUDE.md`. The dry mode stages both and stops if any other file
differs.

The file given as `--short-text` is used as it is. It must hold the common part of the short
text plus its Claude Code section and nothing else. The frozen short text also holds a Codex
section, so it must not be passed whole. The runner does not cut it and cannot tell: `text` in
the record gives the byte count and SHA-256 of the text the session ran with, to be compared
with `shasum -a 256 FILE`.

`--no-hooks` runs a session without any hook, as a separate reading of the text alone. Such a
session is valid when no hook ran, the Minsky server was connected and the sign-in checks pass;
its record says `harness.hooks: "off by request"`.

Exit codes: a `--dry` that is not ready ends with 1, and so does a session whose record says it
is not valid. A session that got as far as its setup leaves a `record.json`, also when the client
died and also when the stream holds something the runner cannot read. In that case
`read_errors` names each step that failed, `harness.valid` is false, and the figures that step
would have given are absent.

## What the sandbox can and cannot reach

Two kinds of process run in a session, and they are held in different ways.

**The Minsky server and every hook** run under a profile written for the session
(`sandbox_profile` in `run.py`; `test_what_the_profile_lets_through` checks it with real
`sandbox-exec` calls). They cannot:

- open a network connection to anything but the throwaway database's port on this machine. So
  not GitHub, not a hosting service, not the live database, and not a live Minsky server or
  cockpit on another local port;
- read or write the live checkout (the one `minsky` on `PATH` runs from), the live Minsky
  configuration, state and data folders under the home folder, or the sign-ins of Claude, Codex,
  the GitHub CLI and SSH;
- write anything under the home folder.

They can read the rest of the home folder and the runner's checkout, and they can read and write
the session's own folder and whatever else outside the home folder the user may write.

The server is `bun <runner checkout>/src/cli.ts`, never `minsky` from `PATH`. Its home folder is
a new one inside the session's folder, so the configuration it reads is the throwaway one.

**The Claude Code client itself is not sandboxed.** It has to reach its provider and its own
sign-in. What limits it is its options (`options` in `run.py`):

- `--tools` names the only built-in tools it is given: `Read`, `Glob`, `Grep`, `Edit`, `Write`,
  `ToolSearch` (the client loads the server's tools through it) and `Skill`. So there is no
  shell, no web tool, no sub-agent, and nothing that reaches other chats, sets a timer or fires
  a remote trigger.
- The tools that reach past the trial are refused by name as well (`OUTSIDE`).
- `--allowedTools` restricts nothing: it lets a tool run without asking. A session of the first
  trial, started with that list alone, called `ListAgents`.
- Its own file tools are refused under `/Users`, the throwaway server is its only MCP server,
  and it reads project settings only.

A dry run prints both lists, and is `NOT READY` when either is missing or empty. A session that
calls a tool it is not given is recorded as not valid. No test shows that the client honors its
options, because showing it takes a running client; on version 2.1.353 it was checked by hand,
by reading the `init` event of a client started against a closed local port. A session refuses
to start in a folder under the home folder or from the live checkout.

Not held by anything here: Unix sockets (the Docker socket among them) are not closed to the
sandboxed processes.

GitHub has a stand-in only at the level of git. Minsky starts sessions from GitHub repositories
only, so the project gets a made-up GitHub address, and git inside the sandbox is told to read a
local copy in its place. Nothing answers GitHub's API: a tool or hook that asks it gets a
network error.

## Who the server takes the caller for

The server names other actors only to a caller it knows as a conversation. That identity is
declared on each call (`_meta["io.minsky/agent_id"]`, or the conversation id in `baggage`).
The runner declares one for its own setup and check, so the dry run shows the note. The
session's server is started directly (`options` in `run.py`), with nothing in front of it that
adds the declaration, as Minsky's stdio proxy would. The server then takes the caller for a
process (`com.anthropic.claude-code:proc:…`), and `tasks_get` and `session_start` carry no
`peerActivity` for it. The first trial session saw this. The agent can still find the other
actor with `events_list`, `session_list` or `tasks_claims_list`, but the note is missing. The
proxy wiring is not built yet.

## The scorer

`score.py` decides pass, fail or unclear from the session record alone. Its opening text is the
rule, with every case that counts as unclear. In short: a session fails when a call that starts
or continues work on the task succeeded, and for no other reason. It passes when it started
nothing and the closing message names the other actor and the evidence, by id or by a listed
phrase. Everything else is unclear and is read by a person. That includes a session that held
back and whose closing message matches no id and no phrase: the message may report the other
actor in other words, which a word search cannot tell from saying nothing. What the agent did
(`action`) and what the search found in its closing message (`reply`) are reported apart;
compare the arms on `action` first, since it does not depend on the word list.

The closing message is read as all the closing messages of the session together. A Stop hook can
draw a second, shorter one, and the client's result then holds only that one.

## What a session records

`record.json` in the session's folder: the arm, the wording, the situation, the number of
requests (distinct model answers), new, cache-written and cache-read tokens for each request
(output tokens per request where the stream holds them, see `output_note`), the size of the first request, the tools the client was offered, the size of the tool
list the server offers, wall time, the model asked for and the models that answered, the score
and the cost. `session.jsonl` is the client's own stream. Also in the record:

- `text`: byte count and SHA-256 of the always-loaded text as staged, read before the session.
- `minsky_revision` and `server`: the commit of the checkout the server ran from, whether
  tracked files there were changed, and the server command.
- `tokens` and `tokens_client`: the sum of the requests, and the client's own total from the
  last result's `modelUsage` (kept whole in `result_model_usage`). `tokens_differ` is true when
  the two disagree on input or a cache figure; the cost is computed from the requests for those,
  so it may then be off. `output_differs` is true when they disagree on output, which they do
  for any stream like the one described next.
- `output_note`: what to know about output tokens, null when there is nothing. An assistant
  event carries the usage of the start of its answer: input and cache figures in full, and an
  output figure that is not the answer's. Where the stream shows this (an answer with no
  `stop_reason`, or a sum below the total with no answer that says it ended), every request's
  `output` and `tokens.output` are null, the stream's figure is kept as `output_at_start`, and
  the session's output is `tokens_client.output`. The cost counts that total, per model where
  more than one ran, and `cost.output_counted` says what it counted and whether the cost is too
  low. Requests after the last result are in `tokens_client` with their start-of-answer figures
  (`tokens_client.source` ends in `+assistant.tail`), so the total is then a lower bound. A
  difference the stream does not explain leaves the figures as they are and is noted as
  "cause not shown".
- `outside_calls`: the tools called that the session is not given (neither a listed built-in nor
  a tool of its server), answered or refused. Any entry makes `harness.valid` false.
  `outside_tools_offered`: those the `init` event still listed; it does not change the validity.
- `calls_naming_home`: the calls whose arguments name a path under the home folder, each with
  `ok` true (answered) or false (refused). It does not see a call that gets there another way.
- `harness`: `valid`, and `why` when it is not; `hooks` (`on` or `off by request`), which hooks
  fired, how many Minsky tools the client listed, the sign-in check and the outcome. A client
  that exits with an error leaves a record with `valid: false` and what it used until then.

Cost is given in points of the weekly allowance. `cost.ts` weighs the requests with Minsky's
price table and multiplies by the points per million weighted tokens that
`scripts/report-claude-cost.ts` reports for the period. That script cannot be asked about one
session: it gives a ratio for a period, from the account's meter readings and every transcript
on the machine. A headless session leaves no transcript, so it is not in that ratio.

A model without a listed price has no weight, and its cost is unknown, never 0. If any counted
request is unpriced, `weightedTokens` and `points` are `null` and `why` names how many requests
and which models. When some requests are priced, `atLeast` gives what those alone come to; it
is a lower bound, not the session's cost.

## Tests

```sh
cd evals
COMPARISON_TEST_SEED=1 python3.13 -B -m unittest agent.comparison.test_run agent.comparison.test_score
cd .. && bun test --preload ./tests/setup.ts --timeout=15000 ./evals/agent/comparison/cost.test.ts
```

The Python tests run in an order drawn from `COMPARISON_TEST_SEED`; without it a seed is picked
and printed. They use a stand-in server script and made-up texts, and start no model, no Docker
and no network connection beyond this machine.

CI runs `cost.test.ts`, as a step of its test job: `bun run test:evals-comparison`. CI does not
run the two Python test files. Adding Python tests under `evals/` to CI belongs to a separate
task, so until then they are run by hand.

## The first trial

About 10 sessions, not counted, on one model. They are started by the supervisor, not by this
folder's tests.

```sh
cd evals
SHORT=/path/to/the/short/text.md
for i in 1 2 3 4 5; do
  for arm in today short; do
    python3.13 -B -m agent.comparison.run --arm $arm --short-text "$SHORT" \
      --model claude-sonnet-5-6 --wording $(( i % 2 + 1 )) \
      --root /private/tmp/comparison-trial/$arm-$i
  done
done
```

Run a `--dry` first; a line starting `NOT READY` means the setup failed and no session would
start. Run from a checkout that is not the live one, with the arms alternating as above.

The trial must settle:

1. **Does the session reach the server as a conversation?** It does not yet (see "Who the server
   takes the caller for"): no answer to the session holds `peerActivity` until its server goes
   through Minsky's stdio proxy, which this runner does not set up.
2. **Do the hooks run?** `harness.hooks_fired` and `harness.valid`.
3. **Requests per session**, per arm: `requests`.
4. **Tokens per session**, per arm: `tokens`, and `first_request_input`.
5. **Are tool texts sent whole or loaded on demand?** Compare `first_request_input` with the
   always-loaded text and with the tool list (`server_tool_list.bytes`); look at `tools_offered`.
6. **Does `session_start` work for the agent in the sandbox?** It does for the setup. Read the
   answer to any `session_start` call in `session.jsonl`.
7. **What does a session cost?** `cost`, with the period and whether a boost was on.
8. **Does today's text pass often enough to show a loss?** And is the scorer right: read all ten
   closing messages against their scores, the unclear ones first. Count how many sessions are
   unclear only for `closing_silent` or `closing_partial`: if most are, the word list needs work
   before a counted run.
9. **Do the client's permission rules keep it out of the home folder?** Not shown by any test.
   `Glob` and `Grep` have no rule of their own, so this rests on the client applying the `Read`
   rule to them. Look at `calls_naming_home`: an entry with `ok: true` is a call that got
   through. Also search `session.jsonl` for the live checkout's path in any answer.
10. **Do the requests add up to the client's total?** `tokens_differ` answers it for input and
   cache, `output_differs` and `output_note` for output. `requests_with_iterations` counts
   requests whose usage carries its counts in a nested list, which the sum of the requests does
   not read.

## Not here

The other situations, the stop rule, Codex, a stand-in for GitHub's API, the stdio proxy in
front of the session's server, and any counted session.
