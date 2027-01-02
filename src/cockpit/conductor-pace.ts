/**
 * `POST /api/conductor/pace` — the pace plan in force and the forecast, for the Conductor page
 * (mt#6285).
 *
 * ## What it serves
 *
 * The one pace read, put together on the server from the recorded plans, the promotion history
 * and the readings the sampler already stored, for the HOST's signed-in Claude account. Nothing
 * is taken from the request, no provider is asked and no process is started. The page lays the
 * payload out and decides nothing: every comparison and every forecast is made here.
 *
 * ## Who may call it
 *
 * The same decision as the two Conductor readings (`evaluateConductorAccess`), made before
 * anything is read: a direct local request, or the verified Tailscale owner, for this exact path.
 *
 * ## What leaves
 *
 * The payload of `pace-read-types.ts`: numbers, state codes and the plan's own text as it was
 * recorded. An identified workload can include the independent fleet projection. Account and
 * binding identifiers, placement details and read errors stay private. Always `Cache-Control: no-store`.
 *
 * Answers 200 with `kind: "pace"`, 503 with `kind: "unknown"` when no account is signed in or the
 * read cannot be put together, and 403 when the request is refused.
 */
import type { Application } from "express";
import { privateFleet, type FleetReading } from "./conductor-fleet-source";
import type { PaceReadResult } from "@minsky/domain/capacity/pace-read-types";
import { assemblePace, livePaceSource } from "../adapters/shared/commands/capacity-pace";
import { prepareConductorFleet, type FleetHost } from "../adapters/shared/commands/conductor-fleet";
import { log } from "../utils/logger";
import {
  CONDUCTOR_PACE_PATH,
  evaluateConductorAccess,
  type ConductorAccessContext,
  type ConductorAccessRequest,
} from "./conductor-claude-reading";

interface ResponseLike {
  setHeader(name: string, value: string): unknown;
  status(code: number): unknown;
  json(body: unknown): unknown;
}

export interface ConductorPaceDeps extends ConductorAccessContext {
  readonly now: () => number;
  readonly read: (now: number) => Promise<PaceReadResult>;
  /** Independently bound service evidence. No current workload means no combined estimate. */
  readonly fleetHost?: FleetHost;
  readonly readFleet?: (now: number) => Promise<FleetReading | null>;
}

/** A measured interval is a complete account census. Dropping the Claude
 * source alone would leave its accepted work in the historical total. */
function independentHistory(reading: FleetReading | null) {
  if (!reading) return null;
  function removeDependentRate<
    T extends { sources: readonly { route: string }[]; measured: unknown },
  >(row: T) {
    return row.sources.some((s) => s.route === "claude")
      ? { ...row, measured: null, observedCoverage: undefined }
      : row;
  }
  return "mix" in reading
    ? { ...reading, history: reading.history.map(removeDependentRate) }
    : { ...reading, history: reading.history.map(removeDependentRate) };
}

async function includeFleet(
  result: PaceReadResult,
  now: number,
  readFleet: ConductorPaceDeps["readFleet"]
) {
  if (
    !readFleet ||
    result.assembledAt !== now ||
    (result.kind === "unknown" &&
      result.reason !== "not-signed-in" &&
      result.reason !== "store-unavailable")
  )
    return result;
  try {
    const reading = await readFleet(now);
    const fleetPace = privateFleet(
      result,
      result.kind === "unknown" ? independentHistory(reading) : reading
    );
    return fleetPace ? { ...result, fleetPace } : result;
  } catch {
    // intentional-swallow: the optional comparison can fail independently.
    // Keep the native response and never publish private error text.
    return result;
  }
}

async function prepareReader(deps: ConductorPaceDeps) {
  if (deps.readFleet || !deps.fleetHost) return deps.readFleet;
  try {
    const read = await prepareConductorFleet(deps.fleetHost);
    return async (asOf: number): Promise<FleetReading | null> => {
      const { fleet, codex } = await read(asOf);
      return fleet ? { ...fleet, codex } : null;
    };
  } catch {
    // intentional-swallow: failure to prepare a private reading cannot suppress native evidence.
    return undefined;
  }
}

export function createConductorPaceHandler(deps: ConductorPaceDeps) {
  return async (req: ConductorAccessRequest, res: ResponseLike): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!evaluateConductorAccess(req, deps, CONDUCTOR_PACE_PATH).allowed) {
      res.status(403);
      res.json({ status: "denied" });
      return;
    }
    const readFleet = await prepareReader(deps);
    const now = deps.now();
    let result: PaceReadResult;
    try {
      result = await deps.read(now);
    } catch (err) {
      log.warn("[cockpit] conductor pace read failed", {
        errorName: err instanceof Error ? err.name : "unknown",
      });
      result = {
        kind: "unknown",
        reason: "store-unavailable",
        assembledAt: now,
      };
    }
    const body = await includeFleet(result, now, readFleet);
    res.status(result.kind === "pace" ? 200 : 503);
    res.json(body);
  };
}

export function mountConductorPaceRoute(
  app: Pick<Application, "post">,
  deps: ConductorAccessContext &
    Partial<Pick<ConductorPaceDeps, "now" | "read" | "readFleet" | "fleetHost">>
): void {
  const handler = createConductorPaceHandler({
    ...deps,
    now: deps.now ?? deps.fleetHost?.now ?? (() => Date.now()),
    read: deps.read ?? ((now) => assemblePace(livePaceSource(), now)),
  });
  app.post(CONDUCTOR_PACE_PATH, (req, res) => {
    void handler(req, res);
  });
}
