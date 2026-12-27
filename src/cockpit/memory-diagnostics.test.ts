import { describe, expect, test } from "bun:test";

import { describeCockpitMemory } from "./memory-diagnostics";
import { TranscriptWatcherTracker } from "./transcript-watcher-tracker";

const MB = 1024 * 1024;

describe("describeCockpitMemory", () => {
  test("names the running ingests and adds up the waiting ones", () => {
    const tracker = new TranscriptWatcherTracker();
    tracker.recordIngestStarted("/projects/a/long-chat.jsonl");
    tracker.recordIngestWaiting("/projects/a/second.jsonl");
    tracker.recordIngestWaiting("/projects/b/third.jsonl");

    const description = describeCockpitMemory(tracker, () => 50 * MB, {
      heapUsed: 700 * MB,
      external: 300 * MB,
    });

    expect(description).toMatchObject({
      heapUsedMb: 700,
      externalMb: 300,
      transcriptIngests: {
        running: [{ file: "long-chat.jsonl", megabytes: 50 }],
        waiting: 2,
        waitingMegabytes: 100,
      },
    });
  });

  test("a file that is gone counts as zero", () => {
    const tracker = new TranscriptWatcherTracker();
    tracker.recordIngestStarted("/made-up/does-not-exist.jsonl");

    expect(describeCockpitMemory(tracker).transcriptIngests.running).toMatchObject([
      { file: "does-not-exist.jsonl", megabytes: 0 },
    ]);
  });
});
