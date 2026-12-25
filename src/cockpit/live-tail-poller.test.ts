/**
 * Tests for the Rung-1 live-tail poller helpers (mt#2232).
 *
 * Covers:
 *   1. `jsonlLineToLiveBlock` — JSONL line → SessionContextSnapshotBlock conversion
 *   2. `resolveJsonlPath` — JSONL file path resolution (via injected mock fsMod)
 *   3. `startLiveTail` — polling loop (via injected mock tailer + statFn)
 *
 * All filesystem operations are handled through the injectable `fsMod` /
 * `statFn` / `tailer` seams so no real disk I/O occurs in this test suite.
 */
import { afterEach, beforeEach, describe, test, expect } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";

import type { ResolveJsonlFsMod, TailerLike } from "./live-tail-poller";
import {
  cwdDescendantLikePatterns,
  jsonlLineToLiveBlock,
  resolveJsonlPath,
  startLiveTail,
} from "./live-tail-poller";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const SESSION_ID = "test-session-abc123";

const USER_LINE = {
  type: "user",
  uuid: "u1",
  timestamp: "2026-06-26T10:00:00.000Z",
  message: {
    role: "user",
    content: [{ type: "text", text: "Hello from user" }],
  },
};

const ASSISTANT_LINE = {
  type: "assistant",
  uuid: "a1",
  parentUuid: "u1",
  timestamp: "2026-06-26T10:00:01.000Z",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Hello from assistant" }],
  },
};

const SYSTEM_LINE = {
  type: "system",
  uuid: "s1",
  timestamp: "2026-06-26T10:00:02.000Z",
  message: { subtype: "init" },
};

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

/** Build a fake in-memory directory tree for resolveJsonlPath. */
function makeMockFsMod(files: string[]): ResolveJsonlFsMod {
  // files is a set of absolute paths that "exist"
  const fileSet = new Set(files);

  // Build a dir→children map from the file paths.
  // We only need one-level deep: claudeProjectsDir/subdir/file.jsonl
  const dirChildren: Map<string, string[]> = new Map();
  for (const fp of files) {
    const parts = fp.split("/");
    if (parts.length < 2) continue;
    // parent dir is all but last segment
    const parentDir = parts.slice(0, -1).join("/");
    const entry = parts.at(-1) ?? "";
    const parentChildren = dirChildren.get(parentDir) ?? [];
    if (!dirChildren.has(parentDir)) dirChildren.set(parentDir, parentChildren);
    parentChildren.push(entry);

    // also register the grandparent dir → parent as a subdir
    const grandparentDir = parts.slice(0, -2).join("/");
    const subdirName = parts.at(-2) ?? "";
    const grandChildren = dirChildren.get(grandparentDir) ?? [];
    if (!dirChildren.has(grandparentDir)) dirChildren.set(grandparentDir, grandChildren);
    if (!grandChildren.includes(subdirName)) {
      grandChildren.push(subdirName);
    }
  }

  return {
    async readdirWithTypes(dir: string) {
      const children = dirChildren.get(dir) ?? [];
      return children.map((name) => {
        const fullPath = `${dir}/${name}`;
        const isDir = dirChildren.has(fullPath);
        return { name, isDirectory: () => isDir };
      });
    },
    fileExists(path: string) {
      return fileSet.has(path);
    },
  };
}

/** Mock tailer that returns queued lines and tracks what offset was set. */
class MockTailer implements TailerLike {
  private queue: unknown[] = [];
  public lastSetOffset: number | null = null;
  public forgotPath: string | null = null;
  public reads = 0;

  queueLines(...lines: unknown[]): void {
    this.queue.push(...lines);
  }

  setOffset(_path: string, offset: number): void {
    this.lastSetOffset = offset;
  }

  forget(path: string): void {
    this.forgotPath = path;
  }

  async readNew<T = unknown>(_path: string): Promise<{ lines: T[] }> {
    this.reads++;
    const lines = this.queue.splice(0) as T[];
    return { lines };
  }
}

// ---------------------------------------------------------------------------
// jsonlLineToLiveBlock
// ---------------------------------------------------------------------------

describe("jsonlLineToLiveBlock", () => {
  test("converts a user line to a live block with live: id scheme", () => {
    const block = jsonlLineToLiveBlock(SESSION_ID, 0, USER_LINE);
    expect(block).not.toBeNull();
    expect(block?.id).toBe(`${SESSION_ID}:live:0`);
    expect(block?.rawJsonlType).toBe("user");
    expect(block?.type).toBe("user-prompt");
    expect(block?.source).toBe("observed");
    expect(block?.timestamp).toBe("2026-06-26T10:00:00.000Z");
  });

  test("converts an assistant line to a live block", () => {
    const block = jsonlLineToLiveBlock(SESSION_ID, 1, ASSISTANT_LINE);
    expect(block).not.toBeNull();
    expect(block?.id).toBe(`${SESSION_ID}:live:1`);
    expect(block?.rawJsonlType).toBe("assistant");
    expect(block?.type).toBe("assistant-text");
  });

  test("returns null for system lines (filtered out)", () => {
    const block = jsonlLineToLiveBlock(SESSION_ID, 0, SYSTEM_LINE);
    expect(block).toBeNull();
  });

  test("returns null for null input", () => {
    const block = jsonlLineToLiveBlock(SESSION_ID, 0, null);
    expect(block).toBeNull();
  });

  test("returns null for a line missing timestamp", () => {
    const noTs = { type: "user", uuid: "x", message: { role: "user", content: [] } };
    const block = jsonlLineToLiveBlock(SESSION_ID, 0, noTs);
    expect(block).toBeNull();
  });

  test("uses the supplied counter as the live: id index", () => {
    const b0 = jsonlLineToLiveBlock(SESSION_ID, 0, USER_LINE);
    const b1 = jsonlLineToLiveBlock(SESSION_ID, 1, USER_LINE);
    const b2 = jsonlLineToLiveBlock(SESSION_ID, 2, ASSISTANT_LINE);
    expect(b0?.id).toBe(`${SESSION_ID}:live:0`);
    expect(b1?.id).toBe(`${SESSION_ID}:live:1`);
    expect(b2?.id).toBe(`${SESSION_ID}:live:2`);
  });
});

// ---------------------------------------------------------------------------
// resolveJsonlPath
// ---------------------------------------------------------------------------

describe("resolveJsonlPath", () => {
  const PROJECTS_ROOT = "/mock/claude/projects";
  const PROJ_SUBDIR = `${PROJECTS_ROOT}/encoded-project`;
  const FILE_PATH = `${PROJ_SUBDIR}/${SESSION_ID}.jsonl`;

  test("finds JSONL file via projectDir fast-path", async () => {
    const fsMod = makeMockFsMod([FILE_PATH]);
    const result = await resolveJsonlPath(SESSION_ID, {
      projectDir: PROJ_SUBDIR,
      fsMod,
    });
    expect(result).toBe(FILE_PATH);
  });

  test("finds JSONL file by scanning under claudeProjectsDir", async () => {
    const fsMod = makeMockFsMod([FILE_PATH]);
    const result = await resolveJsonlPath(SESSION_ID, {
      claudeProjectsDir: PROJECTS_ROOT,
      fsMod,
    });
    expect(result).toBe(FILE_PATH);
  });

  test("returns null when file not found in scan", async () => {
    const fsMod = makeMockFsMod([]);
    const result = await resolveJsonlPath("nonexistent-session-id", {
      claudeProjectsDir: PROJECTS_ROOT,
      fsMod,
    });
    expect(result).toBeNull();
  });

  test("returns null when claudeProjectsDir does not exist (readdirWithTypes throws)", async () => {
    const fsMod: ResolveJsonlFsMod = {
      async readdirWithTypes(_dir: string) {
        throw new Error("ENOENT: no such file or directory");
      },
      fileExists: () => false,
    };
    const result = await resolveJsonlPath(SESSION_ID, {
      claudeProjectsDir: "/nonexistent/path",
      fsMod,
    });
    expect(result).toBeNull();
  });

  test("returns null when projectDir is provided but file does not exist", async () => {
    const fsMod = makeMockFsMod([]); // no files exist
    const result = await resolveJsonlPath(SESSION_ID, {
      projectDir: PROJ_SUBDIR,
      fsMod,
    });
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// startLiveTail
// ---------------------------------------------------------------------------

describe("startLiveTail", () => {
  const JSONL_PATH = "/mock/sessions/test-session.jsonl";

  beforeEach(() => clock.useFakeTimers());
  afterEach(() => clock.useRealTimers());

  test("calls onBlock with new turns queued after connection", async () => {
    const tailer = new MockTailer();
    const statFn = async (_path: string) => ({ size: 1000 });
    const received: unknown[] = [];

    // Queue the assistant line BEFORE startLiveTail so it appears in the first poll.
    tailer.queueLines(ASSISTANT_LINE);

    const stopTail = await startLiveTail(
      JSONL_PATH,
      SESSION_ID,
      (block) => {
        received.push(block);
      },
      { pollMs: 20, tailer, statFn }
    );

    await pass(19);
    expect(received).toEqual([]);
    await pass(1); // the first poll
    stopTail();

    expect(received.length).toBe(1);
    const block = received[0] as { rawJsonlType: string; id: string };
    expect(block.rawJsonlType).toBe("assistant");
    expect(block.id).toBe(`${SESSION_ID}:live:0`);
  });

  test("seeds tailer offset to current EOF (stat.size) at startup", async () => {
    const tailer = new MockTailer();
    const statFn = async (_path: string) => ({ size: 4096 });

    const stop = await startLiveTail(JSONL_PATH, SESSION_ID, () => {}, {
      pollMs: 100,
      tailer,
      statFn,
    });
    stop();

    expect(tailer.lastSetOffset).toBe(4096);
  });

  test("skips system lines (jsonlLineToLiveBlock returns null for them)", async () => {
    const tailer = new MockTailer();
    const statFn = async (_path: string) => ({ size: 0 });
    const received: unknown[] = [];

    tailer.queueLines(SYSTEM_LINE);

    const stop = await startLiveTail(
      JSONL_PATH,
      SESSION_ID,
      (block) => {
        received.push(block);
      },
      { pollMs: 20, tailer, statFn }
    );

    await pass(80);
    stop();

    // It did poll, and so was handed the line.
    expect(tailer.reads).toBeGreaterThan(0);
    expect(received.length).toBe(0);
  });

  test("stop() halts polling — no blocks delivered after stop", async () => {
    const tailer = new MockTailer();
    const statFn = async (_path: string) => ({ size: 0 });
    const received: unknown[] = [];

    const stop = await startLiveTail(
      JSONL_PATH,
      SESSION_ID,
      (block) => {
        received.push(block);
      },
      { pollMs: 20, tailer, statFn }
    );

    stop();

    // Queue lines AFTER stop — they should never arrive.
    tailer.queueLines(USER_LINE, ASSISTANT_LINE);

    await pass(80);

    expect(received.length).toBe(0);
  });

  test("stop() calls tailer.forget with the jsonlPath", async () => {
    const tailer = new MockTailer();
    const statFn = async (_path: string) => ({ size: 0 });

    const stop = await startLiveTail(JSONL_PATH, SESSION_ID, () => {}, {
      pollMs: 100,
      tailer,
      statFn,
    });
    stop();

    expect(tailer.forgotPath).toBe(JSONL_PATH);
  });

  test("does NOT leak historical content when the file is absent at connect, then appears (R1)", async () => {
    // statFn throws (file absent) until the 2nd call, when the file "appears".
    let statCalls = 0;
    const statFn = async (_path: string) => {
      statCalls++;
      if (statCalls < 2) throw new Error("ENOENT: no such file or directory");
      return { size: 5000 };
    };

    // Tailer that only yields lines queued AFTER the offset is seeded — models
    // "read from byte offset": content present before the seed is below the
    // offset and must never be returned.
    class SeedAwareTailer implements TailerLike {
      private appends: unknown[] = [];
      private isSeeded = false;
      public lastSetOffset: number | null = null;
      public forgotPath: string | null = null;
      queueAppendAfterSeed(...lines: unknown[]): void {
        this.appends.push(...lines);
      }
      setOffset(_path: string, offset: number): void {
        this.lastSetOffset = offset;
        this.isSeeded = true;
      }
      forget(path: string): void {
        this.forgotPath = path;
      }
      async readNew<T = unknown>(_path: string): Promise<{ lines: T[] }> {
        if (!this.isSeeded) return { lines: [] as T[] };
        return { lines: this.appends.splice(0) as T[] };
      }
    }

    const tailer = new SeedAwareTailer();
    const received: unknown[] = [];
    const stop = await startLiveTail(JSONL_PATH, SESSION_ID, (b) => received.push(b), {
      pollMs: 15,
      tailer,
      statFn,
    });

    // Absent at connect. The first poll finds the file and only notes its size.
    expect(tailer.lastSetOffset).toBeNull();
    await pass(15);
    expect(tailer.lastSetOffset).toBe(5000);
    expect(received).toEqual([]);

    // A genuine append arrives only after that, and the next poll delivers it.
    tailer.queueAppendAfterSeed(ASSISTANT_LINE);
    await pass(15);
    stop();

    // Seeded LATE, to the size-at-appearance (no offset-0 history leak).
    expect(tailer.lastSetOffset).toBe(5000);
    // Only the post-seed append is delivered.
    expect(received.length).toBe(1);
    expect((received[0] as { rawJsonlType: string }).rawJsonlType).toBe("assistant");
  });

  test("does not overlap polls when readNew is slower than pollMs (reentrancy guard, R1)", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let reads = 0;
    const slowTailer: TailerLike = {
      setOffset() {},
      forget() {},
      async readNew<T = unknown>(): Promise<{ lines: T[] }> {
        reads++;
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
        concurrent--;
        return { lines: [] as T[] };
      },
    };
    const statFn = async (_path: string) => ({ size: 0 });

    const stop = await startLiveTail(JSONL_PATH, SESSION_ID, () => {}, {
      pollMs: 5,
      tailer: slowTailer,
      statFn,
    });
    await pass(130);
    stop();
    expect(reads).toBeGreaterThan(1);

    // The in-flight guard must prevent two reads running at once despite
    // pollMs (5) being far shorter than the read duration (40).
    expect(maxConcurrent).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// cwdDescendantLikePatterns
// ---------------------------------------------------------------------------

describe("cwdDescendantLikePatterns", () => {
  test("emits POSIX and Windows descendant patterns for a plain workdir", () => {
    const { posix, windows } = cwdDescendantLikePatterns("/home/u/proj");
    expect(posix).toBe("/home/u/proj/%");
    // Windows pattern: a literal backslash separator before the % wildcard.
    expect(windows).toBe("/home/u/proj\\\\%");
  });

  test("escapes LIKE wildcards (% and _) and backslashes in the workdir literal", () => {
    const { posix } = cwdDescendantLikePatterns("/a_b/c%d/e\\f");
    // _ -> \_, % -> \%, \ -> \\ — each special char prefixed with the escape char.
    expect(posix).toBe("/a\\_b/c\\%d/e\\\\f/%");
  });
});
