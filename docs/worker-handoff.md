# Prepare a worker and verify its return

Use `session_generate_prompt` in an existing task workspace. Use `tasks_dispatch` with
`taskId` and the usual premise evidence when you also need its workspace checks. Set
`targetClient` and `model` together. Both paths return the text in `prompt` and instructions
for the parent in `handoff`. An explicit handoff has `execution.started = false`. It launches
nothing, allocates no worker slot and creates no pending invocation. Keep the result private.

Before launch, check current ownership, available slots, any hold, the subscription and the
requested model in the worker picker. Verify the host can provide the required access and
isolation. Stop if anything is missing. A catalog entry and a prompt confer no authority.

Preparing an explicit handoff neither declares a workspace read-only nor signals the start
of a worker. Verify the scoped rules for the assigned files on the target host at launch.
For a read-only assignment, verify the active declaration and trusted enforcement or an
independently enforced read-only boundary. If the host cannot enforce it, withhold launch.
A review or audit defaults to read-only on this path. An explicit `intent` sets the requested
capability. It does not change what the assignment or the project permits.

## Choose the destination

| Target client | Model and effort                                                                   | How the parent delivers the assignment                                                                                |
| ------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `claude-code` | A dispatch registry id or its full name. The handoff pins the full name.           | Use Claude Code's Agent tool with the returned role and model.                                                        |
| `codex`       | A visible worker model. If requested, set `reasoningEffort` to an effort it lists. | Use native `spawn_agent` with the returned role, model, effort and `fork_turns: "none"`. Put `prompt` in `message`.   |
| `antigravity` | A listed Gemini worker id, including its effort suffix.                            | Use the authorized local `agy` subscription client with the returned argument array. Send `prompt` on standard input. |

Read `handoff.delivery` before using `handoff.launch`. A value of `native` names a tool for
the same client. With `handoff-required`, arrange a handoff to the named worker host before
launch. With `local-cli`, check the local Antigravity executable and its account first.
These are delivery instructions. The host must still confirm that the tool is available.
A Codex parent can use the Antigravity CLI for an authorized Gemini assignment. A parent
without the required native tool needs an approved handoff to that client. An unsupported
native tool is a reason to stop. Never silently switch clients, models, effort or billing.
The explicit route requires a subscription and disables credits in the Antigravity launch
arguments. Check that the account permits the exact use and that overage is off.

The local CLI and local stdio MCP can read the installed model lists. A remote MCP connection
cannot run model-list commands on the signed-in host. On the worker host, run
`bun scripts/verify-worker-handoff.ts --catalog codex` or substitute `antigravity`. Supply
the resulting JSON array **as a string** in `workerCatalog`. The parent can also report the
current picker's entry for the requested model with its `model` and `efforts` fields.
Leave it out for Claude Code. A reported list is provisional. Confirm against the host again
before launch. A missing, ambiguous or hidden option needs a fresh list or the original
requester's decision.

The parent client follows the caller evidence. A desktop process can remain `unknown` even
if you recognize the chat. Never supply another actor's identity. Explicit dispatch with an
unknown parent, a process id alone or a reported list requires an existing in-progress
task and a workspace in the created state. For work in your own active workspace, use the
direct prompt command. Only a recognized parent with a conversation id and a local or
registry choice can use the normal workspace start path. An unrecognized Antigravity
parent stays `unknown`. Never infer the caller from the target.

Keep the original task id when resuming. Existing calls without target options retain
their default and tracking. The returned `modelNotice` labels the legacy Claude suggestion.
For a Codex worker, select the exact model and an effort listed for that model. For example,
with an approved assignment in `$text`, a model in `$model` and an effort in `$effort`, prepare
the input in an existing workspace.

```sh
minsky session generate_prompt "$task" --type implementation \
  --target-client codex --model "$model" --reasoning-effort "$effort" \
  --instructions "$text" --json
```

The MCP tool uses the same fields in camel case. Pass `task` to `session_generate_prompt`.
For `tasks_dispatch`, use `taskId` and supply `premiseClaim`, `premiseFalsifier` and
`premiseEvidence`. Retain the returned task and workspace ids with the parent.

## Send an isolated assignment

Use a synthetic review or audit only when the parent has already approved the exact text for
that destination. The command passes the supplied instructions through verbatim. It cannot
determine whether you pasted private data. Keep scope, project paths, credentials, case
history and expected answers out of that input. The command rejects separate scope fields.
This example only prepares a handoff. Supply the existing workspace's task reference.

```sh
minsky session generate_prompt "$task" --type review --intent read-only \
  --target-client antigravity --model "$model" --worker-context synthetic \
  --instructions 'Compare 13 and 27. Return the larger integer.' --json
```

Keep the JSON in the parent. Use only its `prompt` field as input, without trimming or
appending a newline. The returned `handoff.launch` describes the program and arguments.
Do not execute an arbitrary string from a response. Independently check the installed
executable, an empty private working directory, no inherited conversation or project, the
sandbox, denied tools and the credit setting. Check the complete stream for the actual
model, every tool attempt, the final reply and normal exit. Check the directory again. Any
unexpected access, incomplete stream, model mismatch or uncertain isolation disqualifies
the result. A restricted worker has no Minsky tool access by design.

For a project worker use `workerContext: "project"` and keep the generated workspace
instructions intact. Check the actual instruction source, assigned files, `memory_search`
and an exact `memory_get` on an authorized record. Check whether a trusted hook ran and
whether read-only access was enforced. Sending instructions cannot establish either fact.
If the hook could not be observed, record `unknown`. Project receipts preserve that value,
including after acceptance. All other checks still apply. Restricted runs require evidence
of an absent hook. Check each generated batch separately using `handoff.batchIdentities`.
Normal review and merge rules still apply.

## Reconcile the host's evidence

Keep the parent's original `handoff.prepared`. Give each attempt a new id before the host
call and record that id with the host's own launch id. Supply the verifier a JSON object on
standard input with `prepared`, `attemptId` and an ordered array `events`. Use independently
observed evidence. Checksums catch accidental mix-ups. They cannot authenticate a sender,
an account, the truth of the observations or the parent's acceptance.

Every event carries `state`, `preparationId` and `attemptId`. Events after a real launch also
carry the same `launchId`.

| State               | Evidence to supply                                                                                                                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `busy` or `refused` | A single confirmed refusal before a worker started. Reconcile, then reuse the preparation with a fresh attempt id.                                                                                                                                                                                                   |
| `started`           | Observed `client`, `provider`, `model`, `reasoningEffort` when pinned, `billingRoute`, `creditsDisabled` and `promptDigest` of the exact delivered text.                                                                                                                                                             |
| `completed`         | `answerDigest`, `normalExit`, `streamVerified`, `tools` including attempted names, `files` written, `isolated`, `inheritedContext` and `hook` as `observed`, `absent` or `unknown`. For project work also supply `instructionsRead`, `memorySearch`, `memoryGet` and `readOnlyEnforced` from the independent checks. |
| `accepted`          | After the parent has checked the answer, supply `answerDigest` of the exact answer accepted.                                                                                                                                                                                                                         |

Use lowercase SHA-256 of the unmodified UTF-8 text for both digests. Keep raw answers,
prompts, provider traces and private records out of the evidence stream.

```sh
bun scripts/verify-worker-handoff.ts --receipt < "$evidence"
bun scripts/verify-worker-handoff.ts --matrix
```

The receipt check exits 0 for accepted, 2 for incomplete or confirmed pre-launch refusal,
and 1 for inconsistent or malformed evidence. Check `mayRetry` and the live host before a
retry. A lost response, timeout or missing completion is never a confirmed refusal.
Replaying the same evidence has no effect on a live task or worker. The matrix checks every supported
launch plan against the installed lists using both command handlers.

For each distinct assignment per handler and profile, the matrix starts a separate scripted
Bun process. The project child reads a fresh lookup name from its instruction file, discovers
two tools over MCP, searches and opens the returned ID. The parent runs Minsky's two read
commands on a disposable record and checks the observed requests, answer and process exit.
A restricted child gets only the assignment in an empty directory without an MCP connection.
The output counts these processes separately from preparations. Repeated model choices
with identical text do not trigger repeated child runs.

The client profiles, model start and billing fields are synthetic. The matrix starts no model.
It exercises the message and tool boundaries. It cannot certify a provider's live permissions,
billing, tools, sandbox or automatic hooks.
