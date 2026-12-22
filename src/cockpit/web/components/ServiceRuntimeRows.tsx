import { formatRelative } from "../lib/format";
import { AnomalyBanner } from "./AnomalyBanner";
import { Row } from "./WidgetRow";

// Mirrors ServiceRuntimePayload in src/cockpit/widgets/service-runtime.ts.
// One row set for every service status card: a row renders when the service
// (or its deploy config) supplies the fact, wherever the service runs.

interface ReachabilityProbe {
  url: string;
  ok: boolean;
  statusCode: number | null;
}

type ReportedSchema =
  | { state: "current" }
  | { state: "behind"; pendingTags: string[]; apply: string | null }
  | { state: "unknown"; reason: string };

export interface ServiceRuntimePayload {
  reachability: {
    bridge?: true;
    process: ReachabilityProbe;
    public: ReachabilityProbe | null;
  };
  runningCommit: string | null;
  startedAt: string | null;
  checkout: {
    state: "current" | "behind";
    head: string;
    behindForMs: number | null;
    waiting: "request" | "running-work" | null;
    restartExpectedWithinSeconds: number | null;
    restartCommand: string | null;
  } | null;
  schema: ReportedSchema | null;
  anomalies: {
    publicUnreachable: boolean;
    restartOverdue: boolean;
    schemaNotCurrent: boolean;
  };
}

const SHORT_SHA_LENGTH = 7;

/** What a behind service that is not yet expected to have restarted is waiting for. */
const WAITING_TEXT = {
  request: "waiting for a request to restart",
  "running-work": "waiting for running work to finish",
} as const;

export function formatElapsed(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

export function probeStatus(
  probe: Pick<ReachabilityProbe, "ok" | "statusCode">,
  bridge = false
): string {
  if (bridge && !probe.ok && probe.statusCode === 200) {
    return "200 with an unexpected readiness response";
  }
  return probe.ok ? "200 OK" : String(probe.statusCode ?? "no response");
}

/**
 * What an unreachable service's banner says, so "the process is down" and "the
 * process is up but its public URL is not answering" read differently: the
 * first is fixed by restarting the service, the second by fixing its tunnel
 * or route.
 */
export function describeUnreachable(runtime: ServiceRuntimePayload | null | undefined): string {
  if (!runtime) return "Service unreachable.";
  const { process: processProbe, public: publicProbe } = runtime.reachability;
  if (runtime.reachability.bridge) {
    if (!processProbe.ok) {
      return `Bridge route unavailable. ${processProbe.url} returned ${probeStatus(processProbe, true)}. Check which listener answered.`;
    }
    if (publicProbe && !publicProbe.ok) {
      return `Local bridge ready, public route unavailable. ${publicProbe.url} returned ${probeStatus(publicProbe, true)}. Check the tunnel and its destination.`;
    }
  }
  if (!processProbe.ok) {
    return `Process down: ${processProbe.url} returned ${probeStatus(processProbe)}.`;
  }
  if (publicProbe && !publicProbe.ok) {
    return (
      `Process up, public URL unreachable: ${publicProbe.url} returned ` +
      `${probeStatus(publicProbe)}. Restarting the service will not help; check the tunnel or route that publishes it.`
    );
  }
  return "Service unreachable.";
}

/** The schema-state banner text, carrying the apply command the service itself names. */
function describeSchema(schema: ReportedSchema): string {
  if (schema.state === "behind") {
    const count = schema.pendingTags.length;
    const pending = count > 0 ? `${count} migration(s) not applied` : "migrations not applied";
    return `Schema behind: ${pending}.${schema.apply ? ` Apply with ${schema.apply}.` : ""}`;
  }
  if (schema.state === "unknown") {
    return `Schema state unknown: ${schema.reason}. Not evidence of pending migrations.`;
  }
  return "Schema current.";
}

interface BannerCodes {
  restartOverdue: string;
  schemaNotCurrent: string;
  /** Omit when the card reports public reachability inside its own unreachable banner. */
  publicUnreachable?: string;
}

/** The anomaly banners that come from the runtime block; `codes` are the card's own letters. */
export function ServiceRuntimeBanners({
  runtime,
  codes,
}: {
  runtime: ServiceRuntimePayload | null | undefined;
  codes: BannerCodes;
}) {
  if (!runtime) return null;
  const { checkout, schema, anomalies } = runtime;
  return (
    <>
      {anomalies.publicUnreachable && codes.publicUnreachable && (
        <AnomalyBanner message={`${codes.publicUnreachable} — ${describeUnreachable(runtime)}`} />
      )}
      {anomalies.restartOverdue && checkout && (
        <AnomalyBanner
          variant="warning"
          message={
            `${codes.restartOverdue} — Running ${runtime.runningCommit?.slice(0, SHORT_SHA_LENGTH) ?? "an unknown commit"}, ` +
            `behind the checkout (${checkout.head.slice(0, SHORT_SHA_LENGTH)}) for ` +
            `${formatElapsed(checkout.behindForMs ?? 0)}; it declares a restart within ` +
            `${checkout.restartExpectedWithinSeconds}s. The change did not trigger its restart or the restart failed.` +
            `${checkout.restartCommand ? ` Force one: ${checkout.restartCommand}.` : ""}`
          }
        />
      )}
      {anomalies.schemaNotCurrent && schema && schema.state !== "current" && (
        <AnomalyBanner
          variant={schema.state === "behind" ? "error" : "warning"}
          message={`${codes.schemaNotCurrent} — ${describeSchema(schema)}`}
        />
      )}
    </>
  );
}

/**
 * The rows that come from the runtime block. The process probe is each card's
 * own "Health check" row; these follow it.
 */
export function ServiceRuntimeRows({
  runtime,
}: {
  runtime: ServiceRuntimePayload | null | undefined;
}) {
  if (!runtime) return null;
  const { reachability, runningCommit, startedAt, checkout, schema } = runtime;
  return (
    <>
      {reachability.public && (
        <Row label="Public URL">
          <span
            className={reachability.public.ok ? "text-emerald-500" : "text-destructive"}
            title={reachability.public.url}
          >
            {probeStatus(reachability.public, reachability.bridge)}
          </span>
        </Row>
      )}
      {runningCommit && (
        <Row label="Running commit">
          <span title={runningCommit}>{runningCommit.slice(0, SHORT_SHA_LENGTH)}</span>
        </Row>
      )}
      {startedAt && (
        <Row label="Started">
          <span title={startedAt}>{formatRelative(startedAt)}</span>
        </Row>
      )}
      {checkout && (
        <Row label="Checkout">
          {checkout.state === "current" ? (
            <span className="text-emerald-500" title={`checkout at ${checkout.head}`}>
              current
            </span>
          ) : (
            <span className="text-amber-500" title={`checkout at ${checkout.head}`}>
              behind
              {checkout.behindForMs !== null ? ` for ${formatElapsed(checkout.behindForMs)}` : ""}
              {checkout.waiting ? `, ${WAITING_TEXT[checkout.waiting]}` : ""}
            </span>
          )}
        </Row>
      )}
      {schema && (
        <Row label="Schema">
          {schema.state === "current" ? (
            <span className="text-emerald-500">current</span>
          ) : (
            <span
              className={schema.state === "behind" ? "text-destructive" : "text-amber-500"}
              title={describeSchema(schema)}
            >
              {schema.state === "behind"
                ? `behind (${schema.pendingTags.length} pending)`
                : "unknown"}
            </span>
          )}
        </Row>
      )}
    </>
  );
}
