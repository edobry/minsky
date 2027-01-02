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
For ordinary Claude Code reviews and audits, use the matching type and
`intent: "implementation"` for normal project access and findings only. With
omitted intent, Claude project reviews and audits keep normal permissions.
Other targets retain their read-only default for these roles. Follow
[Deliver a Claude Code assignment from Codex](claude-agent-handoff.md) for
Agent delivery and verification. Preserve explicit restrictions. That route
uses a preparation once. Once reserved, it stays spent even if the child never
starts. Reconcile the original attempt without replay.

## Choose the destination

| Target client | Model and effort                                                                   | How the parent delivers the assignment                                                                               |
| ------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `claude-code` | A dispatch registry id or its full name. The handoff pins the full name.           | Use Claude Code's Agent tool with the returned role and model.                                                       |
| `codex`       | A visible worker model. If requested, set `reasoningEffort` to an effort it lists. | Use native `spawn_agent` with the returned role, model, effort and `fork_turns: "none"`. Put `prompt` in `message`.  |
| `antigravity` | A listed Gemini worker id, including its effort suffix.                            | Check `handoff.launch.input` before using the authorized `agy` client. Follow the matching input instructions below. |

Check for [an existing checkout](#continue-an-existing-project-worker) first.
For a new worker, read `handoff.delivery` before using `handoff.launch`. A value of `native` names a tool for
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
For a Codex worker, select the exact model and an effort listed for that model. Prepare
the input in an existing workspace. The following shell example assumes the assignment in
`$text` is public. Use MCP for private assignments so they stay out of process arguments.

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

Keep the JSON in the parent. Use only its `prompt` field as input, preserving whitespace.
For a synthetic handoff, first confirm that the text is safe to expose in process arguments.
Stop if that is uncertain. The public prompt can contain up to 65,536 UTF-8 bytes.
This leaves room for flags and the environment on the tested Mac. Host limits still
apply. For a larger input, request a smaller approved assignment. Never truncate it
or change the channel to get around the limit.

The parent adapter requires `handoff.launch.input` to be `argument`.
It appends `handoff.launch.promptFlag` (`--print`) and then `prompt` to the returned array
as two separate arguments and closes stdin. Never pass a bare `--print` or interpolate
text into a shell command.

Independently check the executable, an empty private working directory, no inherited
conversation or project, the sandbox, denied tools and the credit setting.
Check the complete stream for the actual
model, every tool attempt, the final reply and normal exit. Check the directory again. Any
unexpected access, incomplete stream, model mismatch or uncertain isolation disqualifies
the result. A restricted worker has no Minsky tool access by design.

### Check a restricted Gemini reply

Use `checkRestrictedGemini` from `scripts/worker-handoff/restricted-gemini.ts` in
the trusted parent. It takes the original prepared packet, a canonical empty private
directory outside the project, and the parent's authorization function. Create a fresh
0700 directory under a quiet, trusted personal folder. The shared system temporary
folder can change during the check. The home directory itself, the application's
profile and every project tree are unsuitable. The observer checks the full path
including the home customization folder when it is an ancestor.
It starts the observer before reading launch arguments, runs the approved command
once, drains its output and checks the observed directory through process exit.
Do not launch a second copy by hand. Passing a saved result to `--receipt` cannot
establish hook absence.

The parent checks the exact prompt and destination against the original approval,
the task owner, current allocation, actual model list, existing subscription, disabled
credits, sandbox, effective tool restrictions and absence of inherited context.
Make those checks independently of the packet. Authorize the fresh attempt once.
Return `undefined` on uncertainty, including when a check cannot be made. The
callback receives the preparation and attempt IDs, model, working directory and
prompt digest. Return that binding unchanged with the authorized timeout in
milliseconds and positive evidence for `authorized`, `publicInput`,
`currentSubscription`, `toolIsolation` and `noInheritedContext`. The function
does not authorize new work or supply a different account.

Only a `completed` result exposes the answer. The following code belongs in the parent.
Supply its existing authorization check and answer review. Never create a grant from
values in the preparation.

```ts
import { checkRestrictedGemini } from "./scripts/worker-handoff/restricted-gemini";

const result = await checkRestrictedGemini(packet, privateDirectory, authorizeAttempt);
if (result.state === "completed" && (await reviewAnswer(result.answer))) {
  const decision = result.accept(result.answer);
  if (decision.state === "accepted") useVerifiedAnswer(result.answer);
}
```

Accept once and keep only the disposition for accounting. A rejected or uncertain
result requires reconciliation. Do not repeat the launch, disable a hook or move
the user profile to obtain a pass. For earlier restricted replies with only a saved
hook claim, preserve the evidence of delivery and record hook coverage as unknown.

The supported profile is Apple silicon macOS with the Homebrew Antigravity CLI
1.6.4 wrapper. It fixes the working directory, the real subscription home, a
system-only search path, a private server and the generated settings.
The observer pins [hook sources](https://antigravity.google/docs/hooks/?tab=cli)
and [discovery folders](https://antigravity.google/docs/customization-discovery/)
before examining them. It checks all ancestors including alternate customization
folders, the user configuration and each native [plugin](https://antigravity.google/docs/build-plugins/).
It refuses indirect plugin lists, unfamiliar manifests, links in discovery,
a source it cannot read, changes during execution and lost monitoring.
A short-lived change can invalidate the run even when the final listing looks
unchanged. An unrelated entry changing in a monitored directory can also disqualify
the run. No file names or contents from those events are retained.

The [CLI settings reference](https://antigravity.google/docs/settings/?tab=cli)
describes one saved file, `~/.gemini/antigravity-cli/settings.json`. The parent
rebuilds the exact command. It pins the model, plan mode and sandbox and supplies
an inline `--settings` object for disabled credits and denied tools. Those values
override individual preferences for that invocation. Other saved keys still matter.
The fixed environment allows no alternate home or configuration selector.

The observer watches the existing parents of that file and opens the file before
parsing it. It accepts a missing file or a small set of display preferences, model
defaults and compatible restrictions. It rejects additional selectors and saved
permission lists. A link, unreadable file, malformed JSON or a change through exit
invalidates the observation. Even the CLI rewriting its own settings at startup
can do that. The [settings schema](https://antigravity.google/schemas/v1/settings.json)
places hooks in separate files. The observer checks those files and installed
plugins independently of the saved settings. A clean `--version` check only
establishes discovery for that check. Each approved attempt needs its own observation.

When the observer prevents acceptance, the parent can report the optional
`observationFailure` on a rejected result. The only categories are
`settings-shape`, `settings-unreadable`, `source-identity`, `hook-source`,
`plugin-source`, `monitor-event` and `unclassified`. A monitor event indicates a
change in a watched object. It cannot tell you whether a hook ran. A category
does not authorize a repeat. Leave older refusals with their original evidence.
Never include settings, source paths or an exception in a supervisor report.

A `settings-shape` rejection may also include `settingsFailure`. The reader reports
`non-object` for a value that is not an object, `unsupported-field` for an unknown
field, `invalid-value` for a malformed preference, and `incompatible-policy` for
a conflicting restriction or a recognized access, plugin or hook selector.
`mixed` means more than one group failed. These categories describe the local
check. They establish neither the cause of an older rejection nor permission
to change settings. To investigate compatibility, compare a documented example
with the same check using invented inputs. Leave the original attempt closed.

Only the executable itself treats attribute events separately. On this Mac, executing
the binary sent an attribute event even for `--version`. Its pinned device, inode,
owner, mode, link count, size and timestamps must stay the same. Every hook-source
change still disqualifies the run. A trusted local OS, executable and parent are
required. This observes hooks and does not establish account eligibility or isolation
on its own.

## Send a project assignment

Use `workerContext: "project"` and keep the generated workspace instructions intact.

### Continue an existing project worker

Choose the existing provider run and verify its owner, model, role, permissions and
subscription. Use `session.generate_prompt` with `workerContext: "project"` and the exact
comma-separated list of relative paths in `scope`. Supply `workerCheckout` as a JSON string
(`--worker-checkout` in the CLI). Prepare new evidence on every resume. The comparison
cannot detect a replay of both the assignment and its observations.

1. Set `expected.checkout` from the assignment and obtain `observed.checkout` on the worker.
   Each contains `repository`, the full 40-character `revision`, physical `host` and absolute
   `root`, and provider `runId`. A conversation can outlive its checkout.
2. Read the live task independently on each side. Put `taskId`, `sessionId`, `owner` and a
   fresh `version` in both `expected.live` and `observed.live`. Stop when live access is lost.
3. Set `expected.binding` to the nonsecret label of the selected worker MCP connection.
   Use letters, digits, dots, underscores and hyphens. Set `expected.controllerHost` for
   work attribution. List assignment capabilities in `expected.required`. In
   `observed.tools` record each as `exercised`, `unavailable` or `unverified`.
   Project preparation checks workspace instructions, hooks, `memory_search` and
   `memory_get`. Check Bun and `session_exec` for scoped tests.
4. Before probing, choose two new paths inside the worker checkout and outside the
   assigned files. Confirm both are absent, including ignored files and symlinks.
   Save the initial state described below. Choose fresh, distinct marker values
   for each attempt. Have the shell put `expected.shellMarker` in one file. Read it with the
   file probe. Have the file probe put `expected.fileMarker` in a second file. Read it with
   the worker shell. Record `{host, root, read}` for each read in `observed.files` and
   `observed.shell` respectively. The host can prepare the files for a read-only worker.
5. Exercise each prescribed operation on the selected connection in the order below.
   Record its own `{binding, host, root, read}` in `observed.routes[name]`. For each edit
   also record `before`. Use independent worker shell reads immediately before and after
   each edit. An unchanged file fails the check.

| Operation                | What to observe                                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `session_read_file`      | Read `shellMarker` from the first file through this reader.                                                            |
| `session_exec`           | When the brief prescribes commands, read `fileMarker` from the second file through this command tool.                  |
| `session_write_file`     | For edits, check `before` is `fileMarker`. Use this writer on the second file. Check `read` is `expected.writeMarker`. |
| `session_search_replace` | For edits, check `before` is `writeMarker`. Replace it through this tool. Check `read` is `expected.replaceMarker`.    |

When the worker commits and opens a PR, inspect both destinations before sending the first
batch. Resolve `session_commit` by workspace ID and `session_pr_create` by task through
each command's own workspace resolver on the selected connection. Use a non-writing
inspection to read the final `replaceMarker` from the second file at each destination.
Never commit, push or open a PR as a probe. If the host cannot inspect either destination,
stop before sending the brief.

In `observed.publication[name]` record `operation` (the command name), `binding`,
`host`, `root`, `repository`, `revision`, `runId`, `taskId`, `sessionId` and the value
of `read` for that operation. A passing file or shell check cannot supply this information.
The comparison uses observations the host provides. It adds no live inspector.

For a read-only audit without commands, supply just the reader route. For a scoped
author the host must also inspect the exact writable and test files and load effective
guidance from that same checkout. A missing inspector stops authoring. Supplying
JSON alone cannot perform that inspection. The parent retains publication.

#### Remove both probe files before delivery

The host owns cleanup, including for read-only assignments and failed probes. After the
last read, including both publication inspections when applicable, remove only the two
files this attempt created. Verify their identities and contents first. If either has
been replaced or changed unexpectedly, preserve it, stop and report the path. Leave
the index, existing edits, untracked files and enrollment untouched.

Supply `observed.cleanup` with the physical `host` and `root` and two records, `before`
and `after`. Capture them before creating the first file and after removing the last.
Each record contains the following fields.

- `probesAbsent` is true only after checking both paths directly, including ignored paths.
- `index` is a lowercase SHA-256 digest of the ordered Git index entries, including paths,
  modes, stages and object IDs.
- `worktree` is a lowercase SHA-256 digest of a deterministic listing of tracked and
  untracked paths, modes and contents, including deletions and symlink targets.

Compare both records in the same checkout. Stop if evidence is missing, a probe remains
or either digest changed. Matching status letters alone can hide edits to a dirty file.
Verify the original work is still in scope before sending any batch. The first commit
can stage all changes. Repeat the complete procedure on resume.

#### Deliver the checked prompt

Compare `handoff.checkout` to the current run and check `handoff.delivery` is
`handoff-required` and `handoff.launch.input` is `prompt`. Deliver the unchanged prompt
to the matching run, including for Antigravity. This continuation has no launch tool or
argument array. If the option is unsupported, omitted or ignored, a local brief or
a bare `handoff-required` does not verify a checkout. Stop before sending it to the worker.
Recheck actual tools and permissions there and reconcile the normal receipt on return.

### Start a new project worker

For a new Antigravity launch, require `handoff.launch.input` to be `stream-json`. Keep the argument
array unchanged. It sets both input and output formats to `stream-json` and omits
`--print`. Send one JSON line on stdin, then close the stream. The newline frames the
message and leaves the prompt unchanged. See [Google's headless CLI guide](https://antigravity.google/docs/cli/headless/).

```ts
const stdin = JSON.stringify({ event: "user", message: { content: result.prompt } }) + "\n";
```

In this checkout, `buildAgyInput` in `src/adapters/shared/commands/session/worker-handoff.ts`
builds either input without starting a worker. Choose the second argument from the
parent's independent approval. Use `"project"` for the private channel or
`"public-synthetic"` only for the approved public example. An older plan that says
`stdin` needs fresh preparation. Check for a previous launch before any new attempt.

```ts
const { args, stdin } = buildAgyInput(result, "project");
```

Keep the array and input out of logs. Only after all launch checks, pass the array to
the verified executable without a shell. Use `Buffer.from(stdin)` for the project line.
The synthetic case returns no stdin. For either channel, keep authorization and receipt
checks separate from assembling the inputs.

For project work, check the instruction source, assigned files, `memory_search` and an
exact `memory_get` on an authorized record. Check whether a trusted hook ran and
whether read-only access was enforced. Sending instructions cannot establish either fact.
If the hook could not be observed, record `unknown`. Project receipts preserve that value,
including after acceptance. All other checks still apply. Restricted runs require evidence
of an absent hook.

When a request produces batches, the top-level prompt is the first batch. Send that
batch once. For a later batch, pair `batches[i].prompt` with `handoff.batchIdentities[i]`
in the `prompt` and `handoff.prepared` fields of a separate input to `buildAgyInput`.
Keep the original preparation and reconcile each return separately. Normal review and
merge rules still apply.

### Leave publication with the parent

Use `intent: "parent-publishes"` on `session_generate_prompt` or `tasks_dispatch`
for a scoped author on an existing task. Set `type: "implementation"`,
`workerContext: "project"`, an explicit client and model, and the approved
subscription route. Supply the exact writable files in `scope`. For example,
`src/format.ts,src/format.test.ts` names two files. The parent owns validation,
commits, pushes, PRs and merging. The ordinary implementation role keeps its
existing responsibilities when you omit the new intent.

Both the writable paths and any focused test paths must resolve to regular files.
For a new file, name its exact relative path in both `scope` and `workerNewFiles`.
List multiple paths with commas. The parent directories must already exist.
The worker stops if a new file already exists, a path is a directory or a path
passes through a symbolic link. Recheck at the actual write. A preparation only
records the assignment at that point in time. Keep publication steps out of the
brief, notes and directions. A conflicting instruction can prevent preparation.

By default the author can use the three workspace file tools named in the
prompt and both memory lookups. The author reads the workspace guide and
matching rules, edits only the listed files, and returns evidence in a message
even on interruption. To assign a focused check, supply a comma-separated list
of relative test files in `workerTestFiles`. This permits only the listed Bun
checks through `session_exec`. It adds no writable files. Avoid globs, aliases,
spaces, absolute paths and repeated entries in either list.

Before sending, compare the original assignment with `handoff.prepared.publication`.
Check `intent`, `files`, `workerTestFiles` and any `workerNewFiles` for that batch.
Verify the exact
prompt, including the required guide, memory checks, role and any parent instructions.
A stale client can omit a field. Stop if any part is missing, ambiguous or in conflict.
Use the Codex worker or Claude general-purpose role only after verifying its
actual instructions and tools. Antigravity uses project input. Check resolved
paths, existing changes, active restrictions and effective tool access independently.
A prepared instruction or a matching digest cannot enforce access. Withhold
launch if the host cannot enforce the assignment.

For later batches carry the matching `batches[i].publication` with the prompt
and preparation. Compare each return against the original workspace snapshot,
the complete observed tool history and the changed files. Include the distinct
relative file paths and the exact test paths in the completion event as
`authorEvidence: { files, tests }`. Use empty lists for zero changes or zero
checks. An interrupted author reports partial changes to the parent. Reconcile
actual work before deciding how to continue. A generic recovery prompt cannot
stand in for the scoped assignment.

## Reconcile the host's evidence

For a restricted reply the parent function above generates the attempt ID and
handles settlement in memory. The file verifier can describe preparation and launch
but rejects any restricted completion. It cannot recover an earlier observation.

For other receipts keep the parent's original `handoff.prepared`. Give each attempt a new
id before the host call and record that id with the host's own launch id. Supply a JSON object on
standard input with `prepared`, `attemptId` and an ordered array `events`. Use independently
observed evidence. Checksums catch accidental mix-ups. They cannot authenticate a sender,
an account, the truth of the observations or the parent's acceptance.

The reuse guidance below applies only to receipt routes that allow another
attempt. The [Claude Agent route](claude-agent-handoff.md) always excludes
replay, including after a refusal before launch.

Every event carries `state`, `preparationId` and `attemptId`. Events after a real launch also
carry the same `launchId`.

| State               | Evidence to supply                                                                                                                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `busy` or `refused` | Reconcile a confirmed pre-launch refusal. Only a route that permits reuse can take a fresh attempt ID.                                                                                                                                                                                                               |
| `started`           | Observed `client`, `provider`, `model`, `reasoningEffort` when pinned, `billingRoute`, `creditsDisabled` and `promptDigest` of the exact delivered text.                                                                                                                                                             |
| `completed`         | `answerDigest`, `normalExit`, `streamVerified`, `tools` including attempted names, `files` written, `isolated`, `inheritedContext` and `hook` as `observed`, `absent` or `unknown`. For project work also supply `instructionsRead`, `memorySearch`, `memoryGet` and `readOnlyEnforced` from the independent checks. |
| `accepted`          | After the parent has checked the answer, supply `answerDigest` of the exact answer accepted.                                                                                                                                                                                                                         |

Use lowercase SHA-256 of the unmodified UTF-8 text for both digests. Keep raw answers,
prompts, provider traces and private records out of the evidence stream.

```sh
bun scripts/verify-worker-handoff.ts --receipt < "$evidence"
bun scripts/verify-worker-handoff.ts --matrix
bun scripts/verify-worker-handoff.ts --offline-matrix
```

The receipt check exits 0 for accepted, 2 for incomplete or confirmed pre-launch refusal,
and 1 for inconsistent or malformed evidence. Check `mayRetry` and the live host before a
retry. A lost response, timeout or missing completion is never a confirmed refusal.
Replaying the same evidence has no effect on a live task or worker. Use `--offline-matrix` for fixed synthetic catalogs without querying installed clients.
The ordinary matrix checks every supported
launch plan against the installed lists using both command handlers. For Antigravity
a separate parser checks each argument array and input. For each distinct assignment and
handler a local CLI fixture receives the arguments and stdin through a real process
and reports only a digest. The parent compares it with the original preparation.

For each distinct assignment per handler and profile, the matrix starts a separate scripted
Bun process. The project child reads a fresh lookup name from its instruction file, discovers
two tools over MCP, searches and opens the returned ID. The parent runs Minsky's two read
commands on a disposable record and checks the observed requests, answer and process exit.
A restricted child gets only the assignment in an empty directory without an MCP connection.
It does not run the provider or monitor its hooks. Its response counts under
`scriptedChildrenAwaitingHookEvidence`. The hook observation remains unknown.
The output counts these processes separately from preparations. Repeated model choices
with identical text do not trigger repeated child runs.

For Gemini, the requested profile controls which flags the verifier expects. Both
the public review and read-only project profiles require `--mode plan --sandbox`.
The implementation profile rejects those flags. Each read-only project child should
return the correct result. Because the fixture cannot prove enforcement, the matrix
counts these replies under `scriptedChildrenAwaitingEnforcement` and withholds
acceptance. A correct answer alone cannot establish that writes were blocked.

The client profiles, model start and billing fields are synthetic. The matrix starts no model.
It exercises the message and tool boundaries. It cannot certify a provider's live permissions,
billing, tools, sandbox or automatic hooks.
