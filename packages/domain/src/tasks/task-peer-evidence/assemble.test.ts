import { describe, expect, test } from "bun:test";
import { PRESENCE_CLAIM_TTL_MS } from "../../presence/types";
import { readTaskPeerEvidence } from "./assemble";
import { FakeTaskPeerEvidencePort } from "./fake-port";

const AT = "2026-12-22T10:00:00.000Z";
const NOW = Date.parse("2026-12-22T12:00:00.000Z");

const claimRow = (actorId: string) => ({
  id: `c-${actorId}`,
  subjectKind: "task" as const,
  subjectId: "mt6942",
  actorId,
  claimedAt: AT,
  lastRefreshedAt: AT,
  stale: false,
});

function seedPort(): FakeTaskPeerEvidencePort {
  const port = new FakeTaskPeerEvidencePort();
  port.claimsBySubject.set("mt6942", [claimRow("peer-actor")]);
  port.eventsByTask.set("mt#6942", [
    {
      id: "e1",
      eventType: "session.started",
      createdAt: AT,
      actorUnknown: false,
      actor: "peer-actor",
      relatedSessionId: "ws-1",
    },
  ]);
  port.workspacesByTask.set("mt#6942", [{ sessionId: "ws-1", status: "CREATED", createdAt: AT }]);
  return port;
}

describe("readTaskPeerEvidence (mt#6942)", () => {
  test("one candidate matches nine-candidate batch for the same task", async () => {
    const portOne = seedPort();
    const portNine = seedPort();
    const nine = Array.from({ length: 9 }, (_, i) => `mt#${6940 + i}`);
    nine[2] = "mt#6942";

    const single = await readTaskPeerEvidence(["mt#6942"], portOne, { nowMs: NOW });
    const batch = await readTaskPeerEvidence(nine, portNine, { nowMs: NOW });
    expect(portOne.operationCount).toBe(3);
    expect(portNine.operationCount).toBe(3);
    expect(single.storageOperations).toBe(3);
    expect(batch.storageOperations).toBe(3);

    const one = single.entries[0];
    const fromBatch = batch.entries[2];
    expect(fromBatch?.qualifiedTaskId).toBe("mt#6942");
    expect(fromBatch?.claims.fresh).toEqual(one?.claims.fresh ?? []);
    expect(fromBatch?.events.items).toEqual(one?.events.items ?? []);
    expect(fromBatch?.workspaces.items).toEqual(one?.workspaces.items ?? []);
  });

  test("preserves duplicate aliases and invalid ids per input index", async () => {
    const port = new FakeTaskPeerEvidencePort();
    const result = await readTaskPeerEvidence(["mt#6942", "mt#6942", "bad id", ""], port, {
      nowMs: NOW,
    });
    expect(result.entries).toHaveLength(4);
    expect(result.entries[0]?.qualifiedTaskId).toBe("mt#6942");
    expect(result.entries[1]?.qualifiedTaskId).toBe("mt#6942");
    expect(result.entries[2]?.invalidInput).toBe("unrecognized");
    expect(result.entries[3]?.invalidInput).toBe("empty");
  });

  test("unavailable claims never look like confirmed absence", async () => {
    const port = seedPort();
    port.claimsAvailable = false;
    port.claimsError = "connection lost";
    const result = await readTaskPeerEvidence(["mt#6942"], port, { nowMs: NOW });
    const entry = result.entries[0];
    expect(entry?.claims.available).toBe(false);
    expect(entry?.claims.coverage).toBe("unavailable");
    expect(entry?.claims.fresh).toEqual([]);
    expect(entry?.claims.items).toEqual([]);
  });

  test("event pagination is independent per task", async () => {
    const port = new FakeTaskPeerEvidencePort();
    const busy = Array.from({ length: 4 }, (_, i) => ({
      id: `busy-${i}`,
      eventType: "session.started",
      createdAt: AT,
      actorUnknown: true,
    }));
    port.eventsByTask.set("mt#1", busy);
    port.eventsByTask.set("mt#2", busy.slice(0, 1));

    const result = await readTaskPeerEvidence(["mt#1", "mt#2"], port, {
      nowMs: NOW,
      eventsPerTask: 2,
    });
    expect(result.entries[0]?.events.truncated).toBe(true);
    expect(result.entries[0]?.events.items).toHaveLength(2);
    expect(result.entries[1]?.events.truncated).toBe(false);
    expect(result.entries[1]?.events.items).toHaveLength(1);
  });

  test("stale threshold partitions claims by lastRefreshedAt", async () => {
    const port = new FakeTaskPeerEvidencePort();
    port.nowMs = NOW;
    port.claimsBySubject.set("mt6942", [
      {
        ...claimRow("fresh"),
        lastRefreshedAt: new Date(NOW - 1_000).toISOString(),
      },
      {
        ...claimRow("stale"),
        lastRefreshedAt: new Date(NOW - PRESENCE_CLAIM_TTL_MS - 1).toISOString(),
      },
    ]);
    const result = await readTaskPeerEvidence(["mt#6942"], port, {
      staleThresholdMs: PRESENCE_CLAIM_TTL_MS,
    });
    expect(result.entries[0]?.claims.fresh).toHaveLength(1);
    expect(result.entries[0]?.claims.stale).toHaveLength(1);
  });
});
