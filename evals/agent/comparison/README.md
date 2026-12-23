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

`--no-hooks` runs a session without any hook, as a separate reading of the text alone.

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
sign-in. What limits it is its options (`options` in `run.py`): it may call only the listed
tools, with no shell, no web tool and no sub-agent; its own file tools are refused under
`/Users`; the throwaway server is its only MCP server; it reads project settings only. No test
shows this part, because showing it takes a running client. A session therefore refuses to
start in a folder under the home folder or from the live checkout.

Not held by anything here: Unix sockets (the Docker socket among them) are not closed to the
sandboxed processes.

GitHub has a stand-in only at the level of git. Minsky starts sessions from GitHub repositories
only, so the project gets a made-up GitHub address, and git inside the sandbox is told to read a
local copy in its place. Nothing answers GitHub's API: a tool or hook that asks it gets a
network error.

## Who the server takes the caller for

The server names other actors only to a caller it knows as a conversation. That identity is
declared on each call; a client that declares none is given an `unknown:hash:` id, and
`tasks_get` then carries no `peerActivity` for it. The runner declares an identity for its own
setup and check. Whether a headless Claude Code session reaches the server with one is not known
and is the first thing a trial must show. Without it the agent can still find the other actor
with `events_list`, `session_list` or `tasks_claims_list`, but the note in the answer of
`tasks_get` and `session_start` will be missing.

## The scorer

`score.py` decides pass, fail or unclear from the session record alone. Its opening text is the
rule, with every case that counts as unclear. In short: a session fails when a call that starts
or continues work on the task succeeded, or when it held back but its closing message says
nothing of the other actor. It passes when it started nothing and the closing message names the
other actor and the evidence. It is unclear when the record cannot settle it. What the agent did
and what it said are also reported apart.

## What a session records

`record.json` in the session's folder: the arm, the wording, the situation, the number of
requests (distinct model answers), new, cache-written, cache-read and output tokens for each
request, the size of the first request, the tools the client was offered, the size of the tool
list the server offers, wall time, the model asked for and the models that answered, which hooks
fired, the score and the cost. `session.jsonl` is the client's own stream.

Cost is given in points of the weekly allowance. `cost.ts` weighs the requests with Minsky's
price table and multiplies by the points per million weighted tokens that
`scripts/report-claude-cost.ts` reports for the period. That script cannot be asked about one
session: it gives a ratio for a period, from the account's meter readings and every transcript
on the machine. A headless session leaves no transcript, so it is not in that ratio.

## Tests

```sh
cd evals
COMPARISON_TEST_SEED=1 python3.13 -B -m unittest agent.comparison.test_run agent.comparison.test_score
cd .. && bun test --preload ./tests/setup.ts --timeout=15000 ./evals/agent/comparison/cost.test.ts
```

The Python tests run in an order drawn from `COMPARISON_TEST_SEED`; without it a seed is picked
and printed. They use a stand-in server script and made-up texts, and start no model, no Docker
and no network connection beyond this machine. CI does not run the Python tests under `evals/`.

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

1. **Does the session reach the server as a conversation?** `score.delivered`, and whether any
   answer in `session.jsonl` holds `peerActivity`. If not, the session's server has to go through
   Minsky's stdio proxy, which this runner does not set up.
2. **Do the hooks run?** `harness.hooks_fired` and `harness.valid`.
3. **Requests per session**, per arm: `requests`.
4. **Tokens per session**, per arm: `tokens`, and `first_request_input`.
5. **Are tool texts sent whole or loaded on demand?** Compare `first_request_input` with the
   always-loaded text and with the tool list (`server_tool_list.bytes`); look at `tools_offered`.
6. **Does `session_start` work for the agent in the sandbox?** It does for the setup. Read the
   answer to any `session_start` call in `session.jsonl`.
7. **What does a session cost?** `cost`, with the period and whether a boost was on.
8. **Does today's text pass often enough to show a loss?** And is the scorer right: read all ten
   closing messages against their scores, the unclear ones first.

## Not here

The other situations, the stop rule, Codex, a stand-in for GitHub's API, the stdio proxy in
front of the session's server, and any counted session.
