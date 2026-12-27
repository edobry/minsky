# nonexistent-search-path detector

**Event:** `PreToolUse` on every tool that runs a shell command (`SHELL_COMMAND_TOOL_NAMES`) ·
**Posture:** calibration-first (injects a warning, never denies) ·
**Override:** `MINSKY_SKIP_NONEXISTENT_SEARCH_PATH=1` ·
**Module:** `.minsky/hooks/nonexistent-search-path-detector.ts`

## What it does

Before a `grep` / `rg` / `find` runs, it stats the command's PATH ARGUMENTS. If any does not exist,
it records a calibration entry and injects a warning naming the missing path, the deepest ancestor
that does exist, and the segment that failed to resolve.

The point is not to report the typo — the search binary's own stderr does that. The point is to
block the INFERENCE that an empty result is evidence of absence.

## Why the empty result is dangerous

A search over a nonexistent path prints nothing. So does a search that legitimately found nothing.
`2>/dev/null` removes the sentence that distinguishes them, and what is left looks exactly like an
answer.

The failure mode: an agent investigating whether the tray supervisor bounds the MCP daemon's memory
runs

```
grep -rniE 'memory|ceiling|footprint|rss' --include='*.ts' src/cockpit/tray src/tray cockpit-tray/src 2>/dev/null
```

and reports _"the tray supervisor has **zero** memory/ceiling references."_ The tray is Rust at
`cockpit-tray/src-tauri/src` and carries an entire cross-pid memory-supervision layer
(`supervisor.rs` `daemon_memory_bytes(pid)`, `daemon_core.rs` `parse_footprint_bytes`). The false
claim is load-bearing: it feeds the conclusion that adopting the shared-daemon topology would leave
the daemon unsupervised, which is the inverse of true, in a turn where the principal is deciding
whether to adopt it.

## Why a PreToolUse stat and not the exit code

The exit code already distinguishes the two cases. Measured in this repo:

| Binary                                                    | missing path | genuine no-match |
| --------------------------------------------------------- | ------------ | ---------------- |
| `grep` (ugrep 7.5.0, which Claude Code aliases `grep` to) | **2**        | 1                |
| `command grep` (system BSD grep)                          | **2**        | 1                |
| `rg`                                                      | **2**        | 1                |
| `find`                                                    | **1**        | 0                |

A `PostToolUse` observer reading that would need no argument parsing at all — hence no
false-positive surface — and would cover every case this guard is deliberately silent on. It
cannot be built: Claude Code's hooks reference states that `Bash` returns an object with `stdout`,
`stderr`, `interrupted`, and `isImage`. There is no exit-code field, so a hook sees only the two
streams.

**That inverts the usual reading of the failure.** `2>/dev/null` does not hide one of two
redundant signals. stderr is the ONLY channel by which "no such file or directory" reaches anything
downstream, and suppressing it is total. The pre-run stat is what is left.

## What it does NOT catch

"Search" conflates three sub-operations: locating a target, filtering within it, and matching
content. This guard checks the first only.

The command above has causes in the first two. Two of its three paths do not exist — and the
third, `cockpit-tray/src`, **does** exist; it is the Tauri frontend tree, and it holds zero `.ts`
files, so `--include='*.ts'` legitimately excludes everything in it. So the guard fires on that
command without fully explaining it. Do not read a fire as containment.

The filter-mismatch slice needs a directory scan rather than a stat, and has a genuine
false-positive surface. It is out of scope and has no task by design; the trigger for filing one is
this guard proving out in calibration.

## The silence rules, and why they are the design

A path argument is checked only when it is statically resolvable. Everything else is silence — never
a guess, because a guard in the assertion-without-verification family that invented a plausible path
would be committing the error it exists to prevent.

| Case                                                         | Resolution base               | Verdict                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Absolute path (either surface)                               | none needed                   | **Checked.** Means the same thing from any cwd.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Relative path, `Bash`                                        | `input.cwd`                   | **Checked.** The hook payload's `cwd` is the shell's working directory — the base the command itself will resolve against.                                                                                                                                                                                                                                                                                                                                                  |
| Relative path, `Bash`, after a `cd` to a LITERAL directory   | that directory                | **Checked** there. `cd packages && grep … src/foo` resolves `src/foo` under `packages`; a `..` walks back; `pushd` counts as a `cd`.                                                                                                                                                                                                                                                                                                                                        |
| Relative path, `Bash`, after a `cd` this guard cannot follow | unknown                       | **Silent.** `cd "$T"`, `cd $(mktemp -d)`, a bare `cd`, `cd -`, and `popd` (no directory stack is modelled): every LATER relative operand is unresolvable. Statements BEFORE the cd still resolve against `input.cwd`, as they do in the shell. A `cd` silences only the operands after it, not the whole command.                                                                                                                                                           |
| A path an EARLIER statement of the same command PRODUCES     | as resolved at that statement | **Silent**, counted under `producedCount`. A redirect target (`> f`, `>> f`, `2> f`, `&> f`), a `tee` operand, a `mkdir` directory or anything under one. The stat runs before the command, so the file is not there YET — in one measured window, 24 of 42 fires were a run redirected into a log a later statement grepped. The join is the resolved absolute path, so a relative target written before a `cd` and searched after it is a different file and still fires. |
| Relative path, `mcp__minsky__session_exec`                   | session workspace             | **Silent.** `session.exec` resolves its workdir via an async `service.getDir({sessionId, task})` call this guard deliberately does not make.                                                                                                                                                                                                                                                                                                                                |
| Relative path, terminal tool opened in an absolute `cwd`     | that `cwd`                    | **Checked**, as for `Bash`.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Relative path, `Monitor`, or a terminal call with no `cwd`   | unknown                       | **Silent.** The harness's folder says nothing about where these run.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Glob (`*`, `?`, `[`, `{`)                                    | —                             | **Silent.** A glob may legitimately match nothing.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Variable / command substitution                              | —                             | **Silent.** A stage containing `$(` or a backtick is skipped whole: whitespace tokenization splits it into fragments, and `$(git rev-parse --show-toplevel)/nope` yields a bare `rev-parse` token that looks exactly like a relative path. That false positive is pinned by this guard's own tests.                                                                                                                                                                         |

Every skipped argument increments `unresolvedCount`, which is written on CLEAN records too. It is
the only measurement of what these rules cost, and it is what a calibration review should read when
asking about recall rather than precision. A produced-path skip increments `producedCount` instead,
on the same records, for the same reason.

Replayed over 41 fires from one window, with the reported segment treated as absent: a walk without
the cd-tracking and produced-path rules re-fires 38 and the current walk 14. The 24 silenced are all
produced-shape names (`*.log` redirect targets, `*-files.txt`, …); the 14 that still fire are bare
filenames grepped from a directory that does not hold them, plus two tokenizer artifacts (`)`,
` Support`) that are not this class.

## Argument-grammar notes

- `grep`/`rg` take `PATTERN [PATH...]`, so the first positional is the pattern — unless `-e`/`-f`
  supplied one, in which case every positional is a path.
- `find` takes `[PATH...] [EXPRESSION]` and is walked separately. Its expression is not getopt: many
  primaries take a filename operand that is not a search target (`-newer foo.txt`, `-samefile x`,
  `-fprint out`). The walk stops dead at the first expression token (`-`, `(`, `)`, `!`, `,`) rather
  than trying to know which primaries consume an operand.
- `VALUE_TAKING_LONG_OPTS` is deliberately generous across GNU grep, BSD grep, ugrep and ripgrep. An
  entry no binary actually takes costs nothing — it can only cause a token to be SKIPPED, which is
  the safe direction. An entry MISSING from it is the one way this guard could turn a flag's value
  into an apparent path, which is why `--include`/`--exclude-dir` and their siblings are pinned by
  tests.
- **A statement boundary is `;`, `&&`, `||`, AND a newline; a single `|` is a pipeline
  STAGE boundary inside a statement (`splitPipeline`), and each stage is scanned on its own.** The
  guard splits statements with `splitStatements` (`command-shape.ts`), the newline-aware sibling
  `block-concurrent-bulk-mutation` also uses. Splitting with `splitTopLevel`, which honours only the
  first three, would read a multi-line command's second line as the tail of the first line's
  `grep`: `grep -c 'x' "$F"\necho '=== compact
==='` would fire as _"2 path(s) that do not exist: `echo`; `=== compact ===`"_ — that one shape was
  83 of the first 181 fires in the log (46%), with `echo` alone appearing 103 times (plus
  `if`/`for`/`done`/`ls` from multi-line loops), and it would also HIDE a real bad path on a second line (the segment's
  binary would be `echo`, not a search binary). `splitTopLevel` is unchanged for its other callers.
  Quote-aware, so `grep 'a\nb' src` stays one stage.

## Why calibration-first, and why not ADR-024

ADR-024's ladder scopes itself to `UserPromptSubmit` guidance hooks matching behavioral trigger
phrases in the agent's own prose. A command string has no paraphrase axis, so neither rung applies —
the same reasoning `registry-command-string-guards.ts`'s own header records for this whole family.

Shipping without a deny follows the repo-wide observer convention instead, and for a specific reason: the
zero-false-positive bar this guard is held to is a claim about an argument-grammar parser, and a
parser's precision is not provable by construction. The calibration log exists to size it before any
enforcement posture is considered. (Its deny-capable siblings on this matcher — `block-secret-file-read`,
`block-concurrent-bulk-mutation`, `block-bulk-process-kill` — ship denying because they block
destructive or secret-leaking acts, which this does not.)

## Cross-references

The memory entry for the rule this mechanizes · the bounded-search-negatives memory · the
assertion-without-verification family anchor (`family:assertion-without-verification`) ·
`negative-existence-claim-detector.md` (whose trigger requires a durable artifact and a cited DONE
task — a chat-only incident is the coverage gap this guard sits earlier than) ·
`claim-confidence.mdc §Absence in a derived view` · `terminal-command-best-practices.mdc` ·
`hook-observers.mdc` (index entry).
