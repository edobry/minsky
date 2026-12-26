import { useQuery } from "@tanstack/react-query";
import type { PlanReading } from "./conductor-plan";

/** Asks for the pace read; null leaves the plan view out, as a test of the calculators does. */
export type PlanLoader = ((signal?: AbortSignal) => Promise<PlanReading>) | null;

const NO_ANSWER: PlanReading = { state: "cant-tell", reason: "network", detail: null };

/**
 * The pace read for the plan view runs on its own interval, independent of saved balances.
 * A reading that fails replaces the one before it: the view then says "can't tell" with the
 * reason, and never goes on showing numbers it can no longer vouch for.
 */
export function useConductorPlan(load: PlanLoader, now: () => number, refreshMs: number) {
  const query = useQuery({
    queryKey: ["conductor", "plan"],
    queryFn: async ({ signal }): Promise<{ at: number; reading: PlanReading }> => {
      const reading = await load?.(signal);
      signal.throwIfAborted();
      return { at: now(), reading: reading ?? NO_ANSWER };
    },
    enabled: load !== null,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    refetchInterval: load === null ? false : refreshMs,
    refetchIntervalInBackground: false,
  });
  const failed = load !== null && query.isError;
  return {
    loading: load !== null && query.isPending,
    at: query.data?.at ?? 0,
    // A loader that throws is a failed request like any other.
    reading: load === null ? null : failed ? NO_ANSWER : (query.data?.reading ?? null),
  };
}
