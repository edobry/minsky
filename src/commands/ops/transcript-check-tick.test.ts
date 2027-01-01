import { describe, expect, test } from "bun:test";
import {
  COMPARED_SINCE_MS,
  snapshotChat,
  type ChatSnapshot,
  type StoredChat,
} from "@minsky/domain/transcripts/chat-file-comparison";
import {
  transcriptCheckStatePath,
  type SaveDelayJournal,
} from "@minsky/domain/transcripts/save-delay-journal";
import { checkTranscripts, type TranscriptCheckDeps } from "./transcript-check-tick";

const NOW = COMPARED_SINCE_MS + 48 * 3_600_000;
const CHAT = "chat-a";
const FOUND = "found";
const NOTHING = "nothing-found";

const journal = (rounds: number, lateRounds: number, errorRounds = 0): SaveDelayJournal => ({
  updatedAt: new Date(NOW - 30_000).toISOString(),
  roundMs: 5_000,
  rounds,
  lateRounds,
  errorRounds,
  lateMinutes:
    lateRounds === 0
      ? []
      : [
          {
            at: new Date(NOW - 3_600_000).toISOString(),
            ageMs: 191_000,
            chat: CHAT,
            ingestError: false,
          },
        ],
});

/** A job a day after a run that saw 1,000 rounds, none late. One quiet chat of ten lines. */
function setUp(
  options: {
    journal?: SaveDelayJournal | null;
    removedPlace?: number;
    ingestError?: boolean;
    openTasks?: number;
    filesFail?: boolean;
  } = {}
) {
  const state = {
    file: JSON.stringify({
      takenAt: new Date(NOW - 86_400_000).toISOString(),
      rounds: 1_000,
      lateRounds: 0,
      errorRounds: 0,
    }) as string | null,
  };
  const filed: { title: string; spec: string; tags: string[] | undefined }[] = [];
  const slept: number[] = [];
  const snapshot: ChatSnapshot = {
    id: CHAT,
    kind: "quiet",
    isQuiet: true,
    lines: 10,
    times: Array.from({ length: 10 }, () => NOW - 7_200_000),
    turnLines: new Map([["u1", 1]]),
    turns: null,
  };
  const stored: StoredChat = {
    storedLines: options.removedPlace === undefined ? 10 : 9,
    lastOrdinal: 9,
    hasRow: true,
    ingestError: options.ingestError === true,
    readableUuids: new Set(["u1"]),
    missingPlaces: options.removedPlace === undefined ? [] : [options.removedPlace],
    turns: [],
  };
  const current = options.journal === undefined ? journal(18_000, 0) : options.journal;
  const deps: TranscriptCheckDeps = {
    now: () => NOW,
    loadJournal: () => (current === null ? null : JSON.stringify(current)),
    loadState: () => state.file,
    saveState: (_path, text) => {
      state.file = text;
    },
    listFiles: async () => {
      if (options.filesFail) throw new Error("ENOENT: no such folder");
      return [{ path: `/chats/${CHAT}.jsonl`, size: 100, ino: 1, mtimeMs: NOW - 7_200_000 }];
    },
    snapshot: async () => snapshot,
    readStored: async () => new Map([[CHAT, stored]]),
    sleep: async (ms) => {
      slept.push(ms);
    },
    random: () => 0,
    tasks: {
      listTasks: async () =>
        Array.from({ length: options.openTasks ?? 0 }, (_, i) => ({
          id: `mt#${i}`,
          title: "open",
          status: "TODO",
        })),
      createTaskFromTitleAndSpec: async (title, spec, createOptions) => {
        filed.push({ title, spec, tags: createOptions?.tags });
        return { id: "mt#1", title, status: "TODO" };
      },
    },
  };
  return { deps, state, filed, slept };
}

describe("transcript-check job", () => {
  for (const code of ["EACCES", "EMFILE", "ENOENT"]) {
    test(`opening a sampled chat returns ${code}`, async () => {
      const { deps } = setUp();
      deps.snapshot = (chat, id, now) =>
        snapshotChat(chat, id, now, async () => {
          throw Object.assign(new Error(code), { code });
        });

      const result = await checkTranscripts(deps, false);

      expect(result.compared).toEqual([]);
      if (code === "ENOENT") {
        expect(result.failures).toEqual([]);
        expect(result.outcome).toBe(NOTHING);
      } else {
        expect(result.outcome).toBe(FOUND);
        expect(result.failures).toHaveLength(1);
        expect(result.failures[0]).toContain(CHAT);
        expect(result.failures[0]).toContain(code);
      }
    });
  }

  test("only a supervised run advances the shared record", async () => {
    const { deps, state } = setUp();
    const before = state.file;
    const shared = transcriptCheckStatePath();
    const files = new Map([[shared, before]]);
    deps.loadState = (path) => files.get(path) ?? null;
    deps.saveState = (path, contents) => {
      files.set(path, contents);
    };

    await checkTranscripts(deps, false, "/state/manual.json");
    expect(files.get(shared)).toBe(before);
    expect(files.get("/state/manual.json.transcript-check.json")).toBeDefined();

    await checkTranscripts(deps, false);
    expect(JSON.parse(files.get(shared) ?? "")).toMatchObject({
      takenAt: new Date(NOW).toISOString(),
      rounds: 18_000,
    });
  });

  test("when all is well it finds nothing, files nothing and keeps the totals", async () => {
    const job = setUp();
    const result = await checkTranscripts(job.deps, true);
    expect(result.outcome).toBe(NOTHING);
    expect(result.compared).toHaveLength(1);
    expect(job.filed).toEqual([]);
    expect(JSON.parse(job.state.file ?? "")).toMatchObject({ rounds: 18_000, lateRounds: 0 });
  });

  test("one line removed from the database: the comparison names the chat", async () => {
    const job = setUp({ removedPlace: 4 });
    const result = await checkTranscripts(job.deps, false);
    expect(result.outcome).toBe(FOUND);
    expect(result.findings).toEqual([
      `Chat ${CHAT} (quiet, 10 lines in the file): 1 lines missing in transcript_lines, 0 left out of the readable chat, turns that differ: not compared.`,
    ]);
    // Dry-run files nothing.
    expect(job.filed).toEqual([]);
  });

  test("live: files one task with the finding, and none while one is open", async () => {
    const job = setUp({ removedPlace: 4 });
    expect((await checkTranscripts(job.deps, true)).outcome).toBe("filed");
    expect(job.filed).toHaveLength(1);
    expect(job.filed[0]?.tags).toEqual(["transcript-check", "transcripts"]);
    expect(job.filed[0]?.spec).toContain(`Chat ${CHAT}`);

    const second = setUp({ removedPlace: 4, openTasks: 1 });
    expect((await checkTranscripts(second.deps, true)).outcome).toBe("already-open");
    expect(second.filed).toEqual([]);
  });

  test("more than five minutes of late lines since the last run is a finding", async () => {
    // 100 late rounds of 5 s are 8.3 minutes.
    const job = setUp({ journal: journal(18_000, 100) });
    const result = await checkTranscripts(job.deps, false);
    expect(result.outcome).toBe(FOUND);
    expect(result.findings[0]).toContain("more than 30 s late for 8.3 minutes");
    expect(result.findings[0]).toContain(`191 s at`);
    expect(result.findings[0]).toContain(`in chat ${CHAT}`);
  });

  test("late time below the limit, or from before the last run, is no finding", async () => {
    expect(
      (await checkTranscripts(setUp({ journal: journal(18_000, 50) }).deps, false)).outcome
    ).toBe(NOTHING);
    const job = setUp({ journal: journal(18_000, 100) });
    job.state.file = JSON.stringify({
      takenAt: new Date(NOW - 86_400_000).toISOString(),
      rounds: 17_000,
      lateRounds: 100,
      errorRounds: 0,
    });
    expect((await checkTranscripts(job.deps, false)).outcome).toBe(NOTHING);
  });

  test("no totals from the Cockpit is a failure, not a good result", async () => {
    const job = setUp({ journal: null });
    const result = await checkTranscripts(job.deps, false);
    expect(result.outcome).toBe(FOUND);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("not measured");
    // It waited for the Cockpit before it said so.
    expect(job.slept.filter((ms) => ms === 10_000)).toHaveLength(12);
    // The run is still written down, with the earlier totals: the Cockpit reads its time.
    expect(JSON.parse(job.state.file ?? "")).toEqual({
      takenAt: new Date(NOW).toISOString(),
      rounds: 1_000,
      lateRounds: 0,
      errorRounds: 0,
    });
  });

  test("a chat whose last ingest failed is named with its lines, and is no finding", async () => {
    const result = await checkTranscripts(
      setUp({ removedPlace: 4, ingestError: true }).deps,
      false
    );
    expect(result.outcome).toBe(NOTHING);
    expect(result.ingestFailed).toEqual([{ chat: CHAT, unstoredLines: 1 }]);
  });

  test("says which share of the time since the last run the meter ran", async () => {
    // 17,000 rounds of 5 s in a day.
    expect((await checkTranscripts(setUp().deps, false)).measuredShare).toBe(0.98);
    const hardly = await checkTranscripts(setUp({ journal: journal(1_700, 0) }).deps, false);
    expect(hardly.measuredShare).toBe(0.04);
  });

  test("totals that the Cockpit stopped writing are a failure", async () => {
    const old = { ...journal(18_000, 0), updatedAt: new Date(NOW - 3_600_000).toISOString() };
    const result = await checkTranscripts(setUp({ journal: old }).deps, false);
    expect(result.failures[0]).toContain("last wrote its totals at");
  });

  test("a meter that could not measure in a tenth of its rounds is a failure", async () => {
    const result = await checkTranscripts(
      setUp({ journal: journal(18_000, 0, 2_000) }).deps,
      false
    );
    expect(result.failures[0]).toContain("2000 of 17000 rounds");
  });

  test("a chat folder that cannot be read is a failure, not zero missing lines", async () => {
    const job = setUp({ filesFail: true });
    const result = await checkTranscripts(job.deps, true);
    expect(result.outcome).toBe("filed");
    expect(result.failures[0]).toContain("could not be compared");
    expect(job.filed[0]?.title).toContain("a part of the check could not run");
  });
});
