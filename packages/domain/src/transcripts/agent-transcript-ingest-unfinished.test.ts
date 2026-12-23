/**
 * What an ingest does about a chat it cannot finish, and about a divergence it has
 * warned about already (mt#6068).
 */
import { describe, expect, test } from "bun:test";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { INGEST_QUARANTINE_THRESHOLD } from "./agent-transcript-ingest-service";
import { makeDb, type FakeRow } from "./__fixtures__/fake-ingest-db";
import {
  conv,
  FakeTranscriptSource,
  makeDiscovered,
  makeLines,
  makeSvc,
  NOOP_SPAWNS_RESULT,
  TS1,
  TS3,
} from "./__fixtures__/ingest-service-fakes";
import { WRITER_DIVERGENCE_SPECIMEN } from "./__fixtures__/writer-divergence-specimen";
import { writeSpawnLinks } from "./spawn-link-writer";
import type { RawTurnLine } from "./transcript-source";

/** A chat whose spawns fail with `error` every time they are tried. */
function failingChat(id: string, error: Error) {
  const chat = conv(id);
  const source = new FakeTranscriptSource();
  source.addSession(chat, makeLines([TS1]));
  const state = new Map<string, FakeRow>();
  const db = makeDb(state);
  db._primeSession(chat);
  const tried = { count: 0 };
  const svc = makeSvc(db, source, {
    runForSession: async () => {
      tried.count++;
      throw error;
    },
  });
  const ingest = () => svc.ingestSession(makeDiscovered(chat));
  return { chat, source, state, tried, ingest };
}

describe("a chat whose turns can never be written (mt#6068)", () => {
  test("is left alone after the threshold, stays marked, and still gets new lines", async () => {
    const { chat, source, state, tried, ingest } = failingChat(
      "cccccccc-0000-0000-0000-000000000001",
      new Error("cannot be stored")
    );

    for (let i = 0; i < INGEST_QUARANTINE_THRESHOLD + 2; i++) await ingest();

    expect(tried.count).toBe(INGEST_QUARANTINE_THRESHOLD);
    expect(state.get(chat)).toMatchObject({
      ingestFailureCount: INGEST_QUARANTINE_THRESHOLD,
      ingestLastError: "cannot be stored",
      // Not quarantined: that would stop storing the chat's lines.
      ingestQuarantinedAt: null,
    });

    source.addSession(chat, makeLines([TS1, TS3]));
    const later = await ingest();

    expect(later.ingested).toBe(1);
    expect(tried.count).toBe(INGEST_QUARANTINE_THRESHOLD + 1);
  });

  test("a failure of the database is not counted", async () => {
    const lost = Object.assign(new Error("write CONNECTION_ENDED"), { code: "CONNECTION_ENDED" });
    const { chat, state, tried, ingest } = failingChat(
      "cccccccc-0000-0000-0000-000000000002",
      lost
    );

    for (let i = 0; i < INGEST_QUARANTINE_THRESHOLD + 2; i++) await ingest();

    expect(tried.count).toBe(INGEST_QUARANTINE_THRESHOLD + 2);
    expect(state.get(chat)?.ingestFailureCount).toBe(0);
  });
});

describe("the writer-divergence warning (mt#6068)", () => {
  test("is written once per verdict, and names a few line ids only", async () => {
    const chat = conv("cccccccc-0000-0000-0000-000000000003");
    const source = new FakeTranscriptSource();
    source.addSession(chat, [...WRITER_DIVERGENCE_SPECIMEN] as RawTurnLine[]);
    const db = makeDb(new Map<string, FakeRow>());
    db._primeSession(chat);
    const warnings: Array<Record<string, unknown> | undefined> = [];
    const svc = makeSvc(
      db,
      source,
      { runForSession: async () => NOOP_SPAWNS_RESULT },
      undefined,
      (message, meta) => {
        if (message.includes("Writer divergence")) warnings.push(meta);
      }
    );

    await svc.ingestSession(makeDiscovered(chat));
    await svc.ingestSession(makeDiscovered(chat));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toHaveProperty("divergentTips");
    expect((warnings[0]?.sampleTips as string[]).length).toBeLessThanOrEqual(3);
  });
});

describe("a failed spawn link write (mt#6068)", () => {
  test("carries its cause", async () => {
    const lost = new Error("write CONNECTION_ENDED");
    const db = {
      select: () => ({ from: () => ({ where: () => Promise.reject(lost) }) }),
    } as unknown as PostgresJsDatabase;

    const counts = await writeSpawnLinks(
      db,
      [{ childAgentSessionId: "child", prompt: "cd /s/sessions/abc-123 and work" }],
      () => false,
      "/s/sessions"
    );

    expect(counts.error + counts["no-prompt-match"]).toBe(1);
    expect(counts.firstError).toBe(lost);
  });
});
