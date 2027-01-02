# The Codex hook list

`minsky compile --target codex-hooks` writes two files next to the
[script copies](codex-hook-copy.md):

| File                       | What it is                                                                  |
| -------------------------- | --------------------------------------------------------------------------- |
| `.codex/hooks.json`        | What Codex runs: which script, on which event, for which tools              |
| `.codex/hooks.withheld.md` | Every entry of Claude's list that is not in it, with the reason. For people |

Both are generated. The edit guard refuses a direct edit, and the pre-commit step regenerates and
restages them when `.claude/settings.json` or one of the three files below is staged.

## What they are made from

- `.claude/settings.json`: Claude's list, which is edited by hand.
- `codex-hook-policy.ts`: the entries turned on for Codex, with their timeout and status text.
- `codex-hook-contract.ts`: which events and tools Codex has, each with how that is known.
- `codex-hook-manifest.ts`: the code that puts them together.

The last three are in `packages/domain/src/compile/targets/`. The measurements behind the contract are in
[Codex hook runtime](../codex-hook-runtime.md).

## Turning an entry on

An entry added to Claude's list does not reach Codex. The compile output and the second file name it as
"not turned on". To turn it on:

1. Check that its script does its job with what Codex sends. A script that needs the edited file paths
   must read them through `.minsky/hooks/edited-file-paths.ts`, because Codex sends only the patch text.
   A SessionEnd script must finish within 3 seconds.
2. Add it to `codex-hook-policy.ts`, at the end of its event. To widen an entry that is already on,
   add a second one for the new tools there and leave the first as it is: a changed entry is off
   until it is reviewed again.
3. Compile and commit. Then the person reviews it in Codex.

Google's Antigravity also runs the scripts chosen from Claude's settings, without a review by the person
([Minsky in Antigravity](../antigravity.md)). One that cannot work there goes into
`ANTIGRAVITY_LEFT_OUT` in `antigravity-hook-policy.ts`.

For an entry drawn from Claude's list, the compiler checks that the entry and its matcher still
appear there. If either is missing, it names the entry, fails and writes nothing. A changed timeout
fails a test. A changed status message produces a notice. In a project with none of the selected
Claude entries, the compiler writes neither file, even if the policy includes Codex-only tools.
If an earlier compile left a file there, both `compile` and `compile --check` fail and name it.
Otherwise Codex could go on running an outdated list.

### Adding a tool that only Codex has

Add a `codexTools` entry at the end of its event in `CODEX_REGISTRATIONS`. Give it the
script, timeout, status message and a nonempty list of exact tool names. Use only letters,
digits and underscores. The compiler rejects a wildcard, a repeated name or a mix of
`codexTools` and `claudeMatcher`. Test the generated command with the fields Codex supplies.

### Adding a Stop entry that only Codex has

Stop has no tool matcher. Add a `codexOnly: true` entry with `event: "Stop"` at the end of
that event. It has no counterpart in `.claude/settings.json`, so it stays out of
`CODEX_TURNED_ON` and out of the list Antigravity inherits. The compile writes it after the
existing Stop groups and leaves every earlier entry in place.

`CODEX_TURNED_ON` selects the entries backed by Claude settings. Only those contribute to
the Claude entry count and to the list that Antigravity inherits. The compiler still requires
an exact match for each one. A Codex-only registration cannot enable this project's hook list
in a different checkout that lacks the Claude entries.

The GitHub connector uses `mcp__codex_apps__github__` names. For `edobry/minsky`, the
check refuses connector writes and points to Minsky for creation, edits, merges and reviews. Create a ready PR with
`session_pr_create` and `draft: false`. For an explicitly requested draft use `draft: true`
and give the reason in `draftReason`. The connector cannot record that reason. Conversion to
draft is refused and the existing PR stays ready. The check leaves other repositories alone
and warns if the target is unclear.

The create and update names appeared in Codex tool records. The other three come from the
connector's tool definitions. An isolated test feeds synthetic requests to the generated
command. It exercises the check without sending GitHub a request. Live refusal depends on
Codex sending the same names and fields and on the person's review below.

## Trust

Codex runs an entry only after the person has reviewed it with `/hooks`. It stores a hash of the entry
(event, matcher, command, timeout, status text) under the entry's position in the file. So:

- an edited entry is off until it is reviewed again;
- an entry put in the middle, taken out or moved switches off the later entries of its event;
- a changed script stays trusted.

`codex exec` prints nothing about an entry it skips. The pre-commit step names the entries a commit
switches off. To ask Codex itself, without a model call:

```sh
bun scripts/codex-hook-trust-status.ts --checkout <main checkout>
```

It exits 0 when every entry is trusted, 1 when one is not or Codex could not be asked, and 2 when the
person's Codex `config.toml` changed while it ran, whether or not Codex answered. Starting the app-server
writes its usual databases and built-in skills to the Codex home. Minsky never grants the trust itself: that review is the one step between a changed
file in the repository and code that runs on the machine.

## The command form

Each command finds its script through the folder that holds the repository's shared `.git`. In a linked
git worktree, Codex reads the main checkout's `hooks.json`; this form runs the main checkout's scripts with
it, and not those of the worktree, which may be missing or older. It needs `git` on the path and a working
directory inside the repository.

## What the pre-tool entries can refuse

The generated list selects seven checks from `dispatch-pretooluse`. The entrypoint reads its own
installation directory so that changing the caller's working directory cannot select a different
registry. The Claude entrypoint still uses the full registry.

| Codex tool                                            | What is checked before the call                                                                                                                                        |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Bash`, `mcp__minsky__session_exec`                   | Guessed workspace paths, secret reads, a second concurrent bulk writer, bulk process termination, live cluster deletion and bringing the ChatGPT app to the foreground |
| Minsky workspace and repository read and search tools | Named secret files                                                                                                                                                     |
| `mcp__minsky__tasks_create`                           | A duplicate check record                                                                                                                                               |

Codex lists the [cloud key check](cloud-key-tool.md) only before the call. The Codex copy
refuses a request for a Claude cloud key even if the process inherited Claude cloud settings.
There is no Codex hook to intercept a key in a reply. Never request one from Codex.

The generated-file check also covers moves, renames and deletes, preserving its existing policy
for deleted sources. Both it and the worker write check recognize the suffixed Codex edit names.
An edit carried out by a general shell command does not provide a structured file path to these
checks.

The worker check needs a caller marked as a worker, a target it can resolve and a current read-only
declaration. It covers the listed Minsky mutations. It cannot authenticate a worker or restrict
arbitrary shell writes. Keep read-only instructions in force even if a call is allowed.

## Limits

- Only the selected pre-tool checks are listed. Sharing the Claude dispatcher with one of them
  does not enable an adviser. The installed client still has to trust the registrations.
- The observed agent start lacks the readable prompt and fork type needed for the watermark
  and nested fork checks. Use the generated prompt and verify dispatch intent before launching.
- No known Codex skill event triggers the loop preflight. Check the PR and task before continuing
  a loop. An approved Ask also gives no native permission. Keep checking both independently.
- Codex does not set `CLAUDE_PROJECT_DIR`. A script that sizes its own time budget from Claude's list
  uses its default of 15 seconds there, whatever timeout the Codex list gives it.
- No test here can notice that a newer Codex behaves differently. The trust check names the facts in the
  contract that were measured on another version than the installed one.
- Not checked with a real Codex yet: the generated list from start to end, the names hooks see for
  Minsky's own tools, and the trust check in a Codex home that trusts the project.
