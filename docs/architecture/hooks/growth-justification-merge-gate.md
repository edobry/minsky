# Growth-Justification Merge Gate

> Detail extracted from `.minsky/rules/hook-files.mdc` — cross-references and worked examples
> for this hook/guard. The compiled rule corpus carries only a terse index entry; this file is the
> durable detail.

A PreToolUse hook on `mcp__minsky__session_pr_merge` that PRICES always-loaded
context growth at the SOURCE — the PR that causes it — rather than only surfacing it at
merge time when the aggregate corpus (`CLAUDE.md`) crosses a global threshold.

## Why this exists

The aggregate size-budget check (`rules compile --check`) reports
`CLAUDE.md`'s total size on every compile and hard-fails `--check` mode once it crosses a
warn/fail threshold (the current values are `DEFAULT_CLAUDE_MD_SIZE_BUDGET` in
`packages/domain/src/compile/claude-md-size-budget.ts`). That check makes regrowth
_visible_, but it puts the _cost_ of hitting the ceiling on whichever agent happens to be
the one who merges the PR that tips the corpus over — not on the author whose PR actually
added the content. A PR that adds 3,000 bytes of always-loaded rule text to `hook-files.mdc`
looks the same as a one-line typo fix to every gate EXCEPT the aggregate check, and that
check doesn't fire until the corpus is already near its ceiling — sometimes weeks after
the growth landed. A freshly-trimmed 14,995-byte `hook-files.mdc` can regrow to 15,868 bytes
across two ordinary guard PRs in under a day, with no signal at either merge.

This gate closes that gap: it prices growth **at the PR that causes it**, not at the PR
that happens to cross the aggregate line.

## Trigger

Both conditions must hold:

1. The PR's diff touches at least one file under `.minsky/rules/**` (added, modified,
   removed, or renamed into/out of the directory).
2. The compiled `CLAUDE.md`'s size grows by MORE than `GROWTH_THRESHOLD_BYTES` (2,000
   bytes) between the PR's merge-base and its head.

**With the short guide on for Claude** (`compile.shortText: true`, see
[the short always-loaded text](../../short-always-loaded-text.md)), `CLAUDE.md` is assembled from
`.minsky/rules/always-loaded/short.md` and not from the always-loaded rules. A rule can then grow by
any amount and the difference measured here stays 0. What the gate still prices is growth of
`short.md` itself, which its own limit of 32,768 bytes already bounds. The 15,000-character limit per
rule works as before. Not priced: growth of rules that arrive with matching files or that the short
guide only points at.

**Unit note:** this gate measures BYTES: the size on disk of the compiled file, the count
`wc -c` reports. It is NOT `content.length` (JS string length / UTF-16 code units), which is what
the SIBLING aggregate size-budget module (`size-budget.ts`) measures and correctly calls "chars."
The two units diverge for any multi-byte UTF-8 character (em dashes, arrows — common in this
repo's rule prose): one UTF-16 code unit but 3 bytes each. Every identifier in this hook
(`GROWTH_THRESHOLD_BYTES`, `deltaBytes`, `headSizeBytes`/`baseSizeBytes`) and every deny
message says "bytes" precisely because that's what's actually being compared.

**Reductions never trigger.** `deltaBytes = headSizeBytes - baseSizeBytes`; the gate only
evaluates the marker requirement when `deltaBytes > GROWTH_THRESHOLD_BYTES`. A PR that
trims `CLAUDE.md` — even a large trim — is always silently allowed, regardless of whether
it also touches `.minsky/rules/**`. This is deliberate: penalizing a trim would create a
perverse incentive against exactly the corrective work this gate exists to encourage.

**Non-rules-touching PRs are always silent**, even if `CLAUDE.md` somehow grows for other
reasons (e.g. a docs-target change) — the trigger is a conjunction, not either condition
alone.

## Reading the file list

"The list holds no rule file" and "the list could not be read" are different answers. The list counts
as unread when the `gh api` call fails or times out, prints nothing, or prints a line that is not a
page of the list. The gate then asks once more, with the same 15s limit, or 10s if the pull request
lookup was also asked twice. If the second call answers, the gate decides as if the first had. If it
does not, the merge is refused: the message says that the gate could not look, gives the
reason and names the operator override. A body that carries the size-budget justification is allowed
with a warning, because it covers both size checks and so no file list could refuse the merge. In
both cases the fire log records `crashed`, not `decided`.

## Delta computation

The gate compares `CLAUDE.md`'s size **at the PR's head** against its size **at the
merge-base** of the PR's base branch and head SHA — NOT against the base branch's current
tip. Using the merge-base (rather than, say, `origin/main`'s current HEAD) isolates what
THIS PR's diff contributed: if unrelated sibling PRs landed on `main` after this PR
branched, their growth must not be attributed to this PR.

Both sizes are measured from the rule SOURCES, not from a committed `CLAUDE.md`. The gate gives
the same answer whether the generated file is committed on both sides, on one, or on neither.

1. `GET /repos/{repo}/compare/{base}...{head}` → `.merge_base_commit.sha` (ONE `gh api` call)
   resolves the merge-base.
2. `measureGrowth` (`.minsky/hooks/always-loaded-size.ts`) looks up the top-level folder of the
   checkout (`git rev-parse --show-toplevel`), so a call from a subfolder measures as one from the
   root. Then, for the head commit and for the merge-base, it:
   - checks that the commit is in the local repository, and fetches it from `origin` if not;
   - exports what the `claude.md` target reads from that commit into a temporary folder
     (`git archive`, then `tar`): `.minsky/rules/` and, where the commit has it,
     `.minsky/config.yaml`, whose `rules:` block selects which rules are compiled. The config file
     is handed to the compile only; the gate prints nothing of it;
   - runs `compile --target claude.md --output <temporary file>` there, with the compiler of the
     folder the gate judges;
   - reads the compile's report of left-out sources (the file named in `COMPILE_REPORT_FILE`),
     because the compile exits 0 when it leaves a broken source out;
   - takes the size of the written file, and the per-rule sizes from the compile's printed result.
3. The temporary folder is removed. Nothing is written into a checkout; a fetched commit adds
   objects to the repository and changes no file.

This runs only for a pull request that touches `.minsky/rules/**` and carries no justification. A
justification covers both size checks, so with one the gate does not measure at all.

A commit without a `.minsky/rules/` folder has no rules: its size is that of the file the compile
writes for none.

**One compiler measures both sides**, so the difference is what the rule sources changed. A pull
request that changes how the compiler assembles `CLAUDE.md` is not priced by this gate. On six
commits of three merged pull requests the measured sizes were equal, to the byte, to the sizes of
the committed files.

## Time

Registered at `timeout: 90` in `.claude/settings.json` (seconds). The limits of the single steps, for
a PR that touches a rule and has no justification:

| Step                                                     | Limit     |
| -------------------------------------------------------- | --------- |
| Git lookups that resolve the target and the repository   | 2 × 3s    |
| `deriveRepoFromGit`, up to three times                   | 3 × 5s    |
| `fetchPrContext`: one meta lookup and the file list      | 10s + 15s |
| The meta lookup again, only after no answer              | 5s        |
| The file list again, only after a failure                | 15s       |
| (10s if the meta lookup was also asked twice)            |           |
| `fetchMergeBaseSha` (5s after either second ask)         | 10s       |
| `measureGrowth`, both sides and the root lookup together | 20s       |

Together that is 76s with everything answered at once, and 86s with a second ask of the list, under
the 90s. After a second ask of the lookup, the second ask of the list gets 10s and the merge-base 5s,
so two second asks also come to 86s. `measureGrowth` holds its own limit (`MEASURE_LIMIT_MS`): each
step inside it gets what is left of the 20s (a git step at most 5s, a fetch 8s, a compile 10s), so
running out of time ends in a refusal that says so, not in a gate ended before it answered.

Measured on this repository (54 rule sources and the project config): 2.9 to 3.1 seconds for both
sides together.

## Marker acceptance

Same accepted-forms class as the sibling `Execution evidence:` / `Deploy verification:`
markers: case-insensitive, either

- a plain label line WITH a required colon — `Size-budget justification: <content>`, or
- a Markdown heading of any level 1-6 with an OPTIONAL trailing colon —
  `## Size-budget justification` / `### Size-budget justification:`.

A `No Size-budget justification:` negation does NOT qualify. The marker must be followed
by non-empty content (inline on the same line, or on a subsequent line before the next
heading) — a bare heading with nothing under it does not count as justification.

## Deny message

States the measured delta, reproduces the rule-admission ladder (kept byte-consistent
with the `key-architecture.mdc` bullet and the `create-rule` skill), lists the touched rules
files, and names all three unblock paths (add the marker, move the content down the ladder, or
the operator override).

## Escape hatch

`MINSKY_SKIP_SIZE_JUSTIFICATION=1` — operator override, audit-logged to stdout (task,
timestamp; the env var's VALUE is never echoed). Registered in `HOOK_ONLY_ENV_VARS`
(`packages/domain/src/configuration/sources/environment.ts`) per the
`custom/no-unregistered-minsky-env-var` rule.

## When the gate cannot check

Five cases:

- **The call contradicts itself: refused.** It names two things that are not known to match: a `task`
  and a workspace on another task or one that cannot be read, or a `repo` that is not the judged
  repository. The gate then does not know which pull request is meant, and says how to call again. See
  [Merge-Gate Task Resolution](./merge-gate-task-resolution.md).
- **There is no pull request to check: allowed, with a warning.** No task or workspace can be
  resolved and nothing contradicts it, the repository cannot be read, or GitHub answers that the
  branch has no open pull request.
- **GitHub did not answer the lookup of the pull request, twice: refused.** The second ask gets at
  most 5s. The refusal says that the gate could not look, gives the reason and names the operator
  override, which is read from the environment the chat was started with. A size-budget
  justification does not help here, because the gate cannot read the body.
- **The file list of a found PR could not be read, twice: refused.** See
  [Reading the file list](#reading-the-file-list).
- **The sizes could not be measured: refused.** The merge-base cannot be resolved, a commit is not
  in the repository and cannot be fetched, a rule source cannot be read, the compile fails, or the
  time limit runs out. The refusal says that the gate could not measure, gives the reason (for a
  rule source: which one and what is wrong with it), and
  names the ways on: repair the cause, add the justification, or the operator override. A failed
  measurement is never read as "no growth".

The evidence and deploy gates also refuse an unanswered lookup. For an unread file list they refuse
when some list could make them refuse, and otherwise warn and allow. The gates otherwise make the same distinctions, with two exceptions when the
repository or the PR is not found: the review gate refuses, and the out-of-band gate allows without
a warning in the answer.

## Hook file

`.claude/hooks/require-growth-justification-before-merge.ts` (source:
`.minsky/hooks/require-growth-justification-before-merge.ts`, compiled from `.minsky/hooks/`). Reuses
`deriveRepoFromGit` / `fetchPrContext` / `retryUnansweredLookup` / `retryUnreadFiles` / `formatContextFailureWarnings` /
`fetchMergeBaseSha` from the shared `./pr-context` module, and measures with `./always-loaded-size`.

## Cross-references

- The per-rule 15K ceiling extension to the aggregate check, and the rule-admission ladder in
  the `create-rule` skill + `key-architecture.mdc`, ship with this hook
- The aggregate size-budget check this gate complements (fixes the incentive
  mismatch: cost-at-merge vs cost-at-growth-source)
- The shared PR-data fetch layer (`pr-context.ts`)
- The marker-acceptance forms shared with the execution-evidence and
  deploy-verification gates
- The "would removal cause an agent to skip a check it runs every turn?"
  criterion the deny message's ladder cites for `alwaysApply: true`

## Task-id resolution

This gate gets its target from the shared `merge-gate-task-resolution.ts` module. For the order, the
warning and the refusal see [Merge-Gate Task Resolution](./merge-gate-task-resolution.md).

## The per-rule ceiling

The gate also denies a PR that pushes a rule past the 15K per-rule ceiling. The pre-commit side of
that ceiling bills only a commit that STAGES the rule in question.

Only the compiler knows a rule's compiled size. The gate takes the per-rule sizes from the same
compile that measures the head commit, so it judges what the pull request holds on GitHub, not what
lies unpushed in a folder, and it needs no folder with the branch checked out.
