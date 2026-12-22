import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseAssessment, type Snapshot } from "./conductor";
import type { ReadingReason, ReadingResult } from "./conductor-claude";

type Source = "Claude" | "Codex";
type Receipt = {
  at: number;
  snapshot: (Snapshot & { revision: number }) | null;
  reason: ReadingReason | null;
  checksStopped?: boolean;
};

export function useConductorReading(
  source: Source,
  load: ((signal?: AbortSignal) => Promise<ReadingResult>) | null,
  now: () => number,
  refreshMs: number
) {
  const client = useQueryClient();
  const queryKey = ["conductor", source];
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<Receipt> => {
      const result = await load?.(signal);
      signal.throwIfAborted();
      const at = now();
      const empty = { at, snapshot: null, reason: "unavailable" } as const;
      if (!result) return empty;
      if (result.status === "unavailable") {
        const { reason } = result;
        // Claude can retain an observation across transport trouble. Codex needs
        // a new account match on every read. Neither survives loss of access.
        const transient = reason === "network" || reason === "unavailable";
        const prior =
          source === "Claude" && transient ? client.getQueryData<Receipt>(queryKey) : null;
        return { at, snapshot: prior?.snapshot ?? null, reason };
      }
      try {
        const parsed = parseAssessment(result.text, at);
        if (parsed.source !== source) return empty;
        // Positive revisions identify explicit imports. Automatic observations
        // share a stable key so a reread never remounts an open planner.
        const rows =
          source === "Codex" ? parsed.rows.map((row) => ({ ...row, passive: true })) : parsed.rows;
        return {
          at,
          snapshot: { ...parsed, rows, revision: 0 },
          reason: null,
          checksStopped: source === "Claude" && result.checksStopped === true,
        };
      } catch {
        // intentional-swallow: a malformed response cannot supply display fields.
        return empty;
      }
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
  return {
    checksStopped: query.data?.checksStopped === true,
    loading: load !== null && query.isPending,
    at: query.data?.at ?? 0,
    snapshot: load && !query.isError ? (query.data?.snapshot ?? null) : null,
    reason:
      load === null
        ? null
        : query.isError
          ? ("unavailable" as const)
          : (query.data?.reason ?? null),
  };
}
