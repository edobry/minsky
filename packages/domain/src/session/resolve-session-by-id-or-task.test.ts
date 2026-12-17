import { describe, test, expect } from "bun:test";
import { ValidationError, ResourceNotFoundError } from "../errors/index";
import type { SessionProviderInterface, SessionRecord } from "./types";
import { resolveSessionByIdOrTask } from "./resolve-session-by-id-or-task";

function makeSessionDB(records: Record<string, Partial<SessionRecord>>, byTask: string[] = []) {
  const calls = { getSession: [] as string[], getSessionByTaskId: [] as string[] };
  const sessionDB = {
    getSession: async (id: string) => {
      calls.getSession.push(id);
      return records[id] ?? null;
    },
    getSessionByTaskId: async (taskId: string) => {
      calls.getSessionByTaskId.push(taskId);
      const sessionId = byTask.includes(taskId) ? `sess-for-${taskId}` : undefined;
      return sessionId ? records[sessionId] : null;
    },
  } as unknown as SessionProviderInterface;
  return { sessionDB, calls };
}

describe("resolveSessionByIdOrTask", () => {
  test("resolves by session ID without consulting the task lookup", async () => {
    const record = { sessionId: "s1" };
    const { sessionDB, calls } = makeSessionDB({ s1: record });

    const result = await resolveSessionByIdOrTask({ session: "s1", task: "mt#1" }, sessionDB);

    expect(result.sessionId).toBe("s1");
    expect(result.sessionRecord).toBe(record as SessionRecord);
    expect(calls.getSessionByTaskId).toEqual([]);
  });

  test("resolves by task ID when no session is given, then reads the full record by session ID", async () => {
    const record = { sessionId: "sess-for-mt#1" };
    const { sessionDB, calls } = makeSessionDB({ "sess-for-mt#1": record }, ["mt#1"]);

    const result = await resolveSessionByIdOrTask({ task: "mt#1" }, sessionDB);

    expect(result.sessionId).toBe("sess-for-mt#1");
    expect(result.sessionRecord).toBe(record as SessionRecord);
    expect(calls.getSessionByTaskId).toEqual(["mt#1"]);
    // The record returned is the one from the second read, keyed by the resolved session ID.
    expect(calls.getSession).toEqual(["sess-for-mt#1"]);
  });

  test("throws ResourceNotFoundError when no session exists for the task", async () => {
    const { sessionDB, calls } = makeSessionDB({});

    const error = await resolveSessionByIdOrTask({ task: "mt#9" }, sessionDB).catch((e) => e);

    expect(error).toBeInstanceOf(ResourceNotFoundError);
    expect(error.message).toContain("No session found for task mt#9");
    expect(error.resourceType).toBe("session");
    expect(error.resourceId).toBe("mt#9");
    expect(calls.getSession).toEqual([]);
  });

  test("throws ValidationError when neither session nor task is given", async () => {
    const { sessionDB } = makeSessionDB({});

    const error = await resolveSessionByIdOrTask({}, sessionDB).catch((e) => e);

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toContain("No session detected. Please provide a session ID or task ID");
  });

  test("throws ResourceNotFoundError when the session ID is unknown", async () => {
    const { sessionDB } = makeSessionDB({});

    const error = await resolveSessionByIdOrTask({ session: "missing" }, sessionDB).catch((e) => e);

    expect(error).toBeInstanceOf(ResourceNotFoundError);
    expect(error.message).toContain('Session "missing" not found');
    expect(error.resourceType).toBe("session");
    expect(error.resourceId).toBe("missing");
  });
});
