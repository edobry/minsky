/**
 * What the Cockpit server holds in memory, for the capture that is written before the
 * tray's memory limit ends the process (mt#5909).
 */
import { statSync } from "node:fs";
import { BYTES_PER_MB } from "@minsky/shared/constants";
import { TranscriptWatcherTracker, type IngestLoad } from "./transcript-watcher-tracker";

export interface CockpitMemoryDescription {
  heapUsedMb: number;
  /** Memory outside the JavaScript heap: buffers, and text on its way to or from the database. */
  externalMb: number;
  transcriptIngests: IngestLoad;
}

export function describeCockpitMemory(
  tracker: TranscriptWatcherTracker = TranscriptWatcherTracker.getInstance(),
  sizeOf: (path: string) => number = fileSize,
  usage: { heapUsed: number; external: number } = process.memoryUsage()
): CockpitMemoryDescription {
  return {
    heapUsedMb: Math.round(usage.heapUsed / BYTES_PER_MB),
    externalMb: Math.round(usage.external / BYTES_PER_MB),
    transcriptIngests: tracker.describeIngests(sizeOf),
  };
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    // intentional-swallow: the file was deleted meanwhile; it holds nothing now
    return 0;
  }
}
