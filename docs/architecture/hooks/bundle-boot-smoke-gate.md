# Bundle-Boot Smoke Gate

> Extracted from `.minsky/rules/hook-files.mdc` — full narration, cross-references, and worked
> examples for this hook/guard. The compiled rule corpus carries only a terse index entry; this
> file is the durable detail.

Extension to the merge-gate hook (`.claude/hooks/require-review-before-merge.ts`)
that denies `mcp__minsky__session_pr_merge` when the bundle-boot smoke check
did not fire and conclude `success` on the PR's HEAD commit. This is the
structural guard against the dev-vs-deployed divergence class: changes
that look fine in `src/` but crash when the bundled `dist/minsky.js` boots
under Railway. Failure modes it guards against: a procedural out-of-band step
that is skipped, `import.meta.url`-relative path resolution outside `/app`, and
an env-var-namespace conflict crashing the config loader.

**Workflow file:** `.github/workflows/bundle-boot-smoke.yml` — runs
`bun install --frozen-lockfile && bun run build && bun run dist/minsky.js
mcp start --http --host=127.0.0.1 --port=<random>`, then polls
`GET /health` for up to 30s and fails if it does not respond 200. A second
step boots the same bundle through `scripts/cli-entry.ts`, the way an
installed `minsky` invocation does — a different code path from the first
step, so both are gated.

**The job covers more than the boot.** It builds the bundle once and also runs the
`cold-start-hooks`, `cold-start-cockpit-web`, `cold-start-migrate` and
`npm-pack-install-smoke` checks against that build, each as its own step. The job
fails if any of them failed or did not run, so this gate denies the merge in those
cases too. The job summary names the check. See [ci-workflows.md](../../ci-workflows.md).

**The boot command is deliberately bare.** Neither this step nor `Dockerfile`'s CMD passes
`--preload reflect-metadata`: the bundle installs the polyfill itself, inside the bundle, before
tsyringe evaluates. Do not add the flag here: a preloaded invocation boots whether or not
the bundle is self-sufficient, so it would leave this gate passing on a
bundle that cannot boot as shipped.

**Hook integration:** the merge gate feeds a check-runs response through
`parseBundleBootSmokeResponse` + `evaluateBundleBootSmokePresence`. The query is
`gh api repos/<owner>/<repo>/commits/<sha>/check-runs?per_page=100`
— the owner/repo is derived from the git remote (`deriveRepoFromGit`, not
hardcoded), and the response is ONE shared
`fetchCheckRunsRaw` call (see `.claude/hooks/pr-context.ts`) reused by the
sibling presence check and the required-checks check —
`parseBundleBootSmokeResponse` filters `check_runs[]` client-side by
name, so it does not need a server-side `check_name=` filter.
Four denial classes:

1. **API/parse failure** — gh transport error or malformed response. Distinct
   reason so operators investigate gh, not the workflow.
2. **No matching check_run** — workflow never fired. Causes: PR predates the
   workflow (rebase on main); webhook miss (push an empty commit to wake);
   workflow file malformed.
3. **Still in progress / queued** — wait for completion.
4. **Completed but conclusion ≠ success** — the bundle did not boot cleanly, or
   another check in the job failed.
   The denial reason includes the run's `html_url` for triage.

Pass: at least one matching check_run with `conclusion === "success"`.

**Override mechanism:** Set `MINSKY_SKIP_BUNDLE_SMOKE=1` (or `true` / `yes`)
in the environment before invoking the merge tool:

```bash
MINSKY_SKIP_BUNDLE_SMOKE=1 minsky session pr merge ...
```

The override is **logged to session stdout** (PR number, short HEAD sha, ISO
timestamp). Use only when the operator has manually verified local boot
(`bun run build && bun dist/minsky.js mcp start --http --host=127.0.0.1
--port=<n>` then `curl http://127.0.0.1:<n>/health`) AND the workflow
itself is what's broken on the PR being merged. Reaching for this override
otherwise re-introduces the deploy-time-blind merge this gate exists to prevent.

**Env-var registration:** `MINSKY_SKIP_BUNDLE_SMOKE` is registered in
`HOOK_ONLY_ENV_VARS` at `packages/domain/src/configuration/sources/environment.ts`
so it does not get auto-mapped to a config-key path by the env-var-to-config
parser (the env-var-namespace conflict class). The contract source-of-truth for both the
check name (`bundle-boot-smoke`) and the override env var name lives in the
hook file as exported constants `BUNDLE_BOOT_SMOKE_CHECK_NAME` and
`BUNDLE_BOOT_SMOKE_OVERRIDE_ENV` so the workflow, the hook, and tests
cannot drift.

**Cross-references:**

- The out-of-band-merge hook covers the procedural-step subset of the same divergence class.
- The env-var-namespace conflict is a sibling failure class; an ESLint rule gates new
  `MINSKY_*` env-var registration at PR time (this guard is the merge-time gate).
- The shared PR-data fetch layer (`.claude/hooks/pr-context.ts`) is what this gate's
  check-runs/branch-protection/review fetches go through; see
  `docs/architecture/hooks/pr-data-fetch-layer.md`.

## The `typecheck-infra` red check

The same hook file also denies a merge whose HEAD has `typecheck-infra` CONCLUDED non-success. It
reads the same shared `check-runs` response, one check name over.
Override: `MINSKY_SKIP_TYPECHECK_INFRA=1`.

It is **deliberately narrower** than the bundle-boot gate: it denies ONLY on an explicit
non-success conclusion. An absent check, a pending check and an unparseable API response all PASS,
where the bundle gate denies on all four. The measured finding was PRs merging over a RED check
(`infra/` silently untypechecked), not a webhook miss, so denying on absence would add a
merge-stopper for a failure this never measured.

A red X here is not necessarily a type error. A `failure` conclusion means a step ran and failed:
either the type check, or setup (`pulumi install`) before it, in which case nothing was checked. A
`cancelled` or `timed_out` job was stopped, so it diagnoses neither. Read the job log to tell which.
The type check is its own step, after `pulumi install`.

Branch protection would be the more general home (`evaluateRequiredChecksStatus` already reads it)
and is NOT used: `forge_branch_protection_get` returns `Resource not accessible by integration`
for the App token.
