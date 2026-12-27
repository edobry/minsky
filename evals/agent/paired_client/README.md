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

## Checking memory reads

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
conflicting overlay files in the operator directory. Teardown removes reserved paths
and restores an exact scripted TypeScript substitution even after interruption.
An unexpected candidate edit is preserved and invalidates the trial. Discard the
disposable case after inspection and use a fresh one for the next probe.
