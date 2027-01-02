import { expect, it } from "bun:test";
import type { InterchatGrant, InterchatSubmission, StoredMessage } from "./contract";
import { createInterchatPort } from "./service";

const requestId = "11223344-aaaa-4000-8111-665544332211";
const lookup = { requestId };
const now = 1_800_000_000_000;
const grant: InterchatGrant = {
  projectId: "11334455-bbbb-4100-8222-776655443322",
  principal: { kind: "service", serviceId: "notice-producer" },
  generation: "host-1",
  revision: "policy-2",
  area: "coordinator",
  scope: "test-notice",
  actions: ["submit", "status"],
  expiresAtMs: now + 100,
  maxBodyBytes: 128,
};
const request: InterchatSubmission = {
  requestId,
  area: grant.area,
  scope: grant.scope,
  sourceRef: `conductor:${requestId}`,
  body: "  Delivery e\u0301\r\ncheck  ",
  expiresAtMs: grant.expiresAtMs,
};
const waiting = { state: "recorded", requestId, delivery: "waiting" } as const;
const unavailable = { state: "unavailable" } as const;

function waitingRecord(): StoredMessage {
  return {
    requestId,
    projectId: grant.projectId,
    principal: grant.principal,
    scope: request.scope,
    area: request.area,
    expiresAtMs: request.expiresAtMs,
    delivery: "waiting",
  };
}

it("can read a committed request after a lost return without a second admission", async () => {
  const submitted: InterchatSubmission[] = [];
  let stored: StoredMessage | undefined;
  const connect = () =>
    createInterchatPort({
      nowMs: () => now,
      currentGrant: () => grant,
      currentOwner: () => undefined,
      repository: {
        async insertOrRead(input) {
          submitted.push(input);
          stored = waitingRecord();
          throw new Error(input.body);
        },
        async read() {
          return stored;
        },
      },
    });

  expect(await connect().status(lookup)).toEqual(unavailable);
  expect(await connect().submit(request)).toEqual(unavailable);
  expect(await connect().status(lookup)).toEqual(waiting);
  expect(submitted).toEqual([request]);
});

const recipient = {
  area: grant.area,
  app: "codex",
  chat: "Coordinator",
  holder: "11445566-cccc-4200-8333-887766554433",
  since: "2026-01-01T00:00:00.000Z",
  tenure: 1,
};
const owner = { revision: "assignment-a", recipient };
const attempt = { ...owner, attemptId: "11556677-dddd-4300-8444-998877665544" };
const receipt = { turnId: "turn-1", itemId: "item-1" };
const answer = { turnId: "turn-2", itemId: "item-2" };
const replyRef = "11667788-eeee-4400-8555-009988776655";
const addressed = { ...attempt, requestId, inReplyTo: receipt };
const inserted = {
  ...waitingRecord(),
  delivery: "inserted",
  attempt: { ...attempt, receipt },
  acknowledgment: { ...addressed, receipt: answer },
  reply: { ...addressed, replyRef },
} as const;

function observe(record: unknown, currentOwner: () => typeof owner | undefined = () => owner) {
  return createInterchatPort({
    currentOwner,
    nowMs: () => now,
    currentGrant: () => grant,
    repository: {
      async insertOrRead() {
        throw new Error("Unexpected submit on a passive read");
      },
      async read() {
        return record as StoredMessage;
      },
    },
  }).status(lookup);
}

it("exposes only verified item and response evidence for the same attempt", async () => {
  expect(await observe(inserted)).toEqual({
    state: "recorded",
    requestId,
    delivery: "inserted",
    attempt: { ...attempt, currentness: "current", receipt },
    acknowledgment: answer,
    replyRef,
  });
});

it.each([
  { delivery: "reserved" as const, value: attempt },
  { delivery: "accepted" as const, value: { ...attempt, turnId: receipt.turnId } },
  { delivery: "unconfirmed" as const, value: attempt },
])("keeps $delivery distinct from insertion", async ({ delivery, value }) => {
  const record = { ...waitingRecord(), delivery, attempt: value };
  expect(await observe(record)).toEqual({
    state: "recorded",
    requestId,
    delivery,
    attempt: { ...attempt, currentness: "current" },
  });
});

it("retains the item as history after transfer, reacquisition or prepare and cancel", async () => {
  const historical = {
    state: "recorded",
    requestId,
    delivery: "inserted",
    attempt: { ...attempt, receipt, currentness: "superseded" },
  } as const;
  for (const current of [
    { ...owner, recipient: { ...recipient, holder: requestId } },
    { ...owner, recipient: { ...recipient, tenure: 3 } },
    { ...owner, revision: "assignment-c" },
    { ...owner, recipient: { ...recipient, app: "another-app" } },
    { ...owner, recipient: { ...recipient, since: "2026-01-02T00:00:00.000Z" } },
  ]) {
    expect(await observe(inserted, () => current)).toEqual(historical);
  }
  expect(await observe(inserted, () => undefined)).toEqual({
    ...historical,
    attempt: { ...historical.attempt, currentness: "unknown" },
  });
});

it("requires a matching receipt and independently addressed response", async () => {
  for (const changed of [
    { requestId: replyRef },
    { attemptId: replyRef },
    { recipient: { ...recipient, tenure: 2 } },
    { revision: "assignment-b" },
    { inReplyTo: answer },
  ]) {
    expect(
      await observe({
        ...inserted,
        acknowledgment: { ...inserted.acknowledgment, ...changed },
      })
    ).toEqual(unavailable);
    expect(
      await observe({
        ...inserted,
        reply: { ...inserted.reply, ...changed },
      })
    ).toEqual(unavailable);
  }
  expect(await observe({ ...inserted, attempt })).toEqual(unavailable);
  expect(await observe({ ...inserted, delivery: "accepted" })).toEqual(unavailable);
  expect(
    await observe({
      ...inserted,
      acknowledgment: { ...addressed, receipt },
    })
  ).toEqual(unavailable);
});

it("expires only an unattempted request and preserves an uncertain attempt", async () => {
  const expired = { ...waitingRecord(), expiresAtMs: now };
  expect(await observe(expired)).toEqual({ ...waiting, delivery: "expired" });
  expect(await observe({ ...expired, delivery: "unconfirmed", attempt })).toEqual({
    ...waiting,
    delivery: "unconfirmed",
    attempt: { ...attempt, currentness: "current" },
  });
});

it("keeps an ambiguous appointment unconfirmed even with a matching first holder", async () => {
  const lower = { ...recipient, holder: "abcdef01-abcd-4abc-8abc-abcdef123456" };
  const duplicate = { ...lower, holder: lower.holder.toUpperCase() };
  const attemptWithHolder = { ...attempt, recipient: lower };
  const snapshot = { ...waitingRecord(), delivery: "reserved", attempt: attemptWithHolder };
  const invalid = [lower, duplicate].map((row) => ({ ...owner, recipient: row }));
  const result = await observe(snapshot, () => invalid as unknown as typeof owner);
  expect(result).toEqual({
    ...waiting,
    delivery: "reserved",
    attempt: { ...attemptWithHolder, currentness: "unknown" },
  });
});

it("rechecks the appointment after a suspended read and never credits the former owner", async () => {
  const release = Promise.withResolvers<void>();
  let current = owner;
  const port = createInterchatPort({
    nowMs: () => now,
    currentGrant: () => grant,
    currentOwner: () => current,
    repository: {
      async read() {
        await release.promise;
        return inserted;
      },
      async insertOrRead() {
        throw new Error("Unexpected write");
      },
    },
  });
  const pending = port.status(lookup);
  current = { ...owner, revision: "assignment-d" };
  release.resolve();
  expect(await pending).toEqual({
    ...waiting,
    delivery: "inserted",
    attempt: { ...attempt, currentness: "superseded", receipt },
  });
});

it("rejects mismatched or unsanitized stored evidence", async () => {
  for (const change of [
    { projectId: replyRef },
    { requestId: replyRef },
    { area: "other" },
    { scope: "another-scope" },
    { body: request.body },
    { attempt: { ...inserted.attempt, recipient: { ...recipient, area: "other" } } },
  ]) {
    expect(await observe({ ...inserted, ...change })).toEqual(unavailable);
  }
});

it("withholds verified evidence if the grant lapses during appointment lookup", async () => {
  let clock = now;
  const port = createInterchatPort({
    nowMs: () => clock,
    currentGrant: () => grant,
    currentOwner: () => {
      clock = grant.expiresAtMs;
      return owner;
    },
    repository: {
      async read() {
        return inserted;
      },
      async insertOrRead() {
        throw new Error("Unexpected write");
      },
    },
  });
  expect(await port.status(lookup)).toEqual(unavailable);
});

it("isolates a caller's extra diagnostics from another port's unavailable result", async () => {
  const missing = await observe(undefined);
  expect(missing).toEqual(unavailable);
  // A caller that decorates its own result must not affect another caller.
  Reflect.set(missing, "diagnostic", request.body);
  try {
    expect(await observe(undefined)).toEqual(unavailable);
  } finally {
    Reflect.deleteProperty(missing, "diagnostic");
  }
});
