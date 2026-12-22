/**
 * The facts a service status card shows about the running process (mt#5483),
 * read once for every card so the MCP-server and reviewer cards carry the same
 * rows from the same code:
 *
 *   - Reachability, as two facts: the process answers, and (for a service with
 *     a public entry point that is a different endpoint) the public URL answers.
 *     "Process up, public URL down" and "process down" have different remedies.
 *   - The commit the process started from and when it started, as the service
 *     reports them on its own health body.
 *   - Whether the process is behind the checkout it runs from, and for how
 *     long, against the restart bound its deploy config declares. A service
 *     that says it is still waiting for its moment (`restartWait` on its health
 *     body) is not held to that bound until the wait is over (mt#5830).
 *   - The state of its database schema, when it reports one.
 *
 * Nothing here is tagged with a platform. A row exists when the service (or
 * its deploy config) supplies the fact, wherever the service runs.
 */

import type { CheckoutStaleness, ReportedSchema } from "@minsky/domain/deployment";
import { readReportedRuntime, type RestartWait } from "@minsky/domain/deployment/reported-runtime";
import { discoverSourceRoots } from "../../mcp/staleness-detector";
import { localRestartRule } from "./restart-rules";

/** What one GET of a health URL returned. `body` is the parsed JSON, or null. */
export interface EndpointProbe {
  ok: boolean;
  statusCode: number | null;
  body?: unknown;
}

/** Must resolve (never reject): an unreachable endpoint is `{ ok: false, statusCode: null }`. */
export type ProbeEndpointFn = (url: string, bridge?: boolean) => Promise<EndpointProbe>;

/** The comparison of a running commit with the checkout, plus the HEAD it was made against. */
export type StalenessReading = CheckoutStaleness & { head: string | null };

/** Must resolve (never reject). */
export type CheckStalenessFn = (runningCommit: string | null) => Promise<StalenessReading>;

export interface ReachabilityProbe {
  url: string;
  ok: boolean;
  statusCode: number | null;
}

/** The runtime block of a status-card payload (consumed by ServiceRuntimeRows.tsx). */
export interface ServiceRuntimePayload {
  reachability: {
    bridge?: true;
    process: ReachabilityProbe;
    /** Null when the service has no public entry point distinct from the process probe. */
    public: ReachabilityProbe | null;
  };
  /** Commit the running process reports, or null when it reports none or is unreachable. */
  runningCommit: string | null;
  /** When the running process started, or null when it reports none or is unreachable. */
  startedAt: string | null;
  /** Null when the comparison could not be made (see `CheckoutStaleness`'s `unknown`). */
  checkout: {
    state: "current" | "behind";
    /** HEAD of the checkout the comparison was made against. */
    head: string;
    /** How long this cockpit has seen the service behind; null when it is current. */
    behindForMs: number | null;
    /**
     * Why a behind service has nothing to answer for yet: no request has had it
     * look for new code, or running work is holding the restart. Null otherwise.
     */
    waiting: RestartWait["waitsFor"] | null;
    /** The service's declared restart bound, or null when it declares none. */
    restartExpectedWithinSeconds: number | null;
    /** The command that restarts the service by hand, when its config declares one. */
    restartCommand: string | null;
  } | null;
  /** Null when the service does not report a schema state. */
  schema: ReportedSchema | null;
  anomalies: {
    /** The process answers and the public URL does not. */
    publicUnreachable: boolean;
    /**
     * Behind the checkout, with nothing left to wait for, for longer than the
     * declared restart bound plus one poll.
     */
    restartOverdue: boolean;
    /** Schema `behind`, or `unknown` for at least one poll interval. */
    schemaNotCurrent: boolean;
  };
}

export interface ServiceRuntimeTarget {
  /** Only a plain readiness acknowledgement is valid. No process metadata. */
  bridge?: true;
  processHealthUrl: string;
  publicHealthUrl: string | null;
  restartCommand: string | null;
  restartExpectedWithinSeconds: number | null;
}

export interface ServiceRuntimeReading {
  payload: ServiceRuntimePayload;
  /** The process probe, body included, for card-specific fields. */
  process: EndpointProbe;
  /** The body of whichever probe answered (process first), or null when neither did. */
  body: unknown;
}

export interface ServiceRuntimeDeps {
  probe: ProbeEndpointFn;
  /** Absent means the comparison is never made and no checkout row renders. */
  checkStaleness?: CheckStalenessFn;
  now: () => number;
  /**
   * The card's own poll interval. It is the allowance added to the declared
   * restart bound (the cockpit sees a restart at most one poll late) and how
   * long an `unknown` schema must last before it counts (a freshly started
   * instance reports `unknown` until its first ledger read).
   */
  pollIntervalMs: number;
}

async function probeNeverRejecting(
  probe: ProbeEndpointFn,
  url: string,
  bridge?: boolean
): Promise<EndpointProbe> {
  try {
    return bridge ? await probe(url, true) : await probe(url);
  } catch {
    // intentional-swallow: the seam's contract is to resolve; a rejection is an unreachable endpoint.
    return { ok: false, statusCode: null };
  }
}

/** What the reader remembers about a restart between polls. All are this cockpit's clock. */
interface RestartClock {
  /** When the service was first seen behind. */
  behindSinceMs: number;
  /** The instance (`startedAt`) being watched, and since when it has been seen behind. */
  instance: string | null;
  instanceSinceMs: number;
  /** The last poll that found running work holding the restart. */
  heldUntilMs: number | null;
  /** The first request, after the checkout could be seen to have moved, that had it look. */
  askedAtMs: number | null;
}

/**
 * Advance the clock by one poll of a behind service, and say since when it has
 * had no reason to wait (`dueSinceMs`, null while it still has one).
 */
function observeRestart(
  previous: RestartClock | null,
  wait: RestartWait | null,
  instance: string | null,
  now: number
): { clock: RestartClock; dueSinceMs: number | null; waiting: RestartWait["waitsFor"] | null } {
  const clock: RestartClock = previous
    ? { ...previous }
    : { behindSinceMs: now, instance, instanceSinceMs: now, heldUntilMs: null, askedAtMs: null };
  if (clock.instance !== instance) {
    // A replacement has not been asked anything yet.
    Object.assign(clock, { instance, instanceSinceMs: now, askedAtMs: null });
  }

  if (wait?.waitsFor === "request") {
    // A request one check interval or more after this instance was seen behind
    // has had it compare the new HEAD: either that request or one inside the
    // interval before it ran the check.
    const lookedAtMs = wait.secondsSinceCheck === null ? null : now - wait.secondsSinceCheck * 1000;
    if (
      clock.askedAtMs === null &&
      lookedAtMs !== null &&
      lookedAtMs >= clock.instanceSinceMs + wait.checkIntervalSeconds * 1000
    ) {
      clock.askedAtMs = lookedAtMs;
    }
    const dueSinceMs = clock.askedAtMs;
    return { clock, dueSinceMs, waiting: dueSinceMs === null ? "request" : null };
  }

  // Past the limit the service itself declares, holding is no longer a reason.
  if (wait?.waitsFor === "running-work" && wait.waitedSeconds < wait.maxWaitSeconds) {
    clock.heldUntilMs = now;
    return { clock, dueSinceMs: null, waiting: "running-work" };
  }
  return {
    clock,
    dueSinceMs: Math.max(clock.behindSinceMs, clock.heldUntilMs ?? 0),
    waiting: null,
  };
}

/**
 * Build the per-service reader. It holds timestamps between polls: the restart
 * clock of a behind service, and when its schema was first seen `unknown`. They
 * are this cockpit's own observations, so a cockpit restart starts them again;
 * that delays an anomaly by one bound and never invents one.
 *
 * Reads run one at a time, in the order they were asked for. Two fetches can
 * overlap (the card's poll and a second consumer of the same widget), and a
 * slow earlier read finishing after a later one would otherwise put back a
 * "behind since" the later read had already cleared.
 */
export function createServiceRuntimeReader(deps: ServiceRuntimeDeps): {
  read(target: ServiceRuntimeTarget): Promise<ServiceRuntimeReading>;
} {
  let restartClock: RestartClock | null = null;
  let schemaUnknownSinceMs: number | null = null;
  /** The instance (`startedAt`) whose schema the unknown-since clock is timing. */
  let schemaUnknownInstance: string | null = null;
  let previousRead: Promise<unknown> = Promise.resolve();

  return {
    read(target) {
      const result = previousRead.then(() => observe(target));
      // A failed read must not stop the ones queued behind it.
      previousRead = result.catch(() => undefined);
      return result;
    },
  };

  async function observe(target: ServiceRuntimeTarget): Promise<ServiceRuntimeReading> {
    const now = deps.now();
    const [processProbe, publicProbe] = await Promise.all([
      probeNeverRejecting(deps.probe, target.processHealthUrl, target.bridge),
      target.publicHealthUrl === null
        ? Promise.resolve(null)
        : probeNeverRejecting(deps.probe, target.publicHealthUrl, target.bridge),
    ]);

    // A cockpit on another machine reaches only the public URL; its body is
    // the same service's, so it still supplies the self-reported facts.
    const body = target.bridge
      ? null
      : processProbe.ok
        ? processProbe.body
        : publicProbe?.ok
          ? publicProbe.body
          : null;
    const answered = processProbe.ok || publicProbe?.ok === true;
    const reported = readReportedRuntime(body);

    let staleness: StalenessReading = {
      state: "unknown",
      reason: "no checkout comparison is wired",
      head: null,
    };
    if (!target.bridge && answered && deps.checkStaleness !== undefined) {
      try {
        staleness = await deps.checkStaleness(reported.commit);
      } catch {
        // intentional-swallow: a comparison that could not run is "unknown", which renders as no row.
        staleness = { state: "unknown", reason: "the comparison could not run", head: null };
      }
    }

    const restart =
      staleness.state === "behind"
        ? observeRestart(restartClock, reported.restartWait, reported.startedAt, now)
        : null;
    restartClock = restart?.clock ?? null;
    const behindForMs = restartClock === null ? null : now - restartClock.behindSinceMs;
    const boundSeconds = target.restartExpectedWithinSeconds;
    const dueSinceMs = restart?.dueSinceMs ?? null;
    const restartOverdue =
      dueSinceMs !== null &&
      boundSeconds !== null &&
      now - dueSinceMs > boundSeconds * 1000 + deps.pollIntervalMs;

    const schema = reported.schema;
    if (schema?.state === "unknown") {
      // A replacement process gets its own grace period: it has not had a
      // poll to read its ledger either.
      if (schemaUnknownSinceMs === null || schemaUnknownInstance !== reported.startedAt) {
        schemaUnknownSinceMs = now;
        schemaUnknownInstance = reported.startedAt;
      }
    } else {
      schemaUnknownSinceMs = null;
      schemaUnknownInstance = null;
    }
    const schemaNotCurrent =
      schema?.state === "behind" ||
      (schemaUnknownSinceMs !== null && now - schemaUnknownSinceMs >= deps.pollIntervalMs);

    const payload: ServiceRuntimePayload = {
      reachability: {
        ...(target.bridge ? { bridge: true } : {}),
        process: {
          url: target.processHealthUrl,
          ok: processProbe.ok,
          statusCode: processProbe.statusCode,
        },
        public:
          publicProbe === null || target.publicHealthUrl === null
            ? null
            : {
                url: target.publicHealthUrl,
                ok: publicProbe.ok,
                statusCode: publicProbe.statusCode,
              },
      },
      runningCommit: reported.commit,
      startedAt: reported.startedAt,
      checkout:
        staleness.state === "unknown" || staleness.head === null
          ? null
          : {
              state: staleness.state,
              head: staleness.head,
              behindForMs,
              // A service that declares no bound is promised no restart to wait for.
              waiting: boundSeconds === null ? null : (restart?.waiting ?? null),
              restartExpectedWithinSeconds: boundSeconds,
              restartCommand: target.restartCommand,
            },
      schema,
      anomalies: {
        publicUnreachable: processProbe.ok && publicProbe !== null && !publicProbe.ok,
        restartOverdue,
        schemaNotCurrent,
      },
    };

    return { payload, process: processProbe, body };
  }
}

// ---------------------------------------------------------------------------
// Real-wired implementations
// ---------------------------------------------------------------------------

/** Probe request timeout. */
const PROBE_TIMEOUT_MS = 5_000;

/** HTTP GET of a health URL with an abort timeout. Never rejects. */
export const probeHealthEndpoint = async (
  url: string,
  bridge = false,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch
): Promise<EndpointProbe> => {
  try {
    const res = await request(url, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      ...(bridge ? { redirect: "manual" } : {}),
    });
    if (bridge) {
      // Native /ready is JSON. A native listener or redirect must not stand in for the bridge.
      const ok = res.status === 200 && (await res.text()) === "ready";
      return { ok, statusCode: res.status, body: null };
    }
    let body: unknown = null;
    if (res.status === 200) {
      try {
        body = await res.json();
      } catch {
        // intentional-swallow: a 200 with a non-JSON body is reachable and reports nothing about itself.
        body = null;
      }
    }
    return { ok: res.status === 200, statusCode: res.status, body };
  } catch {
    // intentional-swallow: network failure, timeout or DNS error is the finding: unreachable.
    return { ok: false, statusCode: null };
  }
};

/** What the checkout comparison reads, from the checkout that runs the service. */
export interface CheckoutComparisonSource {
  /** The service's declared platform, or null when its deploy config could not be read. */
  platform: string | null;
  head: () => Promise<string | null>;
  contains: (commit: string, ancestorOf: string) => Promise<boolean | null>;
  changedFiles: (from: string, to: string) => Promise<string[] | null>;
  /** The checkout's source roots, as the daemons that run from it discover them. */
  sourceRoots: () => string[];
}

/**
 * The real source: the checkout that holds `service`'s deploy config (the same
 * root the probe target was resolved from).
 */
async function loadCheckoutSource(service: string): Promise<CheckoutComparisonSource> {
  // Lazy, so the cockpit does not pay the deployment-domain import cost at module load.
  const deployment = await import("@minsky/domain/deployment");
  const root = deployment.findServiceProjectRoot(service) ?? process.cwd();
  const run = deployment.createGitRunnerIn(root);
  const readHead = deployment.createCheckoutHeadReader(run);
  const changedFiles = deployment.createChangedFilesReader(run);
  let platform: string | null = null;
  try {
    platform = (await deployment.resolveDeploymentConfig(service, root)).config.platform;
  } catch {
    // intentional-swallow: an undeclared or unreadable service is compared as a local one.
    platform = null;
  }
  return {
    platform,
    head: () => readHead(),
    contains: deployment.createGitCommitContains(run),
    changedFiles: (from, to) => changedFiles(from, to),
    sourceRoots: () => discoverSourceRoots(root),
  };
}

/**
 * The checkout comparison for `service`. A locally run daemon counts the files
 * that restart it (`restart-rules.ts`); a hosted service counts its deploy
 * surface, because it takes on new code by being deployed.
 *
 * The answer for a pair of commits cannot change, so the last one is kept and
 * a poll that sees the same pair runs only `git rev-parse HEAD`.
 */
export function createCheckoutStalenessCheck(
  service: string,
  load: (service: string) => Promise<CheckoutComparisonSource> = loadCheckoutSource
): CheckStalenessFn {
  let wiring: Promise<{
    head: () => Promise<string | null>;
    assess: (running: string | null, head: string | null) => Promise<CheckoutStaleness>;
  }> | null = null;
  let last: { key: string; result: CheckoutStaleness } | null = null;

  const wire = async () => {
    const { assessCheckoutStaleness } = await import("@minsky/domain/deployment");
    const source = await load(service);
    const rule =
      source.platform === null || source.platform === "local"
        ? localRestartRule(service, source.sourceRoots)
        : undefined;
    return {
      head: source.head,
      assess: (running: string | null, head: string | null) =>
        assessCheckoutStaleness({
          service,
          runningCommit: running,
          checkoutHead: head,
          contains: source.contains,
          changedFiles: source.changedFiles,
          restartFiles: rule,
        }),
    };
  };
  return async (runningCommit) => {
    wiring ??= wire();
    let wired: Awaited<typeof wiring>;
    try {
      wired = await wiring;
    } catch {
      // intentional-swallow: a failed wiring is retried on the next poll and reads as "unknown" now.
      wiring = null;
      return { state: "unknown", reason: "the deployment domain could not be loaded", head: null };
    }
    const head = await wired.head();
    const key = `${runningCommit ?? ""}..${head ?? ""}`;
    if (last !== null && last.key === key) return { ...last.result, head };
    const result = await wired.assess(runningCommit, head);
    // "unknown" is not a fact about the pair (git may answer next time), so it is not kept.
    last = result.state === "unknown" ? null : { key, result };
    return { ...result, head };
  };
}
