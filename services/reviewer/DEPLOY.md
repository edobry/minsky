# Deploying minsky-reviewer to Railway

> **Paused.** Since 2026-12-15 the live reviewer runs locally on the operator's Mac (see
> [Local development](README.md#local-development) in the README) and
> `.github/workflows/deploy-reviewer.yml` is disabled. Deploying a reviewer change currently means
> updating the checkout and restarting the reviewer from the cockpit tray app's menu (**Reviewer
> daemon → Restart**), which supervises it. Do not start a second copy with
> `bun scripts/local-start.ts` while the tray supervises it; see
> [Running it under the tray app](README.md#running-it-under-the-tray-app) in the README. Check what
> is running with `deployment_wait-for-latest service=reviewer notBefore=<merge time>
expectCommitSha=<merge sha>`, or by reading `commit` and `startedAt` from the reviewer's `/health`.
> Everything below describes the Railway path, kept so the service can move back by setting `PLATFORM`
> to `"railway"` in `deploy.config.ts` and re-enabling the workflow.

Stateless Node service. Railway is the documented default because webhooks are first-class and the AI-SaaS template matches the shape closely. Any Node-compatible host works — the service is stateless beyond its environment variables.

## Production deploy path: CI-owned release-phase deploy

`.github/workflows/deploy-reviewer.yml` is the **sole** path from a push on `main` to a deployed reviewer image. Production deploys of the reviewer do not go through Railway's native repo-source build trigger. The workflow runs these steps in order:

1. **Build** — build the image from `services/reviewer/Dockerfile` (the build context is the repo root) through `scripts/ci/docker-build-with-mirrored-base.sh`. The wrapper runs `docker buildx build` and redirects the Dockerfile's digest-pinned `oven/bun` base to `ghcr.io/edobry/minsky-ci-mirror/bun` at the **same digest**, so the base content is identical and only the registry differs. If that digest is not in the mirror, the wrapper logs a warning and builds from Docker Hub.
2. **Smoke** — boot the freshly-built image against a throwaway, job-scoped Postgres and probe `/health`. Discarded at job end; never touches prod. The Postgres service container is `ghcr.io/edobry/minsky-ci-mirror/postgres:16`, a mirror of Docker Hub's `postgres:16`. A service container starts before the job's first step, so **this image must already be in the mirror or the job fails before it builds anything**.
3. **Migrate** — run `services/reviewer/scripts/migrate.ts` (a standalone CI entrypoint around `applyMigrations()`) against production, connected as the DDL-capable `postgres` role sourced from the `MINSKY_PERSISTENCE_POSTGRES_URL` GitHub Actions secret. **This step is fatal**: a failing migration aborts the job before the image is pushed, so the previously-deployed reviewer keeps serving against the unchanged schema.
4. **Push** — tag and push `ghcr.io/edobry/minsky-reviewer:latest` (+ a `:sha-<short>` tag) to GHCR.
5. **Trigger Railway redeploy** — an explicit `railway redeploy --from-source` call via the official Railway CLI. **This step is FATAL**: Railway's image-source auto-redeploy-on-new-image-push does NOT fire for this service (four consecutive pushes never advanced the live deployment), so this explicit call is the ACTUAL deploy trigger, not a backstop, and a false-green report here is worse than an honest failure. See "Operator follow-up: RAILWAY_REVIEWER_TOKEN" below for the credential this step needs.

**Mirror dependency.** Both images in steps 1 and 2 are public GHCR packages (pulled without credentials) published only by `.github/workflows/mirror-ci-images.yml`, which runs from `main` only: on a weekly schedule, on a push that touches a service Dockerfile or the mirror scripts, and on manual dispatch. First-time provisioning, or recovery after the mirror packages are deleted, is a manual dispatch of that workflow from `main` (Actions → "Mirror CI Images" → Run workflow; a dispatch from any other branch is skipped), after which a newly created package must be set to public visibility if it did not inherit it; wait for the run to succeed before re-running a deploy. The mirror exists because Docker Hub refuses anonymous pulls from shared runners.

**CI migrates as `postgres`.** By default Reviewer also calls `applyMigrations()` before serving. Operator-managed deployments can select [verification at startup](#operator-managed-databases) with a restricted runtime login. The DDL-capable `postgres` credential used by the CI migrate step lives ONLY in the `MINSKY_PERSISTENCE_POSTGRES_URL` repo secret, never in the reviewer's Railway environment.

**Deploy-target shape (config-as-code):** `services/reviewer/deploy.config.ts` and the `reviewerService` resource in `infra/index.ts` declare `source.image: "ghcr.io/edobry/minsky-reviewer:latest"` (image-source), the same shape `minsky-mcp` uses. There is no `services/reviewer/railway.json`: Railway rejects `config_path` alongside `source_image`.

### Live Railway settings (operator)

Two checks tell you where the live service stands:

- **Source setting.** To check the live service deploys from an image, run
  `railway deployment list --json --service 3913e8a4-81ab-465a-aad8-b76b5e3f66ed --environment b3ea3f5d-8560-40ea-8824-17fe3ca0b32a | jq -r '.[0].meta.image'`.
  A non-null image means the flip in step 1 below is in effect. The `--environment` flag is required: without it the CLI falls back to the linked context, which may target a different environment and give a false read.
- **Pulumi state.** To check whether Pulumi state matches the live service, run a targeted
  `pulumi preview --target 'urn:pulumi:prod::minsky-infra::railway:index/service:Service::reviewer'`.
  Target the service rather than previewing the whole `prod` stack: a blanket preview proposes unrelated changes, including creating a duplicate `cockpit-preview` service.

The step 1 dashboard flip is a manual setting that nothing checks for drift or removes.

Config-as-code declares the deploy target but does not change the live service. Two live Railway steps are manual (no live dashboard/API mutation comes from the repo):

1. **Flip the live service's Source setting** — Railway dashboard → `minsky-reviewer-webhook` service → Settings → Source → switch from "GitHub Repo" to "Docker Image", pointing at `ghcr.io/edobry/minsky-reviewer:latest`. Do this only after `deploy-reviewer.yml` has run at least once on `main` and produced a `:latest` image to point at. This is the same one-time flip `minsky-mcp` has.
2. **Reconcile via `pulumi up`** — once the live Source flip above is done, run `pulumi up` against `infra/index.ts` so the declared state (`sourceImage`, no `configPath`) matches. Note the live-state caveat: the reviewer service's `configPath` has been observed drifted to null in production, so verify the live service state before and after this reconciliation rather than assuming the declared state was applied.

Until step 1 happens, Railway's native repo-source auto-trigger may still be live on the dashboard side, because a trigger set up via the dashboard/API is not unregistered by a config-as-code change. Confirm the trigger is gone (`service.repoTriggers` via GraphQL, or the dashboard's Source settings) as part of the Source flip.

### Operator follow-up: RAILWAY_REVIEWER_TOKEN

`deploy-reviewer.yml`'s "Trigger Railway redeploy" step (item 5 above) needs a Railway PROJECT token scoped to the `minsky-reviewer` project. The step prefers the `RAILWAY_REVIEWER_TOKEN` repo secret and falls back to the generic `RAILWAY_TOKEN`. `RAILWAY_TOKEN` is a Railway PROJECT token scoped to a DIFFERENT project, shared with `deploy-minsky-mcp.yml`, `cockpit-preview.yml` and `post-deploy-health-monitor.yml`, so it cannot authorize the reviewer redeploy. Until `RAILWAY_REVIEWER_TOKEN` exists the redeploy step fails with `Not Authorized`.

Do NOT re-scope the shared `RAILWAY_TOKEN`: `cockpit-preview.yml` and `post-deploy-health-monitor.yml` depend on its current scope. `deploy-minsky-mcp.yml`'s redeploy call gets the same `Not Authorized`; because that step is warn-not-fail, `minsky-mcp` silently stops deploying. `minsky-mcp` needs its own project token by the same route described below.

**Operator action to fix the deploy pipeline:**

1. Railway dashboard → project `minsky-reviewer` (`41e5ee9c-49e6-44ff-9bfe-7f03d0e94d4b`) →
   Settings → Tokens → create a PROJECT token scoped to the `production` environment
   (`b3ea3f5d-8560-40ea-8824-17fe3ca0b32a`).
2. GitHub → this repo → Settings → Secrets and variables → Actions → New repository secret →
   name it `RAILWAY_REVIEWER_TOKEN`, paste the token value.

No code change is needed after step 2 — the workflow already prefers this secret over the
generic fallback. The next push touching the reviewer's build closure will use it.

Minting a Railway project token has no CLI/API path: `railway --help` exposes only
`login`/`logout`, and the raw GraphQL API rejects the locally-authenticated CLI's own
browser-session token for this operation. It is a dashboard-only action, hence the operator step
above rather than an automated one.

### Operator-managed databases

Set `MINSKY_REVIEWER_MIGRATIONS=verify` on the runtime service after running
the migration CLI separately with the release's migration role. The service
will check the dedicated ledger and expected tables before listening. The
CLI still applies migrations. Leave `MINSKY_AUTO_MIGRATE` unset because a
shared migration opt-in conflicts with verification. With the Reviewer
variable unset, startup applies migrations. On a live database it refuses to start
the new version while a pending migration lacks the operator's yes; the previous
version keeps running. The rule and how to get the yes:
[local migration workflow](../../docs/local-migration-workflow.md).

For rollback, keep verification enabled on compatible builds. They accept
entries of newer builds after their own, so the newer migrations must have
left in place everything the old build uses. Earlier
builds ignore the variable and always attempt DDL. Restore their compatible
database and original launch configuration together under the prior
migration policy. Never elevate a restricted runtime role to repair startup.
See the [pre-migrated database instructions](README.md#pre-migrated-databases-minsky_reviewer_migrationsverify).

## Prerequisites (one-time, user action)

1. **Railway CLI** installed locally (`bash <(curl -fsSL cli.new)` or `brew install railway`).
2. **Railway account** with a workspace you can deploy under.
3. **`minsky-reviewer` GitHub App** created (mirror the setup from `docs/github-app-bot-setup.md` with the permissions listed in `README.md`).
4. **Webhook secret** generated: `openssl rand -hex 32`.
5. **Model-provider API key** for whichever provider you chose:
   - OpenAI (`OPENAI_API_KEY`) — default, GPT-5
     - `REVIEWER_OPENAI_AUTH` — `api-key` (default) or `subscription`. Leave it unset on Railway:
       `subscription` runs on a ChatGPT plan from a token file that is rewritten on every refresh,
       so it needs a persistent private disk and a single instance. See the README's
       "OpenAI on a ChatGPT plan".
   - Google (`GOOGLE_AI_API_KEY`) — Gemini 2.5 Pro
   - Anthropic (`ANTHROPIC_API_KEY`) — fallback, captures only context-isolation benefit
     - `REVIEWER_ANTHROPIC_AUTH` — `api-key` (default) or `subscription`. Leave it unset on Railway:
       `subscription` runs each review through a signed-in `claude` CLI on the host, which a
       Railway container does not have. See the README's "Claude on a Claude plan".
     - `REVIEWER_CLAUDE_EFFORT` — optional, subscription mode only: the `claude` CLI effort level
       (`low`, `medium`, `high`, `xhigh`, `max`). Default `medium`.

## First deploy

> **Important:** Railway commands must run from the **repo root**, not from `services/reviewer/`. The Dockerfile assumes repo-root build context (it COPYs both `packages/shared/` and `services/reviewer/`); running `railway init`/`railway up` from the subdirectory will set the wrong context and fail or build a broken image. After `railway init`, immediately set the service config so subsequent builds match the Dockerfile expectation — see the "Configure for repo-root build context" step below.

From the repo root:

```bash
cd /path/to/minsky        # repo root, NOT services/reviewer
railway login
railway init --name minsky-reviewer

# Configure for repo-root build context BEFORE the first build
railway status --json     # note the service-id from the output
cat <<'EOF' | railway environment edit --json
{"services":{"<service-id>":{"source":{"rootDirectory":""},"build":{"dockerfilePath":"services/reviewer/Dockerfile"}}}}
EOF

railway up --detach -m "Initial deploy"
```

Set the service config with the JSON-merge form above (a shallow document merge, not an RFC 6902 JSON Patch), then verify it persisted with `railway environment config --json`. The CLI's dot-path `--service-config source.rootDirectory ...` form was observed to silently no-op for this field on Railway CLI 4.40.2. Railway CLI and GraphQL behaviors documented here were observed on that version, and Railway does not publish a formal schema guarantee: verify CLI subcommand/flag names and mutation input fields against `railway --version` and Railway's current docs.

## Set environment variables

```bash
railway variable set MINSKY_REVIEWER_APP_ID=<numeric-app-id>
railway variable set MINSKY_REVIEWER_PRIVATE_KEY="$(cat ~/.config/minsky/minsky-reviewer.pem)"
railway variable set MINSKY_REVIEWER_INSTALLATION_ID=<numeric-install-id>
railway variable set MINSKY_REVIEWER_WEBHOOK_SECRET=<secret-from-openssl>

railway variable set REVIEWER_PROVIDER=openai
railway variable set OPENAI_API_KEY=<your-key>
# OPTIONAL — the model for REVIEWER_PROVIDER. Defaults to that provider's default
# model (see DEFAULT_PROVIDER_MODELS in src/config.ts).
# railway variable set REVIEWER_MODEL=<model>

# REQUIRED: Postgres connection for the convergence-metrics schema. The
# service reads MINSKY_PERSISTENCE_POSTGRES_URL — the canonical name, also
# consumed by the domain container — falling back to the legacy
# MINSKY_SESSIONDB_POSTGRES_URL / MINSKY_POSTGRES_URL names
# at startup via src/db/client.ts and applies drizzle migrations from
# services/reviewer/migrations/pg before opening the webhook listener. If
# neither is set, the service falls back to a dev-only
# `postgresql://localhost:5432/minsky` URL and the container crash-loops on
# the first migration query (no Postgres listening inside the container).
#
# Use the same connection string you have at
# `~/.config/minsky/config.yaml` → `persistence.postgres.connectionString`.
# The Supabase transaction-mode pooler endpoint (port 6543)
# works for these migrations.
railway variable set MINSKY_SESSIONDB_POSTGRES_URL=<your-supabase-postgres-url>

railway variable set MINSKY_REVIEWER_TIER2_ENABLED=false
```

### Time to finish reviews at a stop (optional)

```bash
# OPTIONAL — how many seconds the service may take to exit after SIGTERM. Running reviews get this
# time minus the drain (REVIEWER_DRAIN_TIMEOUT_MS, 280 seconds) to finish before the drain begins.
# Unset: the drain begins at once. Set it below the time after which the platform kills the
# container (Railway's draining seconds, terminationGracePeriodSeconds in Kubernetes). A Claude
# review may take 30 minutes, so 2080 cuts none off.
# railway variable set REVIEWER_STOP_LIMIT_SECONDS=280
```

### Per-pull-request reviewer routing (optional)

Off by default. When on, the reviewer reads the `Co-Authored-By` trailers of a pull
request's commits and prefers the provider of the other model family; when a subscription
plan has no usage left it falls back to the next usable provider. Behaviour and limits are
in the README, "Choosing the reviewer per pull request".

```bash
# OPTIONAL — off by default. Set to "true" to choose the provider per pull request.
# railway variable set REVIEWER_ROUTE_BY_AUTHOR=true

# OPTIONAL — the model used when routing sends a review to a provider other than
# REVIEWER_PROVIDER. Each defaults to that provider's default model. A provider is
# only used when it has credentials (its API key, or subscription auth).
# railway variable set REVIEWER_MODEL_OPENAI=<openai-model>
# railway variable set REVIEWER_MODEL_ANTHROPIC=<anthropic-model>
```

### Recovery layer activation

The reviewer service hosts the post-merge state-sync recovery layer: a
`pull_request.closed && merged=true` webhook handler plus a 10-minute sweeper
backstop. Both paths call the Minsky domain services in-process (the domain
container booted from the Postgres URL above) to transition merged PRs from
IN-REVIEW → DONE and apply the full session state-sync. Neither depends on the
Minsky MCP server being reachable. If the domain container fails to boot
(`domain_container_boot_failed` at startup), no state-sync occurs, and the
service logs explicit signals: `at_merge_handler.domain_services_unavailable`
on each missed webhook and `merge_state_sweeper.missing_domain_services` once
at boot.

```bash
# REQUIRED for the adoption sweeper and for review-event emission, which still
# call the Minsky MCP server. Not needed for the post-merge state-sync.
# Both must be set together.
# - MINSKY_MCP_URL: HTTPS endpoint of the Minsky MCP server (hosted form).
# - MINSKY_MCP_AUTH_TOKEN: bearer token issued by the Minsky MCP server. Same
#   name on both sides (server: services/minsky-mcp; client: this).
# Without these, the adoption sweeper logs "adoption_sweeper.missing_credentials"
# and refuses to start.
railway variable set MINSKY_MCP_URL=<https://your-minsky-mcp-host/mcp>
railway variable set MINSKY_MCP_AUTH_TOKEN=<bearer-token-from-minsky-mcp>

# OPTIONAL — sweeper is enabled by default. Set to "false" only if
# you want to disable the 10-minute backstop sweep entirely.
# railway variable set MERGE_STATE_SWEEPER_ENABLED=false

# OPTIONAL — sweeper cadence. Default 600000 (10 min). Smaller values increase
# how quickly the backstop catches a webhook-missed merge.
# railway variable set MERGE_STATE_SWEEPER_INTERVAL_MS=600000

# OPTIONAL. Set to "false" where the session workspaces are on another machine or
# outside the container. A merge is then recorded without deleting the workspace
# record, so the machine that holds the folder can still find and remove it.
# railway variable set REVIEWER_WORKSPACE_CLEANUP=false
```

Verify activation after deploy: tail `railway logs --service minsky-reviewer-webhook`
and confirm you see `{"event":"merge_state_sweeper.started", ...}` shortly after
service start. If you see `merge_state_sweeper.missing_domain_services` or
`merge_state_sweeper.disabled` instead, the recovery layer is NOT active and
bypass-merge PRs will not auto-sync.

#### Timeout-regime watch

Watches the three conditions under which the accepted 120s toolloop-timeout cadence
should be REOPENED. Reads `review_timing` only — no Railway credentials, no outbound call — and
notifies through the configured alert sink at `warn` when one crosses. **It is not an incident
channel and does not page:** a crossed trigger means a documented baseline moved, not that the
reviewer is down.

**Ships disabled.** Nothing starts unless you set the first variable, so a deploy that carries this
code is a runtime no-op until you opt in.

```bash
# OPTIONAL — off by default. Set to "true" to start the watch.
# railway variable set TIMEOUT_REGIME_WATCH_ENABLED=true

# OPTIONAL — cycle cadence. Default 86400000 (24h). The triggers are 30-day
# aggregates; they do not move hourly, so a shorter interval buys nothing.
# railway variable set TIMEOUT_REGIME_WATCH_INTERVAL_MS=86400000

# OPTIONAL — rolling window, in days. Default 30 — the window the
# triggers are defined over. Shortening it makes a single bad day able to reopen a decision.
# railway variable set TIMEOUT_REGIME_WATCH_WINDOW_DAYS=30

# OPTIONAL — completing-round cutoff, in ms. Default 118000. A round recorded at
# or above this was censored by the 120s timeout rather than measured, so it is
# excluded from the p99.9. Raising it past the cap reintroduces the
# censored-percentile error (a percentile taken over values clipped at the cap).
# railway variable set TIMEOUT_REGIME_WATCH_CAP_MS=118000

# OPTIONAL — trigger 1. Crossed at or above this many unrecovered timeout events
# in the window. Default 2; baseline is 1 in 103 days. Set to 1 and it will
# duplicate the per-occurrence ask reviewer-pre-submit-failure/v1 already sends.
# railway variable set TIMEOUT_REGIME_MAX_UNRECOVERED=2

# OPTIONAL — trigger 2. Crossed BELOW this event-level recovery rate, in basis
# points (9500 = 95.00%). Default 9500; baseline is 99.25%. Basis points because
# the shared strict-positive parser is integer-only.
# railway variable set TIMEOUT_REGIME_MIN_RECOVERY_BP=9500

# OPTIONAL — trigger 3. Crossed ABOVE this completing-round p99.9, in ms.
# Default 115000; baseline is 105000. This is the one condition that would mean
# the 120s cap has become tight against real work.
# railway variable set TIMEOUT_REGIME_MAX_P999_MS=115000
```

Verify activation after deploy: tail the logs and confirm `{"event":"timeout_regime.enabled", ...}`
shortly after service start. `timeout_regime.disabled` means it is off;
`timeout_regime.missing_db` means it was enabled but no DB is configured. Each cycle emits
`timeout_regime.cycle_complete` carrying every reading against its threshold, so the margin is
visible without waiting for a crossing.

**Known bound:** the once-per-crossing suppression is in-process, so a redeploy re-arms it and a
still-crossed trigger notifies again on the next cycle. `timeout_regime.trigger_crossed` carries
`suppressionScope: "process-local"` so a repeat can be correlated against a restart rather than read
as flapping.

#### Reliability budget

The recovery layer carries a measurable reliability target so the next drift instance
surfaces via threshold-exceeded escalation, not anecdotal recurrence:

> **At-merge auto-sync must hit DONE within ≤5 min for ≥9 of the last 10 bypass-merged
> Minsky PRs.** If 2+ misses in a 10-PR rolling window are observed (i.e., < 80%),
> escalate by filing a new task tracking **option (e)** — extend the bundle-boot
> smoke check to fail when `MINSKY_MCP_URL` / `MINSKY_MCP_AUTH_TOKEN` are unset on a
> reviewer deploy target. The rolling window is measured from the
> `merge_state_sweeper.cycle_end` log stream and the `tasks` DB.

A miss is defined as: `tasks_status_get` does not return `DONE` within 5 minutes of a
`gh api PUT /merge` 200 response on a Minsky-tracked PR (head branch matches `task/mt-N`
or PR body links a task ID). The 80% / 10-PR threshold is grounded in Minsky's observed
~1–3 bypass-merges per day cadence per CLAUDE.md `§Thresholds: ground in observed cadence`
— a 10-PR window covers 3–10 days of merges.

After setting variables, trigger a redeploy:

```bash
railway redeploy
```

### Operator alert sink (optional)

The service can push operator alerts (circuit-breaker trips, domain-container
boot failures) to an external channel. Opt-in via:

- `ALERT_SINK_TYPE` — `telegram` or `webhook` (unset = disabled)
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` — for `telegram`
- `ALERT_SINK_URL`, `ALERT_SINK_SECRET` — for `webhook`

On the Minsky production stack these are **Pulumi-managed** (declared in
`infra/index.ts`, gated on the per-stack `reviewer-telegram-chat-id` config) —
do NOT hand-set them in the Railway dashboard there (drift). Full setup +
verification flow: `services/reviewer/README.md §Operator alerts`.

## Generate a public URL

```bash
railway domain
```

Copy the generated `https://<service>.up.railway.app` URL.

## Register the webhook

In the `minsky-reviewer` App settings page on GitHub:

- **Webhook URL:** `https://<railway-domain>/webhook`
- **Content type:** `application/json`
- **Secret:** the value of `MINSKY_REVIEWER_WEBHOOK_SECRET`
- **SSL verification:** Enabled
- **Events subscribed to:** Pull requests

## Verify deployment

```bash
# Railway-side
railway logs --lines 50
# Look for: {"event":"server_started","port":3000,...}

# GitHub-side
curl https://<railway-domain>/health
# Expect: {"status":"ok","provider":"openai","model":"gpt-5",...}
```

## Smoke test

1. Open a test PR on a branch you can delete. Include `<!-- minsky:tier=3 -->` in the description to force the reviewer to run.
2. Observe Railway logs for a `review_result` event.
3. Check the PR — `minsky-reviewer[bot]` should have posted a review.

## Build context and Dockerfile

The reviewer service's Dockerfile assumes the **repo root** as its build context, not `services/reviewer/`. It COPYs both `packages/shared/` and `services/reviewer/` into the image, which only works with the repo root as the build context.

Railway service config:

| Field                  | Value                           | Notes                                                                     |
| ---------------------- | ------------------------------- | ------------------------------------------------------------------------- |
| `source.rootDirectory` | `""` (empty string = repo root) |                                                                           |
| `dockerfilePath`       | `services/reviewer/Dockerfile`  | Set explicitly — RAILPACK auto-detect can't find it without rootDirectory |
| `builder`              | `RAILPACK`                      |                                                                           |

`services/reviewer/Dockerfile` layer order:

1. `COPY package.json bun.lock ./` (repo-root manifest + lockfile)
2. `COPY packages/shared/package.json ./packages/shared/package.json`
3. `COPY services/reviewer/package.json ./services/reviewer/package.json`
4. `RUN bun install --frozen-lockfile --production --ignore-scripts`
5. `COPY packages/shared/{src,tsconfig.json}`
6. `COPY services/reviewer/{src,migrations,tsconfig.json}` and `services/reviewer/scripts/migrate.ts`
7. `ARG`/`ENV MINSKY_BUILD_COMMIT`. Pass it with `--build-arg`, or `/health` reports no commit
8. `CMD ["bun", "run", "services/reviewer/src/server.ts"]`

Key flags:

- `--ignore-scripts` skips the root `prepare: husky` hook. Husky is a dev-only git-hooks helper not installed under `--production`; without `--ignore-scripts` the install fails with `husky: command not found`.
- Manifest-first layer order keeps the install layer cacheable across source-only changes.

> **Note:** the project/environment/service UUIDs below are for the live `edobry` Railway deployment. Replace them with your own from `railway status --json` for any other deployment.

Project ID: `41e5ee9c-49e6-44ff-9bfe-7f03d0e94d4b`
Environment ID (production): `b3ea3f5d-8560-40ea-8824-17fe3ca0b32a`
Service ID (minsky-reviewer-webhook): `3913e8a4-81ab-465a-aad8-b76b5e3f66ed`

### Manual deploy

`railway up --detach` is available for out-of-band pushes (e.g. testing uncommitted code on the production service). Prefer merge-to-main for anything reviewed; use manual deploy only for transient testing.

## Schema reconciliation

The reviewer service uses a **dedicated drizzle migrations table**:
`drizzle.__drizzle_migrations_reviewer`. This is service-scoped, separate
from main Minsky's `drizzle.__drizzle_migrations`. The table is
service-scoped because drizzle's postgres-js migrator uses a timestamp comparison
(`Number(lastDbMigration.created_at) < migration.folderMillis`), not a
hash-set check, so two services sharing the same tracking table can
silently skip the older service's migrations.

### When to run the reconciliation script

- Suspecting the silent-skip class has re-surfaced (e.g., a new reviewer
  migration shipped, deploy logged `migrations_applied`, but a query
  against the new table returns `42P01 undefined_table`).
- A manual `DROP TABLE` or production-incident recovery has occurred.
- Pre-deploy diagnostic: confirm the deployed DB matches the expected
  reviewer schema before flipping a feature flag that depends on a new
  table.

Both startup modes check expected tables via
`verifyExpectedTables()`. The boot self-check
fail-fasts with a clear message if any expected table is missing —
crash-looping the service rather than silently degrading. The
operator-facing script below is the out-of-band complement.

### Dry-run

From `services/reviewer/`:

```bash
MINSKY_SESSIONDB_POSTGRES_URL='<your-supabase-pooler-url>' \
  bun run reconcile-schema
```

Or from the repo root with the raw invocation:

```bash
MINSKY_SESSIONDB_POSTGRES_URL='<your-supabase-pooler-url>' \
  bun services/reviewer/scripts/reconcile-schema.ts
```

Reports a structured JSON diagnostic: `presentTables`, `missingTables`,
`migrationRows`, and `outcome` (`all-present` or `missing-detected`).
Non-zero exit on `missing-detected`. Read-only — no DDL applied.

### Execute (forward-only repair)

From `services/reviewer/`:

```bash
MINSKY_SESSIONDB_POSTGRES_URL='<your-supabase-pooler-url>' \
  bun run reconcile-schema:execute
```

Or from the repo root:

```bash
MINSKY_SESSIONDB_POSTGRES_URL='<your-supabase-pooler-url>' \
  bun services/reviewer/scripts/reconcile-schema.ts --execute
```

Invokes the canonical `applyMigrations()` (same codepath the reviewer
service uses at boot in default mode). The run records each
migration in `drizzle.__drizzle_migrations_reviewer` in the same transaction that
applies it, so subsequent runs (and subsequent boots) are idempotent.

This is not a way around the migration rule. The command refuses, and changes
nothing, when a pending migration lacks the operator's yes on a live database, when a
file is dated before the newest ledger entry or was edited after it was applied, and
when the ledger is empty although the Reviewer's tables exist (a lost ledger). The
message names the files and the next step. See the
[local migration workflow](../../docs/local-migration-workflow.md).

The post-migration self-check runs after the migration run returns. If any
expected table is still missing the script exits non-zero with the
diagnostic message.

### Why the script exists alongside the boot self-check

The diagnostic checks table presence and counts migration rows. It cannot
detect a changed hash or timestamp in a ledger of the expected length.
Verification at startup additionally compares each ordered entry with
the bundled journal. Only the default startup path and the explicit
`--execute` command apply migrations. Investigate drift with the operator
before attempting repair.

## Troubleshooting

**Service boots but no webhooks arrive:** check the webhook URL in the App settings, check Railway domain is public, check the "Recent deliveries" in the App webhook settings page.

**Signature verification fails:** confirm the webhook secret is identical between Railway variables and the App webhook settings.

**Reviewer identity matches PR author:** you've configured the reviewer App ID to be the same as the implementer App. They must be distinct Apps.

**Review posts but uses Claude:** two possible reasons.

- Routing off (`REVIEWER_ROUTE_BY_AUTHOR` unset): you've left `REVIEWER_PROVIDER=anthropic`, which is the fallback path; switch to `openai` or `google` for real model diversity.
- Routing on: a Claude review can be intended whatever `REVIEWER_PROVIDER` is, when Claude is usable (`ANTHROPIC_API_KEY` is set, or `REVIEWER_ANTHROPIC_AUTH=subscription`). A pull request whose commits carry an OpenAI `Co-Authored-By` trailer is sent to Claude first. Claude can also be a fallback: the order tried is the preferred provider, then `REVIEWER_PROVIDER`, then OpenAI, then Anthropic, skipping any that is not usable, and a review moves to the next one only when a subscription plan has no usage left. So `REVIEWER_PROVIDER` affects the fallback order but not the first choice for a pull request with known authorship. The `reviewer_route_selected` log line for the pull request shows the family detected and the exact order (`implementerFamily`, `providers`), and the review header says when a review is a fallback.

**Merged PRs not auto-syncing to DONE (recovery layer silent):** if PRs merge cleanly on GitHub but their Minsky tasks stay at IN-REVIEW, the recovery layer is not active. Tail `railway logs` and check for one of two distinct causes:

- **Domain container did not boot** (most likely): startup logs `domain_container_boot_failed`, after which the webhook path emits `at_merge_handler.domain_services_unavailable` per missed delivery and the sweeper emits `merge_state_sweeper.missing_domain_services` once at boot. The usual cause is an unset or unreachable Postgres URL; fix it per the Postgres variable above and redeploy.
- **Explicit opt-out**: the sweeper emits `merge_state_sweeper.disabled` once at boot. This indicates an operator set `MERGE_STATE_SWEEPER_ENABLED=false`; the webhook path may still be active. Unset the variable (or set it to `true`) to re-enable the backstop.

## Private local Reviewer enrollment

The optional local Minikube command and server use
`REVIEWER_EXCLUSIVE_SUBSCRIPTION=true`, `XDG_CONFIG_HOME=/state`,
`REVIEWER_OPENAI_AUTH=subscription`, `REVIEWER_PROVIDER=openai` and
`REVIEWER_ROUTE_BY_AUTHOR=false`. Leave the exclusive flag unset on existing
deployments. Supply `REVIEWER_EXPECTED_SUBJECT` only to the one-shot enroll
command from a separate trusted account record. It must match the signed
OpenAI subject exactly. Keep it out of logs and source control. Do not
supply model API keys or mount a host login. See [local enrollment](README.md#one-private-local-minikube-enrollment)
for storage, ownership, consent and rollback instructions.
