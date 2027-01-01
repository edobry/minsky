import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { apiFetch } from "../lib/api-client";
import { provisionalHorizon, type PlanRow } from "../lib/conductor";
import { WEEK } from "../lib/conductor-allowance";

const response = z.union([
  z.object({ status: z.literal("expired") }),
  z.object({
    source: z.literal("grok-cli"),
    plan: z.enum(["Free", "Plus", "Premium", "Super", "Ultra", "Pro", "Pro+", "Teams"]),
    observedAt: z.int().positive().max(8_640_000_000_000_000),
    paidUsage: z.enum(["off", "none", "unverified"]),
    billingNotice: z.string().min(1).nullish().catch(null),
    weekly: z.object({
      remainingFraction: z.number().min(0).max(1),
      resetsAt: z.iso.datetime({ offset: true }),
    }),
  }),
]);
export type GrokLoader = (signal: AbortSignal) => Promise<z.infer<typeof response>>;

export const checkGrok: GrokLoader = async (signal) => {
  // The signed-in host allowance is shared by all projects. This endpoint rejects query parameters.
  const result = await apiFetch(
    "/api/conductor/grok-reading",
    undefined,
    { global: true },
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      cache: "no-store",
      signal,
    }
  );
  if (!result.ok) throw new Error("Grok limits unavailable");
  return response.parse(await result.json());
};

/** Keep the plan balance visible even when the payment route can't be verified. */
export function useGrokPool(load: GrokLoader | null | undefined, active: boolean, now: number) {
  const query = useQuery({
    queryKey: ["conductor", "grok"],
    queryFn: async ({ signal }) => {
      await Promise.resolve();
      signal.throwIfAborted();
      return load?.(signal) ?? null;
    },
    enabled: !!load && active,
    retry: false,
    gcTime: 0,
    // Stop polling on failure. A return or reconnect can start one new read, even
    // if a previously successful response is still inside the freshness window.
    staleTime: (q) => (q.state.status === "error" ? 0 : provisionalHorizon),
    refetchInterval: (q) =>
      active && load && q.state.status === "success" ? provisionalHorizon : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  if (!load) return null;
  const data = query.isError ? null : query.data;
  const current = data && "weekly" in data ? data : null;
  const resetAt = current ? Date.parse(current.weekly.resetsAt) : null;
  const expired = (data && "status" in data) || (resetAt !== null && resetAt <= now);
  const rows: PlanRow[] = [];
  if (current && !expired && current.observedAt <= now) {
    rows.push({
      label: "Weekly",
      durationMinutes: WEEK,
      observedAt: current.observedAt,
      expiresAt: current.observedAt + provisionalHorizon,
      left: current.weekly.remainingFraction * 100,
      resetAt,
      run: null,
      review: null,
    });
  }
  const notice = expired
    ? "Waiting for a new reading after renewal."
    : query.isPending
      ? null
      : !current
        ? "Check grok login and grok usage --json in Grok Build 2.x."
        : current.paidUsage === "unverified"
          ? (current.billingNotice ?? "Check billing before assigning Grok work.")
          : null;
  return {
    name: "Grok Build",
    rows,
    plan: current?.plan,
    source: current?.source,
    eligible: !!current && current.paidUsage !== "unverified" && rows.length > 0,
    pending: query.isPending,
    notice,
    alerts:
      notice && !expired
        ? [{ label: current ? "Check billing" : "Check login", detail: notice }]
        : [],
  };
}
