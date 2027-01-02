# minsky-reviewer

Standalone webhook service that posts adversarial PR reviews as a separate GitHub App identity. Implements the Chinese-wall review architecture described in the [Structural Review position paper](https://www.notion.so/34a937f03cb481b38babf9b676f2f168).

> **Where it runs now:** since 2026-12-22 the live reviewer runs on the operator's Mac, in the local
> Minikube cluster, and GitHub reaches it through a Tailscale Funnel URL. `deploy.config.ts` declares
> this as a `local` target. **A merged change does not arrive by itself.** GitHub builds an image
> after the merge, and only `deploy/minikube/deploy.ts --service reviewer` brings it into the cluster
> ([how](../../deploy/minikube/DEPLOY.md)). The Local production chat runs that command, so tell it
> after you merge a reviewer change. Until then `deployment_wait-for-latest` answers that the deploy
> is pending. The tray app and the Railway deployment described below are ways back, and neither runs
> the reviewer now.

## Architecture

```
GitHub PR opened / synchronized / reopened / marked ready for review
    ↓ webhook (signed)
Railway-hosted service (stateless, this package)
    ├─ Verify webhook signature (X-Hub-Signature-256)
    ├─ Fetch PR diff + task spec (reviewer App token)
    ├─ Tier check (skip Tier 1, gate Tier 2, require Tier 3)
    ├─ Run adversarial review prompt on different-provider model
    └─ Post review as minsky-reviewer[bot]
```

**Levers engaged in v1:** context isolation, capability asymmetry, adversarial prompting, identity separation, model diversity (5/9).
**Deferred to Sprint B:** role specialization, ensemble voting.
**Deferred to Sprint C:** temporal separation, structural incentives.

## Setup (one-time)

1. Create the `minsky-reviewer` GitHub App manually at `github.com/settings/apps/new` with these permissions:

   - `pull-requests: write` — submit reviews
   - `contents: read` — fetch PR files and codebase
   - `metadata: read` — default
   - `checks: write` — publish findings and the separate approval check

   For the installed App, verify the existing checks grant and read-only contents
   permission before rollout. If either differs, stop and investigate. Do not expand
   permissions as part of deployment. Verify signed pull request and pull request
   review deliveries. Follow the [approval rollout](../../docs/pr-workflow.md#reviewer-approval-on-edobryminsky-main)
   before requiring the check on a protected branch.

2. Install the App on `edobry/minsky`
3. Save credentials to the repo deployment environment:
   - `MINSKY_REVIEWER_APP_ID` — numeric App ID
   - `MINSKY_REVIEWER_PRIVATE_KEY` — PEM contents (Railway variable, multi-line)
   - `MINSKY_REVIEWER_INSTALLATION_ID` — numeric installation ID
   - `MINSKY_REVIEWER_WEBHOOK_SECRET` — webhook shared secret (generate with `openssl rand -hex 32`)
4. Pick a reviewer model provider:
   - `REVIEWER_PROVIDER=openai` + `OPENAI_API_KEY` (recommended, GPT-5)
     - Or, in place of the API key, `REVIEWER_OPENAI_AUTH=subscription` to run on a ChatGPT plan
       (see [OpenAI on a ChatGPT plan](#openai-on-a-chatgpt-plan)).
   - `REVIEWER_PROVIDER=google` + `GOOGLE_AI_API_KEY` (Gemini 2.5 Pro)
     - Or, in place of the API key, `REVIEWER_GOOGLE_AUTH=subscription` to run on the signed-in `agy` CLI.
   - `REVIEWER_PROVIDER=grok` + `REVIEWER_GROK_AUTH=subscription` to run on the signed-in `grok` CLI. `XAI_API_KEY` is metered and is not a reviewer auth path.
   - `REVIEWER_PROVIDER=anthropic` + `ANTHROPIC_API_KEY` (fallback only — same family as implementer, captures context-isolation benefit only; the service will log a degraded-config warning at startup when this is selected)
     - Or, in place of the API key, `REVIEWER_ANTHROPIC_AUTH=subscription` to run on a Claude plan
       through the `claude` CLI (see [Claude on a Claude plan](#claude-on-a-claude-plan)).
5. Deploy to Railway (see `DEPLOY.md`)
6. Register webhook in the `minsky-reviewer` App settings:
   - URL: `https://<railway-service>.up.railway.app/webhook`
   - Events: `Pull request`, `Pull request review`, `Issue comments`
   - Secret: the same secret as `MINSKY_REVIEWER_WEBHOOK_SECRET`

## Local development

The reviewer can run on a workstation against the same Postgres Minsky uses, with GitHub's webhooks
reaching it through any public HTTPS tunnel. Running it locally does not alter the Railway
deployment; pointing the App's webhook back at Railway restores that path.

**Prerequisites:** a working Minsky config (`persistence.postgres.connectionString`), a tunnel (see
below), and the reviewer App's credentials in the Minsky config dir (`~/.config/minsky/minsky-reviewer.json`
and `.pem`). The webhook secret is read from the Pulumi prod stack, so `pulumi whoami` must succeed.

```
cd services/reviewer
cp .env.local.example .env.local        # gitignored; Bun loads it automatically
bun scripts/local-start.ts              # resolve DB + creds, start server on PORT
bun scripts/local-start.ts --funnel     # same, and expose PORT via Tailscale Funnel
```

Run it this way only when neither the cluster nor the tray app runs the reviewer (see
[Running it under the tray app](#running-it-under-the-tray-app)). Beside the tray app's one the two
collide on `PORT`; beside the cluster's one it is a second reviewer on the same database.

`local-start.ts` takes the database URL from the Minsky config (the reviewer keeps its own tables
and migration ledger there, as it does on the hosted database) and resolves the App id,
installation id, private key and webhook secret without printing them. It also hands `mcp.auth.token`
from the Minsky config to the reviewer as `REVIEWER_RETRIGGER_TOKEN`, so that `reviewer.retrigger`
works against it (see [Programmatic retrigger](#programmatic-retrigger)). Without that token the
reviewer still starts, and prints that `POST /retrigger` is off.

At startup the reviewer applies its pending migrations to that database. If one of them is not on
`origin/main`, it changes nothing and exits with the reason in its log, unless the database is
[marked as a throwaway](../../docs/persistence-configuration.md#migration-safety-unmerged-migration-guard-mt2277).

**Choosing a tunnel.** The server does not know or care what is in front of it. A tunnel works if it
gives you:

- a public `https://` URL that forwards to `localhost:PORT`;
- the request body passed through byte-for-byte — the webhook signature is an HMAC over the raw
  body, so a relay that re-serializes the JSON breaks verification;
- preferably a stable URL, so the App's webhook does not need repointing on every restart.

[Tailscale Funnel](https://tailscale.com/kb/1223/funnel) is the one verified here, and `--funnel` is
a shortcut for `tailscale funnel --bg PORT`. The first run on a tailnet prints a consent link to
enable Funnel; open it once and re-run. To use something else (ngrok with a static domain, a named
Cloudflare Tunnel), start it yourself against `PORT`, run `local-start.ts` without `--funnel`, and
pass that tunnel's URL to `webhook-url` below.

**Pointing GitHub at the local instance** (dry run first; `--execute` applies):

```
bun scripts/local-start.ts webhook-url                                              # show current
bun scripts/local-start.ts webhook-url https://<public-host>/webhook --execute
```

This changes the App's webhook URL only (`PATCH /app/hook/config` with the App's own JWT); the
secret is untouched. To return to Railway, run the same command with the Railway URL.

Check it: `curl https://<public-host>/health` returns `"service":"minsky-reviewer"`.

### OpenAI on a ChatGPT plan

With `REVIEWER_OPENAI_AUTH=subscription` the OpenAI provider uses a ChatGPT plan's usage through
OpenAI's "Sign in with ChatGPT" flow, and `OPENAI_API_KEY` is not read. The default,
`REVIEWER_OPENAI_AUTH=api-key`, is metered API usage.

```
bun scripts/openai-subscription.ts login     # one-time browser sign-in
bun scripts/openai-subscription.ts models    # models the plan offers
```

`login` opens a browser, listens on `http://127.0.0.1:1455/auth/callback`, and writes tokens to
`reviewer-siwc.json` in the Minsky config dir with mode 0600. The service refreshes the access token
as needed and saves the new refresh token each time, so the sign-in lasts as long as the reviewer
runs at least once every 30 days. Revoke it from ChatGPT's settings.

Set `REVIEWER_MODEL` to a model from `models`; the plan does not offer every API model.

What differs from API-key mode:

- Requests go to the Responses API, streamed, and are not stored by OpenAI.
- `max_completion_tokens` and `prompt_cache_retention` are not sent; the route rejects both.
- Reasoning from one tool round is not carried into the next.
- Each review model call is one session, as the Codex CLI does it: every request carries the same
  random id as the `session-id` header and as `prompt_cache_key`, and once a response returns an
  `x-codex-turn-state` token, every later request of that call replays it. (In API-key mode the
  cache key is shared by all reviews instead.) The first response of each call logs
  `openai.subscription_session` with whether it carried a token. Sending these raises the cached
  share of input tokens on the plan. Measured on local reviews, without and with them (the
  with-figures rest on 5 reviews per model, so treat them as early): `gpt-6.2-sol` 8.1% of input
  cached (66 reviews) to 59.0%; `gpt-6.1-terra` 56.7% (54 reviews) to 80.0%. Why caching is low
  without them is not established.
- `review_timing.cost_usd` is null: a plan run has no per-token price. Token counts are recorded.
- The plan has a usage limit shared with other ChatGPT use. When it is exhausted the review fails
  with `SubscriptionUsageLimitError`; it is not retried, because waiting does not restore the
  allowance.
- Transient failures are retried up to twice, by the same rules the OpenAI SDK applies in API-key
  mode: no response (including a connection dropped mid-stream), 408, 409, 429 and 5xx. The wait is
  what the server asks for when that is under a minute, otherwise 0.5s doubling to 8s. Each retry
  logs `openai.subscription_retry`.
- A 401 triggers one token refresh and one resend, separate from the retries above.
- A stream that arrives with HTTP 200 and then reports a failure is not retried.

### One private local Minikube enrollment

Use this opt-in path for a dedicated local Reviewer deployment. Leave the
credential-free rehearsal profile unchanged. The browser authorizes a new
Reviewer grant. The pod performs the code exchange, saves the result and
renews it. Never copy a Mac login cache or put tokens in a manifest, command
argument, log or port-forward URL.

Use the same non-root UID (10001) for the command and service, with a dedicated
trusted local POSIX volume at `/state`. Require reliable SQLite locks and atomic
rename. Restrict volume access to these processes and trusted cluster operators.
The grant is plaintext on disk at `/state/minsky/reviewer-siwc.json` (0600,
directory 0700). The sibling `.owner.sqlite` lock requires every writer to
participate. Never delete the lock to recover ownership, mix older binaries,
share a writable parent with other applications or assume a single replica
prevents two writers. Protect snapshots like credentials.

Use these settings on both the one-shot pod and server, with no model API keys.

```text
REVIEWER_EXCLUSIVE_SUBSCRIPTION=true
XDG_CONFIG_HOME=/state
REVIEWER_PROVIDER=openai
REVIEWER_OPENAI_AUTH=subscription
REVIEWER_ROUTE_BY_AUTHOR=false
```

The server, but not the one-shot pod, may instead use `REVIEWER_ROUTE_BY_AUTHOR=true` together
with `REVIEWER_ANTHROPIC_AUTH=subscription`. Reviews then run on two plans, still without any
key. Claude's sign-in is `CLAUDE_CODE_OAUTH_TOKEN` in the environment. Without it, or without
the `claude` program on its `PATH`, every review runs with ChatGPT and the server says so when
it starts. See `deploy/minikube/CLAUDE-SIGN-IN.md`.

1. Stop the server and confirm there is no other owner. Use a one-shot pod with
   restart policy Never. Give it no database, GitHub, host or Kubernetes
   credentials. Allow DNS and verified HTTPS to auth.openai.com. Only `verify`
   also needs api.openai.com. Choose the operation before starting the pod.
   For strict `enroll` only, supply the expected OpenAI subject in
   `REVIEWER_EXPECTED_SUBJECT` from an independent verified account record.
   Keep that identifier private. Do not derive it from the callback, use an
   email address as a substitute, or copy any Mac login. If unavailable, stop
   strict enrollment. An account mismatch rejects the attempt and
   triggers best-effort revocation. Run from the image working directory.

   ```bash
   bun run services/reviewer/src/subscription-enrollment.ts enroll
   ```

   For a **new** registration without a known subject, the separate `link`
   operation requires an authorized operator present for the whole sign-in.
   To reauthorize a previously linked registration after confirmed revocation,
   use `reconnect` with its retained pin and no grant. It reuses the issued
   client and host and checks the verified issuer, audience, subject and nonce.
   Both commands reject a configured expected subject. Never switch modes
   automatically after a failed identity check.

2. For a first link on a Mac use the launcher below and skip manual forwarding.
   For manual operation, forward only 127.0.0.1 port 1455 to the same port on this pod through the
   private context. Abort on conflict. Open http://127.0.0.1:1455/login locally
   within eight minutes. Approve only the intended account and application.
   Never publish the callback or capture browser traffic. Close the forward
   when the attempt ends. SIGTERM closes admission and allows an already
   accepted exchange to settle. A pending first-link approval is cancelled.
   For `link`, personally choose the intended account and ChatGPT workspace on
   the provider page. After signature, issuer, audience, expiration, nonce,
   subject, plan scope and verified email checks, the callback displays the
   signed email. Check it against the intended account. Retrieve the single-use
   code from `/tmp/reviewer-confirmation` inside this exact one-shot pod using
   a private, unrecorded operator terminal. Never send it through chat, logs,
   arguments or a shared console. Type the intended email and code into the
   local form and explicitly confirm your workspace selection. Cancel on any
   doubt or if a private terminal or an unambiguous selection is unavailable.

   On a Mac, preview the first link from the repository root.

   ```bash
   bun deploy/minikube/reviewer-link.ts --kubeconfig /abs/private/kubeconfig --context C --namespace N --pod P --uid U
   ```

   Add `--execute` to open a private Terminal.app window. That window owns the port forward and
   opens the login page itself. Terminal.app does not inherit your shell
   environment, so pass the absolute path of one private kubeconfig (a regular
   file you own, mode 0600, not a symlink). Check that its current context matches C. All pod operations use that
   file plus `--context` and `--namespace`. The helper reads the code from
   the `subscription` container only.

   Start with nothing listening on 127.0.0.1:1455 and no forward of your own. An
   occupied port is refused, and an existing forward is never reused. The helper
   runs `kubectl port-forward pod/<pod> 1455:1455 --address=127.0.0.1` in the
   foreground, waits for that process to announce the exact loopback forward,
   rechecks the pod UID, confirms `/login` answers with a redirect, and only then
   opens the browser. Because that bind is exclusive, a second launch from
   another process fails instead of competing. The launcher waits a bounded time
   for the helper's browser-opened or failed report over a private status-only
   file. The report never carries the code. Opening Terminal is not treated as
   readiness.

   Everything aborts, and the forward is stopped, if the pod UID, phase, start
   time, running container command (it must be exactly the `link` command),
   context or eight-minute window differ, or if the forward, login check or
   browser fails. The helper rejects a malformed code and bounds every call by
   the time left. Pressing Enter clears the code from its window but keeps the
   forward until the pod ends or the window closes, so the confirmation can still
   complete. Ctrl-C, terminate and hangup clear the window and stop the forward
   immediately. The code is read only inside that window. Without a Mac or
   Terminal, use the manual steps above.

   [OpenAI binds the issued client to the selected workspace](https://developers.openai.com/siwc/token-sharing-open-source/sign-in).
   Neither email nor subject proves which workspace you selected. Reviewer
   relies on the operator to attest that first selection. It cannot detect a
   mistaken affirmative confirmation. The code binds the private operation to
   this browser attempt. No grant is published or model contacted while waiting.
   Check the pod's final exit status even if the browser acknowledged submission.
   A first link generates a new registration. Keep the service offline unless
   the private deployment and this consent path have been approved separately.

3. Run the same command with `verify` instead of `enroll` on the same volume.
   This checks plan catalog access and may rotate the grant. It cannot establish
   model availability or a successful review. Confirm the intended model, then
   stop the one-shot pod before starting the server. The server checks stored
   grant shape at startup. Require an independent subscription check before
   routing any traffic. An existing grant blocks new enrollment.
4. To retire the grant, pause traffic, drain and stop the service, then use
   `revoke` as the sole owner. It first replaces the usable grant with a
   synced revocation-only record. After remote confirmation it removes the
   record and syncs the directory. An interruption before removal leaves
   the record available to retry revocation, with serving disabled. If enrollment, storage, renewal or revocation fails, keep traffic
   stopped. Confirm access and revoke in ChatGPT settings if uncertain, including
   after interrupted exchanges. Resolve failed storage offline. Never enable an
   API-key fallback. For native rollback confirm the pod is stopped and restore
   native ownership with its independent sign-in. Do not transfer the grant.

A linked grant pins issuer, issued client, host and subject in the private
`/state/minsky/reviewer-registration.json` file (0600). This identity record
survives revocation so `reconnect` can validate the same registration. Keep it
private with the grant. It contains no bearer credentials. Loss or mismatch
requires offline reconciliation. Never restore an earlier credential snapshot
during database or binary rollback. A complete older snapshot may look valid
locally. Keep the latest volume under continuous custody or stop and reconcile.

Outside the first-link form the browser gets only a generic result. The listener
closes admission as soon as it accepts one callback. It lets that exchange
and cleanup settle, then allows up to two seconds to send the response.
On failure, check the command log for `stage` and `cleanup`. For example,
`token_http` means the token endpoint rejected the request, `signing_keys`
means key resolution failed and `subject` means the verified identity did
not match the expected subject. No raw response or identity is logged.
Cleanup is `confirmed` only after a successful revoke response. Treat
`unconfirmed` and `not_attempted` as unresolved. A lost response can leave a
remote grant even when there was no local token to revoke. Follow the
marker procedure below regardless of cleanup status.

Each enrollment publication and exclusive renewal creates and syncs `reviewer-siwc.json.renewing`
before exchanging an authorization code or sending a refresh request. It clears this marker only after syncing
the new grant or a revocation-only record. If the code exchange has an
unknown outcome, identity validation fails after exchange, or enrollment
publication fails, the marker prevents serving, enrollment and revocation
from that volume. This includes failed writes followed by successful remote
cleanup. Transport, provider or disk
failures can leave the outcome unknown. The running client then refuses
further model requests, and an existing marker blocks the next owner,
including the revoke command. Pause routing, stop the owner, disconnect
the registration in ChatGPT settings and verify disconnection. Retire
the dedicated state volume securely and enroll on fresh storage. Never
remove just the marker or rely on the old grant after a failed renewal.

With no marker, under the lock each command recovers one complete pending write from
any prior PID. If a canonical grant exists the registration must match. A
partial file, unsafe mode, multiple candidates or a conflicting registration
blocks startup and revocation. Revoke through account settings and reconcile
all local files offline in that case. A malformed or scope-downgraded renewal
cannot be served. The owner retires the cached access token and stores a
revocation-only record even when the response omits a replacement refresh
token. Run `revoke` with the service stopped and exclusive access to retire
the retained token and any replacement before removing
the record. If a remote request fails, retain the record for a retry. If
storage or the provider response failed before a record could be saved,
verify disconnection in ChatGPT settings before attempting a new login.

Live activation requires a separate disposable test of this exact enrollment
path, a plan-only stream and confirmed revocation. Earlier prototype
consent is insufficient.

### Claude on a Claude plan

With `REVIEWER_ANTHROPIC_AUTH=subscription` the Anthropic provider runs each review through the
`claude` CLI in print mode, under the operator's own Claude sign-in, and `ANTHROPIC_API_KEY` is not
read. The default, `REVIEWER_ANTHROPIC_AUTH=api-key`, is metered API usage.

Sign in once on the machine that runs the reviewer: run `claude` and use `/login`. For a machine
with no browser, `claude setup-token` prints a long-lived token; export it as
`CLAUDE_CODE_OAUTH_TOKEN` in the reviewer's environment. `REVIEWER_MODEL` takes any model name the
CLI accepts.

```
bun scripts/smoke-claude-cli-review.ts             # preview: says what it would run
bun scripts/smoke-claude-cli-review.ts --execute   # one real review of a sample diff, posts nothing
```

How a review runs:

- One CLI run per review, or per part of a large diff; parts run at the same time (see
  [Large changes are reviewed in parts](#large-changes-are-reviewed-in-parts)). The run returns a single object, constrained
  by a JSON schema, holding the findings, the spec verification, the documentation-impact assessment
  and the conclusion. Each part is validated and handled the same way as the OpenAI provider's
  output tool calls.
- A result that fails validation, or concludes REQUEST_CHANGES with no blocking finding, is sent
  back once with the reason. A second incoherent conclusion is accepted and flagged; a second
  invalid result fails the review.
- Runs use `--effort medium` unless `REVIEWER_CLAUDE_EFFORT` names another level (`low`, `medium`,
  `high`, `xhigh`, `max`). On one 32K-character diff: low took 55 seconds and about 2,800 output
  tokens, medium 147 seconds and about 8,200, the CLI's default 262 seconds and about 16,000.
- A review starts as soon as it is requested, however many are already running. Each has its own CLI
  process, temporary directory, file-tool listener and time limit.
- The reviewer has the same two read-only file tools as the OpenAI path, `read_file` and
  `list_directory` at the pull request's head commit (see [Tool access](#tool-access)). The CLI
  reaches them through a small MCP server that the reviewer starts for the run, and is granted
  those two tools only. A review may make at most 30 file-tool calls; further calls are answered
  with an instruction to conclude.

Isolation from the machine it runs on:

- The CLI runs in an empty temporary directory that is deleted afterwards, with built-in tools off
  (`--tools ""`), no settings files (`--setting-sources ""`), no MCP servers
  (`--strict-mcp-config`) and no saved session. `CLAUDE.md` files and project rules do not reach it.
- The CLI adds the signed-in account's email address to the model's context.
- The child process receives an allowlisted environment: `PATH`, `HOME`, locale and temp-dir
  variables, `USER`, `LOGNAME`, `SHELL`, the Claude config-dir variables and
  `CLAUDE_CODE_OAUTH_TOKEN`. The GitHub App key, the
  webhook secret, the database URL and `ANTHROPIC_API_KEY` are withheld.
- The system prompt is passed by a mode-0600 file and the review prompt on stdin, so neither appears
  in the process list.
- The listener that serves file-tool calls accepts only callers presenting a random secret minted
  for that review. The secret is written to a mode-0600 file in the run's temporary directory, read
  by the MCP server, and is not passed in any argument or environment variable.

What differs from API-key mode:

- `review_timing.cost_usd` is null. Token counts are recorded.
- The plan's usage limit is shared with the operator's other Claude use. A run that fails with HTTP
  429 or a usage-limit message raises `SubscriptionUsageLimitError` and is not retried. This
  detection has not yet been observed against a real limit.
- A run is stopped after 30 minutes. That is a backstop against a hung process, not a measured
  bound; a stopped run posts nothing.
- A run ends together with the Reviewer, also when the Reviewer is killed. It would otherwise use the
  plan for a review that nobody receives.
- Failed runs are not retried on the Claude plan. With per-pull-request routing on, a run that failed because the plan has no usage left or the sign-in was refused is tried on the OpenAI provider (see below).

### Choosing the reviewer per pull request

Set `REVIEWER_ROUTE_BY_AUTHOR=true` to pick the reviewer from the model family that wrote the change:

| Pull request written with | Reviewed by         | If that plan has no usage left             |
| ------------------------- | ------------------- | ------------------------------------------ |
| Claude                    | OpenAI              | Claude                                     |
| An OpenAI model           | Claude              | OpenAI                                     |
| Unknown                   | `REVIEWER_PROVIDER` | The other provider, then Gemini, then Grok |

Unset, every review uses `REVIEWER_PROVIDER`.

**How authorship is read.** From the `Co-Authored-By:` trailers of the pull request's commits, and nothing else. A trailer is a line in the last paragraph of a commit message, when every line of that paragraph is a trailer. A trailer naming Claude or an `@anthropic.com` address is Claude. One naming Codex, ChatGPT, OpenAI or a GPT model, or an `@openai.com` address, is OpenAI.

The pull request body is not read: telling an attribution line from a quoted example of one is unreliable, and a wrong read picks the wrong reviewer without any error. Trailers naming both families, or none, are unknown, and so is a pull request whose commit list cannot be fetched. The OpenAI markers have not been checked against a real Codex pull request; one whose commits carry none of them is treated as unknown.

**Which providers can be used.** A provider other than `REVIEWER_PROVIDER` is used only if it can run with what is already configured: its auth mode is `subscription`, or its API key (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`) is set. Gemini and Grok also need the `agy` and `grok` programs on `PATH`. Their models come from `REVIEWER_MODEL_GOOGLE` and `REVIEWER_MODEL_GROK`, defaulting to `gemini-4-neon-high` and `grok-4.7`. OpenAI and Anthropic models come from `REVIEWER_MODEL_OPENAI` or `REVIEWER_MODEL_ANTHROPIC`, defaulting to `gpt-5` and `claude-opus-5-6`. `REVIEWER_MODEL` still names the model for `REVIEWER_PROVIDER`, and `REVIEWER_EXPERIMENT_MODEL` applies only to reviews that run on `REVIEWER_PROVIDER`.

**Fallback.** When a subscription plan reports that it has no usage left, or Claude does not accept the sign-in or refuses access (HTTP 403), the review runs on the next provider. The review header says so, and says when the fallback reviewer is the same family as the author:

```
Reviewer: `minsky-reviewer[bot]` via `anthropic:claude-sonnet-4-6`
Tier: 2
Fallback reviewer: the openai plan had no usage left. Same model family as the author (anthropic).
```

When every usable provider is out of usage, no review is posted and the failure is reported like any other failed review. It is retried automatically only when the sweeper is on: with `SWEEPER_ENABLED=true` (it is off by default), the sweeper dispatches the head again on a later pass (every `SWEEPER_INTERVAL_MS`, 10 minutes by default), for as long as no plan has usage: such a try is not counted as a failed one ("A review that keeps failing" below). With the sweeper off, retrigger the review yourself (`/review`, or a new push). There is no separate deferred state and no reset-time schedule: the plans' limit errors do not say when usage returns. Only a usage limit or a refusal by Claude (HTTP 401 or 403, or no sign-in at all) triggers the fallback; any other error fails the review as before.

All attempts for one review run under a single in-flight marker and against the same fetched head, so a fallback cannot be overtaken by another review of that head.

Reviews on either plan are not queued: they start as soon as they are requested.

Each decision is logged as `reviewer_route_selected`, and each fallback as `reviewer_route_fallback`.

### Probes and graceful shutdown

Use `GET /health` for liveness and `GET /ready` for readiness. Both return 200 and
`service: "minsky-reviewer"` during normal operation. On shutdown `/ready` returns 503
while `/health` stays live. An `inflightCount` of zero means the reviewer has no pending
review work. It stays positive through verified admission and final writes.

**Stop: SIGTERM.** The process exits within `REVIEWER_STOP_LIMIT_SECONDS`, which `/health` reports as
`stopLimitSeconds`. Of that time the last part belongs to the drain below. During the rest it is on
hold: the running reviews finish, no other starts, and requests are accepted and recorded, so that
the next process starts them. A second SIGTERM begins the drain at once. Without the setting there is
no hold, only the drain. `scripts/local-start.ts` sets 2080 seconds: 30 minutes, as long as one Claude
review may take, and the drain. A supervisor that kills the process earlier cuts off reviews.

**Hold: SIGUSR2.** The same hold without the stop, for a rollout. The process stays up when its last
review has ended, so nothing is refused until it is replaced:

1. `kubectl exec <pod> -- sh -c 'kill -USR2 1'`. `/health` now says `"onHold": true`.
2. Wait until `inflightCount` on `/health` is 0.
3. Replace the pod. It exits at once on SIGTERM.

There is no way back from a hold. A process that nobody replaces begins a stop by itself after
`REVIEWER_STOP_LIMIT_SECONDS`, and its supervisor starts it again.

**Drain.** It ends a stop, and follows SIGINT and SIGHUP directly. New webhooks and authorized
retriggers receive 503. Background scans stop dispatching reviews. Already admitted work has one shared
`REVIEWER_DRAIN_TIMEOUT_MS` budget (default 280000 ms). Repeated signals do not reset it.
A timeout logs `shutdown_drain_complete` with `timedOut` set, interrupts active provider
processes and exits unsuccessfully. An interrupted webhook review may need boot recovery.
A rejected comment command needs manual redelivery.

For direct supervision, signal the service parent and let it finish. A signal to the whole process
group counts as two, because `local-start.ts` passes it on. Set the outer grace period above
`stopLimitSeconds`, for example `terminationGracePeriodSeconds: 300` for the default 280 seconds. The
native tray's current stop sequence differs as described below.

### Running it under the tray app

> **Not in use now.** The live reviewer is in the Minikube cluster (see the top of this page). This
> section describes the way back, which stays until 2027-01-05
> ([how to go back](../../deploy/minikube/MOVE.md)). Do not start or restart the native reviewer
> while the cluster's one runs.

When the tray runs it, it is the cockpit tray app's **Reviewer daemon** entry. The tray runs
`bun scripts/local-start.ts` from this directory and respawns it whenever it exits. Its output goes to
`~/.local/state/minsky/logs/reviewer-stdout.log` and `reviewer-stderr.log`.

- **New code is picked up without a restart by hand.** Once a minute the reviewer compares the
  checkout's HEAD with the commit it started on (`src/staleness-exit.ts`). When HEAD has moved and
  the commits in between change a file the reviewer loads, it starts no more reviews, lets the
  running ones finish, shuts down gracefully and exits 0. The tray respawns a clean exit at once and
  does not count it as a crash, and the new process runs the updated checkout. What it loads is
  worked out from its imports, plus its migrations, its manifests and `bun.lock`
  ([Which files restart a local service](../../docs/deployment-platforms.md#which-files-restart-a-local-service)).
  The check after a merge names the reviewer by the same rule, so a merge that has to be verified
  against it also restarts it, and a test-only merge does neither. The log lines are `staleness_exit.pending`
  and `staleness_exit.exiting`. So after a merge the only step is updating the checkout. A merge
  that changes dependencies still needs `bun install` there. Set `REVIEWER_DISABLE_STALENESS_EXIT=1`
  to turn this off, for example for a hand-run instance that nothing would respawn. An instance that
  did not start from a git checkout never does it.
- **Reviews asked for while it waits** are left to the next process, which starts them together.
  After verifying the signature and admitting a webhook, the Reviewer checks for comments on
  ordinary issues. If it recognizes one, it returns HTTP 200 and logs `webhook_skipped_issue_comment`
  without storing a receipt. Other admitted deliveries, including PR comments, still go through
  the usual receipt process when the database is configured.
  When it saves a `/review` request on a PR or a call to `/retrigger` for the next process,
  it logs `review_left_to_next_process`. The wait ends with the last running review, after 30
  minutes at the latest, which is as long as one Claude run may take. Then the usual drain follows.
- **Restart by hand**, when you want one anyway: tray menu →
  **Reviewer daemon → Restart**. Stop and Restart wait until no review is in flight (`inflightCount`
  on `/health` reads 0), for at most 290 seconds. The menu status stays "running" during that wait.
  This is a **pre-stop** wait. Trays with native drain support then signal the launcher and
  allow 300 seconds for exit, including on menu Quit. Older builds can kill the launcher
  immediately and escalate after two seconds. Reviews still start during the pre-stop wait, and a
  Claude review can take longer than both limits. The next process starts one that was cut off again.
- **Do not** kill the process and run `local-start.ts` yourself. The tray respawns it and takes the
  port, and a kill skips the in-flight wait.
- **Quitting the tray** skips the pre-stop wait. On a tray with native drain support, a review
  normally finishes before the tray exits. After a timeout or interruption, boot recovery or the
  open-PR sweeper can pick it up again.
- **Tailscale Funnel** is not started by the tray (it runs `local-start.ts` without `--funnel`). The
  Funnel configuration lives in `tailscaled` and persists on its own; set it up once with
  `tailscale funnel --bg 3000`.
- **The old launchd job** `local.minsky.reviewer` is removed automatically the first time the tray
  brings the reviewer up, so the two never contend for the port.

## Which plans and keys it uses

At start the service logs `reviewer.ai_routes` and writes the same list to `reviewer-ai-routes.json` in Minsky's state folder (`$XDG_STATE_HOME/minsky`, else `~/.local/state/minsky`), readable by its owner only:

```json
{
  "startedAt": "2026-12-22T20:00:00.000Z",
  "pid": 12345,
  "aiRoutes": [
    { "provider": "openai", "paidBy": "plan", "signIn": "reviewer-chatgpt" },
    { "provider": "anthropic", "paidBy": "plan", "signIn": "claude-code" }
  ]
}
```

`pid` lets a reader check that the service that wrote the file is still running. There is one entry for each route a review can run on, in the order they are tried when the author's model family is unknown. `paidBy` is `plan` or `key`. `signIn` is `reviewer-chatgpt` (the service's own ChatGPT sign-in file), `claude-code` (the normal Claude Code sign-in), `claude-token` (`CLAUDE_CODE_OAUTH_TOKEN` is set), `claude-other-config` (`CLAUDE_CONFIG_DIR` is set) or `api-key`. A ChatGPT route whose sign-in file is missing at start is left out. The list holds no token, email or account id, and nothing derived from one. A failed write is logged as `reviewer.ai_routes_report_failed` and does not stop the start. `/health` does not carry the list, because it can be reached from the internet.

## Tests

The reviewer's unit suite lives in `services/reviewer/src/*.test.ts` (~1235
tests). It is hermetic — no live GitHub/model credentials required — and runs
via this service's own `test` script:

```bash
# From services/reviewer/ — this service has its own node_modules
bun install
bun run test          # = bun test --preload ../../tests/setup.ts
```

Or from the repo root (single canonical invocation):

```bash
bun run test:reviewer  # = cd services/reviewer && bun run test
```

**CI status.** This suite runs on every PR as the
`Test (services/reviewer)` step in `.github/workflows/ci.yml`'s required
`build` job — a failing reviewer unit test fails the required check and blocks
merge. The root `bun run test` deliberately scopes its paths and does **not**
include `services/reviewer`, so this dedicated step is what gates the suite.

This is distinct from the **live harness scripts** under `scripts/`
(`seeded-bug-harness.ts`, `reviewer-benchmark.ts`, and the read-only
`verify-diff-scope-subset.ts` — see [Diff-scope subset probe](#diff-scope-subset-probe))
which must NOT run in CI —
see [Re-running the harness](#re-running-the-harness) → Notes. Those
consume real GitHub quota and create real PRs; the unit suite does neither.

## Tier activation

Tier 3 (agent-authored) requires review. Tier 2 (co-authored) runs only with `MINSKY_REVIEWER_TIER2_ENABLED=true`. Tier 1 (human-authored) skips review.

When persistence is configured, the reviewer reads the tier directly from Minsky's provenance service. It uses the base repository and PR number, for example `github.com/org/project#42`. A historical row keyed only by `42` cannot identify the repository and does not match.

If there is no usable stored tier, the reviewer looks for `<!-- minsky:tier=N -->` in the PR body, where N is 1, 2 or 3. Without a valid marker, a missing record, an unset tier or a lookup failure requires Tier 3 review when persistence is configured. Without persistence or a marker, Tier 2 behavior applies.

## Tool access

The reviewer exposes two read-only tools to the model during review so it can verify cross-file claims before reporting them as findings:

| Tool                   | Purpose                                                      |
| ---------------------- | ------------------------------------------------------------ |
| `read_file(path)`      | Read a file at the PR's HEAD ref.                            |
| `list_directory(path)` | List immediate children of a directory at the PR's HEAD ref. |

Both tools return a JSON envelope — see **Tool result envelope** below for the full schema (success/failure branches, `truncated`, `binary`, `not_found` sentinel).

Both tools use the `contents: read` permission the App already holds.

**Provider support:** OpenAI, and Anthropic in subscription mode. The reviewer runs a multi-turn completion loop — when the model returns tool calls, they are executed and results appended as messages, then the model is called again. Gemini and Anthropic fall back to the single-turn no-tools path and the service logs a warning (`Running review without tools: …`) so operators can see why tool verification is absent. In Anthropic subscription mode there is no loop in the reviewer: the `claude` CLI runs the turns itself and calls the tools over MCP; each call is forwarded to a listener in the reviewer process on 127.0.0.1, which executes it with the same code, per-call timeout and size limits as the OpenAI loop. The MCP server and the CLI never hold the GitHub token.

**Tool gating (two axes):**

- **Provider capability.** Tools are wired into the call when `REVIEWER_PROVIDER=openai`, or `REVIEWER_PROVIDER=anthropic` with `REVIEWER_ANTHROPIC_AUTH=subscription`. Other providers receive the no-tools system prompt, which explicitly tells the model to mark cross-file claims as `NEEDS VERIFICATION` instead of `BLOCKING`. With per-pull-request routing on, this is decided by the provider that actually runs the review, not by `REVIEWER_PROVIDER`.
- **Fork accessibility.** The App is installed on the base repo; it may not have read access to forks. For forked PRs the service runs a lightweight fork-access probe at review start — one `read_file` for `README.md`, falling back to `package.json`. If either resolves, tools are enabled on the fork; if both 403/404, tools are disabled and the no-tools prompt is used to avoid silent failures from tool calls the App can't complete.

**Iteration cap:** The loop runs at most 10 rounds. If the cap is hit, the model is given one final turn to produce a text response; if no text is produced, the review body contains a `[TOOL CAP REACHED]` notice. Because that final turn is passed no tools, only 9 rounds can carry a tool call — and `conclude_review` is a tool call, so it must be emitted by round 9 or a post-loop forced pass has to extract the verdict.

**Round budget signal:** After each round's tool results, the loop appends a `[TOOL BUDGET]` user message stating how many tool-capable rounds remain, escalating to explicit wrap-up guidance with two left. It is append-only — no earlier message is rewritten — so the OpenAI prompt-cache prefix stays valid. Its counterpart in the prompt is the "Your tool budget" section (tools-available path only), which grants explicit permission to conclude before the cap and requires any uncovered surface to be named in the `conclude_review` summary rather than passed over silently. Round count and whether the model concluded in-loop are surfaced on `ReviewOutput.toolLoop`; `services/reviewer/scripts/replay-round-budget.ts` replays PRs and reports them, with `--compare` for a before/after table.

**Behavioral contract:** The `buildCriticConstitution(toolsAvailable)` helper emits one of two system-prompt sections. When tools are available, the prompt instructs the model to call `read_file` / `list_directory` before making cross-file claims and to mark unverified claims `[NON-BLOCKING] NEEDS VERIFICATION`. When tools are NOT available (non-OpenAI provider or forked PR where the access probe failed), the prompt explicitly tells the model no tools are wired up and that all cross-file claims MUST be marked non-blocking with `NEEDS VERIFICATION` — never blocking.

**Verification-mode preamble:** `buildCriticConstitution` accepts a fourth parameter `priorReviewsPresent: boolean = false`. When the reviewer-worker detects that prior bot reviews already exist on this PR (R≥2 review), it passes `priorReviewsPresent=true`, which swaps the standard adversarial preamble for a verification-mode preamble. The verification preamble reframes the task from unbounded adversarial discovery to bounded verification of the prior round's fixes: new BLOCKING findings are legitimate only when (a) introduced by the fix commit itself, or (b) a critical correctness/security/data-loss issue R1 missed. Otherwise the event verdict defaults to APPROVE. The reframe targets the no-stopping-rule structural problem: the standard preamble's "find SOMETHING every round" framing is correct for R1 but produces bikeshedding at R8+ when the diff has shrunk and substantive issues are addressed. R1 reviews always use the standard preamble (the default is `false`). To validate it, replay historical multi-round PRs with the `replay-severity.ts` and `measure-calibration.ts` corpus-replay tooling.

**Path normalization (`normalizeContentPath`):** User-supplied paths are normalized before calling the Contents API: `.`, `./`, `/`, and empty all map to `""` (repo root); leading `./` is stripped; leading slashes (e.g. `/src/foo.ts` → `src/foo.ts`) are stripped; trailing slashes are stripped. This absorbs common LLM path conventions that would otherwise produce spurious 404s.

**Tool result envelope:** Every tool call returns a JSON envelope so the model can disambiguate success/failure and parse structured metadata:

- `read_file` on a text file → `{"ok": true, "content": string, "truncated": boolean}`. If GitHub's Contents API omits the bytes of a nonempty file, the Reviewer fetches the Git blob by SHA. If that lookup fails or returns incomplete bytes, the read fails. A missing blob does not mean the path was missing or the file was empty. A complete blob has `truncated: false`, even when the model sees only a window of the text. A partial snippet marked `truncated: true` requires `NEEDS VERIFICATION` for claims about the full file.
- `read_file` on a binary file → `{"ok": true, "content": "[BINARY FILE: N bytes, not decoded]", "truncated": boolean, "binary": true, "size": N}`. A NUL byte in the first 8 KB identifies binary content. The Reviewer reports the stored file size without decoding the bytes as text. A complete blob has `truncated: false` regardless of size. A partial snippet retains GitHub's `truncated: true` flag.
- `read_file` on a missing file → `{"ok": false, "error": "not_found"}`.
- `list_directory` on a directory → `{"ok": true, "entries": [{"name", "type"}, …]}` where `type` is one of `file`, `dir`, `symlink`, or `submodule`. The four types are passed through so the model can see symlinked configs and submodule references accurately.
- Unexpected errors on either tool → `{"ok": false, "error": "<message>"}`.

The envelope structurally disambiguates "missing file" from "file whose content happens to be the literal string `null`".

## Comment commands

The bot recognizes the following comment commands. Each must be the **entire first line** of the comment (whitespace-trimmed) — inline usage like `some text /review` is ignored.

| Command    | Effect                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------- |
| `/review`  | Trigger a fresh review on the PR's current HEAD                                                |
| `/resolve` | Resolve all unresolved bot-authored review threads and dismiss stale CHANGES_REQUESTED reviews |

Shared guards (apply to all commands):

- Only fires on comments attached to a PR (not plain issues)
- Only fires on **open**, non-draft PRs
- Only fires for collaborators (`COLLABORATOR`, `MEMBER`, or `OWNER` author association)

### `/review`

Triggers a fresh review on the PR's current HEAD. Duplicate prevention: `runReview` acquires an inflight marker keyed on PR + HEAD SHA, so rapid repeated `/review` comments coalesce at the review layer.

A `/review` request is stored before the pull request is read from GitHub. A failed read is tried
again for about two minutes. A request that is still unread then, or whose tries were cut off by a
restart, is read by the next start, within the age limit of boot recovery (one hour by default).
Nothing else reads it: without a restart in that time, write `/review` again.

### `/resolve`

Resolves all unresolved bot-authored review threads (via GraphQL `resolveReviewThread`) and dismisses bot-authored CHANGES_REQUESTED reviews (via REST `pulls.dismissReview`) so they no longer block the merge gate. Useful once the PR author has addressed findings and wants to clear the bot's outstanding state without waiting for a fresh review. Each operation is best-effort — a single failure logs but doesn't abort the rest. The status comment is updated with the resolve/dismiss counts.

### Programmatic retrigger

The service exposes `POST /retrigger` for agent-driven retriggers. It is
authenticated with the **Minsky MCP auth token** (`MINSKY_MCP_AUTH_TOKEN`) —
the operator->service credential operators already hold for the hosted Minsky
MCP endpoint, and which the reviewer service already has — **not** the webhook
HMAC secret. Operators therefore never need to obtain or store the
reviewer's webhook signing secret locally; that secret is sealed on the
reviewer service and used only for GitHub->reviewer webhook signature
verification.

The service takes the token from one of two variables:

- `REVIEWER_RETRIGGER_TOKEN` opens `/retrigger` and nothing else. `scripts/local-start.ts` sets it
  from `mcp.auth.token`. When both variables are set, `/retrigger` accepts only this one.
- `MINSKY_MCP_AUTH_TOKEN` is what a hosted reviewer uses. It also opens `/alert-test` and, together
  with `MINSKY_MCP_URL`, switches on calls to the MCP server and lets the adoption sweeper start.
  Do not set it locally just to make retriggers work.

```bash
curl -X POST https://<service>/retrigger \
  -H "Authorization: Bearer $MINSKY_MCP_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"pr": 42, "owner": "edobry", "repo": "minsky"}'
```

All three fields (`pr`, `owner`, `repo`) are required. Returns JSON `{ ok, pr, deliveryId }` on success, `{ error }` on failure. Returns `503` if the service itself has neither variable configured (fail-closed), `401` on a wrong/missing token.

The equivalent MCP command is `reviewer.retrigger`:

```
minsky reviewer retrigger --pr 42 --owner edobry --repo minsky
```

Resolves its target URL from `reviewer.url` (env override `MINSKY_REVIEWER_URL`,
hosted default otherwise) and its auth token from `mcp.auth.token` (env override
`MINSKY_MCP_AUTH_TOKEN`) through the standard Minsky config system.

## Which commit a review counts for

For pull requests to `edobry/minsky` targeting `main`, the worker pins each substantive review to the
commit it read. It sends that SHA as `commit_id` and puts it on the first line of the review
(`<!-- minsky-reviewed-head:... -->`). If the SHA is missing or invalid (it must be 40 lowercase
hexadecimal characters), the worker fails locally before sending the review to GitHub.

A later push can leave the same diff on a different commit. The merge check requires both the
approval's `commit_id` and its marker to match the current head. An older approval without a marker
cannot authorize a merge.

The sweeper, boot recovery and the summary of prior reviews use the marker to identify the reviewed
commit. They fall back to `commit_id` for older reviews without a marker.

The same pin applies to comments reporting empty output or a sanitizer error. If the commit
cannot be identified, the worker reports the error without posting a comment. A notice counts
for recovery on its original head only. Neither notice carries the substantive review heading,
so neither enters the next review's findings history.

## PR status comment

The reviewer bot maintains a persistent status comment on each PR that updates through the review lifecycle. The comment is identified by a hidden HTML marker (`<!-- minsky-reviewer-status -->`) and is updated in-place across review rounds.

### Lifecycle states

| State           | When                                   | Example                                                            |
| --------------- | -------------------------------------- | ------------------------------------------------------------------ |
| **Pending**     | Webhook received, before review starts | "Review requested — awaiting processing"                           |
| **In progress** | Review worker started                  | "Review in progress..."                                            |
| **Completed**   | Review posted                          | Verdict, finding count, review link, model/token/duration metadata |
| **Error**       | Review failed                          | Generic error message with `/review` retry hint                    |
| **Skipped**     | Routing decided to skip                | Sanitized skip reason (e.g., tier routing)                         |
| **Size limit**  | No reviewable diff for this commit     | Review skipped — split the PR or review it locally                 |

The size notice has no `/review` retry hint. Reviewer checks the current commit before writing the
comment. The `minsky-reviewer/findings` check still **fails** on the commit it examined. Approval still requires a
completed review.

### Completed state format

```
## Minsky Reviewer Status

**Verdict:** CHANGES_REQUESTED — 2 blocking finding(s)
**Review:** [View review](#pullrequestreview-12345)
**Model:** openai/gpt-5 | **Tokens:** 95K prompt, 4K completion | **Duration:** 47s
**Mode:** standard

### Commands
- `/review` — request a fresh review
```

### Persistence

The status comment uses a marker-based approach — no database migration required. On each update, the bot searches its own comments for the `<!-- minsky-reviewer-status -->` marker (paginating through up to 1000 comments). If found, the existing comment is updated in-place; otherwise a new comment is created.

### Error sanitization

Error and skip reasons are sanitized before posting to the PR. Only recognized safe patterns (tier routing, timeout, draft skip) pass through; unrecognized errors show a generic "an internal error occurred" message. Detailed errors remain in the service logs.

### Draft PRs

Draft PRs are skipped at all entry points — webhook handler, `/review` comment command, and `/retrigger` endpoint. No status comment is created for draft PRs. Marking a draft ready for review triggers a review of its current commit without requiring another push.

## Waiting reviews after a restart

A restart leaves reviews unfinished. Two mechanisms start them again, both as soon as the new
process is up, and both start everything they find at once:

- **Boot recovery** (`src/boot-recovery.ts`) reads the pull request webhooks of the last hour that
  have no outcome yet. It also reads the unfinished stored requests: every `/review`, and a
  `/retrigger` that was made while the Reviewer was on hold. The row limit (`REVIEWER_BOOT_RECOVERY_MAX_ROWS`, 20
  by default) applies to the other rows only. The age limit (`REVIEWER_BOOT_RECOVERY_MAX_AGE_MS`,
  one hour by default) applies to stored requests too. A request that cannot be stored during a hold is
  reviewed at once by the process on hold.
- **The sweeper** (`src/sweeper.ts`, on with `SWEEPER_ENABLED=true`) looks for open pull requests
  whose head has no review, at boot and every `SWEEPER_INTERVAL_MS`. It finds the ones that no
  webhook record names as well.

When GitHub refuses a whole diff for size, Reviewer tries to rebuild it from the files' patches.
If the file list exceeds the safety cap or contains no usable patch, the first confirmed refusal
stops automatic retries for that repository, PR and commit. A new commit is eligible again.
A failed file listing leaves the review retryable. If the database cannot save the refusal, a
later sweep may try again.

Right before a review starts, both check that the pull request is still open, still has that head
and has no review of it. The in-flight marker keeps the two, and an old process that still runs, from
reviewing one head twice. When a sweep meets a review of another process, it checks every 15 seconds
whether that process is done with it, and starts the review if it ended without a result. Boot
recovery runs once and does not check again, so with the sweeper off such a review is lost.

`bun scripts/verify-reviewer-restart.ts` (from the repo root, needs Docker) replays this with real
Reviewer processes, a throwaway database, a fake GitHub and a fake `claude`.

## In-flight marker: the current acquisition contract

Concurrent review attempts for the same `(owner, repo, pr_number, head_sha)` arbitrate through a
row in `reviewer_inflight_reviews`. The row's `holder` column names the process that holds it: the
machine or container, the process id and the start time (`src/marker-holder.ts`). A new review of
that head is refused while the marker is valid, and takes a void marker over:

| The process that holds the marker   | The marker is void                                 |
| ----------------------------------- | -------------------------------------------------- |
| has ended                           | at once                                            |
| is this process                     | after its review ended, when the lease has run out |
| is another running process here     | 30 minutes after the lease ran out                 |
| runs elsewhere, or was not recorded | when the lease has run out                         |

So a Reviewer that crashes or is replaced on the same machine leaves nothing to wait for, and a
review whose renewal is late, because the machine is overloaded or was asleep, is not started a
second time. A process in another container cannot be checked. There the lease decides.

**This section, together with the module docblock in `src/inflight-marker.ts`, is the contract.**
The header comment in `migrations/pg/0002_inflight_reviews.sql` describes
`ON CONFLICT ... DO NOTHING`: that is the shape the migration created, not the acquisition logic
the service runs.

Void markers are dealt with at **two** points, and both are load-bearing: acquire-time makes a
marker left by an ended process recoverable by the next caller, whichever entry point that is;
`pruneStaleMarkers`, run by the sweeper at the top of each cycle, reclaims rows for PRs nobody
retriggers.

### The marker is a LEASE, not a fixed window

**A holder refreshes its own marker while it runs.** `startMarkerHeartbeat` pushes `expires_at` out
every **60s** (`MARKER_HEARTBEAT_INTERVAL_MS`) for as long as `runReview` is executing, and stops in
the same `finally` that releases the marker. A refresh that the database does not answer is tried
again at the next beat; only another owner of the row ends the heartbeat. The default TTL — **180s** — is
therefore _derived_: `interval x 3`, three missed beats, not a bound on how long a review may take.

**Why a lease rather than a longer TTL.** A review is a tool loop of up to `MAX_TOOL_ROUNDS` rounds,
each able to spend 120s plus a 120s retry, with an outer whole-review retry above that, so no fixed
window bounds how long a review runs. Takeover and long reviews also pull the TTL in opposite
directions — a dead holder's marker should expire _sooner_, a live holder's _later_. A heartbeat
serves both: a live holder never expires, and a dead one that cannot be checked is reclaimed in
180s.

**Operational note — `REVIEWER_INFLIGHT_MARKER_TTL_MS` is bounded below.** A value under
`MARKER_MIN_TTL_MS` (two heartbeat intervals, 120s) is **refused**, logged as
`inflight_marker.ttl_env_below_floor`, and the derived default is used instead. A sub-interval TTL
expires live holders between beats, which lets a second caller take over a running review and
produces duplicate reviews. Raising it is permitted and is also rarely what you want: it lengthens
the blocked-retrigger window and buys nothing, since the heartbeat — not the TTL — is what covers a
long review.

Watch `inflight_marker.heartbeat_ownership_lost`: it fires when a holder's refresh finds the row
already claimed by someone else, which means a lease lapsed anyway. It should be ~zero.

## Re-running the harness

Two scripts under `services/reviewer/scripts/` codify the acceptance tests for the reviewer service fidelity and latency:

| Script                  | Purpose                                                                                                                                             | Output                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `seeded-bug-harness.ts` | Fidelity: creates a real PR with a deliberate known-location bug, asserts the reviewer catches it with `CHANGES_REQUESTED` and a file:line citation | `scripts/seeded-bug-results.json`         |
| `reviewer-benchmark.ts` | Latency: measures end-to-end wall time for recent Tier-3 PRs                                                                                        | `scripts/reviewer-benchmark-results.json` |

### Prerequisites

```
bun install   # run from services/reviewer/ — this service has its own node_modules
```

### Required environment variables

| Variable       | Required by          | Notes                                                                                                                               |
| -------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_TOKEN` | Both scripts         | PAT or App-installation token. Harness needs `repo` write scope (branch + PR create/close/delete). Benchmark needs read-only scope. |
| `OWNER`        | Both (optional)      | GitHub owner. Defaults to `edobry`.                                                                                                 |
| `REPO`         | Both (optional)      | GitHub repository. Defaults to `minsky`.                                                                                            |
| `BASE_BRANCH`  | Harness (optional)   | Base branch for the seeded-bug PR. Defaults to `main`.                                                                              |
| `LIMIT`        | Benchmark (optional) | Number of Tier-3 samples to collect. Defaults to `3`.                                                                               |

### Running the harness

```bash
# From services/reviewer/
GITHUB_TOKEN=<your-token> bun scripts/seeded-bug-harness.ts
```

The harness creates a branch, opens a PR, polls for a `minsky-reviewer[bot]` review (up to 5 min), asserts the finding, writes results, then closes the PR and deletes the branch. Exit code 0 = passed, 1 = failed or timed out.

### Running the benchmark

```bash
# From services/reviewer/
GITHUB_TOKEN=<your-token> bun scripts/reviewer-benchmark.ts
```

The benchmark lists recent merged PRs, identifies Tier-3 ones by body marker or reviewer presence, computes latency from last commit time to first bot review, and writes structured stats. Exit code 0 = collected at least `LIMIT` samples, 1 = insufficient samples.

### Notes

- **Do not add these scripts to CI.** They consume real GitHub API quota, create real PRs (harness), and require live credentials. Run manually for baseline collection.
- The seeded-bug target directory (`scripts/__seeded_bug_targets__/`) is gitignored locally. Harness runs write files there but do not commit them; the remote branch is deleted by the harness in its cleanup step.
- Results files (`seeded-bug-results.json`, `reviewer-benchmark-results.json`) are written locally in the `scripts/` directory. Commit them manually if you want to checkpoint a baseline.

## Diff-scope subset probe

`scripts/verify-diff-scope-subset.ts` is a live, operator-run probe for the invariant that a
narrowed review scope never leaves the PR's own merge-base diff. It runs the **production**
`resolveDiffScope` against the **real** GitHub responses for PR #2587, where a merge-from-main
commit in the compare range turns a 6-file PR into a 157-file review surface that includes four
files the PR never touched.

**Do not add this script to CI.** Like the harness scripts above it consumes real GitHub API
quota and needs live credentials. It is read-only (no PRs created, no writes of any kind), which
makes it cheaper and safer than the harness — but "safe to run" is not "should run
automatically."

| Env var                      | Required | Purpose                                                               |
| ---------------------------- | -------- | --------------------------------------------------------------------- |
| `VERIFY_DIFF_SCOPE_RUN_LIVE` | yes      | Must be exactly `true`. Affirmative opt-in; checked BEFORE the token. |
| `GITHUB_TOKEN`               | yes      | Read-only scope is sufficient.                                        |

The opt-in is checked first **on purpose**: every GitHub Actions job carries a `GITHUB_TOKEN`, so
gating on the credential alone would let a future workflow pick this script up and spend API
calls without anyone choosing to. With the opt-in absent it exits 0 and prints a SKIP naming the
switch.

```bash
# From the repo root
VERIFY_DIFF_SCOPE_RUN_LIVE=true GITHUB_TOKEN=$(gh auth token) \
  bun services/reviewer/scripts/verify-diff-scope-subset.ts
```

Exit 0 with `"status": "PASS"` means both cases held; exit 1 prints a `failures` array naming the
case and check that broke.

**Why the repo/PR coordinates are pinned rather than env-parameterized.** The script's assertions
are _about that PR_: it checks that the compare range still contains four specific paths outside
the PR's own diff, that the range's merge base still equals its base, and that case A
resolves to the full-diff fallback while case B narrows to exactly one file. Those expectations
are meaningless against a different PR, so pointing the script elsewhere would not generalize it —
it would just make it fail. Treat the pinned SHAs as part of the fixture, not as configuration.

## Operator alerts

The alert path depends on whether Reviewer recorded a reason to stop retrying the commit.

### Path A — stopped retries

The sweeper reports repeated posting failures and confirmed size refusals through two channels.
For a size refusal, it sends the split or local review guidance once, even when an earlier posting
failure on the same commit already raised an alert. If the Ask fails, the next sweep retries the
notification without starting another review or posting a separate stop comment.

1. **On-cockpit (Phase 1, always on):** an operator-routed `coordination.notify` Ask is created and rendered on the cockpit `AsksPage`.
2. **Off-cockpit (Phase 2, opt-in):** an external alert sink pushes the same failure to a channel that reaches you when the cockpit isn't open (after-hours, weekend, mobile).

The external sink is **disabled by default**. It fails open — a sink error never crashes the sweep, and never affects the circuit-breaker dedup (which is gated on the cockpit-Ask outcome).

### Path B — pre-submission failures

Path B covers failures such as a provider outage, exhausted credits or a tool timeout. If repeated
failures cause the sweeper to give up on a commit, it also reports the stop through Path A.

The webhook and startup recovery record `failed_at_reviewer` through `recordReviewFailure` in
`failure-alert.ts`. When a confirmed size refusal has no saved size circuit, these paths and the
sweeper use the same fallback `coordination.notify` Ask. A sweep has no webhook delivery to update.
The running sweeper remembers each successful fallback for the same repository, PR and commit for
60 minutes. A failed Ask leaves the next sweep free to try again. Restarting Reviewer clears these
in-memory receipts. Once the size circuit is saved, Path A owns its notification.

**What you get, and how to read it:**

- **Title** — `Reviewer failed before submitting — PR #N (<error_class>)` for an isolated failure,
  or `Reviewer failing across N PRs — <error_class>` when the condition is repo-wide. The title is
  the triage signal: the second form means every review is failing, not one bad PR.
- **`metadata.errorClass`** — one of `provider_token_limit`, `provider_credits_exhausted`,
  `provider_unavailable`, `provider_timeout`, `github_diff_too_large`, `github_submit_rejected`,
  `tls_self_signed`, `network_socket_closed`, `unclassified`, `unclassified_empty`. Classes were
  derived from the measured population, which they name at ~95%. `unclassified_empty` is
  an octokit error with an empty `.message` — read the row's stack.
- **`metadata.occurrencesOnPr` / `.distinctPrsWithClass` / `.systemic` / `.windowMinutes`** — the
  aggregation facts, so a repeated condition is separable from a one-off without querying the DB.

**Which ones need you.** `provider_credits_exhausted` is operator-only (add credits).
`provider_unavailable` and `network_socket_closed` usually self-heal. `provider_token_limit`,
`github_diff_too_large` and `provider_timeout` are known recurring classes; the alert is telling
you the class is recurring, not that you must act now.

**Dedup, so the inbox stays usable.** One Ask per `(owner, repo, PR, error_class)` per 60 minutes;
and once a class is already systemic (≥3 distinct PRs in the window), later PRs hit by that same
class are suppressed rather than each producing their own Ask — the failure that _tips_ it over
alerts and says so. Replayed over the real 30-day corpus this turns 88 failures into 37 Asks.

This path is **on-cockpit only** — it does not push to the external sink. It is fail-open: an
alerting failure never affects the review.

**In-PR signal.** A review that throws publishes a failing `minsky-reviewer/findings` check run on
the PR head (ADR-030 channel 2). The status comment is updated in place and overwritten by the next
review, so if you are looking at a PR and wondering whether the reviewer ran, the check run is the
signal that survives.

**Verifying the classification and alert volume:** `scripts/replay-failure-alerting.ts` replays the
real historical failures through the shipped classifier and dedup rules and reports the class
distribution plus how many Asks the window would produce. Read-only — it writes nothing and creates
no Asks.

```bash
MINSKY_PERSISTENCE_POSTGRES_URL=... bun services/reviewer/scripts/replay-failure-alerting.ts --days 30
```

### Telegram (recommended) — Pulumi-native setup

The reviewer's env vars are owned by Pulumi (`infra/index.ts`); do NOT hand-edit them in the
Railway dashboard (drift). The setup flow keeps the token out of chat, shell history, and the
repo (it lives passphrase-encrypted in the gitignored `infra/Pulumi.prod.yaml`):

1. **Create the bot:** message [@BotFather](https://t.me/BotFather), send `/newbot`, follow the
   prompts, copy the token. Then **send your new bot any message** (required: Telegram only
   exposes a chat id after the user has messaged the bot — there is no lookup API).
2. **Store the token (masked prompt — value omitted on purpose):**

   ```bash
   pulumi -C infra config set --secret secrets:minsky-reviewer-telegram-bot-token
   ```

3. **Discover your chat id** (reads the token internally; prints only the id):

   ```bash
   bun scripts/reviewer-alerts/discover-chat-id.ts
   ```

4. **Enable on the stack** (per-stack opt-in — the chat id and enablement live in the
   gitignored `Pulumi.<stack>.yaml`, never in the shared IaC):

   ```bash
   pulumi -C infra config set reviewer-telegram-chat-id <discovered id>
   ```

   `infra/index.ts` declares `ALERT_SINK_TYPE` / `TELEGRAM_CHAT_ID` /
   `TELEGRAM_BOT_TOKEN` only when that config value is present. Then `pulumi up` from `infra/`.

5. **Verify** (sends one real message; PASS only on a 2xx from Telegram):

   ```bash
   bun scripts/reviewer-alerts/verify-send.ts <chat-id>
   ```

The Telegram sink posts via the Bot API `sendMessage` endpoint with a raw `fetch` — no SDK dependency. A future `MatrixAlertSink` will drop in behind the same `AlertSink` interface.

#### Fallback: manual env vars (non-Pulumi deployments only)

```bash
ALERT_SINK_TYPE=telegram
TELEGRAM_BOT_TOKEN=<bot token from @BotFather>
TELEGRAM_CHAT_ID=<your chat id>
```

Only for deployments whose env is not IaC-managed — on the Minsky production reviewer these
would be clobbered by the next `pulumi up`.

### Generic webhook

```bash
ALERT_SINK_TYPE=webhook
ALERT_SINK_URL=https://your-endpoint.example/alerts
ALERT_SINK_SECRET=<optional shared secret>   # sent as the x-alert-secret header
```

POSTs `{ severity, title, body }` as JSON.

### Verify the wiring

```bash
ALERT_SINK_TYPE=telegram TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... \
  bun services/reviewer/scripts/smoke-alert-sink.ts
```

Sends one test message through the configured sink (SKIPs gracefully when no sink is configured).

### Verify the DEPLOYED path (`POST /alert-test`)

`smoke-alert-sink.ts` above proves the sink works from **your laptop's** env. To prove the
**deployed** path — the service's own env config → its sink instance → Telegram → your phone —
without waiting for a real circuit-breaker trip, hit the authenticated `/alert-test` endpoint.
It calls the SAME sink instance the sweeper uses:

```bash
curl -X POST https://<service>/alert-test \
  -H "authorization: Bearer $MINSKY_MCP_AUTH_TOKEN"
```

Auth is the MCP auth token (`MINSKY_MCP_AUTH_TOKEN`). `REVIEWER_RETRIGGER_TOKEN` does not open this
route, so a reviewer started by `local-start.ts` answers 503 here. Responses:

- **200** `{ ok: true, sinkType, deliveryAttempted: true }` — the send path was invoked and
  accepted. Sinks are fail-open (`notify` never throws), so a 200 means "accepted by the sink
  path"; **confirm actual receipt on your phone**.
- **401** — missing or wrong bearer token.
- **503** `{ error: "alert-test auth not configured" }` — `MINSKY_MCP_AUTH_TOKEN` is unset on
  the service.
- **503** `{ error: "no alert sink configured", hint }` — `ALERT_SINK_TYPE` is unset/off (the
  hint names the env vars to set).

## Pre-migrated databases (`MINSKY_REVIEWER_MIGRATIONS=verify`)

Reviewer applies migrations at startup by default. For an operator-managed
database, set `MINSKY_REVIEWER_MIGRATIONS=verify` on the service. The startup
check reads `drizzle.__drizzle_migrations_reviewer` in ID order and compares
every hash and timestamp with the bundled journal. It also checks that the
expected public tables exist. Missing or inconsistent entries, unreadable
metadata and unknown modes stop startup before the HTTP listener opens. More
entries after the bundled ones are accepted and counted in the startup event: they come from a newer
build, and the older one has to start again when that build is taken back.
Table presence alone cannot prove that every column or grant is correct.

1. Test the release against a restored copy first. Back up the database and
   rehearse recovery before migrating. Use the release's
   `bun services/reviewer/scripts/migrate.ts` with a separate migration role.
2. Give the runtime role schema usage and journal read access alongside the
   application permissions. Set verify mode in the environment inherited by
   `scripts/local-start.ts` or the container. Verify the startup event
   `migrations_verified` and readiness before routing traffic.
3. A previous build starts in verify mode on a newer schema if the newer
   migrations left in place everything it uses. If an entry differs, keep
   traffic paused and use the rehearsed recovery plan, preserving newer
   writes. Never edit journal rows to force a match or elevate the
   application role.

`MINSKY_REVIEWER_MIGRATIONS=report` only counts pending migrations and starts anyway.
Its startup event is `migrations_reported`, never `migrations_verified`.
It is for the [trial start of a new version](../../deploy/minikube/DEPLOY.md), which
runs before they are applied. Do not serve traffic with it.

## Self-hosting

The service keeps no state on local disk that it needs back in API-key mode (the route list above is rewritten at each start), so any deployment target that supports Node.js webhooks works (Railway, Fly, Vercel Functions, Render). `REVIEWER_OPENAI_AUTH=subscription` is the exception: it reads and rewrites a token file on every refresh, so it needs a persistent, private, writable config directory and a single running instance. Railway is the documented default because webhooks are first-class and the AI-SaaS template matches the shape closely.

## Troubleshooting

### Review-scope feature flags

- `REVIEWER_INCREMENTAL_DIFF_ENABLED` (**on** in production) — on a re-review round
  (R>=2), show the model only the commits pushed since the last posted review instead of the whole
  PR diff again. The prior review's findings stay in the prompt and the file-reading tools still
  resolve at HEAD, so the round can still verify its own earlier BLOCKING findings. The base is the
  commit the prior review read (its marker, else GitHub's `commit_id`), so a force-push that orphans it produces a 404 rather than a
  silently-wrong range; that and any truncated or 5xx comparison fall back to the full diff
  (`reviewer.incremental_diff_fallback_full`). Turning it off sends the full diff on every round.
- `REVIEWER_DIFF_SCOPE_BOUNDED_ENABLED` (**off**) — separate and quality-affecting:
  additionally DOWNGRADES a BLOCKING finding to NON-BLOCKING when its file:line falls outside the
  reviewed scope. Independent of the flag above by design, so the cost lever can run without
  changing what the reviewer blocks on. When both are on, the downgrade pass bounds itself to the
  same narrowed diff the model was shown.

### Large changes are reviewed in parts

A change with more than 20 files, more than 2000 lines of diff, more than 300,000 characters of diff,
or one file with more than 150,000 of them, is split into parts of up to 20 files. Each part is one model call that sees only its own files.
The results are combined into one review, in the order of the parts.

If the final review exceeds GitHub’s limit of 65,536 characters, the reviewer posts a shorter
version and says so. It keeps the verdict, reviewer and commit markers, blocking locations and
summaries, and summaries of comments it could not attach to a line. It omits detailed explanations
and may shorten the evidence in the review metadata. There is no guaranteed public copy of the
full text. If the required findings and metadata still exceed the limit, the reviewer reports a
submission error before posting so that no blocker silently disappears.

- `REVIEWER_CHUNK_CONCURRENCY=3` — how many parts of one review run at the same time. A split review
  then takes about as long as its slowest part, as long as it has no more parts than this. `1` reviews
  the parts one after another. A value that is not a whole number above 0 is ignored: the default is
  used, and `reviewer.chunk_concurrency_invalid` is logged at startup.

With `REVIEWER_ANTHROPIC_AUTH=subscription` each part is its own `claude` process, so the host can see
this many processes for every review that is running.

When a part fails, no other part starts. The review waits for the parts that are already running and
then fails with the first error, or goes on to the next provider. The log line
`reviewer.chunked_review_start` carries the number of parts (`chunkCount`) and the limit in use
(`chunkConcurrency`).

### A second review for changes that can delete or migrate

**The Minikube chart enables the second review.** The service defaults to off. The chart sets
`REVIEWER_SECOND_REVIEW` to `"true"` in `deploy/minikube/reviewer-settings.ts`. This takes effect
when a compatible Reviewer starts with that setting. Each qualifying approval costs one more
full review. On 2026-12-22, 55 of the 289 merged pull requests matched the rule below.

When it is on, some changes are approved only after two reviews of the same commit. When a review is about to
approve and the diff is one the rule below names, the reviewer reviews the commit once more as if
for the first time: no earlier reviews in the prompt, the whole diff, the first-round instructions.
A later round mostly checks whether earlier findings are settled, so it rarely finds a new fault.
The second review looks for faults again.

Only the second review's verdict is posted, as one review. Its body begins with a line that says
it is the second review's verdict and which files made the rule name the change. A blocking
finding of the second review makes the verdict "changes requested", with the findings posted
like any others. A first review that already asks for changes is posted as it is, with no second
review.

**The rule** (`src/diff-risk.ts`, one function, `assessDiffRisk`) reads the diff only: file paths
and added lines. It never reads the title, the description or the labels. It names a change that
has any of these:

| Kind                                 | What it matches                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A file in a migration folder         | Any file under a folder named `migrations`, for example `packages/domain/src/storage/migrations/` and `services/reviewer/migrations/`, also when it is deleted or moved away                                                                                                                                                                                                                                         |
| SQL that drops, deletes or truncates | `DROP ...`, `ALTER TABLE ... DROP`, `TRUNCATE`, `DELETE FROM` (in capitals outside `.sql` files), and a Drizzle delete on a database handle (`db.delete(`, `tx.delete(`, `this.db.delete(`), also when the formatter put `.delete(table)` on the line after the handle                                                                                                                                               |
| A recursive deletion of files        | `rm -r` in any spelling, `find -delete`, `find -exec rm`, `xargs rm`, `git clean`, `rimraf`, `rmtree`, and `rm` / `rmSync` / `rmdir` with `recursive`                                                                                                                                                                                                                                                                |
| A script that changes live data      | In a script (`scripts/`, `deploy/`, a shell file, a workflow, a `Makefile`, `justfile`, `Dockerfile` or `package.json`): `psql`, `pg_restore`, `dropdb`, a migration run (`drizzle-kit`, the Drizzle migrator, `persistence migrate`, `supabase db push`), `UPDATE ... SET`, `INSERT INTO`, `kubectl delete`, `minikube delete`, `helm uninstall`, removing container volumes, and the `--execute` or `--apply` flag |

It does not read removed lines, lines that are only a comment, or test files (a test in a
migration folder is still named by its path). What a comment is depends on the file: `//`, `/*`
and `* ` in files with C-style comments, `--` in SQL, `#` elsewhere. So `*) rm -rf "$dir" ;;` in
a shell script is read: it is the default branch of a `case`. In a document (`.md`, `.mdx`,
`.mdc`, `.txt`, `.rst`) it reads only lines that are a command: inside a code fence that the diff
shows, indented by four spaces, or starting with `$ `. A sentence that mentions a dangerous command
is not named.

A moved file is read as what it is after the move, by its new path: a test or a document that
became a script is a script. The old path still counts for the migration folder, so a file moved
out of one is named. A path that git writes in quotes is read, and a file whose path cannot be read
from the diff has its lines read as a script's.

A dangerous change that the rule does not recognize gets one review, like any other change.

**Once per commit.** The posted review records the commit and the outcome in a marker at the start
of its text, right behind the line that names the reviewed commit where the submit writes one. A later review of the same commit, such as one requested by hand, reads it: if the
commit's second review approved, it is not run again, and the review says so. If it asked for
changes, a later approval of the same commit gets a new second review first. While a review runs,
the in-flight marker keeps the sweeper and a second delivery from starting another. After a restart
nothing has been posted yet, so the review starts again from the beginning.

**When the second review cannot run** (the plan has no usage left, the sign-in is refused, it runs
out of time after the usual one retry, the model returns nothing usable, or any other error):

- No review is posted, so the pull request is not approved.
- A failed `minsky-reviewer/findings` check explains why the second review could not run.
  If the provider rejects an API key or the account has run out of credit, the reviewer skips
  the comment when it recognizes that refusal before posting. Otherwise it posts one comment,
  "Second review did not run", with the reason and the unapproved commit. Later failures that
  call for a comment update the same one.
- When a review of a change the rule names is posted after that, whatever its verdict, the comment
  is changed to "Second review: no longer pending" with the commit and the verdict. A comment about
  an earlier commit stays as it is when the rule no longer names the change, and so does any such
  comment once the setting is switched off: switched off, the reviewer does not look for it.
- The sweeper starts the review again, up to a limit. It looks for a posted review of the head commit, finds none,
  and runs the review from the start: `startSweeper` → `runSweep` → `detectMissingReview` →
  `startMissingReviews` → `retriggerViaRunReview` → `runReview`. A new commit starts it as well.
- A second review that is stopped by a used-up plan does not move to the other plan within the same
  run. On the next sweep the whole review starts again: if the plan is still used up, the first
  review meets the limit, and with `REVIEWER_ROUTE_BY_AUTHOR=true` the review goes to the other plan.

The sweeper does not go on for ever: see "A review that keeps failing" below. Each of its tries
runs the first review again and, when that approves, the second. Switching the setting off ends that
as well: the next sweep then posts the first review's verdict. The "did not run" comment of that
commit stays, under that verdict.

An error after the second review's verdict is posted is a different case: the review is on the pull
request, so no comment and no failed check say otherwise. The error is logged on the
`reviewer.second_review` line as `failed_after_posting` and handled like the same error after any
other review.

**The setting.** `REVIEWER_SECOND_REVIEW` is read once at startup. `true`: on. `false`, unset or
empty: off. Any other value leaves it off and logs `reviewer.second_review_setting_invalid`.
To restore the service default in Minikube, set the value in
`deploy/minikube/reviewer-settings.ts` to `"false"` and deploy the reviewed change.

**Cost.** Each second review is one more full review of the whole diff, on top of the review that
approved (the figures for one review are under "Network-call timeouts" below). Every one logs a
line `reviewer.second_review` with the pull request, the head commit, the rule's reasons, the outcome
(`approved`, `changes-requested`, `comment` or `failed`) and the duration. Both reviews write a
`review_timing` row for the same commit and round.

### A review that keeps failing

The sweeper starts a commit's review again as long as none is posted, but only until 6 tries have
failed (`FAILED_REVIEW_LIMIT` in `src/failed-review.ts`, where the figures behind the number are).
With a sweep every 10 minutes that is a little under an hour.

**What counts:** a review whose model call failed or ran out of time, a review that returned nothing
usable, and a second review that could not run. Every start counts, whether a webhook, a `/review` or
the sweeper made it. A review that moves to another provider and succeeds there is not a failure.

**What does not:** a try that ends because the plan has no usage left, the provider refused the
sign-in, or the reviewer recognized a rejected API key or exhausted account credit. This applies
to both the first and second reviews. A confirmed size refusal has its own one-attempt limit
under Path A. Other GitHub read errors, shutdown interruptions and transient posting failures
such as a 502 do not count. A posting that GitHub refuses for good has its own limit of two in a row (Path A under
"Operator alerts"). With a failed review between them the two are not in a row, and then the limit of
6 tries of any kind ends it.

**What happens then.** The next sweep leaves the commit alone. It writes one comment on the pull
request that says the reviewer stopped, for which commit and why, creates one ask to the operator (and
an alert, when the external sink is on), and logs `sweeper.review_given_up` once with the pull request,
the commit, the number of tries and the last failure. The comment and the ask do not wait for each
other. One that cannot be written is tried again by the next sweep. A comment that somebody deletes is
written again while the commit stays the head without a review.

**To start it again:** a comment that says only `/review`. That is one more try; if it fails, the
commit stays given up. A new commit starts from zero, and a posted review clears the count.

**Limit: a used-up plan has no end here.** While no plan has usage left, or the sign-in is refused, the
sweeper starts each waiting review again every 10 minutes for as long as that lasts. Each such try is
refused before a review is paid. One case costs more: when the first review still gets through and only
the second is refused, that first review was paid.

The count is in the row of the commit in `reviewer_submission_failures`, so a restart does not lose
it. `error_class` there says what the last try failed of.

### Network-call timeouts

Outbound model and GitHub API calls are wrapped with `AbortController` timeouts. Without timeouts, a hung outbound call holds the worker open until the platform kills it (~30-60s on Railway, longer elsewhere); with them, you see the failure in service logs immediately and the sweeper re-triggers the review on its next pass.

**Defaults:**

- `REVIEWER_MODEL_TIMEOUT_MS=120000` — model API calls (OpenAI / Anthropic / Google). 120s per tool-loop round. Timing-out rounds are recovered by `callToolloopWithRetry`; a second retry layer in `callReviewerWithRetry` catches any that propagate. For scale: a clean review runs p50 99.6s / p95 244.7s, and a single completing tool-loop _round_ runs p50 7.7s / p99.9 105.0s.
- `REVIEWER_TOOLLOOP_RETRY_TIMEOUT_MS=120000` — retry ceiling when a tool-loop round times out. Matches the primary timeout. Tunable at call time without redeploy.
- `REVIEWER_TOOLLOOP_RETRY_ON_TIMEOUT=true` — enable/disable the per-round timeout retry. Default `"true"`.
- `REVIEWER_GITHUB_TIMEOUT_MS=30000` — GitHub REST and GraphQL calls. 30s is generous; happy-path GitHub calls return in <5s. Lower it if you want to surface GitHub-side latency faster.

**Validation:** timeout env vars must parse as positive integers. `0`, negative numbers, decimals, non-numeric strings, and whitespace-padded values are rejected at boot with a clear error pointing at the env var name. The reviewer will not start with malformed timeout config — by design, since silent NaN coercion would produce infinite waits, defeating the point.

**Observing timeouts:** when a call exceeds its budget, a structured-shape JSON log is emitted to stderr with `event: "timeout"`, the operation name (e.g. `openai.chat.completions.create.toolloop`, `github.pulls.listFiles`), the configured `timeoutMs`, and elapsed `durationMs`. Then a typed `TimeoutError` propagates through `runReview` where `callReviewerWithRetry` retries once. If the retry also fails, the error is caught by the detached-review handler in `server.ts` and logged as `review_error`. The webhook returns 200 immediately on receipt regardless (ack-immediate); the sweeper catches missed reviews on its next pass, so GitHub-level retry is not required here.

**Tuning advice:** start with the defaults, and for the model timeout specifically, do not change it at all — see the next subsection. Do not lower `reasoning_effort` to reduce model timeouts either: a timing-out round is not a round that ran long — it is one that returned nothing at all, so trimming reasoning budget would degrade review quality without reducing timeouts. If GitHub timeouts fire, check that the reviewer App's installation token is current and that you aren't rate-limited.

### The 120s model timeout is settled — do not tune it

`REVIEWER_MODEL_TIMEOUT_MS` stays configurable at boot and is deliberately not hard-coded — the knob
exists for an incident. It should not be tuned in normal operation: the remedy for a timed-out
round is the retry stack, not a different cap. The figures below are a baseline snapshot, not a
live signal.

**What the cap is doing, over 53,038 completing rounds:** p50 7.7s, p95 38.2s, p99 62.3s,
p99.9 105.0s, max 118.0s. Only 33 rounds (0.062%) exceed 110s.

- **Do not lower it.** It already sits above p99.9. Lowering it starts truncating real work, and a
  truncated round has already spent its reasoning tokens and must start over.
- **Do not raise it.** A round at the cap produced _nothing_, not something slow: every observed
  timeout is at `round=0`, before any round completes. More budget makes each failure longer and
  recovers nothing.
- **The retry layers are the remedy.** Baseline event-level recovery is 99.25% (133 of 134 timeout
  events). Recovered retries land in 2.7s–95.3s on a fresh connection: the connection is stuck,
  the work is not slow.
- **Bursts are expected.** Roughly one day in 13 carries ≥5 timeout events, and the retry stack
  absorbs them.

**Stall detection is not available as a config change.** A time-to-first-token or stream-idle
budget is what the failure shape points at, since a hung request emits zero bytes and could be
abandoned in seconds. But the tool loop calls `chat.completions.create` **non-streaming**, so no
byte arrives before the whole completion does and there is no first token to time. Adopting it
means converting the loop to streaming, alongside tool-call accumulation, the emission guards and
usage accounting. Migrating to the Responses API is a separate question: it is a **cost** lever,
justified by cache utilization rather than by timeouts.

**Revisit the cap if any of these hold over a rolling 30 days:** ≥2 `timeout-unrecovered` rows
(baseline: 1 in 103 days); event-level recovery below 95% (baseline 99.25%); or completing-round
p99.9 crossing 115s (baseline 105.0s), which is the one condition that would make the cap tight
against real work. The unrecovered case also pages on its own via `reviewer-pre-submit-failure/v1`.

### What watches those triggers

`timeout-regime-watch.ts` evaluates all three of the triggers above on a schedule. It reads
`review_timing` only — no Railway credentials, no external call — records every reading against its
threshold each cycle (`timeout_regime.cycle_complete`), and notifies through the alert sink at
`warn` only when one crosses, at most once per trigger per crossing.

**It is not an incident channel and deliberately does not page.** A crossed trigger means a
documented baseline moved, not that the reviewer is down, and the remedy is to revisit the
timeout decision above. The alert body says so in as many words.

| Variable                           | Default          | What it does                                                                                            |
| ---------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------- |
| `TIMEOUT_REGIME_WATCH_ENABLED`     | `false`          | Opt-in, matching the other non-urgent schedulers. Set `true` to start it.                               |
| `TIMEOUT_REGIME_WATCH_INTERVAL_MS` | `86400000` (24h) | Cycle cadence. The triggers are 30-day aggregates; they do not move hourly.                             |
| `TIMEOUT_REGIME_WATCH_WINDOW_DAYS` | `30`             | The rolling window the triggers are stated over.                                                        |
| `TIMEOUT_REGIME_WATCH_CAP_MS`      | `118000`         | Rounds at or above this are censored at the timeout cap, not measured, and are excluded from the p99.9. |
| `TIMEOUT_REGIME_MAX_UNRECOVERED`   | `2`              | Crossed at or above this many unrecovered events. Baseline: 1 in 103 days.                              |
| `TIMEOUT_REGIME_MIN_RECOVERY_BP`   | `9500`           | Crossed below this event-level recovery rate, in basis points (9500 = 95.00%). Baseline: 99.25%.        |
| `TIMEOUT_REGIME_MAX_P999_MS`       | `115000`         | Crossed above this completing-round p99.9. Baseline: 105.0s.                                            |

Every default is a measured value rather than a round number. **Known bound:** the
once-per-crossing suppression is in-process, so a redeploy re-arms it and a still-crossed trigger
notifies again on the next cycle. The `timeout_regime.trigger_crossed` log line carries
`suppressionScope: "process-local"` so a repeat can be correlated against a restart rather than
read as flapping.

## Running a model A/B on production traffic

`REVIEWER_EXPERIMENT_MODEL` runs a second model alongside the incumbent so the two can be compared. **Unset — the default — no experiment runs and every PR uses `REVIEWER_MODEL`.**

### How the split works

Even-numbered PRs are reviewed by `REVIEWER_EXPERIMENT_MODEL`; odd-numbered PRs keep `REVIEWER_MODEL`. Both arms occupy the same window, which is the whole point: a cohort comparison needs no time predicate, so week-to-week traffic shifts hit both arms equally instead of masquerading as a model effect.

With per-pull-request routing on (`REVIEWER_ROUTE_BY_AUTHOR=true`), the experiment applies only to reviews that run on `REVIEWER_PROVIDER`. A review routed or fallen back to the other provider uses that provider's model whatever the PR number, so with routing on a pull request's rounds are no longer guaranteed to stay in one arm.

- For per-review metrics (latency, tokens per review), add `and provider = '<REVIEWER_PROVIDER>'` to the query below.
- For whole-PR metrics (rounds to convergence, cost per converged PR), that filter is not enough: it would hide a round that ran on the other provider while keeping the PR in the cohort. Either run the experiment with routing off, or exclude every pull request that has any row on another provider:

  ```sql
  and not exists (
    select 1 from review_timing other
    where other.pr_owner = review_timing.pr_owner
      and other.pr_repo = review_timing.pr_repo
      and other.pr_number = review_timing.pr_number
      and other.provider <> '<REVIEWER_PROVIDER>'
  )
  ```

The unit is the **PR**, not the review. A PR is reviewed once per push (measured mean 1.94 rounds, max 13), and every round of one PR stays in the same arm (with per-pull-request routing off; see the note above for routing on) — otherwise `$/converged-PR` and rounds-to-convergence, the metrics this exists to produce, would be uncomputable. Assignment is recomputed from the PR number in each process rather than stored, so it survives restarts with nothing to keep in sync.

### Starting and stopping one

Set the env var and redeploy to start; unset it and redeploy to stop. Neither is a code change, and there is no in-between state — a review either finds the var set or it does not.

```bash
REVIEWER_EXPERIMENT_MODEL=gpt-5.6-luna   # even PRs on luna, odd on REVIEWER_MODEL
```

### The one way to get this wrong

**The candidate must belong to the same vendor as `REVIEWER_PROVIDER`.** Setting a `gpt-` model while the provider is `google` would send half of all reviews to the Google client with an OpenAI model string, failing every one of them.

The service refuses that rather than honouring it: a candidate that plainly belongs to another vendor is dropped, the incumbent is kept, and an `error`-level `reviewer_config_arm_rejected` log fires on every review. **Check for that log after starting an experiment** — a refused candidate means the experiment is not running and the corpus you are collecting is all-incumbent, which otherwise only surfaces as a one-armed cohort table weeks later. To change vendors, change `REVIEWER_PROVIDER` and `REVIEWER_MODEL` together instead.

An unrecognized model name is _not_ refused — the check only detects known foreign families, so a model that ships tomorrow is not blocked because nobody has added its prefix yet. That means a typo'd model name of the right vendor still reaches the API and fails there.

### Reading the results

The arm is recoverable from each `review_timing` row on its own, via `model` and `config_fingerprint`. No time predicate belongs in a cohort query:

```sql
select case when pr_number % 2 = 0 then 'candidate' else 'incumbent' end as arm,
       count(distinct (pr_owner||'/'||pr_repo||'#'||pr_number)) as prs,
       round(avg(iteration_index)::numeric,2)                   as avg_rounds,
       round(sum(cost_usd)::numeric,2)                          as spend
from review_timing group by 1;
```

**A noise floor, measured on this same query before any experiment ran** (an A/A test — both arms on `gpt-5`): rounds-to-convergence came out identical at 1.91 vs 1.91, while `$/PR` differed by ~10% ($0.797 vs $0.721) across 1,720 PRs. A cost difference smaller than that is noise, not effect.
