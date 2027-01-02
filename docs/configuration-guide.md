# Minsky configuration guide

## Overview

Minsky's configuration system resolves storage backends, session databases, AI providers, and credentials through a strict precedence chain — CLI args → env vars → user config → repo config → defaults. Every value is validated at load; type errors fail loud at boot. Unknown top-level keys are stripped and warned at ERROR level but do not crash the process — this makes the config file resilient to multi-version writers (cockpit, CLI, MCP servers at different code versions). This guide walks the precedence order, the validation layer, the migration paths, and the operational defaults.

## Configuration Precedence Order

Minsky follows a strict configuration precedence order, where higher-priority sources override lower-priority ones:

### 1. Command Line Arguments (Highest Priority)

```bash
minsky tasks list --backend=github-issues
minsky session start --sessiondb-backend=sqlite
```

### 2. Environment Variables

```bash
export MINSKY_PERSISTENCE_BACKEND=postgres
export MINSKY_PERSISTENCE_POSTGRES_URL="postgresql://user:pass@localhost/minsky"
export MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT=2  # postgres-js connect_timeout, SECONDS (1-300; default 10). Hook-shelled minsky CLI calls inject 2 for fail-fast during slow-DB windows
export MINSKY_AI_DEFAULT_PROVIDER=openai
export MINSKY_WORKSPACE_MAIN_PATH="/absolute/path/to/main/workspace"  # NEW
export MINSKY_SUPABASE_ACCESS_TOKEN="sbp_..."  # Supabase Management API PAT (see docs/supabase-alerts.md)
```

### 3. User Configuration File (`~/.config/minsky/config.yaml`)

```yaml
version: 1
workspace:
  mainPath: "/absolute/path/to/main/workspace" # NEW
persistence:
  backend: sqlite
  sqlite:
    dbPath: "~/.local/state/minsky/sessions.db"
```

### 4. Repository Configuration File (`.minsky/config.yaml`)

```yaml
version: 1
workspace:
  mainPath: "/absolute/path/to/main/workspace" # NEW
backends:
  default: "github-issues"
```

### 5. Default Configuration (Lowest Priority)

Built-in defaults ensure Minsky works out-of-the-box without any configuration.

## Workspace Configuration (NEW)

The `workspace` section allows specifying the absolute path to the main workspace root:

```yaml
workspace:
  mainPath: "/Users/you/Projects/minsky"
```

- When set, task backends that operate on the local workspace resolve `process/tasks.*` and task specs against `workspace.mainPath`.
- If unset, backends fall back to explicit `workspacePath` or `process.cwd()`.
- Environment override: `MINSKY_WORKSPACE_MAIN_PATH`.

## Notes

- This setting prevents accidental use of remote URLs or session workspace paths for task file operations.

## Rule Selection (`rules`)

Which of Minsky's shipped rules this project uses. `minsky init` installs the base rules (not
declinable) plus the optional ones, and lists the optional set so you can turn any of them off.

```yaml
rules:
  presets: [] # named bundles, derived from rule tiers
  enabled: [] # rules turned on beyond the defaults
  disabled: # rules you have declined
    - json-parsing
  rung: T2 # optional: the project's adoption rung
```

Minsky does not own this block — `minsky init --overwrite` preserves your entries rather than
rewriting them. Manage it with the commands rather than by hand:

```bash
minsky rules config              # what is currently selected
minsky rules disable --id <id>   # decline a rule
minsky rules enable --id <id>    # re-enable one you declined
minsky compile                   # regenerate the harness outputs
```

`compile` is what actually adds or removes the rule from `.claude/rules/`, `.cursor/rules/` and
`AGENTS.md`; those are generated outputs and hand-edits to them are overwritten. A `disabled`
entry naming a base rule is refused, with the reason stated — base rules are the ones Minsky's own
workflows depend on.

For CI or scripted onboarding, decide at init time instead — it writes the same config:

```bash
minsky init --backend minsky --disable json-parsing,git-safety
```

Optional rules stay installed until you remove them, so a project nobody reviews keeps the full set.

## Compile Targets (`compile.targets`)

Without this key, a bare `minsky compile` picks its targets partly by what is already on disk:
`CLAUDE.md` is written only when a generated one is there, and the Codex outputs only when
`.codex/` is there. A checkout without the outputs therefore gets fewer of them. Declare the list to
get the same files in every checkout:

```yaml
compile:
  targets:
    - claude.md
    - claude-rules
    - agents.md
    - cursor-rules-ts
```

- The list is read from the committed `.minsky/config.yaml` only. In any other configuration source
  (`.minsky/config.local.yaml`, the user configuration file, an environment variable, or another
  file name for the project configuration) the key is accepted and has no effect.
- A `.minsky/config.yaml` that cannot be read or parsed stops the compile.
- A list with `claude-rules` and without `claude.md` puts the always-apply rules in
  `.claude/rules/`. It is refused while a `CLAUDE.md` that Minsky generated is still there, because
  nothing would keep that file up to date.
- It replaces the checks for existing outputs and for the recorded harness. A `CLAUDE.md` or
  `AGENTS.md` that Minsky did not generate is still left alone.
- The targets run in a fixed order, whatever order the list has.
- A name that is not a compile target, or a target with no source folder under `.minsky/`, stops the
  compile with a message naming it.
- `minsky compile --check`, the commit check and `config doctor` use the same list.

### Which files to commit

Commit `.gitignore`, `.minsky/config.yaml` and the project sources under `.minsky/rules/`,
`.minsky/skills/`, `.minsky/agents/` and `.minsky/hooks/` where present. Keep
`.minsky/config.local.yaml` local. Edit the sources and leave generated files out of commits.

On a new project, `minsky init` declares the harness's targets and generates the files.
Plain init stops early on an initialized project. To reinitialize, use `minsky init --overwrite`.
It adds the harness's targets to the existing list and can overwrite scaffolded files.

On another checkout, `minsky setup` compiles the declared targets. Unlike init, setup then
checks for missing or stale outputs as `minsky compile --check` does. On success it reports
the file count and target names. Without a declared list, setup skips generation and leaves
the generated block in `.gitignore` alone. Declare `compile.targets` before running setup again.

Both commands maintain the block marked `minsky: files generated from .minsky/` in the root
`.gitignore`. Keep your own patterns outside it. Minsky lists individual files it wrote or
recognizes by the target's banner. For example, if it generates `.claude/rules/style.md`,
the block lists `/.claude/rules/style.md`. A handwritten `.claude/rules/house.md` beside it
stays visible to Git. Ignoring the whole folder would hide new handwritten rules too.

Git keeps tracking files it already tracks, including `style.md` in that example if you
committed it earlier. When Minsky finds tracked outputs, it prints an optional
`git rm --cached` command for those paths. To stop tracking them while keeping your
local copies, review the paths, run the command and commit the change.
If Git cannot check tracking, Minsky says so.

For edits that leave output paths unchanged, run `minsky compile`. It regenerates files
without updating the block. If a pull or local change adds, moves or removes outputs,
run `minsky setup` to refresh the block and review the diff before committing.

If setup cannot read the list, it reports a failure and skips the block update. A failed
compile, skipped source or stale result can leave files missing or out of date. With known
targets, even an incomplete run can update the block, retaining previously listed files still
present in those targets. Fix the reported cause, including damaged block markers or write
errors, then rerun `minsky setup` to regenerate, verify and refresh the block before committing.

In Minsky's own source checkout, init skips this block and setup skips both this generation
step and the block. Run `bun run src/cli.ts compile` there.

### Where the compile runs without anybody calling it

In a checkout of Minsky's own source, a check that reads a generated file generates it first:

- **CI.** Every job that runs `bun install` at the repository root compiles through the `prepare`
  script, also when the installed packages come from a cache. With `CI` set, a compile that fails
  fails the install step. A job that installs with `--ignore-scripts`, or only in a subfolder, does
  not compile; a new job that reads a generated file has to install at the root, or run
  `bun run src/cli.ts compile` itself.
- **The size budget.** A compile that writes never fails on size: it prints a warning. Only
  `compile --check` fails when `CLAUDE.md` or `AGENTS.md` is over its budget, or one always-loaded
  rule is over the per-rule ceiling. The `static-checks` job runs it once, right after its install.
- **The check before a merge** (`scripts/merge-combination`) compiles in the combined tree, and in
  the tree of the base branch after installing there.
- **The builds.** `bun run build` and the native build (`bun run build:aot`, the release packages
  and the native server image) copy hooks and skills out of `.claude/hooks/` and
  `.claude/skills/`. Each generates those two folders first, with `compile --target claude-hooks`
  and `compile --target claude-skills`, so a build does not depend on a compile that ran before
  it. The native image installs with `--ignore-scripts` and gets of the sources only
  `.minsky/skills/` and the hook files it embeds. A build fails when one of the two compiles fails, when it
  left out a source it could not read (the message names it), and when it wrote no report. It
  also fails when a file it would copy was not written by its own compile, which is the case
  when the source is gone or its folder cannot be listed: the compile reports neither and
  removes no file, so the file of an earlier compile would otherwise be shipped. A reference file
  of a skill whose source was removed is left out. The two folders are written in place, in the
  checkout, not in the build's staging folder: they are the files any compile rewrites, with
  the same bytes while the sources are the same. A compile that is stopped half way can leave one
  of them half written; the next compile or build writes it again. A rule
  or agent source that cannot be read does not stop a build: the builds read no file generated
  from those.
- **`minsky init` run from the source.** `init` installs two hooks and scaffolds the shipped
  skills, and reads both from Minsky's own installation: `hooks/` and `skills/corpus/` beside the
  bundle in a build, the embedded assets in the native executable, and `.claude/hooks/` and
  `.claude/skills/` in a source checkout. A folder counts when it holds
  every file `init` needs from it: the three hook files, or `SKILL.md` of every shipped skill. In
  a source checkout where one of those two folders is not there, or lacks one of those files, and
  its sources under `.minsky/` are there, `init` runs the checkout's compile first
  (`bun run src/cli.ts compile`, stopped after 60 seconds) and reads the result. The compile
  writes every generated file of that checkout, in place. The sources are not read in place of
  the generated files, because the two are not the same bytes: a generated hook has a header its
  source lacks, and five of the shipped skills are rendered from a `skill.ts`. A folder that
  holds every needed file is read as it is, also when it is older than its sources. On every
  run, not only the one that compiled, nothing is read from a folder that lacks a needed file:
  the compile runs again, and the lookup fails when the compile fails, when it left out a hook or
  skill that `init` needs (the message names it), and when a needed file is still missing
  afterwards. So the run after a compile that stopped half way compiles again and gives the same
  error until the folder is whole. For the hooks, `init` prints that error as a warning and goes
  on without installing any of them. A build whose folder beside the bundle lacks a file gets an
  error that names the file; nothing is generated for a build. Where the folder cannot be
  generated, the error lists each place it looked in with what that place lacks, says whether
  the root is a Minsky source checkout and whether the sources are there, and names the two
  commands: `bun run build` for an installation, `bun run src/cli.ts compile` for a checkout. `MINSKY_HOOK_SOURCE_DIR` and
  `MINSKY_SKILL_CORPUS_DIR` still override the lookup, and nothing is generated for a folder
  they name.
- **A file read in a workspace that has no `.claude/rules/`.** Minsky's file tools add a file's
  path-scoped rules to their answer, and read them from `.claude/rules/`. Where that folder is
  not there, the workspace has `.minsky/rules/` and is a Minsky source checkout, the first read
  starts the checkout's compile (`bun run src/cli.ts compile`, stopped after 60 seconds) without
  waiting for it. That answer carries no rule: it says that the rules could not be loaded, why,
  and to read the file again. The rule comes with the next read after the compile. The generated
  files are read and not the sources, because the two are not the same text: the compile adds a
  header and rewrites the `paths`, and loading a rule source takes the compile's own loader. One
  compile runs per workspace at a time. When it fails, when it cannot be started, or when it
  ends without an error and the folder is still not there, every answer says so with the reason
  and the command to run by hand, and the next attempt starts a minute later. While that
  compile runs, and after it failed or was stopped and left a folder, the folder is not read:
  it may hold a part of the rules, and a part would look like all of them. It is read again
  once a compile started the same way has ended well, a minute later at the earliest. The same
  message goes with a write, an edit and a search. Nothing is
  remembered as "no rules": the folder is looked for again at every read. The prompt for a
  worker says the same in its "Scoped Rules" section in place of the list of rules. A project
  that is not a Minsky source checkout, or has no `.minsky/rules/`, gets no rules and no
  message, as before.
- **The commit step's check of execute permission.** It looks at every staged file under
  `.claude/hooks/` and at `scripts/cli-entry.ts`. For a staged hook source
  (`.minsky/hooks/<name>.ts`) it also looks at the generated `.claude/hooks/<name>.ts` on disk,
  so a generated hook without the permission is refused where `.claude/hooks/` is not tracked
  and the generated file is never staged. That second look comes after the step that
  regenerates the hooks of the staged sources, so it sees the files this commit generated; the
  look at the staged files stays first, as before. A generated file that is not there is not
  checked.

In the two scripts a compile that fails gives a check without a result, never a pass. So does a
compile that ends without an error and left out a source it could not read (see the next
section): the scripts read the compile's report, not only its exit code, and name the source.

### A source the compile cannot read

A rule, skill or agent source that cannot be read, imported or validated (broken frontmatter, a
`skill.ts` or `agent.ts` that does not load, a name that does not match its folder, two formats
for one name) does not stop the compile. The compile leaves that one source out and goes on:

- Its output is not written. What else is written, and what happens to an output an earlier
  compile wrote, depends on the kind of source:

  | Kind  | The earlier output                                                                                                            | The outputs of the other sources of that kind                                                                                         |
  | ----- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
  | rule  | Kept as it was: `CLAUDE.md`, `AGENTS.md` and the rule's file under `.claude/rules/` and `.cursor/rules/`. Nothing is deleted. | Not written either. While one rule source cannot be read, no file generated from rules is written, so all of them may be out of date. |
  | skill | Kept as it was (`.claude/skills/<name>/SKILL.md`), so it may be out of date. Where there was none, the skill is missing.      | Written as usual.                                                                                                                     |
  | agent | Kept as it was (`.claude/agents/<name>.md`), so it may be out of date. Where there was none, the agent is missing.            | Written as usual.                                                                                                                     |

  Rules differ from skills and agents in the second column because many rules share one file:
  `CLAUDE.md` and `AGENTS.md` hold every always-loaded rule, so writing them without the broken
  rule would take that rule out of the text every chat loads. An older text that still has the
  rule is the smaller harm. A rule that is loaded only for matching paths is treated the same
  way, so that there is one behaviour for all rules. Each of the four rule targets prints
  `not writing <its file or folder>: rule source "<name>" cannot be read`.

  In a folder that has no generated rule files yet, this means none is made: no `CLAUDE.md`, no
  `AGENTS.md`, nothing under `.claude/rules/` or `.cursor/rules/`, until the source is repaired.
  The start of a Claude chat then says that Minsky's rules and guards are not active, which
  files are missing and which source was left out.

- `minsky compile --check` fails (exit code 1) for every rule target while a rule source cannot
  be read, with `is STALE` and, in place of a stale file,
  `rule source "<name>" cannot be read. Repair that source, then compile.` and the reason. The
  commit check runs it and shows that line, so a commit that breaks a rule source is refused.
  This holds whether or not the rule had a generated file before. A broken skill or agent source
  does not fail the check by itself. A `CLAUDE.md` or `AGENTS.md` that Minsky did not generate
  (it does not carry Minsky's generated-file banner, so it is yours and is never written) is not
  reported stale for it either.
- `minsky init` in a folder that already holds a rule source it cannot read writes no rule file
  and warns once: which source, why, that no rule file was written, and to repair it and run
  `minsky compile`.
- The compile prints one line per target that met the source, `skipping "<name>": <reason>`.
- The exit code of a compile that writes is 0. A caller that reads only the exit code is not told.
- The result lists the source in `skippedSources`, each with `kind` (`rule`, `skill`, `agent` or
  `hook`), `name` and `reason`. A source that several targets left out is listed once; a skill and
  a rule of the same name are two entries. The list is empty when nothing was left out. The
  `compile` tool returns that list. The command line writes it, as JSON
  (`{"skippedSources": [...]}`), to the file named in the environment variable
  `COMPILE_REPORT_FILE` when that variable is set, and nowhere otherwise.

A hook source is different: it is copied as it is, so a hook file with a syntax error is copied
too and nothing is reported. Only a hook file that cannot be read is left out and listed.

Each place where Minsky runs the compile by itself reads that list and says so, without failing:

| Where                                                                    | What it says                                                              |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `bun install`, a pull, a checkout, a rebase                              | the warning below on stderr, in place of "generated files are up to date" |
| `session_start`, `session_update`, `session_commit`, `session_pr_create` | `compile` is `compiled` with `skippedSources` and a `warning`             |
| the prepared Claude handoff                                              | the same `compile` field, and the warning in its `notes`                  |
| the local Minsky server, after its checkout moved                        | the warning in its log and in the next tool response                      |
| the start of a Claude chat                                               | that the files were generated but not all of them, with each source       |

The warning says how many sources were left out, names each with its kind and reason, gives the
command to run after repairing them, `bun run src/cli.ts compile`, and says for each kind in the
list what was done to its generated files, as in the table above.

The local Minsky server compiles once more, 17 seconds later, before it warns: a source can
fail to load only because a pull is still writing files or installing packages in the same
checkout.

In a checkout of the Minsky repository itself, the compile also runs without being asked, at four
moments: after `bun install` (the `prepare` script), after a pull or merge (`.husky/post-merge`),
after a branch checkout (`.husky/post-checkout`), and after a rebase or an amended commit
(`.husky/post-rewrite`). The three git hooks compile only when the old and the new commit differ in
a file the compile reads (the sources under `.minsky/`, the outputs, the compiler's code, the
package files), or when that difference cannot be read. After a merge the compile runs before the
dependency install, and once more after it if the first attempt failed or the install ran; the
install that this hook starts does not compile a third time. A compile that fails is
reported with the command to run by hand, `bun run src/cli.ts compile`: in CI (`CI` set) it fails the
step, elsewhere the install or the git operation still finishes. Git operations run with `HUSKY=0`
skip these hooks. The code is `src/hooks/compile-after-move.ts`.

In a checkout with no packages installed, meaning no `node_modules` folder there or above it,
nothing is compiled. This covers a new worktree or clone before its first `bun install`. The git
hooks and the session operations say to run `bun install` and carry on, in CI too, and the install
compiles. Until then the generated files are the ones the checkout holds: a session operation says
so more strongly where sources under `.minsky/` have uncommitted changes. `compile` and
`rules compile` typed there stop with the same message and exit with an error. The reason: without an install, Bun fetches packages from
the network while it runs, and the versions it takes need not be the ones `bun.lock` gives, so the
compile could write different text.

Minsky also runs the compile itself in a task workspace of the Minsky repository, without relying
on those hooks:

- `session_start` compiles after it installed the dependencies.
- `session_update` compiles once after it merged, after a dependency install that the merge made
  necessary and after it put back the uncommitted changes it had stashed, so that this compile
  does not keep those changes from coming back. While it holds them, the compile that the merge's
  git hook and the install's `prepare` script would start is left out, for the same reason: the
  update sets `COMPILE_AFTER_MOVE_HELD_FOR_STASH` for them. When the merge has conflicts it
  compiles before it reports them, because git runs no hook after such a merge.
- `session_commit` compiles after a commit that finishes a merge. It also compiles when the branch
  still holds a merge commit that was not pushed, for example because a check refused it: the
  retry then reports the outcome that the first call could only put in its error. Any other
  commit does not compile.

Each of these results has a `compile` field. `compiled` lists in `changedFiles` the files that
generating changed during the operation, whether this compile changed them or one that the
install or a git hook ran just before it: nothing where the committed outputs match their sources,
and otherwise the files, which are left as they are, neither committed nor discarded. When git
cannot be asked, `changedFiles` is missing and `changedFilesUnknown` says so; that means unknown,
not none. `skipped` means that the project is not a
checkout of Minsky's own source (it has no `src/cli.ts`, its package is another one, or its
`.minsky/config.yaml` declares no `compile.targets`); no process is started there. `failed` never
fails the session operation: the field carries a warning that the generated files may be out of
date, with the command to run by hand in the workspace, `bun run src/cli.ts compile`. When the
operation ends in an error after the workspace has moved (a merge with conflicts, a failed push, a
check that refuses a merge commit which has already been made), there is no result: the compile
still runs, and the warning or the changed files are added to that error's message.

It is the same call as in the hooks (`packages/domain/src/compile/run-checkout-compile.ts`): the
workspace's own command line, as a separate process, here without blocking the server while it
runs. One compile is stopped after 60 seconds.

Not handled yet:

- A merge that is finished by another command than `session_commit` gets no compile from Minsky.
- `session_update` pushes before it puts stashed changes back and compiles. With uncommitted
  changes, the tests that run before the push therefore see the generated files as the merge left
  them, not generated again. Where the merged files do not match their sources, a test that
  compares the two can refuse the push. The update then ends in an error, after it has put the
  changes back and compiled. Commit the generated files with `session_commit`, which also pushes the merge.
- Stashed changes can still stay parked over a generated file in two cases. A merge that brings
  changes under `src/` or `packages/` starts a build in the background, and that build writes
  `.claude/hooks` and `.claude/skills`. And after a merge with conflicts, or a merge commit that a
  check refused, the compile runs before the stash is back. Nothing is lost: the changes stay in
  the stash. To get them back, run `git checkout -- <file>` for each generated file that git names,
  then `git stash pop`.

`session_pr_create` runs an update inside itself, and the prepared Claude handoff
(`tasks_prepare-claude-handoff`) starts a workspace inside itself. Their results carry the same
`compile` field, with the same warning or the same `skipped`. The pull request is created and the
handoff is prepared also when the compile failed. The field is there as well when the update ended
in an "already in base" error and the pull request is created all the same. When creating the pull request itself fails
after that, the warning is added to the error's message. The handoff repeats the warning of a failed
compile, and of one that left a source out, in its `notes`. A handoff that reuses a workspace starts nothing and has no `compile` field.

The local Minsky server also compiles the checkout it runs from, as a second net below the git
hooks. They stay the first: a pull that merges cleanly runs `post-merge`. The server covers a move
on which no hook ran (a merge that stopped on a conflict and the commit that finished it, a reset,
hooks that are not installed) and a move whose hook compile failed.

- What starts it is a tool call. After a tool call the server looks at the commit its checkout is
  on, at most once a minute. When that commit differs from the one it saw before and the two
  differ in a file the compile reads (the same list as for the git hooks), or the difference
  cannot be read, it starts the compile. Whether the move also makes the server restart plays no
  part: a change to rules only restarts nothing and is compiled.
- The server goes on answering while the compile runs. A restart for new code waits for a
  running compile first, for 257 seconds at most, and only then for the tool calls that still
  run, each with its own limit. The compile's wait shortens no tool call's limit.
- A compile is stopped after 60 seconds by its own limit. A compile that failed is tried once
  more after 17 seconds, because a pull's own hook may have been installing or compiling in the
  same checkout at that moment. Only a second failure is reported.
- The same commit is not compiled again on a later look, also not after a failure.
- A failed compile is written to the server's log as a warning, and the next tool response has
  one more text block with that warning and the command to run by hand,
  `bun run src/cli.ts compile`. When the server restarts before it answered another call, the
  next server process hands the warning over: it is kept in a file under
  `compile-warnings/` in Minsky's state directory until a response carried it or a later compile
  worked.
- A checkout that is not Minsky's source is left alone, without a warning. The hosted server has
  no checkout and compiles nothing.
- Several server processes can run from one checkout. Each then starts its own compile of the
  same sources, so the compiles write the same content, and each process warns by itself when
  its compile failed.

Not handled yet: a move made while no server was running (the next server takes the new commit
as its start and compiles nothing); a move after which no tool call arrives; a checkout other
than the one the server runs from; a source file edited without a new commit.

Known limits of the server's compile:

- When the checkout moves a second time while a restart already waits for the running tool calls,
  the compile for that second move can be cut off by the restart. Nothing then reports how it
  ended, and the next server does not compile that commit again. If the generated files look out of
  date after a restart, run `bun run src/cli.ts compile`.
- A pull made by hand has no time limit on the install its hook runs. When that install takes
  longer than the 17 seconds before the second attempt, the server can warn of a failed compile
  although the hook's own compile succeeds a moment later. Run the command in the warning once: if
  it works, the warning was false.
- The compile overwrites generated files, also one that was edited by hand in the checkout and not
  committed. The git hooks do the same. Edit the source under `.minsky/` instead.

### What reads a generated folder that is not there

These readers start no compile. In a checkout whose generated files are missing, or written in
part as far as the table below says each can tell, each says so or reads the hand-written sources.
The command that writes the files is
`minsky compile` (in a Minsky source checkout: `bun run src/cli.ts compile`).

| Reader                                 | Without the generated files                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config doctor`, rule checks           | A warning when a guard dispatcher is registered and its table could not be read whole: `.claude/hooks/registry.ts` is missing, or a list it spreads in comes from a file that is missing or does not hold the list. The warning names the file, says the guards were not compared, and does not say that no hook is missing. A guard the table names itself still counts as registered. |
| `config doctor`, compiled outputs      | A warning for each output folder the compile would write and that is absent, even if the compile check reports no stale target and whether or not a harness is recorded: `.claude/rules`, `.claude/skills` or `.cursor/rules`, when its compile target runs in the project and its source folder holds a rule file or a skill. A folder whose target does not run here is not expected. |
| A worker prompt that embeds skill text | The prompt and the result's `skillsNotEmbedded` name the agent definition or skill file that was not read: a file that is missing, has no complete header block, or (a skill) has no text after it. The skills are then named only. A file cut off inside its text is not detected.                                                                                                     |
| `behaviors status`                     | "is not there" for a generated file is followed by the command. For a guard of a registered dispatcher whose table could not be read whole, the client shows `table not found` with the file and the command, and the command exits 1, as it does when it cannot load a behavior file.                                                                                                  |
| The knowledge-acquisition hook         | Reads a skill's description from `.minsky/skills/<name>/SKILL.md`. A skill written as `skill.ts` has no description until a compile has run: it is matched on its name alone, and the hook's calibration record names it under `unknownSkillDescriptions`.                                                                                                                              |
| The skill-staleness hook               | Watches `.minsky/skills` and `.minsky/agents` in place of `.claude/skills` and `.claude/agents`. When a generated folder appears or goes away between two turns, that folder alone takes a new baseline; a change in any other watched folder in the same turn is still reported.                                                                                                       |
| The post-merge pull hook               | Its "run this hook again" instruction names the compile first when `.claude/hooks` lacks the hook or `types.ts`.                                                                                                                                                                                                                                                                        |

## Task Backend Configuration

### `tasks.githubBackend.enabled` (default: `false`)

Controls whether the GitHub Issues task backend is registered at startup. The github backend
is **disabled by default** — the Minsky DB (`mt#`) backend is the operational default.

```yaml
tasks:
  githubBackend:
    enabled: false # default — github-issues backend disabled
```

**When `false` (default):**

- `tasks_create` with no explicit backend → Minsky (`mt#`) backend (unchanged)
- `minsky tasks list` → Minsky tasks only
- Explicit `--backend github` or `--backend github-issues` → throws:
  ```
  GitHub-issues task backend is disabled. Set tasks.githubBackend.enabled=true in your Minsky config to use it.
  ```
- Multi-backend registration silently skips the github backend with an info-level log

**When `true`:**

- GitHub backend registers alongside Minsky when GitHub credentials (`GITHUB_TOKEN`,
  owner, repo) are configured
- `gh#` prefixed tasks become accessible
- This restores the behavior from before the gate was introduced

See [GitHub Issues Backend Guide](./github-issues-backend-guide.md) for full setup
instructions and prerequisites.

## Embeddings Configuration

The `embeddings` section controls the embedding provider and optional fallback chain.

### Provider selection

```yaml
embeddings:
  provider: openai # Primary provider (default: "openai")
  model: text-embedding-3-small # Model name (default: "text-embedding-3-small")
  fallbackProvider: gemini # Fallback provider on quota exhaustion (optional)
```

Valid providers: `openai`, `gemini`, `local` (dev-only deterministic hash).

### Fallback chain

When `fallbackProvider` is set and the primary provider returns `insufficient_quota` or `RESOURCE_EXHAUSTED`, the system automatically routes to the fallback provider. Transient 429 rate limits are handled by the retry service and do not trigger fallback.

The fallback provider must produce embeddings with the same dimensions as the primary (1536 for `text-embedding-3-small`). Google `gemini-embedding-001` supports `output_dimensionality: 1536` via Matryoshka learning; other providers (Voyage, Cohere) do not support 1536 dimensions.

Fallback state is visible in `debug_systemInfo` under `embeddingsHealth.fallbackActive` and `embeddingsHealth.fallbackProvider`.

### Google AI API key

Required when `fallbackProvider: gemini` is set.

```yaml
ai:
  providers:
    google:
      apiKey: <your-google-ai-api-key>
```

Environment variable: `GOOGLE_API_KEY` or `GOOGLE_AI_API_KEY`.

Obtain a key at https://aistudio.google.com/apikey. Add via `minsky config credentials add google`.

## Credentials

Credentials live in `~/.config/minsky/config.yaml` at each provider's own `configPath`. Three entry
points write them, and which one you use depends on who is asking.

### A human adding a credential they already have

```bash
minsky config credentials add <provider>     # masked interactive prompt
```

The command takes the key only at that prompt: there is no option or parameter for it, because a
value passed that way lands in shell history or in an agent's transcript. It works only in a
terminal, and exits non-zero when the prompt is refused or the key fails its check. The cockpit's
Settings → Credentials page is the same operation with a form.

`config credentials remove <provider>` also unsets the other settings that supply the same key, such
as `apiKeyFile`, and names them. It does not delete a key file. It also does not delete the backups
of the configuration file (`config.yaml.backup*`, beside it): they hold earlier versions and can
still hold the removed value, so the command names them for you to delete if no copy should remain.
The cockpit's removal says the same. Adding a key over an existing one, in the terminal or in the
cockpit, likewise names the backup that still holds the previous key.

### An agent that needs a credential it cannot read

```bash
minsky config credentials request <provider> --reason "<why this is needed now>" \
  [--parent-task-id mt#NNNN]
```

Files a request the principal answers in a masked form on the ask itself. **The command has no
parameter capable of carrying a value**, and never returns one. The value travels
browser → cockpit server → `~/.config/minsky/config.yaml` and touches nothing else.

If no provider is registered for the id, the command refuses at call time and names
`packages/domain/src/credentials/providers/index.ts` — filing a request the principal has no way to
satisfy is the failure mode this avoids.

### Checking a filed request

```bash
minsky config credentials request-status <request-id>
```

Returns one of:

| Status          | Meaning                                                           | What the agent should do           |
| --------------- | ----------------------------------------------------------------- | ---------------------------------- |
| `pending`       | Still waiting on the principal                                    | Keep waiting                       |
| `satisfied`     | The credential is present; carries the provider's validation line | Proceed                            |
| `declined`      | The principal refused                                             | **Do not re-ask**                  |
| `unanswered`    | Cancelled or expired without an answer                            | Re-file if still needed            |
| `policy-closed` | Auto-resolved by ask policy; the principal never saw it           | Escalate — no credential is coming |

`declined` and `policy-closed` are deliberately distinct: one is a decision, the other is a request
that never reached a human. Treating the second as a refusal reports a choice the principal never made.

**Resolution is by credential PRESENCE**, not by anything the principal clicks. So satisfying the
request out-of-band — `minsky config credentials add <provider>` in a terminal, or having already set
it — closes the same request, with no second place to enter the value.

## Postgres Persistence

For Postgres-specific runtime settings — connection pool size (`persistence.postgres.maxConnections`,
`MINSKY_POSTGRES_MAX_CONNECTIONS`), connection-exhaustion retry behavior, and MCP graceful shutdown —
see [Postgres Persistence Configuration](./persistence-configuration.md).

## Reviewer Configuration

The `reviewer.retrigger` command re-triggers a review on a PR's current HEAD by calling the
minsky-reviewer webhook service's `POST /retrigger` endpoint. It
authenticates with the **Minsky MCP auth token** (`mcp.auth.token` ← `MINSKY_MCP_AUTH_TOKEN`)
— the operator->service credential you already hold for the hosted Minsky MCP endpoint, which
the reviewer service also has — **not** the webhook HMAC secret. Operators therefore never
need to obtain or store the reviewer's webhook signing secret locally; that secret stays on
the reviewer service for GitHub->reviewer webhook signature verification only.

```yaml
mcp:
  auth:
    # Bearer token for the hosted Minsky MCP endpoint. Also used by
    # reviewer.retrigger to authenticate against the reviewer service.
    token: "<mcp-auth-token>"
reviewer:
  # Base URL of the reviewer webhook service. Optional; when unset, falls back to
  # the hosted production service (minsky-reviewer-webhook-production.up.railway.app).
  # Set this only to point at a non-default deployment.
  url: "https://minsky-reviewer-webhook-production.up.railway.app"
```

> **The `mcp` section is split across two files by scope.** The block above shows only
> the project-scoped half. `mcp.auth.token` is a credential for the hosted endpoint and is the same
> for everyone working on the project, so it belongs in `.minsky/config.yaml` (or user config).
> **`mcp.transport`, `mcp.port` and `mcp.host` are machine scope and live in the gitignored
> `.minsky/config.local.yaml`** — two developers on one repo can legitimately differ on them, and
> `minsky mcp start` does not read them at all (it derives its transport from CLI flags:
> `--http` / `--local-daemon`). Their only consumers are the local MCP-client registration path
> (`minsky setup`, `minsky mcp register`).
>
> `minsky init` writes the local half for you via `minsky setup`; hand-editing is not expected.
> Two caveats if you do: the config loader layers `config.local.yaml` over `config.yaml`, so a
> value set there IS what `getConfiguration()` resolves — but a later `minsky setup` run rewrites
> the file, so a hand-set transport does not survive one. A project initialized before the split
> still has these keys in its committed `config.yaml`, and `setup` continues to honour them from
> there, so nothing needs migrating.
>
> **`workspace.harness` and `workspace.harnessSource` live in the same local file.** > `harness` is the MCP client the project was set up for (`claude-code`, `cursor`, …); it gates
> which compiled rule outputs a bare `minsky compile` writes. `harnessSource` says how
> that value was chosen: `flag` (an explicit `--client`, or an answer at the prompt), `env` (the
> CLI process's own harness environment, e.g. `CLAUDECODE=1`), `mcp-client` (the identity of the
> MCP client that ran `init`/`setup` — over the shared daemon the process environment is the
> daemon's, so it is not consulted), or `installed` (the only MCP client found on this machine).
> A file with no `harnessSource` predates the field. `init` and `setup` never guess: with no
> signal and several clients installed they ask on a TTY and otherwise refuse, naming the
> accepted `--client` values — pass `--client <name>` to answer non-interactively.

- `mcp.auth.token` — required for `reviewer.retrigger`'s direct endpoint path. Environment
  override: `MINSKY_MCP_AUTH_TOKEN` → `mcp.auth.token`.
- `reviewer.url` — optional; when unset, falls back to the hosted reviewer URL. Environment
  override: `MINSKY_REVIEWER_URL` → `reviewer.url`.
- **`minsky config doctor` surfaces a warning when `mcp.auth.token` is absent, and
  `minsky config doctor --fix` provisions it automatically** (detection plus a
  turnkey fix). The fix reads `MINSKY_MCP_AUTH_TOKEN` from
  `~/.config/minsky/railway-secrets.json` (the deploy synthesizer's secret store, which
  already holds it on any machine set up for deploys) and writes `mcp.auth.token` through the
  standard config writer — no hand-editing, and the secret value is never printed. Long-lived
  processes cache config at boot, so reconnect the MCP server (`/mcp`) after fixing.
- **GitHub-auth fallback:** when `mcp.auth.token` is absent but `github.token` is
  configured, `reviewer.retrigger` does not error — it posts a `/review` comment on the PR via
  the GitHub credential (the reviewer service treats a first-line `/review` comment from an
  OWNER/MEMBER/COLLABORATOR author as a retrigger command). The result names the path
  used (`direct` vs `review-comment`); the fallback is asynchronous and applies to open PRs
  only. Only when BOTH credentials are absent does the command error, naming both remediation
  paths.
- `reviewer.webhookSecret` (`MINSKY_REVIEWER_WEBHOOK_SECRET`) — **deprecated for retrigger**; no longer read by the command. The config key + env mapping are retained only
  so a lingering value still parses safely at boot. The reviewer service reads its webhook
  secret from its own loader, not this config path.
- Per the precedence order above, environment variables override the config-file values.

> Note: posting a `/review` comment on the PR is an alternative re-trigger path that does
> not require any token (the reviewer bot advertises it in its status comment).

### Service-side configuration lives with the service

Everything above is **operator→service** configuration: what you set locally to talk to the
reviewer. The reviewer service's own environment — `REVIEWER_PROVIDER`, `REVIEWER_MODEL`, the
network-call timeouts, the behavioural feature flags, and `REVIEWER_EXPERIMENT_MODEL` (the
per-PR model A/B) — is documented in **`services/reviewer/README.md`**, and is set on
the deployed service rather than in `~/.config/minsky/config.yaml`.

Deliberately a pointer and not a copy: none of those variables are listed here today, so
adding one would create a second, partial home for the set and leave a reader unable to tell
whether an absent variable is undocumented or nonexistent.

### The `packs` key (`config doctor`)

A top-level `packs` list names the packs a project wants, for example `packs: [core, data]`. It is
provisional and not applied yet: no file is installed or left out because of it. When the key is
set, `minsky config doctor` prints a "Packs" warning that names the listed packs and says so; a
name that is not a pack, or a value that is not a list, is reported in the same line and does not
stop the configuration from loading. Without the key the line is a pass, shown with `--verbose` or
`--json`. See [Packs](./packs.md).

### Rules without their check (`config doctor`)

Some rules Minsky installs have an automatic check behind them, and that check is not always set
up in your project. The "Rule Checks" line of `minsky config doctor` names the installed rules
whose Claude Code hook is not registered, so for those the rule is written guidance only. It also
names rules a hook covers only in part, and counts the rules with lint, git or CI checks, which it
does not inspect.

The check passes even when a hook is missing, so plain `minsky config doctor` does not print it.
Run with `--verbose` or `--json` to see it. A settings file it cannot read, or whose hooks have
the wrong shape, makes it a warning.

"Registered" means the hook is listed for the right event in the project's `.claude/settings.json`
or `.claude/settings.local.json`. It does not mean the hook has run, and the tools it matches are
not compared. Settings in your home folder are not read.

## Entity Links in Tool Results

The tools that name a task, ask, memory, workspace or changeset (`refs.status`, `tasks.get` /
`tasks.list`, `asks.get` / `asks.list`, and the `changeset` reads) can return a `link` per row: an
http(s) URL that opens the entity. It exists for chat surfaces that reach Minsky through an MCP
connector. Such a surface has no display hook to turn a bare task id into a link, accepts only http(s)
link targets, and its agent may only pass on a link a tool returned.

```yaml
mcp:
  entityLinks:
    # Origin where your devices reach the cockpit, e.g. a `tailscale serve` address.
    # link = <cockpitUrl> + the cockpit's own path for the entity.
    cockpitUrl: "http://my-node.tail1234.ts.net:3737"

    # Origin that serves the `/r/<type>/<id>` bridge route, e.g. a hosted MCP server.
    # link = <bridgeUrl>/r/<type>/<id>, which hands off to `minsky://<type>/<id>`.
    bridgeUrl: "https://mcp.example.com"
```

- Both keys are optional. With neither set, results carry no `link` and are unchanged.
- `cockpitUrl` wins when both are set. The cockpit page opens on any device that can reach that
  origin, including one with no `minsky://` handler (a phone); the bridge page can only hand off
  to that handler.
- The value is machine scope: it is an address of this machine's services. Set it in user config
  (`minsky config set mcp.entityLinks.cockpitUrl <origin>`) or `.minsky/config.local.yaml`, not in
  the committed project file.
- If the origin is a `tailscale serve` name, it must also be listed in `cockpit.allowedHosts`
  (below), or the cockpit answers 403 for it. Through such a name the cockpit is read-only: it
  withholds its mutation cookie from off-box hosts.
- A base must be an absolute `http:` or `https:` URL with no username, password, query or
  fragment. Anything else, an empty value included, yields no link and does not fail
  configuration load. A link therefore never carries a credential.
- A changeset read with an explicit `repo` links by the qualified `owner/repo#N` id, because a
  bare PR number in a link means the default project's PR. When the named repository cannot be
  expressed that way, those rows carry no link.
- A running process reads configuration at start. The local MCP daemon picks a new value up the
  next time it restarts.

## Cockpit Configuration

The cockpit daemon binds to loopback (`127.0.0.1`) and enforces a Host-header allowlist as a
DNS-rebinding defense: only the standard loopback aliases and the `--host` bind value
(if you opted into one) are accepted by default. `cockpit.allowedHosts` adds
operator-configured extra Host names ON TOP of that default — an allowlist ADDITION, never a
bypass — so the daemon can accept requests forwarded through `tailscale serve` under the node's
Tailscale MagicDNS name while staying bound to loopback (Tailscale's own recommended posture).

```yaml
cockpit:
  # TCP port the daemon serves on AND the port the menu-bar tray supervises.
  port: 4317

  # Extra Host-header names the daemon accepts, beyond the loopback aliases
  # and any --host bind value. Typically a Tailscale MagicDNS name.
  allowedHosts:
    - "my-node.tail1234.ts.net"
```

- `cockpit.port` — optional, defaults to `3737`. Environment override:
  `MINSKY_COCKPIT_PORT`. An explicit `--port` on `cockpit start` / `status` / `install` outranks
  both.

  This is the **one** place the port is decided. The macOS tray reads this same value at startup
  (via `config get cockpit.port`, run against the tree it spawns the daemon from) and uses it for
  every probe, adoption decision, conflict label, the in-app webview URL, and the webview's
  same-origin navigation check. Before it, the tray hardcoded 3737 in four separate constants, so
  a daemon on any other port was invisible to it: not adopted, not controlled by
  Start/Stop/Restart, and liable to have a second daemon spawned beside it — which happened on
  2026-06-04, with the browser reading the stale one.

  **A tray already running does not pick up a change to this key**; it resolves once at launch.
  Quit and relaunch the tray after changing it. A tray whose Minsky checkout predates this key
  falls back to 3737 and logs that it did.

  **Do not set this to 80 or 443.** The tray's webview treats a navigation as same-origin only on
  an EXPLICIT port match, and a URL at a scheme's default port carries no explicit port — so at 80
  or 443 the check matches nothing and cockpit links open in the OS browser instead of in the app.
  Matching the implicit default instead would widen a security check to admit any portless
  `http://localhost/…`, so the tray deliberately fails closed here. This is not a
  practical restriction: the daemon serves plain HTTP on loopback, and binding 80 needs root.

- `cockpit.drivenSession.processPerReply` — optional, defaults to `false`. A trial: Claude chats
  started on the Cockpit's page get a process only while they reply. Takes effect for new chats after
  a restart of the Cockpit. See `docs/cockpit-ui.md`, "Claude only while it replies".
- `cockpit.allowedHosts` — optional, defaults to `[]` (no extra hosts; loopback-only behavior). Environment override: `MINSKY_COCKPIT_ALLOWED_HOSTS` → comma-separated
  list, e.g. `MINSKY_COCKPIT_ALLOWED_HOSTS=my-node.tail1234.ts.net`.
- A request whose `Host` matches an entry here is also, by construction, treated as arriving
  off-box: the plain-HTTP cookie bootstrap is withheld for it regardless of the daemon's own bind
  address (see `src/cockpit/auth.ts`'s `cookieBootstrapMiddleware`/`buildOffBoxHostSet`) — a
  request via the standard loopback aliases is unaffected and keeps minting the cookie as before.
- The bootstrap (cookie and `?token=` redirect) is also withheld from any request carrying a
  reverse-proxy marker header (`X-Forwarded-*`, `Forwarded`, `Via`, `X-Real-IP`, `Tailscale-*`) or
  arriving from a non-loopback TCP peer, whatever `Host` it claims. Tailscale Serve passes the
  client's `Host` through, so `Host: localhost` alone does not prove a local browser. Tailscale Serve always
  adds `X-Forwarded-*` (v1.92.3, `ipn/ipnlocal/serve.go`), so one marker suffices whatever its
  value. **Unsupported:** a reverse proxy other than Tailscale Serve that connects from loopback and
  adds none of those headers is not detected and would receive the cookie; do not front the main
  port with one. A dedicated non-bootstrapping backend port for Serve is the planned structural fix.

### Trusted HTTPS origin (Tailscale Serve over TLS)

`tailscale serve` can terminate TLS and forward plain HTTP to the loopback daemon. The browser's
`Origin` is then `https://<node>.<tailnet>.ts.net:<port>`, which the daemon's same-origin check
(http only) refuses, so authenticated mutations and the driven-session WebSocket fail with 403.

- `cockpit.trustedHttpsOrigins` — optional, defaults to `[]`. Environment override:
  `MINSKY_COCKPIT_TRUSTED_HTTPS_ORIGINS` (comma-separated).
- Each entry is exactly `https://<hostname>:<port>`: explicit port, no path, query, credentials or
  wildcard. A malformed entry makes the daemon trust nothing (logged as an error) rather than a
  partial set.
- A listed origin is accepted only when the request's `Host` equals the same authority. `http://` to
  that authority, any other port (`:8443`, `:443`), and every unlisted origin stay rejected.
  Authentication (bearer token) is still required, and the plain-HTTP cookie stays withheld for
  off-box Hosts. The one opt-in exception is resolving an ask with Tailscale identity, described in
  the next section; it changes neither the WebSocket nor the cookie.
- The hostname must also be in `cockpit.allowedHosts`.

Example for this layout (HTTP `:3737` locally, HTTPS `:9443` on the tailnet name; `:8443` and public
`:443` are unrelated services and are not trusted):

```yaml
cockpit:
  allowedHosts: [my-node.tail1234.ts.net]
  trustedHttpsOrigins: [https://my-node.tail1234.ts.net:9443]
```

Restart the daemon after updating the config. On the configured HTTPS endpoint, an unauthenticated
POST to a nonexistent path should return 401 with the matching Origin and 403 with an unrelated
Origin. Keep both requests on the same destination and omit credentials. This setting does not
sign a phone browser in. Remove the entry and restart to revoke trust in that origin.

- Per the precedence order above, environment variables override the config-file value.

### Answering asks from a phone with Tailscale identity (optional, off by default)

`cockpit.tailscaleIdentityApproval` lets one Tailscale user answer asks from a browser on another
device, with no pairing and without the daemon token ever leaving the machine. It works only behind
`tailscale serve --https=<port>`, which adds the verified `Tailscale-User-Login` header. Without
Tailscale, leave it unset; nothing else changes.

```yaml
cockpit:
  allowedHosts: [my-node.tail1234.ts.net]
  trustedHttpsOrigins: [https://my-node.tail1234.ts.net:9443]
  tailscaleIdentityApproval:
    ownerLogin: you@example.com # exactly as Tailscale shows your login
    origin: https://my-node.tail1234.ts.net:9443 # must also be in trustedHttpsOrigins
    backendPort: 3738 # dedicated loopback port; must differ from cockpit.port
```

When enabled, the daemon opens a second listener on `127.0.0.1:<backendPort>`, always on loopback.
Identity is honored **only** on that listener. Point **only** the approved HTTPS Serve listener at
it, and leave every other Serve path (for example a plain-HTTP one) on the main port:

```sh
tailscale serve --bg --https=9443 http://127.0.0.1:3738
```

The backend cannot tell from headers which Serve listener delivered a request: `Host` is passed
through and `X-Forwarded-Proto` is not stripped on plain-HTTP listeners. The dedicated port is what
proves the request came through the HTTPS listener.

The verified owner can use these six POST routes.

- `POST /api/asks/<id>/resolve` answers an ask.
- `POST /api/conductor/claude-reading` is read-only and returns the host's current Claude limits
  (percent used and left, reset times) for the Conductor page. It lets the verified owner see the
  host's Claude quota from another device. It returns no credentials, account identifiers or
  paths, and it never changes anything. Remove the `tailscaleIdentityApproval` block to withdraw
  it along with ask answering; there is no separate switch for it. From the machine itself the
  same route also works through the loopback cookie, with no Tailscale involved. A successful
  reading also carries `automaticChecks`: `stopped` (the owner's background Claude checks are
  disabled or halted), `enabled` (configured and not halted; not a statement about health or
  freshness) or `unknown` (the owner, the local refresh state or its Ops enrollment could not be
  verified). An unavailable reading carries no state, which means unknown. The route never returns
  another account's state or any diagnostic detail, starts no check and offers no way to rearm one.
  It may also carry `notice` while Claude Code announces a usage boost that this account has not
  decided on: the boost's end and advertised factor, or one line of the announcement's own
  wording (at most 200 characters).
- `POST /api/conductor/codex-reading` returns the latest Codex limits recorded by the
  local sampler for the host's file-backed ChatGPT sign-in. The server checks the private
  Codex account file before and after a read-only query to local Postgres. It returns
  percentages, window durations and times. The same listener and owner checks apply as for
  Claude. This read makes no request to OpenAI.
- `POST /api/conductor/antigravity-reading` runs the host's fixed `agy usage --json` command.
  This contacts Google for limits. The response contains the read time and separate Gemini
  and Claude/GPT groups, with weekly and five-hour windows. Concurrent authorized requests
  share one check. The server retains no completed result for the next request.
- `POST /api/conductor/pace` returns the pace plan and forecast.
- `POST /api/conductor/area-priorities` reads or replaces the [area order](conductor-pace.md#area-priorities)
  for one project. This lets the configured owner edit the same order from a phone. The response
  includes registered area keys, handover phases and task counts. It omits chat IDs and task text.
  Saving changes only this preference. It cannot transfer an area or start work.

Disabling owner access withdraws all remote Conductor reads and edits. Direct loopback access still
requires the local Cockpit credential.

A request is accepted only when ALL of these hold:

- It arrived on the dedicated listener from a loopback peer.
- `Tailscale-User-Login` equals `ownerLogin` exactly (one value, case-sensitive).
- `Origin` is present and equals `origin` exactly, and `Host` equals the same `host:port`.
- `X-Forwarded-Proto` is `https`, the body is JSON, `Sec-Fetch-Site` (if sent) is `same-origin`,
  and there is no `Tailscale-Funnel-Request` marker.

Every other route (defer, escalate, driven sessions, credentials), every other origin, port and
identity still requires the daemon token. The dedicated listener serves the same token-authenticated
driven-session WebSocket as the main port, so a client holding the token keeps working on the
retargeted HTTPS origin; the identity never opens a WebSocket. If `backendPort` equals the main
port, or cannot be bound, the listener does not start and the feature stays off. The dedicated
listener never runs cookie bootstrap, whatever `Host` a request claims (Serve passes the client's
`Host` through). Off-box
page loads still get no cookie. Config-file only. A malformed value disables the feature at start
(logged) without stopping the CLI or daemon. The daemon must stay bound to loopback: with a routable
`--host` the feature refuses to enable.

What it relies on, verified in Tailscale's Serve source (`addTailscaleIdentityHeaders`):

- Serve deletes client-supplied `Tailscale-User-*` headers, then sets the login from the
  connection's WireGuard identity. Tagged devices, Funnel (public) traffic and requests from the
  serving machine itself get no login.
- `ownerLogin` must be plain ASCII. Serve encodes non-ASCII logins, so an encoded value never
  matches.
- **Nothing but the approved HTTPS Serve listener may target `backendPort`.** Local processes can
  reach it too, but they can already get full access through the loopback cookie, so this adds
  nothing for them.
- Anyone signed in as `ownerLogin` on any device in the tailnet can answer asks, view the host's
  Conductor readings and replace a project's saved area priorities. Keep that account and its
  devices protected.

Revoke by removing the `tailscaleIdentityApproval` block and restarting the daemon. This also closes
the dedicated listener. To cut off one device, remove it from the tailnet or log it out. `tailscale
serve --https=<port> off` removes the path completely. Each accepted resolution logs `ask
resolution admitted via Tailscale Serve identity`.

### Pairing the Android app

`cockpit.androidApp` pairs this Cockpit with the Android app in `cockpit-android/`, which opens
`minsky://` links on a phone. When both fields are set, the daemon serves
`GET /.well-known/assetlinks.json` naming that app and its signing certificate. Chrome on the
phone reads that file to decide whether the app may show the Cockpit full-screen; without a
match it opens the page in a browser tab with its address bar showing.

```yaml
cockpit:
  androidApp:
    packageName: "dev.minsky.cockpit"
    sha256CertFingerprints:
      - "14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5"
```

- `cockpit.androidApp.packageName` — the app's application id. Environment override:
  `MINSKY_COCKPIT_ANDROID_PACKAGE`.
- `cockpit.androidApp.sha256CertFingerprints` — SHA-256 fingerprints of the signing
  certificate(s), colon-separated or bare hex. List more than one to pair a debug and a release
  key at once. Environment override: `MINSKY_COCKPIT_ANDROID_CERT_SHA256` (comma-separated).
- Unset, or only half set, the route answers 404. A half-set or malformed value also logs a
  warning at startup naming what is wrong.
- The route is served without authentication, including on the passkey-gated public
  deployment: Chrome fetches it with no credentials. It reveals only the package name and
  certificate fingerprint, both of which anyone holding the APK can already read.
- Read once at startup, like the rest of this section. Restart the daemon after changing it.

Building, signing and installing the app: `cockpit-android/README.md`.

## Saving other apps' chats (`transcriptCapture`)

The Cockpit always saves Claude Code's chats. `transcriptCapture.antigravity: true` lets it save those
of Google's Antigravity as well, the desktop app's and the `agy` command's. Default: `false`, because
the first pass also stores every chat that is already there. Read when the Cockpit starts. Details:
[Antigravity, stored chats](architecture/antigravity.md#stored-chats).

## Deployment Configuration

`deployment_status` / `deployment_wait-for-latest` / `deployment_logs` accept an optional
`service` argument (matching `services/<name>/deploy.config.ts`). When a project declares
more than one service and `service` is omitted, set a default so the tools don't need it on
every call:

```yaml
deployment:
  # Service name to use by default when a deployment tool is called without
  # an explicit `service` and the project has multiple deploy.config.ts files.
  defaultService: "minsky-mcp"
```

- `deployment.defaultService` — optional. Set via `minsky config set deployment.defaultService <name>`.
- When unset AND the project has multiple services, the tools also try one more fallback before
  erroring: if the process is itself running inside a Railway container, the platform-injected
  `RAILWAY_SERVICE_ID` variable is matched against each candidate's declared `railway.serviceId`.
- If neither resolves, the error lists every candidate service name — see
  [Deployment Platforms](./deployment-platforms.md#service-resolution).
  `deployment_status` does not error in that case (several services, none picked): it
  returns every declared service's status, which is also what `all: true` asks for. A
  project that declares no service is a different case and is still an error.

## Observability (Braintrust)

To use Braintrust for LLM observability, both an API key and a project name are required.
The project name has **no default** — it must be set explicitly so traces do not silently
accumulate in a project named after someone else's installation:

```bash
# Configure via config
minsky config set observability.providers.braintrust.apiKey --value <your-key>
minsky config set observability.providers.braintrust.projectName --value <your-project>

# Or via environment variables
export BRAINTRUST_API_KEY=<your-key>
export BRAINTRUST_PROJECT_NAME=<your-project>

# Verify connectivity
minsky observability smoke-test
```

See `observability.providers.braintrust.projectName` in the configuration schema
(`packages/domain/src/configuration/schemas/observability.ts`).
