import type { WidgetModule, WidgetContext, WidgetData } from "../types";
import { getSharedMemoryService } from "./shared-memory-service";
import { describeWidgetDegradedReason } from "../db-providers";
import type { MemoryServiceSurface } from "@minsky/domain/memory/memory-service";
import type {
  MemoryRecord,
  MemorySearchIssue,
  MemorySearchResult,
} from "@minsky/domain/memory/types";

export interface MemoriesDetailPayload {
  record: MemoryRecord;
  lineage: MemoryRecord[];
  lineageTruncated: boolean;
  similar: MemorySearchResult[];
  similarIssue?: MemorySearchIssue;
}

export function createMemoriesDetailWidget(
  getService: () => Promise<MemoryServiceSurface | null>
): WidgetModule {
  return {
    id: "memories-detail",
    title: "Memories — Detail",
    updateMode: { type: "manual" },
    async fetch(ctx: WidgetContext): Promise<WidgetData> {
      const id = ctx.query?.id;
      if (!id) {
        return { state: "degraded", reason: "Missing required query param: id" };
      }

      try {
        const memSvc = await getService();
        if (!memSvc) {
          return {
            state: "degraded",
            reason: "Memory service unavailable — DB not connected",
          };
        }

        // The route may carry a short ID. Resolve it once and use the canonical
        // UUID for both lineage and related items, including older adapters.
        const record = await memSvc.get(id);
        if (!record) {
          // widget-degraded-message: genuine not-found (mt#3661 Category B) —
          // already cause-carrying (names the exact id that wasn't found), not
          // an interpolated raw driver/error message. Out of scope for the
          // mt#3825 catch-all conversion below.
          return { state: "degraded", reason: `Memory not found: ${id}` };
        }

        const options = { limit: 5 };
        const related =
          memSvc.similarWithStatus?.(record.id, options) ??
          memSvc.similar(record.id, options).then((results) => ({ results, issue: undefined }));
        const [lineageResult, similarResult] = await Promise.allSettled([
          memSvc.lineage(record.id),
          related,
        ]);

        const lineage =
          lineageResult.status === "fulfilled"
            ? lineageResult.value
            : { chain: [], truncated: false };
        const { results: similar, issue } =
          similarResult.status === "fulfilled"
            ? similarResult.value
            : { results: [], issue: "storage-unavailable" as const };

        const payload: MemoriesDetailPayload = {
          record,
          lineage: lineage.chain,
          lineageTruncated: lineage.truncated,
          similar,
          ...(issue && { similarIssue: issue }),
        };

        return { state: "ok", payload };
      } catch (err) {
        return { state: "degraded", reason: describeWidgetDegradedReason("memories detail", err) };
      }
    },
  };
}

export const memoriesDetailWidget = createMemoriesDetailWidget(getSharedMemoryService);
