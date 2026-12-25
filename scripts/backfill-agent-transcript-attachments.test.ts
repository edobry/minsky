import { describe, expect, test } from "bun:test";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { AttachmentRow } from "@minsky/domain/transcripts/attachment-row-builder";
import type {
  AgentSessionId,
  DiscoveredSession,
  RawTurnLine,
} from "@minsky/domain/transcripts/transcript-source";
import {
  readAttachmentLines,
  runAttachmentBackfill,
} from "./backfill-agent-transcript-attachments";

const EXECUTE = "--execute";
const FIRST = "first" as AgentSessionId;
const SECOND = "second" as AgentSessionId;
const ATTACHMENT = { type: "attachment", attachment: { type: "file" } };
const SYSTEM = { type: "system", subtype: "turn_duration" };

function file(
  agentSessionId: AgentSessionId,
  jsonlPath: string = agentSessionId
): DiscoveredSession {
  return { agentSessionId, jsonlPath, harness: "synthetic", isSubagent: false, mtime: new Date(0) };
}

function fixture(
  files = [file(FIRST)],
  lines: RawTurnLine[] = [ATTACHMENT],
  existing = new Map<AgentSessionId, number[]>([[FIRST, []]]),
  beforeInsert?: () => void
) {
  const reads: string[] = [];
  const writes: AttachmentRow[][] = [];
  let selects = 0;
  const source = {
    async *discoverSessions() {
      yield* files;
    },
    isRetainedLine: (line: RawTurnLine) => line.type !== "file-history-snapshot",
    getJsonlTimestamp: (line: RawTurnLine) => line.timestamp,
  };
  async function* readLines(path: string) {
    reads.push(path);
    yield* lines;
  }
  const db = {
    select() {
      selects++;
      const where = () =>
        Array.from(existing, ([agentSessionId, indices]) =>
          (indices.length ? indices : [null]).map((lineIndex) => ({ agentSessionId, lineIndex }))
        ).flat();
      return { from: () => ({ leftJoin: () => ({ where }) }) };
    },
    insert() {
      return {
        values(rows: AttachmentRow[]) {
          writes.push([...rows]);
          beforeInsert?.();
          return {
            onConflictDoNothing: () => ({
              returning: () =>
                rows.filter(({ agentSessionId, lineIndex }) => {
                  const indices = existing.get(agentSessionId as AgentSessionId);
                  if (!indices) throw new Error("Missing parent");
                  if (indices.includes(lineIndex)) return false;
                  indices.push(lineIndex);
                  return true;
                }),
            }),
          };
        },
      };
    },
  };
  return {
    deps: { source, readLines, connect: async () => db as unknown as PostgresJsDatabase },
    writes,
    reads,
    selects: () => selects,
  };
}

describe("attachment backfill", () => {
  // mt#5418: on a plain invocation a missing row used to trigger an INSERT.
  test("previews a missing attachment without submitting any writes", async () => {
    const { deps, writes } = fixture();

    const result = await runAttachmentBackfill([], deps);

    expect(writes).toEqual([]);
    expect(result).toMatchObject({ mode: "preview", sessionsScanned: 1, rows: 1, exitCode: 0 });
  });

  test("excludes existing and repeated keys, keeping identical indices on other parents", async () => {
    const orphan = "orphan" as AgentSessionId;
    const { deps, reads, writes, selects } = fixture(
      [file(FIRST), file(orphan), file(SECOND), file(FIRST, "duplicate")],
      [
        { type: "file-history-snapshot" },
        { type: "last-prompt" },
        ATTACHMENT,
        { type: "user" },
        SYSTEM,
      ],
      new Map([
        [FIRST, [0]],
        [SECOND, []],
      ])
    );

    const preview = await runAttachmentBackfill([], deps);

    // Only the first discovered path defines a conversation's line indices.
    expect(preview).toMatchObject({ mode: "preview", rows: 3, linesScanned: 6 });
    expect(writes).toEqual([]);
    expect(reads).toEqual([FIRST, SECOND]);
    expect(selects()).toBe(1);
  });

  test("never combines conflicting positions from divergent copies of one conversation", async () => {
    const copy = "divergent";
    const { deps, writes } = fixture([file(FIRST), file(FIRST, copy)]);
    deps.readLines = async function* (path) {
      yield path === copy ? ATTACHMENT : { type: "user" };
      yield SYSTEM;
    };

    const preview = await runAttachmentBackfill([], deps);
    const execution = await runAttachmentBackfill([EXECUTE], deps);

    expect(preview).toMatchObject({ mode: "preview", sessionsScanned: 1, rows: 1 });
    expect(execution).toMatchObject({ mode: "execute", sessionsScanned: 1, rows: 1 });
    expect(writes.flat().map(({ lineIndex }) => lineIndex)).toEqual([1]);
  });

  test("executes only missing rows in bulk and submits no writes on a rerun", async () => {
    const { deps, writes } = fixture(
      [file(FIRST), file(SECOND), file(FIRST, "copy")],
      [ATTACHMENT, { type: "last-prompt" }, { type: "user" }, SYSTEM],
      new Map([
        [FIRST, [0]],
        [SECOND, []],
      ])
    );

    const result = await runAttachmentBackfill([EXECUTE], deps);
    const again = await runAttachmentBackfill([EXECUTE], deps);

    expect(result).toMatchObject({ mode: "execute", rows: 3, exitCode: 0 });
    expect(again).toMatchObject({ mode: "execute", rows: 0, exitCode: 0 });
    expect(writes).toHaveLength(1);
    expect(
      writes.flat().map(({ agentSessionId, lineIndex }) => [agentSessionId, lineIndex])
    ).toEqual([
      [FIRST, 2],
      [SECOND, 0],
      [SECOND, 2],
    ]);
  });

  test("reports only successful inserts when another writer wins a conflict", async () => {
    const indices: number[] = [];
    const { deps, writes } = fixture(
      [file(FIRST)],
      [ATTACHMENT, SYSTEM],
      new Map([[FIRST, indices]]),
      () => indices.push(0)
    );

    const result = await runAttachmentBackfill([EXECUTE], deps);

    expect(writes.flat()).toHaveLength(2);
    expect(result).toMatchObject({ mode: "execute", rows: 1, exitCode: 0 });
  });

  test.each([{ argv: ["--execute=false"] }, { argv: [EXECUTE, "--help"] }])(
    "requires an unambiguous execute flag ($argv)",
    async ({ argv }) => {
      const { deps, writes } = fixture();

      const result = await runAttachmentBackfill(argv, deps);

      expect(writes).toEqual([]);
      expect(result).toMatchObject({ mode: "preview", rows: 1 });
    }
  );

  test("skips file reads and exits successfully when the database is unavailable", async () => {
    const { deps, reads, writes } = fixture();

    const result = await runAttachmentBackfill([EXECUTE], {
      ...deps,
      connect: async () => {
        throw new Error("No database");
      },
    });

    expect(result).toMatchObject({ mode: "skip", exitCode: 0 });
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  });

  test("an empty source requires no queries", async () => {
    const { deps, writes, selects } = fixture([]);

    const result = await runAttachmentBackfill([], deps);

    expect(result).toMatchObject({ mode: "preview", sessionsScanned: 0, rows: 0 });
    expect(selects()).toBe(0);
    expect(writes).toEqual([]);
  });

  test("a long history inserts one new row in one statement", async () => {
    const history = Array.from({ length: 10_000 }, (_, i) => i);
    const { deps, writes, selects } = fixture(
      [file(FIRST)],
      [...history.map(() => ATTACHMENT), SYSTEM],
      new Map([[FIRST, history]])
    );

    const result = await runAttachmentBackfill([EXECUTE], deps);

    expect(result).toMatchObject({ mode: "execute", rows: 1 });
    expect(selects()).toBe(1);
    expect(writes).toHaveLength(1);
    expect(writes.flat().map((row) => row.lineIndex)).toEqual([10_000]);
  });

  test("a full batch and a partial batch use the same keys as the preview", async () => {
    const lines = Array.from({ length: 101 }, () => ATTACHMENT);
    const { deps, writes } = fixture([file(FIRST), file(FIRST, "copy")], lines);

    const preview = await runAttachmentBackfill([], deps);
    expect(writes).toEqual([]);
    const execution = await runAttachmentBackfill([EXECUTE], deps);

    expect(preview).toMatchObject({ mode: "preview", rows: lines.length });
    expect(execution).toMatchObject({ mode: "execute", rows: lines.length });
    expect(writes.map((batch) => batch.length)).toEqual([100, 1]);
    expect(writes.flat().map((row) => row.lineIndex)).toEqual(lines.map((_, index) => index));
  });

  test.each([{ argv: [] }, { argv: [EXECUTE] }])(
    "an open failure is not a successful empty scan ($argv)",
    async ({ argv }) => {
      const { deps, writes } = fixture();
      const result = await runAttachmentBackfill(argv, {
        ...deps,
        // Exercise the JSONL reader's actual open-error behavior with a fake opener.
        readLines: (path) =>
          readAttachmentLines(path, async () => {
            throw new Error("File disappeared");
          }),
      });

      expect(result).toMatchObject({
        sessionsScanned: 0,
        sessionsErrored: 1,
        rows: 0,
        exitCode: 1,
      });
      expect(writes).toEqual([]);
    }
  );

  test("an interrupted read reports failure and excludes the partial file", async () => {
    const { deps, writes } = fixture(
      [file(FIRST), file(SECOND)],
      [ATTACHMENT],
      new Map([
        [FIRST, []],
        [SECOND, []],
      ])
    );
    deps.readLines = async function* (id) {
      yield ATTACHMENT;
      if (id === FIRST) throw new Error("Interrupted");
    };

    const result = await runAttachmentBackfill([EXECUTE], deps);

    expect(result).toMatchObject({ sessionsErrored: 1, rows: 1, exitCode: 1 });
    expect(writes.flat().map((row) => row.agentSessionId)).toEqual([SECOND]);
  });

  test("propagates a failed write instead of reporting success", async () => {
    const { deps } = fixture([file(FIRST)], [ATTACHMENT], new Map([[FIRST, []]]), () => {
      throw new Error("Insert failed");
    });

    await expect(runAttachmentBackfill([EXECUTE], deps)).rejects.toThrow("Insert failed");
  });
});
