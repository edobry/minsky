# Single Shared PR-Data Fetch Layer

> Full narration, cross-references, and worked examples for this hook/guard, which the compiled
> rule corpus (`.minsky/rules/hook-files.mdc`) carries only as a terse index entry. This file is
> the durable detail.

`.claude/hooks/pr-context.ts` (source: `.minsky/hooks/pr-context.ts`) is the
ONE place the four `session_pr_merge` PreToolUse gates — Review Gate
(`require-review-before-merge.ts`), Execution-Evidence Gate
(`require-execution-evidence-before-merge.ts`), Deploy-Verification Gate
(`require-deploy-verification-before-merge.ts`), and Out-of-Band Merge Guard
(`block-out-of-band-merge.ts`) — ask `gh` for PR data (title/body/files/
head-SHA/base-branch/check-runs/reviews/branch-protection). Without a shared layer,
sharing would be partial and ad hoc: a single merge attempt could issue 8+ separate
`gh` subprocess round-trips across the four gate processes, and a gate could hardcode
`edobry/minsky` and a `main` base branch.

**Each gate keeps its own pure parse/evaluate/check functions** (covered by that gate's own test
suite) — `pr-context.ts` owns only the "how do we fetch it, and how many `gh` calls
does that cost" concern. Two consolidation levels:

1. **Within a single gate:** review-gate needs check-runs data for three purposes (presence,
   the `bundle-boot-smoke` check, and the required-checks gate). All three of its parse
   functions (`parseCheckRunsResponse`, `parseBundleBootSmokeResponse`,
   `parseAllCheckRunsResponse`) operate on the SAME raw `check-runs` response
   shape and filter/sort client-side — so ONE `fetchCheckRunsRaw`
   (`per_page=100`) fetch satisfies all three without changing what gets
   parsed or denied. Per-merge-attempt calls for review-gate: 4 (PR
   ref+base = 1, reviews = 1, check-runs = 1, branch-protection = 1).
2. **Across gates that resolve PR metadata by task:**
   execution-evidence and deploy-verification would otherwise each resolve
   the PR number (1-2 calls) + a SEPARATE `fetchPrMeta` (1 call) = up to
   3 calls. `fetchPrContext` collapses PR-number resolution and metadata
   fetch into ONE `gh` call by head branch (`resolvePrMetaForTask`). There is
   no lookup by the folder in `cwd`: it can be another task's workspace.

**Repo and base-branch derivation:** review-gate derives the repo via
`deriveRepoFromGit(repoDir)` (same git-remote-derivation helper the other gates use, with the folder
that `merge-gate-task-resolution.md` describes), and
uses the PR's actual base branch (for the branch-protection fetch), resolved dynamically as
part of the same `resolvePrRefByBranch` call that resolves the PR number and head SHA, rather
than a hardcoded `main`. `block-out-of-band-merge.ts` also uses dynamic repo derivation via the
shared module; its own call count is 1 call per code path.

**Back-compat re-exports:** `parseGitHubRemoteUrl`, `deriveRepoFromGit`, `makeProdPrDeps`,
`PrFile`, `ExecFn`, `PrDeps`, `FetchPrFilesResult` are re-exported verbatim from
`require-execution-evidence-before-merge.ts` so downstream consumers
(`deploy-surface-detector.ts`, `deploy-verification-after-merge.ts`) and
each gate's own test suite import unchanged.

**Timeout policy:** ONE default (`DEFAULT_GH_TIMEOUT_MS`, 10s) for every
call issued through this module. No fetch function asks again by itself, because what a missing
answer means is each gate's decision.

**Asking once more:** the growth, execution-evidence and deploy-verification gates ask a second time
for two things: the pull request itself (`retryUnansweredLookup`, at most 5s) and its file list
(`retryUnreadFiles`). `fetchPrContext` keeps "GitHub answered that the branch has no open pull
request" apart from "GitHub gave no usable answer": only the second sets `lookupFailure`, and only
the second is asked again. The review gate and the out-of-band guard do not ask twice.

**Round-trip instrumentation:** `withCallCounter(exec)` wraps any `ExecFn`
so callers (and tests) can count how many `gh` subprocesses a code path
spawns. `fetchPrContext`'s result carries a `ghCallCount` field built this
way — the mechanism behind before/after call-count evidence.

**Not touched:** `block-subagent-merge-without-grant.ts` +
`merge-grant-store.ts` (on the same `session_pr_merge` matcher) don't fetch PR data and are
outside this module's scope.

## Git-binary resolution robustness + crash-safe spawn

Without it, all four gates can crash with `ENOENT: posix_spawn 'git'` from
`deriveRepoFromGit` -> `execWithPath` -> `Bun.spawnSync(["git", ...])`. The harness cannot
tell an uncaught crash from a clean allow. So the merge goes through with zero gate enforcement,
even past the review gate, which refuses when it can handle a `deriveRepoFromGit(repoDir)` failure
itself. The only trace is a raw uncaught-exception stack instead of a warning or a refusal.

Two independent failure causes, handled once in the shared `types.ts` exec layer (not
per-gate):

1. **`Bun.spawnSync` throws on ENOENT instead of returning a failed result.**
   A missing/unresolvable binary makes `Bun.spawnSync`
   throw a synchronous `Error: Executable not found in $PATH: "git"` rather
   than returning `{ exitCode: <nonzero>, ... }` — despite `types.ts`'s own
   header comment claiming the opposite contract
   ("...without throwing"). `safeSpawnSync` (types.ts) wraps every spawn
   in try/catch: a throw becomes a synthetic `{ exitCode: 127, ... }`
   `ExecResult` (so each gate handles it as it handles any other non-zero
   exit: `require-review-before-merge.ts` refuses when `deriveRepoFromGit`
   fails, and the other gates warn or allow)
   and emits a loud `console.error("[hook-exec] DEGRADED: ...")` naming the
   exact command that failed to spawn, whatever the calling gate itself
   reports.
2. **Why the hook spawn env can lack PATH.**
   `execWithPath`'s PATH augmentation
   (`/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`) is a fixed
   PATH _prefix_, not a binary _resolution_ strategy: it never checks
   whether a `git` executable actually exists anywhere in the result, it
   just hopes one of two hardcoded directories both survives into the final
   PATH string and contains git. Two independent gaps can defeat that hope
   in a hook-spawn context: (a) a dispatched/backgrounded subagent process
   is not guaranteed to inherit the same interactive-shell PATH the main
   agent has (Homebrew on a fresh shell comes from `.zshrc`/`.zprofile`
   sourcing, which a non-interactive subprocess spawn can plausibly skip);
   (b) even a well-formed inherited PATH can point at a distro layout the
   hardcoded two-entry prefix doesn't anticipate (e.g. Debian/Ubuntu's
   default `/usr/bin/git`, never special-cased). `resolveGitBinary`
   (types.ts) replaces the hope with an actual resolution: `Bun.which`
   first (respects whatever real PATH is present), then a fixed
   `GIT_FALLBACK_PATHS` list checked via `existsSync` (no subprocess spawn,
   so this step can't itself throw), falling through to the bare
   `"git"` (crash-safe via `safeSpawnSync`) only if truly nothing
   resolves. Cached for the hook process's lifetime.

`execSync`/`execWithPath` both route `git`-by-bare-name commands through
`resolveGitBinary` before spawning (`resolveGitCommand`), so every caller of these two shared
helpers — the four merge gates via
`pr-context.ts`'s `deriveRepoFromGit`, plus `check-branch-fresh.ts`,
`inject-git-state.ts`, `parallel-work-guard.ts`'s own `deriveRepoFromGit`,
`post-merge-pull.ts`, `block-subagent-merge-without-grant.ts`, and
`mcp-daemon-staleness-detector.ts` — gets both protections with zero
per-caller changes. `record-subagent-invocation.ts`'s one raw
`Bun.spawnSync(["git", ...])` (outside this shared layer) was audited and
left as-is — it is wrapped in its own try/catch, so it doesn't
share this crash class.

When `deriveRepoFromGit` fails, `require-review-before-merge.ts` refuses the merge and the fire log
records `deny` with `crashed`. The other gates let the merge pass and write a warning. So a failure
to read the repository always leaves a trace. The refusal is described in
[`merge-gate-task-resolution.md`](./merge-gate-task-resolution.md#when-the-target-has-no-pull-request).

## Forge-CLI fallback on gh transport-class failure

`gh api` can 503 repeatedly for an extended window (a GitHub REST degradation) while the
SERVER's Octokit-backed forge client (used by `forge_check_runs_list`, with
`@octokit/plugin-retry`) keeps working through the same window. Without a fallback, no
merge-gate can complete a `session_pr_merge` or bypass-merge attempt during such an outage, and
the gate's own override (`MINSKY_SKIP_REQUIRED_CHECKS=1`) is a launch-time env
var an agent mid-session cannot self-serve.

`fetchCheckRunsRaw` (the function backing every gate's check-runs read —
see above) retries via the `minsky forge check_runs_list <sha>` CLI
(same App-token client the server already holds — no new credential, no
localhost HTTP channel) whenever the primary `gh api` call fails with a
TRANSPORT-class signal:

- `isGhTransportClassFailure`: a timeout, an HTTP 5xx suffix in `gh`'s
  stderr, or `gh`'s own JSON-decode failure when GitHub serves an HTML
  error page instead of JSON (`invalid character '<' looking for beginning
of value`).
  Deliberately does NOT match a genuine 404/401/422 — those get NO
  fallback, since a different transport can't fix a real API error.
- On a transport-class failure, the forge CLI's `{checks: [...]}` JSON
  output is synthesized into GitHub's raw Checks-API shape
  (`{total_count, check_runs[]}`) so every existing parser
  (`parseCheckRunsResponse`, `parseAllCheckRunsResponse`,
  `parseBundleBootSmokeResponse`) keeps working UNCHANGED against the
  fallback path.
- The returned result carries `viaFallback: true` when the fallback fired,
  letting callers emit an audit line (both `require-review-before-merge.ts`
  and `require-checks-on-bypass-merge.ts` do) without changing their
  parse/decision logic.
- If the forge-CLI fallback ALSO fails, the ORIGINAL `gh` result is
  returned unchanged — the caller's existing "transport/parse failure"
  denial fires as usual, with `require-checks-on-bypass-merge.ts`
  additionally offering the D8 grant-store escape valve (see
  `required-checks-bypass-merge-gate.md`) for the verified-green-but-
  unreadable case.
- Green path is unaffected: `isGhTransportClassFailure` returns `false` on
  success, so a healthy `gh api` call issues exactly one subprocess.

**Cross-references:**

- `.claude/hooks/pr-context.ts` (source `.minsky/hooks/pr-context.ts`) —
  implementation; `.minsky/hooks/pr-context.test.ts` — tests
- `.claude/hooks/types.ts` (source `.minsky/hooks/types.ts`) —
  `safeSpawnSync` / `resolveGitBinary` / `execSync` / `execWithPath`;
  `.minsky/hooks/types.test.ts` — unit tests;
  `.minsky/hooks/merge-gates-git-path-regression.test.ts` — real-subprocess
  regression test spawning all four gate entrypoints under a broken PATH
- `required-checks-bypass-merge-gate.md` — the D8 escape valve consuming
  this module's `viaFallback` signal
