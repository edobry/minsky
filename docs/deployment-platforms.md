# Deployment-platform-aware MCP tools

This document describes Minsky's deployment-platform abstraction: how a project
declares its deployment target, the interface a platform adapter implements, and
the platform-neutral MCP tools agents call to observe deployments.

It is the reference for adapter authors. Railway is the v1 concrete adapter; the
same interface accepts Vercel, Cloudflare Pages, AWS Amplify, Fly.io, etc.

## Why platform-agnostic from day one

Minsky integrates with whatever deployment platform a project uses. The repo
this document lives in uses Railway, but Minsky is a project-framework tool and
the next project it lands in may use a different platform. Locking the
agent-facing surface to Railway-specific names (`railway_logs`, etc.) at v1 would
force a breaking rename when the second platform arrives.

The cost of designing platform-neutrally at v1 is one indirection level in the
adapter (registry lookup at tool call time). The benefit is that adding Vercel
or Cloudflare to a project is one file (`services/<svc>/deploy.config.ts`) plus
one adapter registration.

The pattern mirrors:

- `session_pr_wait-for-review` — encapsulates GitHub's webhook plumbing. Same
  shape for any Git host.
- `TaskBackend` — Markdown, JSON, GitHub Issues all implement the same domain
  interface.
- `PersistenceProvider` — SQL, in-memory, etc. all behind the same capability
  interface.

## Configuration

### Service-level, platform-agnostic declaration

Each service declares its deployment target in `services/<svc>/deploy.config.ts`.
The file is platform-agnostic in name and content. The `platform` field is a
discriminator; the rest of the file is the platform-specific config.

```ts
// services/minsky-mcp/deploy.config.ts
import { defineDeployment } from "@minsky/shared/deployment-config";

export default defineDeployment({
  platform: "railway",
  railway: {
    projectId: "0e054318-7e19-4489-8e1e-de787965161d",
    environmentId: "0289b171-1514-4540-ac93-19b30da3e2c0",
    serviceId: "a7c5195f-55de-472a-87e4-34e921a15171",
  },
});
```

For Railway services that already declare these IDs in `railway.config.ts`
(the env-var synthesizer), the `railway` block can re-import them
to avoid duplication:

```ts
import { defineDeployment } from "@minsky/shared/deployment-config";
import railwayConfig from "./railway.config";

export default defineDeployment({
  platform: "railway",
  railway: {
    projectId: railwayConfig.projectId,
    environmentId: railwayConfig.environmentId,
    serviceId: railwayConfig.serviceId,
  },
});
```

A hypothetical Vercel adapter would declare:

```ts
// services/<svc>/deploy.config.ts
import { defineDeployment } from "@minsky/shared/deployment-config";

export default defineDeployment({
  platform: "vercel",
  vercel: {
    projectId: "...",
    teamId: "...",
  },
});
```

### Why service-level, not project-level

A Minsky project may have multiple services on different platforms (e.g., a
Vercel-hosted SPA + a Railway-hosted API). Service-level config accommodates the
multi-platform case without restructuring. This repo now has several declared
services (`minsky-mcp`, `reviewer`, `cockpit`, `site`, `minsky-ops`); the file
exists alongside the existing `railway.config.ts` rather than replacing it.

### Service resolution

MCP tools accept an optional `service` argument. Resolution:

1. If `service` is passed, look up `services/<service>/deploy.config.ts`.
2. If `service` is omitted AND the project has exactly one `deploy.config.ts`,
   use it.
3. If `service` is omitted AND the project has multiple `deploy.config.ts`
   files, try two fallbacks before giving up:
   - a. A configured default: the `deployment.defaultService` config key
     (`minsky config set deployment.defaultService <name>` — reuses the
     existing config system, not a new subsystem).
   - b. Unambiguous runtime inference: if the process is itself running
     inside a Railway container, Railway's own `RAILWAY_SERVICE_ID` system
     variable is matched against each candidate's declared
     `railway.serviceId`. This is a platform ground-truth signal (not a
     guess) and naturally no-ops outside a Railway container.
   - If neither resolves, return a typed error (`AmbiguousDeploymentServiceError`)
     listing every available service name. `deployment_status` is the one
     exception: it answers with every declared service instead (see
     [`deployment_status`](#deployment_status)).

## Platform adapter interface

```ts
// src/domain/deployment/types.ts

export type PlatformName = "railway"; // v1 — extended by future adapters

export type DeploymentStatus =
  | "BUILDING"
  | "DEPLOYING"
  | "SUCCESS"
  | "FAILED"
  | "CANCELLED"
  | "CRASHED"
  | "UNKNOWN";

export interface DeploymentRecord {
  id: string;
  status: DeploymentStatus;
  commitHash: string | null;
  commitMessage: string | null;
  createdAt: string; // ISO8601
  finishedAt: string | null;
  durationMs: number | null;
  url: string | null; // deployment-specific URL if the platform exposes one
}

export type LogType = "build" | "deploy";

export interface LogLine {
  timestamp: string;
  severity: string; // platform-specific; "info" / "warn" / "error" common
  message: string;
}

export interface WaitForLatestOptions {
  /** Maximum time to block before giving up. Default 600s (10 min). */
  timeoutSeconds?: number;
  /** Poll interval. Default 10s. Adapter may ignore if it has a stream primitive. */
  pollIntervalSeconds?: number;
}

export interface DeploymentPlatformAdapter {
  /**
   * Block until the latest deployment for the configured service reaches a
   * terminal state (SUCCESS / FAILED / CANCELLED / CRASHED). Returns the
   * final record. Throws on timeout.
   */
  waitForLatestDeployment(options?: WaitForLatestOptions): Promise<DeploymentRecord>;

  /**
   * Read-only snapshot of the latest deployment. Does not block.
   */
  getLatestDeploymentStatus(): Promise<DeploymentRecord>;

  /**
   * Fetch logs for a specific deployment.
   */
  getDeploymentLogs(deploymentId: string, type: LogType, lines?: number): Promise<LogLine[]>;
}
```

### Status normalization

Each platform's native status set normalizes to the `DeploymentStatus` union.
Railway's `SUCCESS / FAILED / CRASHED / BUILDING / DEPLOYING / ERROR` maps as:

| Railway status | Normalized  |
| -------------- | ----------- |
| `SUCCESS`      | `SUCCESS`   |
| `FAILED`       | `FAILED`    |
| `CRASHED`      | `CRASHED`   |
| `BUILDING`     | `BUILDING`  |
| `DEPLOYING`    | `DEPLOYING` |
| `INITIALIZING` | `BUILDING`  |
| `WAITING`      | `BUILDING`  |
| `REMOVED`      | `CANCELLED` |
| `ERROR`        | `FAILED`    |
| _other_        | `UNKNOWN`   |

Adapters for other platforms map similarly. The agent-facing surface stays
neutral.

### Streaming logs out of scope for v1

`getDeploymentLogs` is block-and-return only. Streaming (`follow: true`) requires
an out-of-band notification path to deliver chunks to the agent's conversation
context; v1 does not provide one. v1 returns the last N lines (or all available)
in a single response.

## Adapter registry

```ts
// src/domain/deployment/registry.ts

export type AdapterFactory = (config: DeploymentConfig) => DeploymentPlatformAdapter;

const adapters = new Map<PlatformName, AdapterFactory>();

export function registerAdapter(name: PlatformName, factory: AdapterFactory): void {
  adapters.set(name, factory);
}

export function resolveAdapter(config: DeploymentConfig): DeploymentPlatformAdapter {
  const factory = adapters.get(config.platform);
  if (!factory) {
    throw new UnknownDeploymentPlatformError(config.platform, Array.from(adapters.keys()));
  }
  return factory(config);
}

export class UnknownDeploymentPlatformError extends Error {
  constructor(
    public readonly platform: string,
    public readonly registered: string[]
  ) {
    super(
      `Unknown deployment platform "${platform}". Registered: [${registered.join(", ") || "(none)"}]. ` +
        `Check services/<svc>/deploy.config.ts and ensure the adapter is registered.`
    );
    this.name = "UnknownDeploymentPlatformError";
  }
}
```

Adapters self-register at module load. The v1 `RailwayDeploymentAdapter` module's
top level calls `registerAdapter("railway", ...)`. No fallback or default
platform — explicit declaration in `deploy.config.ts` is required.

## MCP tool surface

Three platform-neutral tools, registered via the shared command registry.

**Naming convention.** Commands are registered with hierarchical dotted IDs
(e.g., `deployment.wait-for-latest`); the MCP bridge converts dots to
underscores on the wire (dashes are preserved). So the registry entry
`deployment.wait-for-latest` is invoked by agents as
`mcp__minsky__deployment_wait-for-latest`. This mirrors the existing pattern
(`session.pr.wait-for-review` → `mcp__minsky__session_pr_wait-for-review`).
The tool names below are the wire-form agents see.

### `deployment_wait-for-latest`

```
deployment_wait-for-latest(service?: string, timeoutSeconds?: number) -> DeploymentRecord
```

Blocks until the latest deployment for the (configured or specified) service
reaches a terminal state. Returns the final record. Throws on timeout. Throws
`UnknownDeploymentPlatformError` if the service's declared platform is
unregistered.

### `deployment_status`

```
deployment_status(service?: string, all?: boolean)
  -> DeploymentRecord
   | { services: Array<{ service: string; record: DeploymentRecord } | { service: string; error: string }> }
```

Read-only snapshot of the latest deployment. Does not block.

The result has two shapes, chosen by the arguments:

- **One record** when `service` is passed, or when it is omitted and
  [service resolution](#service-resolution) picks exactly one service (the only
  declared service, the configured default, or a `RAILWAY_SERVICE_ID` match).
  This is the original behavior and is unchanged.
- **Every declared service** as `{ services: [...] }` when `all: true` is
  passed, or when `service` is omitted, several services are declared, and
  resolution cannot pick one (the case that is `AmbiguousDeploymentServiceError`
  for the other tools). Each entry names its service and carries either that
  service's `record` or an `error` string. One service failing to report
  (missing credentials, a platform error, a broken config) does not fail the
  call.

Ambiguity is the only resolution failure that becomes a list. Any other one is
still an error. In particular, in a project that declares no service at all, a
call with no arguments fails with `NoDeploymentServicesError`, while
`all: true` returns `{ services: [] }`.

`service` and `all: true` together are rejected.

Only this tool falls back to the list. `deployment_wait-for-latest` and
`deployment_logs` act on one deployment, so for them an ambiguous target is
still `AmbiguousDeploymentServiceError`.

### `deployment_logs`

```
deployment_logs(deploymentId: string, type?: "build" | "deploy", lines?: number, service?: string) -> { lines: LogLine[] }
```

Fetches logs for the specified deployment. Defaults: `type = "build"`,
`lines = 100`.

## Railway adapter (v1)

### Implementation strategy

The existing `scripts/railway/{lib,status,logs}.ts` already implement direct
Railway GraphQL against `https://backboard.railway.com/graphql/v2` with auth
from `~/.railway/config.json`. The v1 adapter extracts and reuses these
primitives:

- `readRailwayToken` (auth) — reused as-is.
- `graphql<T>` helper — moves to `src/domain/deployment/railway/graphql-client.ts`.
- `SERVICE_DEPLOYMENTS_QUERY` (from `scripts/railway/status.ts`) — reused for
  `getLatestDeploymentStatus`.
- `DEPLOYMENT_LOGS_QUERY` (from `scripts/railway/logs.ts`) — reused for
  `getDeploymentLogs`.
- **New:** `waitForLatestDeployment` — polls `SERVICE_DEPLOYMENTS_QUERY` until
  the first deployment's status is in the terminal set.

The bun-script entry points in `scripts/railway/` remain as thin CLI wrappers
over the domain module (no behavior change at the CLI layer; both surfaces share
the same code).

### Terminal status set

A Railway deployment is terminal when its status is one of `SUCCESS`, `FAILED`,
`CRASHED`, `CANCELLED`, `REMOVED`, `ERROR`. `BUILDING`, `DEPLOYING`, `INITIALIZING`,
`WAITING` are non-terminal.

### Polling cadence

Default 10s. Configurable via `WaitForLatestOptions.pollIntervalSeconds`. The
existing `scripts/railway/logs.ts` could be reused as a streaming primitive
(`railway logs --build <id>` streams build logs until terminal) but doing so
requires shelling out to the Railway CLI — out of scope for v1 per the spec.
v1 polls the `SERVICE_DEPLOYMENTS_QUERY` directly.

## Local adapter

`platform: "local"` declares a service that runs on an operator's machine,
rather than deployed to a hosting platform. The reviewer (in a local Minikube
cluster, published through a tunnel), `minsky-mcp` (the shared local daemon on
`http://127.0.0.1:48765`, loopback only, so its `publicUrl` is that origin),
`minsky-ops` and the cockpit use it. The reviewer's declaration:

```ts
// services/reviewer/deploy.config.ts (abridged)
export default defineDeployment({
  platform: "local",
  healthUrl: "https://<node>.ts.net/health",
  local: {
    startCommand: "bun deploy.ts --service reviewer",
    workingDirectory: "deploy/minikube",
    port: 51284,
    publicUrl: "https://<node>.ts.net",
    // Printed by the check and by the hint after a merge: the command that
    // brings a new version in, and who runs it. `imageFiles` also concern it.
    rollout: {
      command: "deploy/minikube/deploy.ts --service reviewer",
      runBy: "...",
      imageFiles: ["..."],
    },
    // No `selfRestart` and no `trayDaemon`: a merge does not reach the
    // cluster by itself, and the tray app does not supervise it.
  },
  // Optional and unread while platform is "local": kept so moving back to
  // Railway is a change of `platform` alone.
  railway: { projectId: "...", environmentId: "...", serviceId: "..." },
});
```

**A merged reviewer change does not arrive by itself.** GitHub builds an image
after the merge, and only `deploy/minikube/deploy.ts --service reviewer` brings
it into the cluster ([how](../deploy/minikube/DEPLOY.md)). The Local production
chat runs it. So `deployment_wait-for-latest` answers at once that the deploy is
pending, with the running and the wanted commit, and succeeds once the running
image contains the merge. The Ops in the same cluster gets a new version the
same way (`--service ops`); the `minsky-ops` declaration is about the Mac's ops
daemon, so this check does not see the cluster's one. The reviewer's native
setup under the tray app is kept as a way back
([how to go back](../deploy/minikube/MOVE.md)).

The adapter's `getRestartCount` reads the tray app's log
(`~/.local/state/minsky/logs/tray.log`) for the daemon `local.trayDaemon`
names, and returns the restarts and crashes inside the window with the most
recent exit. Its `count` is `null` with an `unknownReason`, never 0, when the
config names no tray daemon, the tray has written no log on this machine, or
the log cannot be read. The cockpit's service cards are its consumer.

There is no platform to ask what was deployed, so the service reports it on its
health endpoint: `commit` (the commit the running code was built from) and
`startedAt`; the reviewer also emits `host`. A field
the service cannot establish is omitted, never guessed. The adapter maps those
onto a `DeploymentRecord`, with `createdAt` set to the process start.

- `deployment_status` reads the health endpoint. An unreachable or non-200
  instance is `CRASHED`.
- `deployment_wait-for-latest` treats an instance that started before
  `notBefore`, does not report its start time, or cannot be shown to contain
  `expectCommitSha` as not running the change. Whether it then waits depends on
  who is asking, because a wait can only see a restart through if the process
  doing the waiting outlives it:

  - From the CLI (`minsky deployment wait-for-latest`), for a service that
    declares `local.selfRestart`, it polls the health endpoint until an
    instance running the change answers. The wait lasts at most the smaller of
    `timeoutSeconds` and the service's `expectWithinSeconds`, measured as
    elapsed time from before the first health read: sleeps, health reads and
    the judging of each answer all count, no read is given more time than is
    left, and an answer that arrives, or is judged current, only after the
    bound is not counted. In the last 2 seconds it reads every half second, so
    an instance that comes up just before the bound is still seen. An answer
    cut short by the bound itself is inconclusive and does not change what was
    last observed. An instance that is unreachable is expected, on the first read
    as much as on a later one, since it may be between its old process and
    its new one. When the time is up and a reachable instance still does not
    run the change, the call fails with the message described below. If the
    instance is unreachable at that point, its `CRASHED` record is returned.
  - Over MCP it never polls and answers at once. The MCP daemon hosts the
    call, and the daemon is itself a self-restarting local service: its
    restart waits for the calls in flight, up to their own time limits.
    A poll for the daemon's own restart would hold that restart back and then
    be cut off with it. A poll for another service could be cut off by the
    daemon's own restart for the same merge. So the caller checks again after
    the declared delay, as the error says.
  - When the instance that answered is the very process running the check
    (the MCP daemon checking `minsky-mcp`; the daemon reports its `pid` on its
    health endpoint for this), the error says which step is missing. If the
    daemon's checkout does not contain `expectCommitSha`, the checkout is
    behind and no restart can bring the change until it is updated. If it
    does, the restart follows the call.
  - A service that does not declare `local.selfRestart` is never polled.

  What the error asks for depends on whether the service declares
  `local.selfRestart`:

  - The MCP daemon and the ops daemon declare it, because each restarts itself
    once its checkout holds new code. The MCP daemon exits on a tool call after
    its checkout's HEAD moved and a file it loads changed. The ops daemon checks
    its checkout once a minute. The tray app respawns either one. For these the
    error says to update the checkout if it is behind
    and to run the check again after the declared delay, and says not to ask
    the operator for a restart.
  - Which files a service loads is worked out from its imports (see
    [Which files restart a local service](#which-files-restart-a-local-service)).
    The check after a merge names a local service by the same rule, so every
    service it names restarts for that merge. For a restart that failed, the
    error says what a service that has still not restarted after five times
    its declared delay means, and names the command that forces a restart.
  - A local service that does not declare it is replaced only when someone
    restarts it, so the error names the restart command and directory. One that
    declares `local.rollout` (the reviewer) gets no restart advice: the error
    says the deploy is pending and names the rollout command and who runs it.

- `expectCommitSha` is judged by containment: a process started after later
  merges still runs the expected commit, so a running commit that contains it
  is `confirmed`. One that does not contain it means the checkout was not
  updated or the process was not restarted; one git cannot judge (an unfetched
  commit) also fails rather than passing.
- A service that reports `schema` on its health endpoint (the MCP daemon does)
  must report `current`. Nothing applies migrations for a local service and a
  restart will not help, so the call fails on anything else. On `behind` the
  error names the pending migrations and the command that applies them. On
  `unknown` (the service has not made the comparison) it gives the reason and
  says to retry or diagnose, and does not suggest applying anything.
  This is checked after the start-time and commit checks, so a stale instance
  is told to restart first. A service that does not report `schema` passes as
  before. See
  [Migrations are not applied automatically](local-mcp-daemon.md#migrations-are-not-applied-automatically).
- The health URL is declared per platform in the service's config, so moving
  between `local` and `railway` switches the probed URL with the platform.
- `deployment_logs` is not supported; the output goes wherever the process
  writes it (for the reviewer, the cluster's log; the command is under
  [Deploy](../deploy/minikube/DEPLOY.md#deploy)).

The scheduled post-deploy health monitor keeps probing a local service's
health URL when that URL is reachable from elsewhere (the reviewer's tunnel
host), and its "health check down" alert names the restart command. A
loopback-only URL (the MCP daemon's `127.0.0.1:48765`) is not probed: the
monitor runs on a GitHub runner, where loopback is the runner itself, so the
check is reported not applicable rather than as an outage. Its
Railway-deployment and image-registry checks are marked not applicable for
every local service, since they say nothing about a local process.

The cockpit is also a local service (`127.0.0.1:3737`, health at `/api/health`).
It does not declare `local.selfRestart`: the daemon is restarted from the tray
menu after the checkout is updated. Its health body reports `processStartedAtMs`
(epoch milliseconds) rather than `startedAt`, and the adapter reads either.

## Not deployed

`platform: "not-deployed"` declares a service that runs nowhere at present, with
a `reason`:

```ts
export default defineDeployment({
  platform: "not-deployed",
  reason: "offline on purpose; running it locally is tracked by <task>",
  railway: {
    /* kept, unread, for moving back */
  },
});
```

`deployment_status`, `deployment_wait-for-latest` and `deployment_logs` answer
"This service is not deployed: <reason>" instead of probing a host, and the
post-deploy health monitor skips the service. Automatic post-merge deploy
watches (`session pr drive --postMerge`, the after-merge reminder hook) select
from `listDeployableServices`, which leaves it out, so a change to its config or
to a broad-impact path never waits on a deployment that cannot exist. A service with this platform
declares no `healthUrl`. Moving it back is a change of `platform` (and its
`healthUrl`) alone. `services/site` is declared this way.

### The ops loops on a developer machine (`minsky-ops`)

`services/minsky-ops` is declared `local`. Its background loops run in the **ops
daemon**: `minsky ops start --local-daemon`, which the cockpit tray app starts
and supervises like the cockpit, MCP and reviewer daemons. It serves
`GET /health` on `127.0.0.1:48767` with `service: "minsky-ops"`,
`host: "minsky-ops-daemon"`, the daemon's own `commit`, `pid` and
`processStartedAtMs`, and one entry per loop: `enabled`, `mode`, `scheduled`,
`isRunning`, `intervalMs`, `lastStartedAt`, `lastRunAt`, `lastErrorAt`,
`errorCount`, `dueAt`. `mode` is `dry-run` or `execute`: what a tick does when
it runs, read from the loop's execute variable (a loop with no dry-run mode is
always `execute`). `dueAt` is when the scheduler's rule makes the loop due; a
time in the past means it is due and has not started. It is null for a disabled
loop and while a tick is unsettled. The cockpit's ops daemon card reads both.

**The ops daemon is the only process that runs the loops.** The service's
`healthUrl` is that daemon's own `/health`. Stopping the daemon from the tray
stops the loops until it is started again, and a machine whose installed tray
predates the Ops entry runs none. The cockpit daemon has no part in them.

On the machine with the local cluster, the package lifecycle runs in the
cluster's Ops instead. That one does not restart itself: a new version comes in
through `deploy/minikube/deploy.ts --service ops`, run by the Local production
chat.

**A due loop is started by one process only.** The daemon keeps the loops'
record in `~/.local/state/minsky/ops-loops.json`. Reading that record, deciding
a loop is due and writing its start happen under a lock file beside it
(`ops-loops.json.lock`), as does every later write of a finish or a failure,
and a recorded start whose process is still alive holds the loop until it
finishes. So two daemons that share one record (see the next paragraph) cannot
both start the same loop. A lock file older than ten seconds was left by a
process that died holding it; it is removed and the loop is started on the
following check.

**The port is the ops daemon's, and a second daemon needs its own record.** The
daemon binds its port before it schedules any loop, so a second copy on the
same port exits having run nothing. `--port` moves a hand-run daemon elsewhere,
where neither the tray nor the deployment check can see it; that is refused
unless `--state-file` names a record of its own.

**The ops daemon restarts itself onto new code.** Once a minute it compares the
checkout's HEAD with the commit it started on. When the commits in between
touch a file it loads
([Which files restart a local service](#which-files-restart-a-local-service)),
it normally waits for an idle moment before shutting down. After
45 minutes of waiting it begins shutdown even if a tick is still active. The
tray respawns the daemon after a clean stale exit. Set
`OPS_DISABLE_STALENESS_EXIT=1` to keep a hand-run daemon on old code.
Restarting the cockpit daemon does not restart the ops daemon.

**Local and hosted Ops share one shutdown deadline.** Set
`OPS_DRAIN_TIMEOUT_MS` to a whole number of milliseconds from 1 through
2147483647, using ASCII digits only. Omit it for 5000 ms. Empty or invalid
values prevent startup. The first SIGTERM, SIGINT or stale restart stops new
ticks. Accepted ticks, HTTP shutdown and container cleanup share the budget.
Repeated signals do not extend it.

Set the supervisor's grace period longer than the budget plus any pre-stop
delay. Leave time for signal delivery and process exit. The timer needs a
responsive event loop. A forced kill can interrupt work sooner, including
when stopping a child directly from the native tray.

Ops exits 0 after clean shutdown, including an idle stale restart. A timeout
or cleanup failure exits 1. Check the shutdown event's `phase`, `outcome`
and `loops`. The local daemon keeps completed loops' due times. If a tick was
interrupted, its recorded start can become eligible for retry once the
scheduler determines the old owner is gone. A retry can repeat an effect
that completed before the interruption.

These differ from the hosted service:

- **A loop ticks when it is due.** The daemon may be restarted several times a
  day, so the time each loop's last attempt started is kept in
  `~/.local/state/minsky/ops-loops.json` and a loop runs once its interval has
  passed since then. The daemon checks once a minute and starts a loop on the
  last check that still falls inside the interval, so a 15-minute loop starts
  between 14 and 15 minutes after its previous start. A loop that has never run
  on the machine runs as soon as the daemon starts. The record also names the
  process that started each attempt. When the daemon is restarted in the middle
  of a tick, the start it left behind is not counted: the loop's due time is
  measured from its last finished attempt instead, so the new daemon runs it on
  its first check if that attempt is at least an interval old or there is none,
  and otherwise when that interval has passed.
- **A tick that does not finish within 15 minutes is abandoned.** It is logged
  as `ops_loop.tick_abandoned` and counted in `errorCount` and `lastErrorAt`
  straight away. The loop stays held (`isRunning: true`) until the abandoned
  work settles, so a second tick never runs beside it; if it has not settled
  after 45 minutes the loop is released (`ops_loop.abandoned_tick_released`)
  and attempted again.
- **Which loops are on is declared in code.** The tray spawns each daemon with a
  fixed environment, so `LOCAL_DEFAULT_ENABLED_PREFIXES` in
  `src/commands/ops/loop-host.ts` names the loops that run without any variable
  set (the adoption sweeper, the package-lifecycle sweep and the check of table
  writes). A
  `<PREFIX>_ENABLED` variable in the daemon's environment overrides it. Each
  loop's `<PREFIX>_EXECUTE` flag has no default and is read from the
  environment only; unset means the loop logs its plan and writes nothing.
- **A failed adoption sweep can still file follow-ups.** If the sweeper cannot
  check for an existing follow-up, it skips that signal in both dry-run and
  execute modes. Look for `adoption_sweeper.follow_up_lookup_unavailable` to
  identify the affected signals. The sweep finishes checking the other signals
  before reporting the error. In execute mode, it may have filed their tasks.

Not handled yet: the loops stop while the machine is asleep; nothing runs them
on a second machine; there is no setting for a loop's `<PREFIX>_ENABLED` or
`<PREFIX>_EXECUTE` variable short of the environment the tray itself was
started in; and the ops daemon's stdout and stderr capture files are not
rotated (it writes a few lines per loop run).

#### Exclusive ownership for a local container

In a replacement container, PID 1 can refer to a different daemon. Set
`OPS_EXCLUSIVE_STATE=true` only for a cooperating set of local writers.
Each daemon must use the same stable `--state-file /state/ops/loops.json`
on the same dedicated, trusted local volume. Mount the directory read-write.
Require working SQLite locks and atomic rename. Keep a consistent non-root
UID. On Minikube the volume root can be 0777. Let the daemon create the
`ops` child or pre-create it with mode 0700 for that UID. Protect the whole
volume from unrelated writers. Never unlink, replace or rotate the adjacent
`loops.json.owner.sqlite` file. One replica, Recreate and ReadWriteOnce
alone cannot prevent a second writer.

1. Before enabling the mode, stop and drain every previous owner of the
   selected loop. Disable automatic respawn across tray restarts. If that
   cannot be guaranteed, use synthetic data only. Keep host-dependent loops
   native. Record the old image, flags, state path and deadline. Back up the
   closed record. With both owners stopped, copy only the finished
   `package-lifecycle` entry to the new JSON file. Never copy the SQLite
   sidecar or accept a pending start on PID evidence. Starting with an
   empty record runs a tick immediately.
2. Run `bun scripts/verify-ops-loop-owner.ts` as a local lock check. On the
   target volume, first use a disposable record and synthetic inputs. Verify
   a second opted-in daemon fails before scheduling while the first owns the
   file, and a replacement can start after the first exits. Check
   `127.0.0.1:48767/health` for `minsky-ops`, the expected enabled loop,
   `lastStartedAt`, `lastRunAt` and `dueAt`. A clean restart waits for the
   full interval. An interrupted start can retry from the previous completed
   attempt. Effects may repeat. Require idempotency or reconciliation before
   enabling real writes.
3. On contention, unsafe permissions or unreadable state, keep the new
   daemon stopped. Check the active process, mount, path and record before
   retrying. Never force takeover by clearing state or trusting a PID.
4. To roll back, drain and disable the replacement and verify it has exited.
   Reconcile any interrupted effects. With both owners stopped, merge only
   the latest completed `package-lifecycle` entry into the current native
   record. A whole-file restore would discard independent host activity. Restore the
   previous path, mode, image and flags, then enable one owner and verify its
   next deadline. An unset flag or `false` restores native PID checks and the
   normal scheduler lead time.

## Adding a new platform (Vercel example)

To add Vercel support:

1. **Author the adapter.** `src/domain/deployment/vercel/adapter.ts` implements
   `DeploymentPlatformAdapter`. Auth via Vercel access token; deployment data
   via the REST `/v6/deployments` endpoint.
2. **Register the adapter.** At module load, call
   `registerAdapter("vercel", (config) => new VercelDeploymentAdapter(config.vercel))`.
3. **Extend the `PlatformName` type.** Add `"vercel"` to the union in
   `src/domain/deployment/types.ts`.
4. **Document the config shape.** Add a section to this doc.
5. **Update `defineDeployment`'s schema** to accept the `vercel` config block.

No agent-facing change is required. The three MCP tools route to the new adapter
automatically once the service's `deploy.config.ts` declares `platform: "vercel"`.

## Which files restart a local service

The MCP daemon, the reviewer and the ops daemon restart for a merge only when it changes a file
they load. `packages/domain/src/deployment/restart-rule.ts` is that one rule. The services decide
with it, their status cards use it, and so does the check after a merge. The reviewer in the cluster
does not restart itself, and for it the check also counts the files that only change its image
(`local.rollout.imageFiles`).

- **Code** counts when the service imports it, directly or not, statically or dynamically. The
  imports are followed in the checkout each time its HEAD has moved (`loaded-files.ts`). A service
  started through the CLI does not count the other command groups that `src/cli.ts` can load.
- **Files a module reads** (migrations, rule texts, another service's `deploy.config.ts`, for the
  reviewer the webhook secret in `infra/Pulumi.prod.yaml`) count when that module is loaded. They
  are declared next to the module's name in `service-loads.ts`.
- **Configuration read at the start** counts: `.minsky/config.yaml` and `bunfig.toml` for the MCP
  daemon and the ops daemon.
- **Manifests** count when Bun reads them for a loaded file: the nearest `package.json` and
  `tsconfig.json`. `bun.lock` restarts the reviewer and the ops daemon. The repository's own
  `package.json`, `tsconfig.json` and `bun.lock` do not restart the MCP daemon: a new dependency
  reaches it only after an install, a source change that needs a new dependency or compiler option
  restarts it anyway, and a restart interrupts every connected conversation.
- **Documentation** and Dockerfiles do not count.
- **Any other file** in the service's source trees counts, because nothing says it is not loaded.

When the imports cannot be followed completely, every file in the source trees counts. That is the
case when an import leads to no file, or when a module loads something by a computed path that
`service-loads.ts` does not declare. `tests/architecture/loaded-files.test.ts` fails on both, so
they do not reach main unnoticed. To fix such a failure, add the module to `COMPUTED_LOADS` with
what it loads. The same test starts the MCP and ops commands and fails when they open a file of the
repository that the rule does not know; such a file belongs in `alsoLoads`.

The cockpit is restarted by the tray app, whose watcher is part of the installed binary and does not
follow imports. It restarts the cockpit for any source file under `src/` or `packages/*/src/`, apart
from tests and the web frontend.

## Deploy-surface detection (separate from the adapter framework above)

`packages/domain/src/deployment/deploy-surface.ts` answers a different question
than everything above: not "how do I talk to a deployment platform" but "does
this changed file actually trigger a deploy at all, and for which service(s)".
It backs both the pre-merge deploy-verification gate
(`.minsky/hooks/require-deploy-verification-before-merge.ts`) and the
post-merge deploy watch (`session.pr.drive`'s `postMerge` mode, which calls
`deployment_wait-for-latest` above only for the services `servicesToVerify`
resolves: hosted ones by this surface, local ones by whether they restart).

The pattern list (`DEPLOY_SURFACE_PATTERNS` / `DEPLOY_SURFACE_SERVICE_MAP`) is
derived from — and drift-tested against — the `paths:` blocks of
`.github/workflows/deploy-minsky-mcp.yml` and `deploy-reviewer.yml`.
This document does NOT duplicate that pattern list: the code (with its
module-level doc comments) and `deploy-surface-workflow-drift.test.ts` are the
source of truth, kept in sync mechanically rather than by two hand-maintained
lists agreeing by convention. See `packages/domain/src/deployment/deploy-surface.ts`
for the current surface.

Two consequences of the surface worth knowing without opening the code:

- Root `src/` is a minsky-mcp deploy surface. The root Dockerfile COPYs the
  whole `src` tree into the minsky-mcp image, so a PR touching root `src/`
  redeploys minsky-mcp on merge — it therefore requires a
  `Deploy verification:` commitment in its body (the same requirement
  `packages/domain/src/` PRs carry) and gets post-merge deploy verification.
- `src/cockpit/` counts as minsky-mcp surface, not cockpit. Cockpit web
  source is a bundled input of the minsky-mcp image. The cockpit SERVICE is
  the local daemon on `127.0.0.1:3737`: nothing deploys it on merge, and it
  runs a change once the daemon restarts from a checkout that holds it.
  (The Railway `cockpit-preview` service was deployed only by
  `cockpit-preview.yml`, which is disabled; its config is kept dormant.)

## Cross-references

- `docs/deploy-minsky-railway.md` — Railway-specific runbook (deploy, config, env vars). The deployment-platform tools section there points back to this document for the platform-agnostic abstraction.
- `services/minsky-mcp/railway.config.ts` — env-var synthesizer manifest. Separate concern from this document; the `deploy.config.ts` file may import IDs from it.
- Agent-context notification path: out of scope for v1 of this document; its absence constrains `getDeploymentLogs` to block-and-return.
- `feedback_external_system_event_wait_survey` — operational-knowledge bridge memory that motivated this design.
- `feedback_event_resumption_toolkit_survey` — Minsky-side analog of the toolkit-survey discipline.
