import { describe, test, expect } from "bun:test";
import { resolveSessionRecord, resolveGithubSessionBackend } from "./resolve-session-record";
import { ResourceNotFoundError, ValidationError } from "../../errors/index";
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

describe("resolveGithubSessionBackend", () => {
  const sessionDBFor = (record: Partial<SessionRecord>) =>
    makeSessionDB(() => Promise.resolve({ sessionId: "s1", ...record } as SessionRecord));

  test("rejects a non-GitHub session with the command label in the message", async () => {
    const sessionDB = sessionDBFor({ backendType: "gitlab" } as Partial<SessionRecord>);

    const failure = await resolveGithubSessionBackend(
      { sessionId: "s1" },
      sessionDB,
      "session.pr.example"
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(ValidationError);
    expect((failure as Error).message).toBe(
      "session.pr.example only supports GitHub-backed sessions. This session uses backend: gitlab"
    );
  });

  test("rejects a GitHub session without a PR with ResourceNotFoundError", async () => {
    const sessionDB = sessionDBFor({ backendType: "github" } as Partial<SessionRecord>);

    const failure = await resolveGithubSessionBackend(
      { sessionId: "s1" },
      sessionDB,
      "session.pr.example"
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(ResourceNotFoundError);
    expect((failure as Error).message).toBe(
      "No pull request found for session 's1'. Use 'minsky session pr create' to create a PR first."
    );
  });

  test("runs beforeBackend after the session checks and before the backend is built", async () => {
    const sessionDB = sessionDBFor({
      backendType: "github",
      pullRequest: { number: 7 },
    } as Partial<SessionRecord>);

    const failure = await resolveGithubSessionBackend(
      { sessionId: "s1" },
      sessionDB,
      "session.pr.example",
      () => {
        throw new ValidationError("bad input");
      }
    ).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(ValidationError);
    expect((failure as Error).message).toBe("bad input");
  });

  test("does not run beforeBackend when a session check fails first", async () => {
    const sessionDB = sessionDBFor({ backendType: "gitlab" } as Partial<SessionRecord>);
    let ran = false;

    await resolveGithubSessionBackend({ sessionId: "s1" }, sessionDB, "session.pr.example", () => {
      ran = true;
    }).catch(() => undefined);

    expect(ran).toBe(false);
  });
});
