# Deliver a Claude Code assignment from Codex

Use this procedure for one ordinary Claude project worker. The parent carries an
existing assignment into Claude Code. The Agent child does the work. Keep the
preparation, approval, observed start and verified result separate.

## Check the workspace first

- For direct preparation, `session_generate_prompt` needs the exact task and
  its `CREATED` or `ACTIVE` workspace. On `PR_OPEN` it returns “Check the current
  workspace status and task identity before preparing a worker.” This applies
  to project reviews and audits as well as edits. A matching owner or PR does
  not reopen a workspace. Keep the refusal. The current owner can inspect the
  review and diff directly within their authority. A required independent
  review remains outstanding.
- `tasks_dispatch` can allocate an eligible task or resume an untouched
  `CREATED` workspace under its own checks. Do not switch to dispatch to
  repeat a refused preparation.
- Without a workspace, this project route cannot prepare a blind review.
  Keep the independent reader unassigned. Do not borrow another checkout,
  add the task spec to a blind brief or substitute a project worker.
  For an ordinary implementation that is already authorized for setup,
  start its own workspace through the normal task flow.

## Prepare once

Use `session_generate_prompt` on the assigned workspace or `tasks_dispatch` on the
eligible task. Supply the task, scope and instructions, `targetClient: "claude-code"`,
`workerContext: "project"`, `billingRoute: "subscription"` and the approved model.
Keep any explicit model choice. Use Sonnet for routine work and Opus for difficult
work when the brief leaves the choice open.

- For a private comparison with a spec, use `type: "audit"`. For review of
  an assigned section, use `type: "review"` and provide the actual absolute
  diff file path and line range. Use `intent: "implementation"` for ordinary
  project permissions. Specify the requested findings and files. This keeps
  normal Claude project access. The worker returns findings and leaves files and
  publication alone. The explicit intent also works with older producers which
  defaulted an omitted intent to enforced read-only.
- For ordinary implementation, use `type: "implementation"`. Keep the assigned
  checks, commit, push and ready PR duties. Use Minsky `git_status` and `git_log`
  for the initial checks. Check each required result against
  the actual tree before publication. The lead retains review and merge.
- Explicit isolation and parent-publishes each require their own
  [worker procedure](worker-handoff.md). Keep those controls intact.

Check the actual owner, task, branch, checkout and original grant. Preserve an
unknown caller in the packet. Establish the originating Codex appointment and
assignment independently or stop. Confirm the enrolled Claude account,
included usage, reserve, paid usage off, exact model, current hold status and
actual tools for the selected role. The child needs the workspace guide, relevant
rules, assigned files and memory operations. Check the effective role as well as
the parent. A parent tool list alone cannot establish the child's access.

## Run the supervisor command

Use a private terminal in the authorized worker checkout. Start Bun with the
absolute path to a trusted checkout containing this command. The worker's
checkout can be older. Keep Claude Code, Bun and Minsky available through their
normal installation. Do not copy a launcher, supply a shell snippet from a
worker or change project permissions.

The local command supports the macOS native Claude Code installation. Before
reading the account it resolves `~/.local/bin/claude` to a regular executable
in `~/.local/share/claude/versions` and checks the file and directories for
ownership and unsafe write permissions. It uses `/usr/bin/codesign` to verify
the Developer ID chain and [Anthropic's CLI identity](https://code.claude.com/docs/en/setup#allowlist-claude-code-in-macos-endpoint-security-software)
(team `Q6L2SF6YDW`, identifier `com.anthropic.claude-code`). The account check
and launch use that same canonical file. A missing installation, a changed
target or a different file identity stops delivery. Do not relink the file or
change permissions to continue a held attempt. An update after reservation
requires reconciliation.

```sh
bun --no-env-file /path/to/trusted/minsky/scripts/deliver-claude-agent.ts --help
bun --no-env-file /path/to/trusted/minsky/scripts/deliver-claude-agent.ts
bun --no-env-file /path/to/trusted/minsky/scripts/deliver-claude-agent.ts --execute
```

The middle invocation previews only. The last requests a fresh, one-time
admission. From Codex use an interactive terminal with `tty: true` in the
assigned checkout. Wait for each named request before sending one line of
JSON through private stdin. Never put the preparation, approval or reply in
shell arguments, chat, a transcript or a log. Send the fields below as JSON.

1. At `assignment`, send `{"original":<complete generated result>,"batch":1}`.
   Keep the same original for the preview and execution. No model runs on
   preview. Inspect the proposed task, workspace, model, role and preparation.
2. At `approve`, independently compare those facts to the original and the
   current task and checkout. Verify the active holder and appointment,
   eligible account, usage window, remaining reserve, credits off, current
   capacity and the exact duties. Set `publication: true` only when the
   original assignment authorizes commit, push and a ready PR. Preserve
   the usual Minsky checks, hooks and any additional requirements of that
   assignment. The flag records existing authority and cannot create it.
   Ordinary implementers need no separate publication service. If a specific
   assignment requires independent enforcement before each action, verify
   that protection before dispatch. Keep it unused if the protection is absent.
   A failed, denied, incomplete or unknown required check stops publication.
3. At each `publish` prompt, check the action, attempt, child and workspace
   against the live assignment. Require the exact assigned workspace UUID as
   `sessionId` (or `session` for `git_push`), including for local updates.
   Use the assigned branch and origin. Never supply a task or repository
   alias, force, amend or bypass. PR creation needs a title, type, explicit
   `draft: false` and any body inline. Independently compare the proposed
   arguments to the authorized action. Compute `requestDigest` from that
   independent copy as the lowercase SHA-256 of the UTF-8 bytes of
   `JSON.stringify([tool_name, tool_input], Object.keys(tool_input).sort())`.
   Use the full MCP tool name and the original flat scalar arguments. Stop
   if the arguments are unavailable or the digest differs. Never copy the
   displayed digest as proof. Inspect the current checkout and diff and
   confirm all required checks passed on those inputs. Confirm a push from
   its actual result before allowing PR creation. Supply a fresh `direct`
   snapshot and the challenge for that one request. Missing or uncertain
   evidence means stop. Never reuse an approval. A matching start and first
   inference must already link the child to the assignment. An explicit
   preview or no-push update still needs the live child but can run before
   validation. The named publication hook can only withhold an action. Keep
   all independent tool protections in place.
4. At `verify`, inspect the private final answer, workspace diff, child reads,
   required checks, failures, and any publication. Verify the pushed revision,
   remote head and ready PR on GitHub separately. For a findings assignment
   confirm no mutation or publication. Submit the independent result only
   when every required observation is present.

Keep the terminal attached through the result. An uncertain outcome, lost
terminal, refusal or consumed preparation never grants a second start. Keep
the private answer separate from the single-use record. If delivery is
incomplete, retain partial work and reconcile with the existing owner.

The supervisor runner uses `--execute` on the command line only. The preview
prints `started: false`. Never append an execute flag to the generated JSON.
Use the actual live approval data at each request. These are the input shapes,
with illustrative roles and permissions. Keep the original packet unmodified.

```ts
// assignment
{ original, batch: 1 }

// approve
{ attempt, owner, appointment, task, workspace, preparation, direct,
  issuer: { role, batch, assignmentDigest },
  role: "implementer", model: "claude-opus-5-6", duty: "ready-pr",
  permission: "default", authorizedUntil, weeklyUsed, reserve: 5,
  approved: true, capacity: true, creditsOff: true, publication: true }

// publish, once per action that can publish
{ attempt, challenge, requestDigest, direct, checkedDiff: true, checksPassed: true }

// verify
{ attempt, direct, readsVerified: true, checkedDiff: true, checksPassed: true,
  complete: true, commit, remote, prHead, draft: false }
```

For an implementation whose owner has assigned an initial failing test, add
`testFirstFile` at approval with the exact workspace-relative `.test.ts` or
`.test.tsx` file. This is optional and only applies to an implementer with
a ready PR assignment. Use the assigned workspace ID and the same
`session_exec` command for both runs, for example
`bun test --seed=1337 ./tests/domain/example.test.ts`. The single-file check
also accepts a numeric `--timeout=` option. Keep the original assignment intact.

The first result must show a complete Bun assertion failure for that file.
The same named tests must then pass in full before commit, push or PR creation.
`session_update` can push by default. Before the pair passes, an authorized
implementer can preview with `dryRun: true` or integrate with `noPush: true`.
The normal update remains available after the pair passes.
A denial, timeout, transport error, unrelated failure or missing result remains
unresolved. At verification compare the reported counts with the actual tests
and both results. Supply `testFirstVerified: true` only after confirming the
failure demonstrated the assigned issue and the implementation fixed it.
The pair leaves all required validation and publication checks in place.
Omit both fields for assignments without this initial test.

At issuance, the assigning supervisor retains the role, selected batch and
ordered assignment digest from `inspectClaudeAssignment(original, batch)`.
Use those three values together as `issuer` on the independent approval
channel. The execution preview omits the digest. Keep that record apart
from the incoming packet. If the original is unavailable, stop.

Only the assigned worker's normal Minsky update, commit, push and ready PR
creation may pass the publication check. The parent retains the review and
merge. A failed check stops publication even without a test-first plan.

Use the fresh attempt from the running command. Supply the original task ID,
workspace UUID, preparation ID, Codex owner UUID and exact active appointment
timestamp from the owner's register when the command reports `registered`. Use the approved full model and role,
existing permission mode and actual deadline as UTC milliseconds. Use the
current percentage used and approved reserve in points. A cooperative register
entry checks continuity only. The independently authorized supervisor must
verify the original task grant and the live billing and publication controls.
The account must be the same in the enrollment and the usage cache.

If the command reports `direct`, the current conversation has no appointment.
In that case use `appointment: "direct"`. For both direct and registered
owners, include the following `direct` field at approval and verification.
Use the current task allocation and checkout each time. The example uses
the field names returned by the tools, with `status` on the thread taken from
`thread.status.type` and `createdAt` in Unix seconds.

```ts
direct: {
  thread: {id, kind: "codex", status: "active", createdAt},
  checkout: {taskId, sessionId, status, branch, workdir},
  assignmentOwner
}
```

Check the conversation with `read_thread` on the current Codex ID. Verify the
owner UUID against the actual request or allocation and current task activity.
Use `session_list` for the exact task, workspace and status and `git_status`
for the canonical checkout and task branch. Match these to the approved
assignment independently. A name, claim hash or client label cannot establish
ownership. Stop on a transfer, conflicting assignment, unknown owner or changed
identity. A former holder or pending successor cannot use direct delivery.
A ready PR can transition its own workspace to `PR_OPEN` only at verification.

### Private findings and formal reviews

Check the installed role before preparing the work. A reviewer given only a
task or workspace ID must post a whole-PR review. That duty conflicts with a
private assignment. Keep such a packet unused. For a real section, check the
diff and range independently and include its exact absolute path as
`reviewDiff` in the private approval. A quoted filename cannot grant a duty.
Do not supply this field to an auditor or author. The receiver compares the
approved path with the original prompt before consuming the preparation.

Private findings block `session_update` and the named review and publication
actions before execution, including approval, posting checks, changing review
threads, closing and merging. Check the actual results independently. The veto does not
mediate every possible shell operation. Keep formal posting on the existing
whole-PR review route.

### Existing reviewer and auditor checkouts

If a verified ordinary reviewer or auditor lacks the approved project reads,
use `projectReads: true` in **approve** only. This option belongs to the
supervisor. It must never be added to the generated packet. Confirm the
existing role permits these reads. Check files and guide paths in their
directories before requesting them. For an existing guide use the workspace
reader. Use `memory_search` and read a relevant result with `memory_get`.

The receiver compares the installed role to its own trusted generated role.
It retains the name, description, body and existing tools, and pins the model
to the assignment. The only additions are ToolSearch and the Minsky tools
`session_read_file`, `session_list_directory`, `memory_search`, `memory_get`,
`rules_get` and `rules_list`. The enrolled parent must supply them. A changed
role, extra metadata, explicit isolation or any other duty is ineligible.
The receiver passes a private role file with [Claude Code's process-scoped
agents option](https://code.claude.com/docs/en/sub-agents#choose-the-subagent-scope).
It removes the file on return. No settings change. Inspect the linked child
reads at verification. For ordinary authors omit `projectReads` entirely.

For findings, use `duty: "findings"`, `publication: false` and omit the three
revisions and draft flag at verification. A through-PR worker may integrate
the branch with `session_update` under the assignment's normal checks. For a
ready PR supply the same confirmed full SHA from the commit, remote and PR.
Do not submit true for any unresolved check. Stop and reconcile instead.

The private directory is `~/.local/state/minsky/claude-agent/<preparationId>`.
The `attempt` file records a spent preparation. The `answer` file holds the
private child reply for the supervisor's review. Check it with the observed
answer digest. Neither file authorizes another start.

## Transfer the original

Keep the original result private. For a batch, use its own prompt and
`handoff.batchIdentities` entry. Batch one is also at the top level. Send it once.
Require the full model on the parent and use its matching family alias on the
Agent call. For example, `claude-sonnet-5-6` pairs with `sonnet`. Claude Code
[resolves a same-family invocation to the parent version](https://code.claude.com/docs/en/sub-agents#choose-a-model).
Check the actual child model independently.

1. Start the enrolled Claude Code parent in the assigned checkout, with a fresh
   parent UUID, `--print --verbose --output-format stream-json --include-hook-events
--forward-subagent-text`, `--session-id` and the exact `--model`. Keep ordinary
   project settings and existing protections. Do not supply fallback models.
2. Send one foreground Agent instruction and the exact JSON tool input through
   private stdin. Use `subagent_type` from `handoff.launch`, the matching model
   alias, a short description and the complete unmodified `prompt` string. No
   extra delimiters, indentation, normalization or trimming. Keep prompt bytes
   out of argv, logs and temporary files. The top-level `--agent` flag selects a
   main role. It does not invoke the requested child.
3. Compare the live assistant Agent request and PreToolUse by call ID, parent,
   workspace, role, alias and prompt before the action. The initial tool list can
   omit Agent. Only absence or literal false for `run_in_background` means
   foreground here. Refuse a changed prompt, another call, a resume or an
   unrecognized option.
4. Join `task_started.tool_use_id` to Agent.id and `task_started.task_id` to
   `SubagentStart.agent_id`. The two start signals may arrive in either order.
   Check the child session, role, agent ID, `parent_tool_use_id` and full
   `message.model` on the actual assistant response. See
   [Claude hook fields](https://code.claude.com/docs/en/hooks#subagentstart) and
   [subagent messages](https://code.claude.com/docs/en/agent-sdk/subagents).
   [Parallel tool calls can share an assistant message ID](https://code.claude.com/docs/en/agent-sdk/cost-tracking).
   Match each block to the child. Keep one observation per response at its
   earliest verified time. An identical event counts once. Stop on conflicting
   event content, timestamps for the same event or conflicting request IDs.
5. Drain through exit. An early tool result may acknowledge launch. Check
   SubagentStop, the exact answer and the matching completed task notification.
   A stop can prompt the same child to work again. In that case require a
   later stop and a fresh final answer. Count the matching child once.
   For asynchronous replies, match the child's successful SubagentHandback
   message to the same child. Reject conflicting answers and preserve earlier
   refusals even if a later parent result reports success.
   A second init can belong to the same parent. Keep all denials, failed tools
   and incomplete outcomes across every result, including a later clean one.
   Verify the assigned work, reads, files, required checks and any publication
   independently. Keep partial work for reconciliation. A zero exit code or
   intake acknowledgment cannot settle it.

## Use the reusable receiver

From a trusted Bun host import `deliverClaudeAgent` and `inspectClaudeAssignment`
from `scripts/worker-handoff/claude-agent.ts` and `enrolledClaudeHost` from
`scripts/worker-handoff/claude-agent-host.ts`. A trusted integration can use these calls.

```ts
const assignment = inspectClaudeAssignment(original, batch);
if (assignment.state === "prepared") {
  const receiver = enrolledClaudeHost(acquire);
  const decision = await deliverClaudeAgent(original, receiver, batch);
}
```

Supply the host's private `acquire` callback. It compares the original assignment,
including its batch and role, with a current grant. Return undefined without the
required owner, checkout, authorization or billing proof. Bind the grant to
`findings` or `ready-pr` from the authorized brief. Supply a canonical verified
binary and checkout. Return the same grant from `current` while it remains valid.
`consume` must durably claim that exact preparation once across processes, before
launch. The in-process guard alone cannot arbitrate a restart.

The receiver adds one private per-run hook connection using `--settings`. It
never grants permission or changes saved configuration. `verifyEnrollment`
checks the enrolled account and the live limits. Use `observe` privately for
independent comparison and `verifyWork` to return the checked evidence required
by the receiver. Keep optional inference observations provisional until the
binding and return have been reconciled. They do not establish a billing week.
Host callbacks are capabilities held by the supervising process. Neither the
worker nor a stored JSON result can supply them.

## Reconcile an incomplete return

A result of `unavailable` or `reconcile` grants no retry. After approval, keep
the first recorded `stage` and `reason`. These fields exclude event text and
tool arguments. A reason of `unconfirmed` means the exact failure is unknown.

If `childObserved` is true, the command saw a linked child on the expected
model. It may still have failed to finish. If false, check the original attempt
for any child or effects before drawing a conclusion. For a `work` failure
inspect the linked tool outcomes, required reads and publication duty. For a
`verification` failure check the current owner and evidence. Preserve the
original result and every file or remote change. Never repeat a refused action.

Only the sole owner may retire an untouched automatically restricted
preparation after verifying the original request omitted intent, no isolation
was required, and no transfer, reservation, denial, launch or pending call
exists. Preserve its identity as unused. Prepare once against fresh authority
and keep only the replacement active. Never edit the original, infer a waiver
from an empty tracker or transfer authority across attempts.
