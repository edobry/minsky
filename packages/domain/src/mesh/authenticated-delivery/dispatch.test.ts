import { describe, expect, test } from "bun:test";
import { createInterchatDispatch } from "./dispatch";
import { dispatchFixture, attemptFor, DELIVERY, LIMIT } from "./dispatch-fixtures";
import { ATTEMPT, FROM, GENERATION, NOW, PROJECT, REQUEST, TEXT, TO } from "./test-fixtures";

const DENIED = "unavailable";
const PENDING = "unconfirmed";
const ACCEPTED = "accepted";

describe("the protected writer and the first receiver write", () => {
  for (const kind of ["service", "chat"] as const) {
    test(`binds one ${kind} message to one committed pair and denies re-entry`, async () => {
      const f = dispatchFixture(kind);
      const port = createInterchatDispatch(f.host, f.writer, f.archive, f.permission);
      let nested: Promise<string> | undefined;
      f.onWrite = () => {
        nested = port.dispatch();
      };
      expect(await port.dispatch()).toBe(ACCEPTED);
      expect(await nested).toBe(DENIED);
      expect(await port.dispatch()).toBe(DENIED);
      expect(f.writes).toHaveLength(1);
      expect(f.sequence).toEqual([
        "lock",
        "insert",
        "link",
        "commit",
        "linked",
        "read",
        "write",
        ACCEPTED,
      ]);
      expect(f.committed.link).toEqual({
        projectId: PROJECT,
        requestId: REQUEST,
        deliveryId: DELIVERY,
        attemptId: ATTEMPT,
      });
      const received = f.message();
      expect(received.body).toBe(TEXT);
      expect(received.sender).toEqual(f.attempt.grant.principal);
      expect(received.recipient).toEqual(f.attempt.appointment.recipient);
      expect(received.sourceRef).toBe(f.attempt.submission.sourceRef);
      expect(received.requestId).toBe(REQUEST);
      expect(received.deliveryId).toBe(DELIVERY);
      expect(received.attemptId).toBe(ATTEMPT);
      expect(received).not.toHaveProperty("grant");
      if (kind === "service") expect(received.sender).not.toHaveProperty("holder");
    });
  }

  test("rejects an unknown host or absent independent transport grant before storage", async () => {
    for (const evidence of [
      undefined,
      { state: "recorded", requestId: REQUEST, delivery: "inserted" },
      attemptFor("chat").grant,
      attemptFor("service"),
    ]) {
      const f = dispatchFixture();
      f.host.current = () => evidence;
      expect(await f.port().dispatch()).toBe(DENIED);
      expect(f.sequence).toEqual([]);
    }
  });

  test("rejects borrowed, crossed, stale and malformed bindings", async () => {
    const original = attemptFor("service");
    const { submission, grant, appointment } = original;
    const valid = {};
    for (const change of [
      valid,
      { deliveryId: REQUEST },
      { attemptId: REQUEST },
      { deliveryId: ATTEMPT },
      { hostGeneration: FROM },
      { grant: { ...grant, actions: ["status"] } },
      { grant: { ...grant, expiresAtMs: submission.expiresAtMs - 1 } },
      { grant: { ...grant, maxBodyBytes: Buffer.byteLength(TEXT) - 1 } },
      { submission: { ...submission, area: "other" } },
      { submission: { ...submission, scope: "other" } },
      { submission: { ...submission, sender: grant.principal } },
      { submission: { ...submission, expiresAtMs: NOW } },
      { submission: { ...submission, sourceRef: "operator:secret" } },
      { appointment: { ...appointment, recipient: { ...appointment.recipient, app: "other" } } },
      { appointment: { ...appointment, recipient: { ...appointment.recipient, holder: FROM } } },
    ]) {
      const f = dispatchFixture();
      Object.assign(f.permission.attempt, change);
      const port = f.port();
      // A valid binding must reach the receiver through this same setup.
      if (change === valid) {
        expect(await port.dispatch()).toBe(ACCEPTED);
        expect(f.writes).toHaveLength(1);
        continue;
      }
      expect(f.host.current()).toBe(f.permission);
      expect(await port.dispatch()).toBe(DENIED);
      expect(f.sequence).toEqual([]);
    }
  });

  test("checks the full UTF-8 envelope against the enrolled receiver bound", async () => {
    const good = dispatchFixture();
    expect(await good.port().dispatch()).toBe(ACCEPTED);
    const size = Buffer.byteLength(good.output());
    expect(size).toBeGreaterThan(Buffer.byteLength(TEXT));
    for (const maxOutputBytes of [0, size - 1, LIMIT + Number.MAX_SAFE_INTEGER]) {
      const f = dispatchFixture();
      f.permission.maxOutputBytes = maxOutputBytes;
      expect(await f.port().dispatch()).toBe(DENIED);
      expect(f.sequence).toEqual([]);
    }
    const exact = dispatchFixture();
    exact.permission.maxOutputBytes = size;
    expect(await exact.port().dispatch()).toBe(ACCEPTED);
  });

  test("refuses a transaction whose independently locked original changed", async () => {
    const original = attemptFor("service");
    for (const locked of [
      undefined,
      { ...original, submission: { ...original.submission, body: TEXT.normalize() } },
      { ...original, grant: { ...original.grant, projectId: FROM } },
      { ...original, grant: { ...original.grant, generation: GENERATION } },
      attemptFor("chat"),
    ]) {
      const f = dispatchFixture();
      f.writer.lock = async () => locked;
      expect(await f.port().dispatch()).toBe(DENIED);
      expect(f.committed).toEqual({});
      expect(f.writes).toHaveLength(0);
    }
  });

  test("honors cancellation before locking, after commit and at first write", async () => {
    for (const phase of ["before", "committed", "entered"] as const) {
      const f = dispatchFixture();
      const controller = new AbortController();
      f.host.signal = controller.signal;
      if (phase === "before") controller.abort();
      if (phase === "committed") f.afterCommit = () => controller.abort();
      if (phase === "entered") f.onWrite = () => controller.abort();
      expect(await f.port().dispatch()).toBe(phase === "before" ? DENIED : PENDING);
      expect(f.writes).toHaveLength(phase === "entered" ? 1 : 0);
      expect(controller.signal.aborted).toBe(true);
      if (phase === "before") expect(f.committed.record).toBeUndefined();
      else expect(f.committed.record?.evidence.state).toBe("reserved");
      delete f.host.signal;
      if (phase !== "before") expect(await f.port().dispatch()).toBe(DENIED);
      expect(f.writes).toHaveLength(phase === "entered" ? 1 : 0);
    }
  });

  test("never dispatches before the current recipient or sending chat appointment", async () => {
    for (const side of ["recipient", "sender", "submillisecond"] as const) {
      const f = dispatchFixture("chat");
      const { principal } = f.attempt.grant;
      if (principal.kind !== "chat") throw new Error("Expected chat");
      const endpoint = side === "recipient" ? f.attempt.appointment.recipient : principal;
      endpoint.since =
        side === "submillisecond"
          ? new Date(NOW).toISOString().replace("Z", "1Z")
          : new Date(NOW + 1).toISOString();
      f.permission.attempt = structuredClone(f.attempt);
      expect(await f.port().dispatch()).toBe(DENIED);
      expect(f.writes).toHaveLength(0);
      expect(f.sequence).toEqual([]);
    }
  });

  test("a fresh adapter on the same host cannot revive an expired transport lease", async () => {
    const f = dispatchFixture();
    f.permission.expiresAtMs = NOW + 2;
    f.now = NOW + 2;
    expect(await f.port().dispatch()).toBe(DENIED);
    f.now = NOW + 1;
    expect(await f.port().dispatch()).toBe(DENIED);
    expect(f.writes).toHaveLength(0);
    expect(f.sequence).toEqual([]);
  });

  test("rolls back the archive on a missing, crossed or stale link", async () => {
    for (const fault of ["missing", "crossed", "revoked"] as const) {
      const f = dispatchFixture();
      const link = f.writer.link;
      f.writer.link = async (tx, expected) => {
        const result = await link(tx, expected);
        if (!result || fault === "missing") return undefined;
        if (fault === "revoked") f.active = false;
        return fault === "crossed" ? { ...result, attemptId: TO } : result;
      };
      expect(await f.port().dispatch()).toBe(DENIED);
      expect(f.committed).toEqual({});
      expect(f.writes).toHaveLength(0);
    }
  });

  test("does not send after an ambiguous commit or a copied commit result", async () => {
    for (const fault of ["lost", "copied"] as const) {
      const f = dispatchFixture();
      const run = f.writer.transaction;
      f.writer.transaction = async (work) => {
        const result = await run(work);
        if (fault === "lost") throw new Error(TEXT);
        return { ...result };
      };
      expect(await f.port().dispatch()).toBe(PENDING);
      expect(f.committed.link).toBeDefined();
      f.writer.transaction = run;
      expect(await f.port().dispatch()).toBe(DENIED);
      expect(f.writes).toHaveLength(0);
    }
  });
});
