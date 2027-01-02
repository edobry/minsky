# scripts/

Utility, verification, and one-off scripts for Minsky. These are not part of the main
application (`src/`, `packages/`) but support development, deployment, and live
verification. Classification below checks each script against `package.json` `scripts`
and `.github/workflows/*.yml` before calling it "wired".

A script that starts a Minsky service does it through `createIsolatedServices()`
(`src/utils/test-utils/isolated-services.ts`). The service then gets a private home folder and no
database of this machine; `freePort()` in the same file finds it a port. The lint rule
`custom/require-isolated-service-start` checks this. A script that needs the real configuration
disables the rule for that line and says why.

## Recovering a stopped build

If a build reports invalid publication state in `dist.new.json`, it has preserved the
served files and recorded when it detected the damage. Builds already in progress also
fail so older work cannot replace those files. Leave the record and lock in place.
An interrupted newer publication also requires a fresh build. Older builds can
restore a missing first publication, but cannot confirm a pending update just because
the previous page is present. Other targets may still publish independently.
A build already running older code can see the reserved timestamp and skip that
target. Its success alone does not establish that the interrupted update finished.
Start a fresh `bun run build` from the checkout root to publish both the bundle and
Cockpit page, or `bun run cockpit:build` for a page-only build.

For a background build after a merge, read `dist.new.last.json` locally for the
commit, timing and failure reason, and `dist.new.log` for build output. For a manual
build, check its terminal output. The public `/api/health` field `page.buildProblem`
can indicate a failed or interrupted background build, but never includes its diagnostics.

## Operator tools (invoked directly, part of the normal dev/build/deploy flow)

| Script                           | Description                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli-entry.ts`                   | Bin entry for the `minsky` CLI. Referenced by `package.json`'s `bin` and `postinstall`.                                                                                                                                                                                                                                                                                    |
| `build-completion-manifest.ts`   | Builds the shell-completion manifest by force-loading the CLI command tree. Wired: `bun run build:completion-manifest`.                                                                                                                                                                                                                                                    |
| `check-variable-naming.ts`       | Checks codebase for non-ASCII variable/symbol names.                                                                                                                                                                                                                                                                                                                       |
| `fix-variable-naming.ts`         | Auto-fixes non-ASCII variable names found by `check-variable-naming.ts`.                                                                                                                                                                                                                                                                                                   |
| `create-github-app.ts`           | Creates a GitHub App via the manifest flow. Canonical user-facing path is `minsky setup github-app` — this is the underlying script.                                                                                                                                                                                                                                       |
| `deploy-minsky-mcp.ts`           | Deployment helper for the hosted Minsky MCP server on Railway.                                                                                                                                                                                                                                                                                                             |
| `drizzle-config-loader.ts`       | Loads DB credentials from Minsky config for `drizzle-kit` (works around its lack of top-level-await support). Its stdout IS a live credential; **gated** — refuses and exits non-zero unless `MINSKY_DRIZZLE_LOADER_GATE=1` is set, which only `drizzle.pg.config.ts`'s own subprocess call sets. Do not invoke directly.                                                  |
| `generate-bootstrap-snapshot.ts` | Regenerates the fresh-DB bootstrap snapshot. Wired: `bun run db:generate:bootstrap-snapshot`.                                                                                                                                                                                                                                                                              |
| `generate-icons.ts`              | Generates icon assets from `assets/icon/minsky-icon.svg`. Wired: `bun run icons:generate`.                                                                                                                                                                                                                                                                                 |
| `set-branch-protection.ts`       | Audits branch protection on `edobry/minsky:main`. Use `--check` to fail on drift. See `docs/pr-workflow.md` for rollout and rollback.                                                                                                                                                                                                                                      |
| `grant-subagent-merge.ts`        | Orchestrator-side surface for issuing an ADR-028 D5 subagent merge-capability grant. Writes a TTL-bound grant to the shared store `.minsky/hooks/block-subagent-merge-without-grant.ts` checks. `--dry-run` previews without writing.                                                                                                                                      |
| `export-gource-log.ts`           | Exports a Gource custom-log for an ingested agent session — the watchable-world Phase 0 affect probe. `bun scripts/export-gource-log.ts <conversationId> [--out <path>]` or `--coverage [--limit N]`; `--help` for full usage. Refuses sessions ingested before the credential-scrub cutoff unless `--verified-rescrubbed`. View with `gource --log-format custom <file>`. |

## CI-wired verification

Directly invoked from a `.github/workflows/*.yml` step (not via a `package.json` script).

| Script                          | Wired from                                         | Description                                                         |
| ------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| `smoke-cold-start-migrate.ts`   | `.github/workflows/bundle-boot-smoke.yml`          | Verifies `minsky persistence migrate --execute` against a fresh DB. |
| `post-deploy-health-monitor.ts` | `.github/workflows/post-deploy-health-monitor.yml` | Checks every deployed Railway service's post-deploy health.         |

## package.json-wired smoke tests

| Script                           | npm script            | Description                                                       |
| -------------------------------- | --------------------- | ----------------------------------------------------------------- |
| `smoke-mt2245-github-timeout.ts` | `smoke:gh-timeout`    | Verifies bounded Octokit network timeout.                         |
| `smoke-oauth-consent-https.ts`   | `smoke:oauth-consent` | Verifies the OAuth consent flow renders HTTPS behind a TLS proxy. |

## Manual live-verification / smoke scripts (env-gated, run on demand)

Not wired into CI or `package.json` — these follow the `/implement-task` §7a
"verification artifact" convention: shipped alongside a structural change, gate on
required env vars (skip gracefully without them), and are run manually post-merge or
pasted into a PR body as execution evidence. Each is scoped
to one change; the script header says what it verifies.

| Script                                   | Verifies                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `smoke-asks-wait.ts`                     | `asks_wait-for-response` end-to-end                                                                                               |
| `smoke-cli-outside-repo.ts`              | repo-orthogonal CLI commands from outside a repo                                                                                  |
| `smoke-mcp-disconnect.ts`                | MCP disconnect tracking                                                                                                           |
| `smoke-mcp-discovery.ts`                 | MCP-bridge discovery loop                                                                                                         |
| `smoke-mcp-server-status.ts`             | hosted MCP-server status widget                                                                                                   |
| `smoke-memory-domain-routing.ts`         | memory domain vector storage routing                                                                                              |
| `smoke-mt2401-cockpit-deploy-config.ts`  | cockpit-preview `deploy.config.ts` real Railway IDs                                                                               |
| `smoke-no-postgres-boot.ts`              | no-Postgres boot-tolerance contract                                                                                               |
| `smoke-post-deploy-health-monitor.ts`    | post-deploy health monitor check logic against live Railway                                                                       |
| `smoke-presence-claims.ts`               | presence-claims substrate upsert/list/reap lifecycle                                                                              |
| `smoke-prod-state-cache.ts`              | prod-state cache refresh producer                                                                                                 |
| `smoke-projects-scoping-migration.ts`    | projects-scoping migration, both paths                                                                                            |
| `smoke-railway-metrics.ts`               | first-party Railway service-metrics + restart-count queries                                                                       |
| `smoke-retrigger-default-url.ts`         | drift guard for `reviewer.retrigger`'s default webhook URL                                                                        |
| `smoke-reviewer-watch.ts`                | local reviewer-bot watcher against live GitHub API                                                                                |
| `smoke-session-crud.ts`                  | `DrizzleSessionRepository` CRUD path                                                                                              |
| `smoke-setup-db.ts`                      | `minsky setup db` onboarding against a live Postgres                                                                              |
| `smoke-skill-staleness-hook.ts`          | skill-staleness-detector hook entrypoint                                                                                          |
| `smoke-staleness-drain.ts`               | staleness-exit drain window admits new requests but not into the exit gap                                                         |
| `smoke-tab-watcher.sh`                   | tab-watcher daemon foreground run + snapshot assertion                                                                            |
| `smoke-task-id-reuse.ts`                 | task-ID-reuse / orphaned-spec fix                                                                                                 |
| `smoke-task-kinds.ts`                    | task kind system                                                                                                                  |
| `smoke-transcript-ingest-hook.ts`        | SessionEnd transcript-ingest hook                                                                                                 |
| `smoke-transcript-sweep.ts`              | cockpit-daemon transcript sweep backstop                                                                                          |
| `smoke-transcript-watcher.ts`            | cockpit-daemon transcript watcher                                                                                                 |
| `smoke-validate-typecheck-workspaces.ts` | `validate.typecheck` multi-workspace coverage                                                                                     |
| `smoke-wrong-id-space.ts`                | cockpit wrong-id-space fail-loud surface                                                                                          |
| `live-verify-presence-write.ts`          | `writeTaskClaim` per-call repo fallback path                                                                                      |
| `test-provenance-e2e.ts`                 | `AuthorshipJudge` against a real Claude Code JSONL transcript via the Anthropic API                                               |
| `verify-cockpit-shell-scroll.ts`         | cockpit shell scroll/geometry invariants in a real browser                                                                        |
| `verify-background-ask-wait.ts`          | a stopped chat's wait command survives a server restart and ends when the ask is answered; own server, throwaway Docker database  |
| `verify-local-mcp-restart.ts`            | running calls survive a restart of the local MCP server for new code, against a real one on its own port                          |
| `verify-conversation-footer-stack.ts`    | conversation bottom-edge controls stack without overlapping, in a real browser                                                    |
| `verify-conversation-live-tail.ts`       | conversation live-tail scroll behavior in a real browser                                                                          |
| `verify-conversation-orientation.ts`     | conversation scroll-driven reveal + position hold in a real browser                                                               |
| `verify-conversation-renderer.ts`        | conversation-element parser against a real session snapshot                                                                       |
| `verify-database-url-warning.ts`         | `DATABASE_URL` is ignored by config resolution and warns; registered overrides stay silent                                        |
| `verify-driven-session-scrollport.ts`    | driven page owns its scrollport, keeping the composer on screen, in a real browser                                                |
| `verify-init-harness-from-mcp-client.ts` | over MCP, `init` records the harness from the CALLER's `clientInfo`, not the daemon's env; three clients against one clean daemon |
| `verify-mt1510-identity-routing.ts`      | `identity` parameter on `session_pr_review_submit`                                                                                |
| `verify-peek-pane-layout.ts`             | peek pane gutters, single scrollport and page column in a real browser                                                            |
| `verify-mt1721-detectors-mcp.ts`         | `registerDetectorsTools` MCP surface                                                                                              |
| `verify-session-film-panes.ts`           | film ribbon/stage drag + clamp and cockpit scrollbar chrome in a real browser                                                     |
| `verify-turn-write-skip-if-unchanged.ts` | turn upsert's skip-if-unchanged `setWhere` guard against real Postgres                                                            |

### Pointing a script at a scratch database — `DATABASE_URL` will NOT do it

**`DATABASE_URL` is not a Minsky override.** Nothing in the configuration-resolution path reads
it: exporting it and running a Minsky command gets you whatever the config says, which is
**production**, with no error. That mismatch at least warns, naming the host it
ignored and the host it selected — but the warning is a signal, not a redirect.

Two variables actually redirect Minsky's connection, both mapping to
`persistence.postgres.connectionString`:

| Variable                              | Use                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **`MINSKY_PERSISTENCE_POSTGRES_URL`** | **Canonical.** Arrives at step 1 of resolution and takes priority. The name every deployment surface uses. |
| `MINSKY_POSTGRES_URL`                 | Legacy alias, still read. Fine for a one-off; prefer the canonical name in anything durable.               |

Two more look like general overrides and are **not** — each is scoped to the scripts named beside
it, and setting either has no effect on `persistence migrate`, `persistence check`, or any other
Minsky command:

| Variable                            | Scope                                                                                        |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `MINSKY_VERIFY_DATABASE_URL`        | `verify-driven-session-conversations.ts` only                                                |
| `MINSKY_POSTGRES_CONNECTION_STRING` | `smoke-prod-state-cache.ts`, `smoke-transcript-sweep.ts`, `smoke-transcript-watcher.ts` only |

Many scripts in the table above take `DATABASE_URL` for **their own** client (`DATABASE_URL ||
MINSKY_POSTGRES_URL`) — that is a per-script convention and is unrelated to Minsky's
configuration resolution. If a script both reads `DATABASE_URL` itself and drives Minsky
commands, set the canonical variable too, or the two halves will talk to different databases.

To see which database you are actually pointed at, without printing the credential:

```bash
minsky persistence check   # prints "🎯 Resolved target host: <host:port>"
```

### Running the browser-driving scripts

These scripts drive a real browser and share one preflight
(`lib/verify-preflight.ts`): `verify-cockpit-navigation-latency.ts`,
`verify-cockpit-shell-scroll.ts`, `verify-conversation-footer-stack.ts`,
`verify-conversation-live-tail.ts`, `verify-conversation-orientation.ts`,
`verify-conversation-switcher-pinned.ts`, `verify-conversation-turn-target.ts`,
`verify-driven-session-scrollport.ts`, `verify-interceptors-axes-render.ts`,
`verify-peek-pane-layout.ts`, `verify-session-film-camera.ts`,
`verify-session-film-panes.ts`, and `verify-terminal-ask-render.ts`. Their shared prerequisites are
worth stating (everything below is checked at startup — an ABSENT precondition exits 0 with a
`SKIP:` line rather than failing).

The CDP plumbing itself — opening the tab, the request/response correlator, `evaluate`,
`pollUntil`, and the focus emulation a background tab needs to avoid Chrome's throttling — lives in
`lib/cdp-tab.ts`, and every browser-driving script uses it, so a fix made there reaches
all of them. Three keep a thin local wrapper where they need different behavior — a longer
per-command timeout (`verify-cockpit-navigation-latency.ts`) or an `evaluate` that returns
non-string values (`verify-protection-surface.ts`, `capture-memories-render.ts`) — and each wrapper
still sends through the shared `cdp`. A new script should call `openTab` rather than copying a
sibling's harness.

**Poll in-page conditions from OUTSIDE, one `Runtime.evaluate` per attempt.** A
`Runtime.evaluate` binds to ONE execution context, and a context belongs to ONE document — so an
async expression that loops internally stays pinned to whichever document existed when it started.
A tab opened via `PUT /json/new` is typically still on the pre-navigation document at that moment,
so an in-page wait loop polls a document the SPA never mounts into: it burns its full deadline and
reports the element as missing, which reads exactly like a broken fixture rather than a timing bug.
`verify-cockpit-shell-scroll.ts`'s `waitForShellMounted` and `verify-peek-pane-layout.ts`'s
`pollUntil` are both shaped this way for that reason; copy the shape rather than the convenience.

They exist because the component suite runs under happy-dom, which has **no layout engine**: every
`clientHeight` / `scrollHeight` / `getBoundingClientRect()` reads 0 there, so no geometry assertion
can be written in it. Reach for one of these when the thing you need to prove is a real box-model
property; reach for a component test for anything else. For LOOKING at a rendered cockpit (rather
than asserting on it), follow `src/cockpit/CLAUDE.md` §Operator dev loop: probe `/json/version`
on the endpoint that is actually listening, then use CDP `openTab` by default. Use
chrome-devtools-mcp only when those tools are present and a page action works. Ports 9222 and
9333 are not interchangeable.

1. **A running cockpit, started WITHOUT `--no-dev-chromium`** — that flag disables exactly the
   dev chromium the script attaches to:

   ```bash
   bun run cockpit:build                      # prod bundle; Vite HMR is unreliable here
   bun src/cli.ts cockpit start --port=3839
   ```

   To verify a change that is not yet on `main`, run both commands from the SESSION workspace and
   point the script at that port — a cockpit started from `main` serves `main`'s build, not yours.

2. **A CDP endpoint at `127.0.0.1:9222`** — the shared dev chromium the cockpit launches
   (`src/cockpit/dev-chromium.ts`). If one is already listening from another cockpit, that one is
   used; the script opens its own tab via `PUT /json/new` and closes it on exit. Check with
   `curl -s localhost:9222/json/version`.

3. **A cockpit auth token at `~/.local/state/minsky/cockpit-token`** — written by the cockpit
   daemon on first start; no manual step. Needed by `verify-conversation-live-tail.ts` (for the
   driven-session API calls) and by `verify-conversation-orientation.ts` (which reads the agents
   widget and a snapshot to find a long enough transcript); `verify-cockpit-shell-scroll.ts` and
   `verify-session-film-panes.ts` make no authed request and do not require it.
   `verify-driven-session-scrollport.ts` reads `GET /api/driven-session` only to pick an id for the
   route, and skips when that list is empty.

`verify-conversation-orientation.ts` additionally needs some ingested conversation longer than 150
turns, which it discovers from the agents widget — `MINSKY_CONVERSATION_ID` names one explicitly.
Unlike its live-tail sibling it spawns no agent and costs no tokens: it only reads an
already-ingested transcript, so it is the cheaper of the two to run.

`verify-conversation-footer-stack.ts` needs a conversation the cockpit currently reports as LIVE or
STALLED — the two presence values under which the activity strip renders at all — and discovers one
from the agents widget, or takes a conversation id as its first argument. It spawns nothing and
mutates nothing, but the state it needs is transient: with no agent working it SKIPs.

`verify-session-film-panes.ts` has one further precondition: at least one filmable conversation,
which it looks up via `GET /api/cockpit/session-film/sessions`. A fresh database has none — that
is a `SKIP`, not a failure. It also prints the served build's `commit` from `/api/health`: on a
machine running several sessions' cockpits at once, the service identity alone cannot tell you
WHICH worktree's build answered.

All of them read the cockpit's identity from **`/api/health`**, not `/health` — the latter falls
through to the SPA's `index.html` and answers 200 with HTML, which would satisfy a bare
reachability check and then fail to parse as JSON.

**A slow target is not a skip.** The preflight separates three answers, because they mean
different things operationally:

| Answer                                | Output                                                      | Exit |
| ------------------------------------- | ----------------------------------------------------------- | ---- |
| nothing is listening                  | `SKIP: no cockpit reachable at …`                           | 0    |
| present, but answered past its budget | `INCOMPLETE: … answered in 20134ms, past its 3000ms budget` | 2    |
| answered, but it is the wrong service | `FAIL: identity FAILED: expected …`                         | 1    |

The middle row is separate from the first so that a caller reading the exit code can tell a
performed check from a skipped one: a cockpit that answers `/api/health` correctly but past its
budget (for example one served from a session worktree) is `INCOMPLETE` with exit 2, not a skip.

"Nothing is listening" means two connection attempts in a row were refused. A refused first
attempt is not enough on its own: a listener that resets a connection the moment it accepts it can
also surface as a refusal under load. So a refusal is followed by a second attempt, and if that one
answers, resets, or times out instead, the result is `INCOMPLETE` (exit 2), with both attempts named
and no claim of a budget overrun when nothing timed out. Two lost races in a row still read as
`SKIP`; that residual is documented on `isDefinitelyAbsent` in `lib/verify-preflight.ts`.

Overrides: `MINSKY_COCKPIT_URL` (default `http://127.0.0.1:3737`), `MINSKY_CDP_URL` (default
`http://127.0.0.1:9222`), and the preflight budgets `MINSKY_VERIFY_REACH_TIMEOUT_MS` (3000),
`MINSKY_VERIFY_HEALTH_TIMEOUT_MS` (5000), `MINSKY_VERIFY_SLOW_CONFIRM_TIMEOUT_MS` (30000). Raising
the first two is the designed response to an `INCOMPLETE:` on a legitimately slow target — a
malformed value is rejected rather than silently replaced by the default.

```bash
MINSKY_COCKPIT_URL=http://127.0.0.1:3839 bun scripts/verify-conversation-live-tail.ts
```

The run SPAWNS a real `claude` process through the cockpit's driven-session API, sends it a prompt
that streams as one long turn, and stops it again on exit — so it costs tokens and takes 30–60s.
That is the point: the defect it checks for (content growing INSIDE an already-rendered turn) does
not exist in a test DOM, which has no height to grow.

## One-shot backfills / migrations / repairs (already executed; kept for reference)

Ran once against production data. Kept as documentation of the migration and for
reproducibility if the same class of drift recurs — not part of any ongoing pipeline.

| Script                                     | Description                                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `asks-backlog-triage.ts`                   | One-time triage of the `detected` asks backlog.                                                      |
| `backfill-agent-transcript-attachments.ts` | Populates `agent_transcript_attachments` for transcripts ingested before attachment capture existed. |
| `backfill-memory-associations.ts`          | Backfills memory associations from body-text cross-references.                                       |
| `import-claude-code-memory.ts`             | One-shot importer: Claude Code harness-private memory -> Minsky DB.                                  |
| `migrate-task-kinds.ts`                    | One-shot backfill: classify tasks as `kind="umbrella"` or `kind="implementation"`.                   |
| `repair-stranded-pr-open-sessions.ts`      | One-shot repair: sessions stuck in PR_OPEN with closed-merged PRs.                                   |

## Measurement / benchmark / monitoring

| Script                                      | Description                                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `measure-adapter-costs.ts`                  | Measures incremental cost of each MCP adapter file after shared commands load.                                                                                                                                                                                                                            |
| `measure-cold-start.ts`                     | Cold-start measurement: bundle vs raw-source perf delta.                                                                                                                                                                                                                                                  |
| `measure-mcp-start-cold-start.ts`           | Cold-start measurement for the `mcp start` path specifically. Output: `mcp-start-cold-start-results.json`.                                                                                                                                                                                                |
| `measure-source-only.ts`                    | Quick source-path-only cold-start measurement.                                                                                                                                                                                                                                                            |
| `benchmark-mcp-memory-enrichment.ts`        | Latency benchmark for memory-enrichment middleware.                                                                                                                                                                                                                                                       |
| `calibrate-epic-decomposition-staleness.ts` | Calibration script for the epic-decomposition staleness detector against live Postgres.                                                                                                                                                                                                                   |
| `monitor-reviewer-health.ts`                | Pulls the minsky-reviewer GitHub App's webhook delivery history for health monitoring.                                                                                                                                                                                                                    |
| `audit-unknown-harness-tags.ts`             | Reports harness markup tags absent from `HARNESS_MARKUP_TAGS`, over the local transcript corpus. Report-only; `--json`, `--fail-on-unknown`. Exits 0 with a `SKIP:` line when no corpus is present. Always prints the corpus size — see the script header for why a clean report is ambiguous without it. |
| `report-claude-cost.ts`                     | Points of the weekly allowances per million weighted tokens, from the signed-in Claude account's stored readings and this machine's transcripts. Read-only. See `docs/conductor-demand.md`.                                                                                                               |
| `mcp-start-cold-start-results.json`         | Output data from `measure-mcp-start-cold-start.ts` (not a script).                                                                                                                                                                                                                                        |

### Preview missing transcript lines

Obtain separate authorization for the live database before running this read-only report.
Check `bun --no-env-file scripts/preview-transcript-restore.ts --help` without opening a connection.

After authorization, run `bun --no-env-file scripts/preview-transcript-restore.ts --use-configured-database`.
The script uses the configured Postgres connection and rejects connection arguments and
`--execute`. It prints aggregate JSON only. `candidates` estimates the ordinary restore work,
including incremental embedding tokens under the reported model assumption. `workers`
estimates worker conversations separately and does not authorize their restoration.
`excluded` counts unsupported harnesses, pending appends, missing data and unsafe records.
The command makes no repairs.

## Historical research (not code)

| File              | Description                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `poc-findings.md` | PoC findings memo: running Minsky outside Claude Code. The PoC's driver script is not in the repo; this findings memo is the standalone research artifact. |

## lib/

Shared utilities used by scripts above.

| Module                    | Description                                                                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/pem-utils.ts`        | PEM key parsing/formatting helpers.                                                                                                                                                       |
| `lib/verify-preflight.ts` | Shared preflight for the browser-driving `verify-*.ts` scripts: reachability, health-body read, service-identity assertion, and the ABSENT / SLOW / WRONG-SERVICE split.                  |
| `lib/cdp-tab.ts`          | CDP plumbing for the browser-driving scripts: `openTab` (opens, connects, enables focus emulation, closes the tab on failure), `cdp` / `cdpSend`, `evaluate`, `pollUntil`, `setViewport`. |

## supabase/

Supabase Management API helpers.

| Script                        | Description                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase/restart-project.ts` | Self-serve Supabase project restart via Management API (`POST /v1/projects/{ref}/restart`). Dry-run by default; pass `--execute` to actually restart. Required to reset the Supavisor auth-failure circuit breaker — a fast DB reboot alone is NOT sufficient. See https://app.notion.com/p/439937f03cb4810d80f9ddcf2fef7537. |
