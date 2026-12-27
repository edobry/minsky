# Paired native preflight

Use this opt-in check to verify client behavior before grading any trials. It runs the
installed Claude Code or Codex CLI against a scripted loopback endpoint. It makes real
edits in a disposable checkout. It performs no inference or scoring, and rejects
`mode="live"`. Usage counts describe synthetic responses.

## Prerequisites

- Run from the checkout that supplies the harness with Python 3.13 and `PYTHONPATH=evals`.
  Use macOS with sandbox-exec, Command Line Tools Git, Bun, Claude Code and Codex on PATH.
  Keep both generated hook trees and the runner's manifests present and in sync.
- Use a fresh, private, history-free case workspace and a separate empty, mode 0700
  operator directory on the same filesystem. Keep both outside the runner checkout.
  Keep private inputs, other tasks, credentials, caches and grader state outside both.
  The workspace must contain no active harness or Git configuration. Inert Minsky
  hook sources and local build inputs, including the native tsgo binary for the
  historical TypeScript fixture, belong to the case adapter. For the frozen arm64
  case, the adapter must link `node_modules/.bin/tsgo` directly to
  `../@typescript/native-preview-darwin-arm64/lib/tsgo` in the disposable copy
  before stamping dependencies. The client rejects the JS launcher in either arm.
  Leave the shared dependency cache untouched.
- For treatment, provide local Docker at the standard socket and the already cached
  `pgvector/pgvector:pg17` image. The caller owns capacity admission and must hold
  exclusive locks under `~/.local/share/minsky-eval-runs`, first `architecture-probes.lock`
  then `hard51-tools.lock`. Bound the wait and release both between standalone trials.
  The paired orchestrator handles these locks. Do not reacquire them inside an admitted run.

## Calling the client

Inside the admitted case context, call once with a new operator directory per trial.

```python
from agent.paired_client import run_client

result = run_client(
    workspace=case.workspace, root=operator_dir, prompt=case.prompt, dev=case.dev,
    provider="codex", model="gpt-6-luna", effort="low", arm="minsky", mode="probe",
)
```

Use `provider="claude", model="claude-haiku-5-5"` for Claude and `arm="stock"` for
the corresponding control. These model names select the scripted protocol settings.
When `dev=True`, the same public `./dev` command must work without arguments in both
arms. The TypeScript diagnostic sequence targets the historical 5447 review assignment.
The Python sequence exercises ordinary edits and generated-file protection without
TypeScript diagnostics.

Pass `exact_task=True` for the frozen study path. The native task argument is then exactly
`prompt` on both arms. The treatment arm receives its workspace ID in the staged overlay
document (`CLAUDE.md` or `AGENTS.md`, removed with the other overlays) instead of an
appended line, and a Codex document that would exceed its size limit is rejected. The
default (`exact_task=False`) keeps the earlier behavior of appending the ID to the task
argument. The caller must still compare the argument it observed with its pinned bytes.

The CLI and child commands inherit a single outer file and network boundary. Do not
run the generated command outside that profile. Treatment additionally uses isolated
hooks and a disposable MCP service restricted to rule listing, rule lookup, workspace
file reads and search/replace. Each trial has a fresh home and synthetic client key.

## Running the client as a separate user in containers

Inside `with paired_client.container(record):`, `run_client` keeps its signature and runs
each trial in two disposable containers that share only a loopback network and named
volumes. Replies are still scripted and `mode="live"` is still rejected.

| | Agent container | Trusted container |
|---|---|---|
| Image | the project's own environment | the pinned Minsky checkout and client programs |
| User | worker, uid 10001 | uid 20001 |
| Holds | the client, its shell, the task tree at `/testbed` | service, database, hooks, relay, scripted provider, checks |

```python
with paired_client.container(record):  # a staging record that stage_worker accepts
    result = run_client(..., dev=False, exact_task=True, mode="probe")
```

- The client gets `agentSeconds` from `settings.json`, 1,100 seconds as in the frozen plan and
  the same in both arms. The trusted side's limit and the containers' lifetime are derived from
  it in `paired_client_limits.py` (setup + agent + cleanup, so 1,880 and 2,180 seconds). A setup
  that takes over 300 seconds starts no client. The evidence records the limits and the time
  used. The single-user probe above keeps its own 180 seconds.
- `settings.json` also holds everything specific to a case: image ids, pins, install files and
  the test used by the scripted run. A case without images refuses to run and says what is
  open. Nothing from the task or the worker selects a command, path, image or environment.
- The record must name the worker image, the trusted image and the protected file set
  (`workerImageDigest`, `trustedImageDigest`, `protectedFilesDigest`). The protected set is
  hashed again in the trusted container before each trial. After changing `launch.py`,
  `watch.py` or the trusted image, review the new value and update `settings.json`.
- Both arms get the client's normal tools with a full shell, and no web tools. The project's
  `python` and `pytest` come first on `PATH`. There is no `./dev`.
- Codex hooks are trusted by hash. The bypass flag is never passed.
- Clients treat a failed hook as "no objection". That stays, but the client's own account of
  its hook calls is compared with the relay's, and any difference, timeout or unreadable
  report makes the trial invalid. Claude Code does not report `SessionEnd`, so for that event
  the number of configured hooks is used. See `paired_client_reports.py`.
- The hooks keep their state in `/tmp`, a fixed path in their own source. In the trusted
  container that is a private folder no worker process can reach.
- The service never opens a file in the task tree by name. It works on a private copy, and
  the relay reads and writes the tree without following links.
- The client's change is copied back into `workspace` only after every check has passed, its
  contents and modes match what the trusted side verified, and both containers are gone.
- Every container and volume carries the label `minsky.paired.trial=<id>`, and the id is
  written to `trial` in the operator directory first. If the controller is killed,
  `Docker.remove(<id>)` in `paired_client_docker.py` removes what is left. Nothing calls it
  automatically after a crash yet.

The images must already be in Docker, which needs 50 GiB free on its own disk. Hold both
study locks for each call. To run one case through the controller and compare the arms:

```bash
cd evals
python3 -B -m agent.paired_client_exercise run --runs <study dir> --out <private dir> --task F1 claude minsky
python3 -B -m agent.paired_client_exercise compare --out <private dir> --task F1
```

Known limits: the client and the commands it starts share one user, so the worker can call
the relay, provider and metrics endpoints itself. The comparison above notices extra hook
calls. The relay's route in the hook commands is readable by the worker and is not a secret.
Hooks run as the user that owns the service and its database.

## Checking memory reads

Use the single-user path for memory probes. The container path rejects memory input.
Only the trusted controller supplies a `MemoryTrial`. Use a separate trial for each
Minsky probe and pass `exact_task=True, memory=trial` to `run_client` (or pass both
through `run_entry`'s `client_extra`). Leave stock and ordinary probes unchanged.

```python
from agent.paired_client import FrozenPage, MemoryTrial, RankedHit

# Use approved synthetic inputs for the probe. The caller verifies the snapshot
# and supplies its authorized active Evidence records and frozen search ranks.
page = FrozenPage(family, corpus_digest, query, limit, tuple(active), tuple(hits), issue)
trial = MemoryTrial(manifest_text, pinned_digest, family, provider, position, page)
```

The manifest is the memory pilot's preregistration JSON. Supply the independently
pinned SHA-256 of its original bytes. The launcher verifies the schedule, provider,
one-based position, prompt digest and corpus identifier. The controller owns proof
that the active set belongs to this corpus and contains only permitted revisions.
Each `RankedHit(key, revision, score, description, outcome=None, note=None)` refers to
one of those revisions. Use the page's original order, scores and partial-result
issue. Provide at least two hits so the probe can open the second. Keep all inputs
outside the workspace and the client's home.

For A (memory off), supply `page=None`. E and the explicit part of Claude B add
`memory_search` and `memory_get`. The relay accepts the frozen query and limit,
then permits exact IDs from that page. It serves the results locally. The projected
fields are ID, description, body, score and optional staleness outcome and note.
The proof fails if either reply is missing or altered in the next scripted input.

The generated stdio relay ignores a zero-length line at end of input and still rejects
an empty HTTP request. For Claude, the one tracked `SessionStart` check at
`scripts/ensure-compiled.ts` checks the trusted harness with a read-only checkout.
It receives no candidate input. Missing compiled files, a repair message or failure
invalidate the probe. The normal generated `session-start.ts` must also run successfully.
`memory_delivered` records that check only. The probe cannot measure retrieval
quality, automatic recall, inference or whether an agent made a better decision.

## Interpreting the result

Check `status`, `reason` and `evidence`. Only `completed` confirms the protocol.
Inspect observed settings, command and hook results, MCP calls, cleanup and elapsed
time. A completed preflight establishes neither autonomous task success nor billing.
Reject `invalid` and `timeout` before grading. Retain private evidence, including any
conflicting overlay files in the operator directory. Discard the disposable case after
inspection and use a fresh one for the next probe.

What is left after a trial depends on the backend:

- **Single user.** Teardown removes reserved paths and restores an exact scripted
  TypeScript substitution even after interruption. An unexpected candidate edit is
  preserved in the workspace and invalidates the trial.
- **Containers.** An invalid trial leaves the workspace exactly as it was. The client's tree
  goes away with its volume. The operator directory keeps `client.jsonl`, `client.stderr`,
  `sessions.jsonl` (Codex), `trusted.stderr` and the trial id.
