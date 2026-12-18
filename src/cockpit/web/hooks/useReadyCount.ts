/**
 * useReadyCount — shared hook for the READY task count.
 *
 * Lifted from the (retired, mt#2423) SVG PlantPage so plant-board variants
 * could share it; now consumed by PlantFlowPage (the /plant board).
 *
 * Query key: ["plant-board", "ready-count", selectedSlug] (mt#4731 —
 * selectedSlug in the key so switching projects invalidates and refetches).
 * staleTime: 30s, refetchInterval: 60s (breath-clock cadence).
 */

import { useQuery } from "@tanstack/react-query";
import { useProject } from "../lib/project-context";
import { fetchTaskList } from "../lib/tasks-client";

async function fetchReadyTaskCount(queryParam?: { project: string }): Promise<number> {
  const tasks = await fetchTaskList(queryParam);
  return tasks.filter((t) => t.status === "READY").length;
}

export function useReadyCount() {
  const { selectedSlug, queryParam } = useProject();
  return useQuery({
    queryKey: ["plant-board", "ready-count", selectedSlug],
    queryFn: () => fetchReadyTaskCount(queryParam),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}
