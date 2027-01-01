import { z } from "zod";
import { isAreaOrder } from "@minsky/shared/area-priorities";
import type { AreaPriorities } from "@minsky/domain/capacity/area-priorities";

const count = z.number().int().nonnegative();
const area = z.object({ key: z.string(), phase: z.enum(["active", "preparing", "released"]) });
const response = z.object({
  order: z.custom<string[]>(isAreaOrder),
  token: z.string().min(1),
  areas: z.array(area).nullable(),
  coverage: z
    .object({
      missing: count,
      conflicting: count,
      unknown: count,
      byArea: z.array(
        z.object({ key: z.string(), ready: count, inProgress: count, blocked: count })
      ),
    })
    .nullable(),
});

export type PriorityRequest =
  | { action: "read"; project: string }
  | { action: "save"; project: string; order: string[]; expected: string };

export type PriorityClient = (
  request: PriorityRequest,
  signal?: AbortSignal
) => Promise<AreaPriorities>;
export class PriorityRequestError extends Error {
  constructor(readonly status: number) {
    super("Unable to confirm the area order");
  }
}

const REQUEST_TIMEOUT_MS = 10_000; // Same bound as the adjacent pace read.
type Send = (route: string, init: RequestInit) => Promise<Pick<Response, "status" | "ok" | "json">>;

export function priorityClient(send: Send): PriorityClient {
  return async (request, signal) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await send("/api/conductor/area-priorities", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      });
      if (!res.ok) throw new PriorityRequestError(res.status);
      const result = response.safeParse(await res.json());
      if (!result.success) throw new PriorityRequestError(res.status);
      return result.data;
    } finally {
      clearTimeout(timeout);
    }
  };
}

export const projectPriorities = priorityClient((path, init) => fetch(path, init));
