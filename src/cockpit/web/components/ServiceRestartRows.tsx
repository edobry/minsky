import { formatRelative } from "../lib/format";
import { AnomalyBanner } from "./AnomalyBanner";
import { Row } from "./WidgetRow";

// Mirrors ServiceRestartPayload in src/cockpit/widgets/service-restarts.ts.
// One restart row set for every service status card. The count comes from
// whatever supervises the service; the card does not know which.

export interface ServiceRestartPayload {
  count24h: number | null;
  /** Set when the source exists and could not answer. */
  unknownReason: string | null;
  /** What the restart-loop rule counted; absent from older servers. */
  loopBasis?: "crashes" | "restarts";
  /** The last recorded exit, only when its class was `crash`; `cause` says what was behind it. */
  lastCrash: { exitClass: string; cause: string; at: string } | null;
}

/** The restart-loop banner; `code` is the card's own letter for the anomaly. */
export function RestartLoopBanner({
  active,
  code,
  restarts,
}: {
  active: boolean | undefined;
  code: string;
  restarts: ServiceRestartPayload | null | undefined;
}) {
  if (!active) return null;
  const counted = restarts?.loopBasis === "crashes" ? "crashes" : "restarts";
  return (
    <AnomalyBanner
      message={`${code} — Restart loop: more than 3 ${counted} in the last hour. Read the service's logs and identify the crash cause.`}
    />
  );
}

/**
 * The restart rows. Nothing renders without a restart source; a source that
 * could not answer renders "unknown" (never 0) with its reason on hover.
 */
export function ServiceRestartRows({
  restarts,
}: {
  restarts: ServiceRestartPayload | null | undefined;
}) {
  if (!restarts) return null;
  const { count24h, unknownReason, lastCrash } = restarts;
  if (count24h === null && unknownReason === null && lastCrash === null) return null;
  return (
    <>
      {(count24h !== null || unknownReason !== null) && (
        <Row label="Restarts (24h)">
          {count24h !== null ? (
            count24h
          ) : (
            <span className="text-muted-foreground" title={unknownReason ?? undefined}>
              unknown
            </span>
          )}
        </Row>
      )}
      {lastCrash && (
        <Row label="Last exit">
          <span
            className="text-destructive"
            title={`${lastCrash.exitClass} (${lastCrash.cause}) at ${lastCrash.at}`}
          >
            {lastCrash.exitClass} · {formatRelative(lastCrash.at)}
          </span>
        </Row>
      )}
    </>
  );
}
