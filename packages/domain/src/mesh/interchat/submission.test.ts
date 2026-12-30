import { expect, it } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import type {
  InterchatGrant,
  InterchatHost,
  InterchatRepository,
  InterchatSubmission,
  StoredMessage,
} from "./contract";
import { createInterchatPort } from "./service";

const now = 1_810_000_000_000;
const projectId = "42331000-1111-4222-8333-100000000004";
const requestId = "51245555-6666-4777-8888-100000000005";
const lookup = { requestId };
const request: InterchatSubmission = {
  ...lookup,
  area: "alpha",
  scope: "fiction",
  body: "Ab\r\ne\u0301",
  sourceRef: "event:abcdefab-a123-4abc-babc-000000000012",
  expiresAtMs: now + 50,
};
const grant: InterchatGrant = {
  projectId,
  principal: { kind: "service", serviceId: "notices" },
  generation: "invocation-a",
  revision: "grant-a",
  scope: request.scope,
  area: request.area,
  expiresAtMs: now + 100,
  actions: ["submit", "status"],
  maxBodyBytes: Buffer.byteLength(request.body),
};
const chat: InterchatGrant = {
  ...grant,
  principal: {
    kind: "chat",
    area: "bravo",
    app: "codex",
    chat: "Bravo",
    holder: "40321000-1111-4222-8333-100000000006",
    tenure: 4,
    since: "2026-01-01T00:00:00.000Z",
  },
};
const unavailable = { state: "unavailable" } as const;
const waiting = { state: "recorded", requestId, delivery: "waiting" } as const;

interface Entry {
  original: InterchatSubmission;
  issuer: InterchatGrant;
  message: StoredMessage;
}

// The map mutation is synchronous after the barrier, modelling a single atomic repository method.
function fixture() {
  const rows = new Map<string, Entry>();
  const writes: InterchatSubmission[] = [];
  const reads: string[] = [];
  const key = (project: string, id: string) => JSON.stringify([project, id]);
  const repository: InterchatRepository = {
    async insertOrRead(input, proof) {
      writes.push(input);
      const k = key(proof.projectId, input.requestId);
      const saved = rows.get(k);
      if (saved) {
        if (!isDeepStrictEqual(proof.principal, saved.issuer.principal)) return undefined;
        if (!isDeepStrictEqual(proof, saved.issuer)) return undefined;
        return isDeepStrictEqual(input, saved.original) ? saved.message : "conflict";
      }
      const message: StoredMessage = {
        delivery: "waiting",
        requestId: input.requestId,
        projectId: proof.projectId,
        principal: proof.principal,
        scope: input.scope,
        area: input.area,
        expiresAtMs: input.expiresAtMs,
      };
      rows.set(k, { original: input, issuer: proof, message });
      return message;
    },
    async read(input, proof) {
      reads.push(input.requestId);
      return rows.get(key(proof.projectId, input.requestId))?.message;
    },
  };
  function port(proof: InterchatGrant, extra: Partial<InterchatHost> = {}) {
    return createInterchatPort({
      currentGrant: () => proof,
      currentOwner: () => undefined,
      nowMs: () => now,
      repository,
      ...extra,
    });
  }
  return { rows, writes, reads, repository, port };
}

it.each([grant, chat])(
  "shares one immutable request for $principal.kind across restarts",
  async (proof) => {
    const { port, rows, reads, repository } = fixture();
    const release = Promise.withResolvers<void>();
    const racing = {
      ...repository,
      async insertOrRead(input: InterchatSubmission, expected: InterchatGrant) {
        await release.promise;
        return repository.insertOrRead(input, expected);
      },
    };
    const first = port(proof, { repository: racing }).submit(request);
    const second = port(proof, { repository: racing }).submit({ ...request });
    expect(rows.size).toBe(0);
    release.resolve();
    expect(await Promise.all([first, second])).toEqual([waiting, waiting]);
    expect(rows.size).toBe(1);
    const [row] = rows.values();
    expect(row?.original).toEqual(request);
    expect(row?.issuer).toEqual(proof);
    const later = port(proof);
    expect(await later.status(lookup)).toEqual(waiting);
    expect(reads).toEqual([requestId]);
    for (const change of [
      { body: request.body.normalize() },
      { body: request.body.replace("\r\n", "\n") },
      { sourceRef: "event:abcdefab-a123-4abc-babc-000000000013" },
      { expiresAtMs: now + 1 },
    ]) {
      expect(await later.submit({ ...request, ...change })).toEqual({ state: "conflict" });
    }
    expect(rows.size).toBe(1);
    expect(row?.original).toEqual(request);
  }
);

it("conceals another sender's request and permits the same ID in another project", async () => {
  const { port, rows } = fixture();
  const race = await Promise.all([port(chat).submit(request), port(grant).submit(request)]);
  expect(race).toEqual([waiting, unavailable]);
  expect(await port(grant).status(lookup)).toEqual(unavailable);
  expect(rows.size).toBe(1);
  const other = port({ ...grant, projectId: requestId });
  expect(await other.status(lookup)).toEqual(unavailable);
  expect(await other.submit(request)).toEqual(waiting);
  expect(rows.size).toBe(2);
});

it("rejects extra selectors, invalid bytes, excess size and bad deadlines before storage", async () => {
  const { port, writes, reads } = fixture();
  const caller = port(grant);
  for (const change of [
    { projectId },
    { holder: requestId },
    { grant },
    { session: "forged" },
    { requestId: "INVALID" },
    { requestId: "ABCDEFAB-AAAA-4AAA-8AAA-AAAAAAAAAAAA" },
    { area: "other" },
    { scope: "other" },
    { body: " \t" },
    { body: "\uD800" },
    { body: `${request.body}x` },
    { sourceRef: "two\nlines" },
    { sourceRef: " " },
    { expiresAtMs: now },
    { expiresAtMs: now + 0.5 },
    { expiresAtMs: grant.expiresAtMs + 1 },
  ]) {
    expect(await caller.submit({ ...request, ...change })).toEqual(unavailable);
  }
  const hidden = Object.defineProperty({ ...request }, "actor", { value: projectId });
  expect(await caller.submit(hidden)).toEqual(unavailable);
  expect(await caller.status(request)).toEqual(unavailable);
  expect(writes).toHaveLength(0);
  expect(reads).toHaveLength(0);
});

it("checks the required operation and never falls back to ambient authority", async () => {
  const { port, writes, reads } = fixture();
  expect(await port({ ...grant, actions: ["status"] }).submit(request)).toEqual(unavailable);
  expect(await port({ ...grant, actions: ["submit"] }).status(lookup)).toEqual(unavailable);
  const missing = port(grant, { currentGrant: () => undefined });
  expect(await missing.submit(request)).toEqual(unavailable);
  expect(await missing.status(lookup)).toEqual(unavailable);
  expect(writes).toHaveLength(0);
  expect(reads).toHaveLength(0);
});

it("withholds a suspended read after a grant change or expiry", async () => {
  const { port, repository } = fixture();
  await port(grant).submit(request);
  for (const change of [
    { generation: "invocation-b" },
    { revision: "grant-b" },
    { principal: chat.principal },
    { expiresAtMs: now },
  ]) {
    const release = Promise.withResolvers<void>();
    const proof = structuredClone(grant);
    const reader = port(proof, {
      repository: {
        ...repository,
        async read(input, expected) {
          const value = await repository.read(input, expected);
          await release.promise;
          return value;
        },
      },
    });
    const pending = reader.status(lookup);
    Object.assign(proof, change);
    release.resolve();
    expect(await pending).toEqual(unavailable);
  }
});

it("rejects free text and credential-bearing source references before repository access", async () => {
  const { port, writes, reads } = fixture();
  const caller = port(grant);
  const invalid = [
    "Bearer invented-value",
    "https://example.invalid/?token=invented",
    requestId,
    "arbitrary label",
    `unknown:${requestId}`,
    `conductor:${requestId}?extra=x`,
    `event:${requestId}/suffix`,
    `event:${requestId}:`,
    `event:${requestId}\n`,
    `event:${requestId} `,
    "event:abcdefab-a123-1abc-babc-000000000001",
    "conductor:not-a-uuid",
    "conductor:ABCDEFAB-A123-4ABC-BABC-000000000001",
    "conductor:abcdefab-a123-4abc-eabc-000000000001",
  ];
  const results = await Promise.all(
    invalid.map((sourceRef) => caller.submit({ ...request, sourceRef }))
  );
  expect(writes).toHaveLength(0);
  expect(results).toEqual(invalid.map(() => unavailable));
  expect(reads).toHaveLength(0);
});

it("preserves opaque source references without granting authority from the prefix", async () => {
  for (const [proof, sourceRef] of [
    [grant, `conductor:${requestId}`],
    [chat, "event:abcdefab-a123-4abc-babc-000000000001"],
  ] as const) {
    const { port, writes, rows } = fixture();
    expect(await port(proof).submit({ ...request, sourceRef })).toEqual(waiting);
    expect(writes).toEqual([{ ...request, sourceRef }]);
    expect([...rows.values()].map((entry) => entry.issuer)).toEqual([proof]);
  }
});
