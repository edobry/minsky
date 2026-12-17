import { describe, test, expect } from "bun:test";
import { resolveSessionRecord } from "./resolve-session-record";
import { ResourceNotFoundError } from "../../errors/index";
import type { SessionProviderInterface, SessionRecord } from "../types";

function makeSessionDB(
  getSession: (id: string) => Promise<SessionRecord | null>
): SessionProviderInterface {
  return { getSession } as unknown as SessionProviderInterface;
}

describe("resolveSessionRecord", () => {
  test("returns the resolved context and the session record for an explicit session id", async () => {
    const record = { sessionId: "s1", taskId: "mt#1" } as SessionRecord;
    const sessionDB = makeSessionDB(() => Promise.resolve(record));

    const result = await resolveSessionRecord({ sessionId: "s1" }, sessionDB);

    expect(result.resolvedContext.sessionId).toBe("s1");
    expect(result.sessionRecord).toBe(record);
  });

  test("throws ResourceNotFoundError when the resolved id has no record", async () => {
    const record = { sessionId: "s1" } as SessionRecord;
    let calls = 0;
    // The resolver's own existence check sees the record; the helper's lookup of
    // the resolved id then finds nothing.
    const sessionDB = makeSessionDB(() => Promise.resolve(++calls === 1 ? record : null));

    const failure = await resolveSessionRecord({ sessionId: "s1" }, sessionDB).catch(
      (e: unknown) => e
    );

    expect(failure).toBeInstanceOf(ResourceNotFoundError);
    expect((failure as Error).message).toBe("Session 's1' not found");
  });

  test("propagates the resolver's not-found error for an unknown explicit session id", async () => {
    const sessionDB = makeSessionDB(() => Promise.resolve(null));

    await expect(resolveSessionRecord({ sessionId: "missing" }, sessionDB)).rejects.toBeInstanceOf(
      ResourceNotFoundError
    );
  });
});
