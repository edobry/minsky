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
 * recorded. No account, subscription or binding identifier, and no error text: a failure is one
 * fixed reason. Always `Cache-Control: no-store`.
 *
 * Answers 200 with `kind: "pace"`, 503 with `kind: "unknown"` when no account is signed in or the
 * read cannot be put together, and 403 when the request is refused.
 */
import type { Application } from "express";
import type { PaceReadResult } from "@minsky/domain/capacity/pace-read-types";
import { assemblePace, livePaceSource } from "../adapters/shared/commands/capacity-pace";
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
}

export function createConductorPaceHandler(deps: ConductorPaceDeps) {
  return async (req: ConductorAccessRequest, res: ResponseLike): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!evaluateConductorAccess(req, deps, CONDUCTOR_PACE_PATH).allowed) {
      res.status(403);
      res.json({ status: "denied" });
      return;
    }
    const now = deps.now();
    try {
      const result = await deps.read(now);
      res.status(result.kind === "pace" ? 200 : 503);
      res.json(result);
    } catch (err) {
      log.warn("[cockpit] conductor pace read failed", {
        errorName: err instanceof Error ? err.name : "unknown",
      });
      const failed: PaceReadResult = {
        kind: "unknown",
        reason: "store-unavailable",
        assembledAt: now,
      };
      // The same status as any other read that could not be put together: the page has one case.
      res.status(503);
      res.json(failed);
    }
  };
}

export function mountConductorPaceRoute(
  app: Pick<Application, "post">,
  deps: ConductorAccessContext & Partial<Pick<ConductorPaceDeps, "now" | "read">>
): void {
  const handler = createConductorPaceHandler({
    ...deps,
    now: deps.now ?? (() => Date.now()),
    read: deps.read ?? ((now) => assemblePace(livePaceSource(), now)),
  });
  app.post(CONDUCTOR_PACE_PATH, (req, res) => {
    void handler(req, res);
  });
}
