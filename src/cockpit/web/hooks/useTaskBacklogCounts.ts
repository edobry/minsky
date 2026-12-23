/**
 * useTaskBacklogCounts — shared hook for the S4 backlog feed tank's TODO /
 * PLANNING counts (mt#2590).
 *
 * Mirrors useReadyCount.ts (same /api/tasks source, same shape), but counts
 * the two upstream statuses instead of READY. Kept as a separate hook (rather
 * than folding into useReadyCount) to keep each hook's query key + fetch
 * scoped to exactly what it renders, matching the existing one-hook-per-metric
 * convention on this board.
 *
 * Query key: ["plant-board", "backlog-counts", selectedSlug] (mt#4731 —
 * selectedSlug in the key so switching projects invalidates and refetches).
 * staleTime: 30s, refetchInterval: 60s (breath-clock cadence, matching useReadyCount).
 */
import { useQuery } from "@tanstack/react-query";
import { useProject } from "../lib/project-context";
import { fetchTaskList } from "../lib/tasks-client";

export interface BacklogCounts {
  todo: number;
  planning: number;
}

async function fetchBacklogCounts(queryParam?: { project: string }): Promise<BacklogCounts> {
  const tasks = await fetchTaskList(queryParam);
  let todo = 0;
  let planning = 0;
  for (const t of tasks) {
    if (t.status === "TODO") todo++;
    else if (t.status === "PLANNING") planning++;
  }
  return { todo, planning };
}

export function useTaskBacklogCounts() {
  const { selectedSlug, queryParam } = useProject();
  return useQuery({
    queryKey: ["plant-board", "backlog-counts", selectedSlug],
    queryFn: () => fetchBacklogCounts(queryParam),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}
