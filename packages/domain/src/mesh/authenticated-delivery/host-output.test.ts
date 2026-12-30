import { describe, expect, test } from "bun:test";
import {
  DENIAL,
  FIRST,
  INSERTED,
  LOOKUP,
  PENDING,
  callback,
  limits,
  original,
  read,
  reconcile,
  send,
  setup,
} from "./host-fixtures";
import { deliveryInput } from "./receipts";
import { ATTEMPT, NOW, register } from "./test-fixtures";
import { COUNTER, type Original } from "./types";

const { binding } = original;
const escaped = {
  ...original,
  body: `"\\${"\u0001".repeat(800)}\n🐾 e\u0301`,
};
function reply({ binding: bound, body }: Original) {
  // The validated binding puts endpoints before scope, unlike the input fixture.
  const { projectId, requestId, attemptId, sender, recipient, scope, revision, expiresAtMs } =
    bound;
  return {
    state: "original",
    binding: { projectId, requestId, attemptId, sender, recipient, scope, revision, expiresAtMs },
    body,
  };
}
function deniedRead(result: { state: string }) {
  // Check the public state before comparing the full object so failures never print a body.
  expect(result.state).toBe(DENIAL.state);
  expect(result).toEqual(DENIAL);
}
const size = (text: string) => new TextEncoder().encode(text).byteLength;
const display = "Read-only check succeeded, 7 tiles visible.";
const counter: Original = {
  ...original,
  body: [1, 2, 3, 4].map((i) => `Display sample ${i}. ${display}`).join("\n"),
  presentation: { kind: COUNTER, samples: [7, 7, 7, 7] },
};

async function route(input: Original, proof: unknown) {
  const env = setup();
  env.state.view.grants = [
    { ...FIRST, original: input },
    { ...LOOKUP, binding: input.binding },
  ];
  env.state.outputLimits = () => proof;
  await env.publish();
  return env;
}

describe("protected receiver output limits", () => {
  test("compares the exact UTF-8 delivery, including escaped controls and the binding", async () => {
    const packet = deliveryInput(escaped);
    const exact = size(packet.toolOutput.output);
    expect(size(escaped.body)).toBeLessThan(4096);
    expect(exact).toBeGreaterThan(4096);
    expect(exact).toBeGreaterThan(packet.toolOutput.output.length);
    const over = await route(escaped, { ...limits, deliveryBytes: exact - 1 });
    expect(await over.source.receive(send)).toEqual(DENIAL);
    expect(over.state.sent).toBe(0);
    expect(over.state.writes).toBe(0);
    for (const deliveryBytes of [exact, exact + 1]) {
      const { source, state } = await route(escaped, { ...limits, deliveryBytes });
      expect(await source.receive(send)).toEqual(PENDING);
      expect(state.sentParams).toEqual(packet);
      expect(state.sent).toBe(1);
    }
  });

  test("charges longer routing metadata even when the original text still fits", async () => {
    const recipient = { ...binding.recipient, chat: "Engineering review supervisor" };
    const longer = { ...original, binding: { ...binding, recipient } };
    const deliveryBytes = size(deliveryInput(original).toolOutput.output);
    const exact = size(deliveryInput(longer).toolOutput.output);
    expect(exact).toBeGreaterThan(deliveryBytes);
    const owners = register();
    for (const available of [deliveryBytes, exact]) {
      const { source, state, publish } = await route(longer, {
        ...limits,
        recipient,
        deliveryBytes: available,
      });
      state.view.register = JSON.stringify({
        rules: owners.rules,
        "engineering-review": owners["tests-ci"],
      });
      Object.assign(state.view.tenures, { "engineering-review": recipient.tenure });
      await publish();
      const fits = available === exact;
      expect(await source.receive(send)).toEqual(fits ? PENDING : DENIAL);
      expect(state.sent).toBe(fits ? 1 : 0);
    }
  });

  test("charges the complete successful read even without a display history", async () => {
    const expected = reply(escaped);
    const exact = size(JSON.stringify(expected));
    for (const readBytes of [exact - 1, exact, exact + 1]) {
      const { state, destination } = await route(escaped, { ...limits, readBytes });
      state.record = { original: escaped, evidence: { state: "reserved" } };
      state.history = undefined;
      const response = await destination.receive(read);
      const result = readBytes < exact ? DENIAL : expected;
      expect(response.state).toBe(result.state);
      expect(response).toEqual(result);
      expect(destination.lastText()).toBe(JSON.stringify(result));
      expect(state.writes).toBe(0);
    }
  });

  test("admits a reference only when both it and the independent full read fit", async () => {
    const ref = deliveryInput(counter);
    const deliveryBytes = size(ref.toolOutput.output);
    const readBytes = size(JSON.stringify(reply(counter)));
    expect(readBytes).toBeGreaterThan(deliveryBytes);
    const boundary = { ...limits, deliveryBytes, readBytes };
    for (const proof of [
      { ...boundary, readBytes: readBytes - 1 },
      { ...boundary, deliveryBytes: deliveryBytes - 1 },
    ]) {
      const { source, state } = await route(counter, proof);
      expect(await source.receive(send)).toEqual(DENIAL);
      expect(state.sent).toBe(0);
    }
    const { source, state, destination } = await route(counter, boundary);
    expect(await source.receive(send)).toEqual(PENDING);
    expect(state.sentParams).toEqual(ref);
    expect(await destination.receive(read)).toEqual(reply(counter));
  });

  test("refuses unknown, malformed, expired and unrelated output evidence on both ports", async () => {
    const invalid = [0, -1, NaN, Infinity, 9.01, Number.MAX_SAFE_INTEGER + 1, "8192"];
    for (const proof of [
      undefined,
      null,
      ...invalid.flatMap((n) => [
        { ...limits, readBytes: n },
        { ...limits, deliveryBytes: n },
      ]),
      { ...limits, expiresAtMs: NOW },
      { ...limits, revision: "previous" },
      { ...limits, generation: ATTEMPT },
      { ...limits, projectId: ATTEMPT },
      { ...limits, recipient: { ...binding.recipient, holder: ATTEMPT } },
      { ...limits, recipient: { ...binding.recipient, tenure: 1 } },
    ]) {
      const { source, state, destination } = await route(original, proof);
      expect(await source.receive(send)).toEqual(DENIAL);
      expect(state.sent).toBe(0);
      state.record = { original, evidence: { state: "reserved" } };
      deniedRead(await destination.receive(read));
    }
  });

  test("cannot supply a replacement limit through the sender's public argument", async () => {
    const { source, state } = setup();
    state.outputLimits = () => undefined;
    const args = { ...send.params.arguments, outputLimits: limits };
    const fake = { ...send, params: { ...send.params, arguments: args } };
    expect(await source.receive(fake)).toEqual(DENIAL);
    expect(state.writes).toBe(0);
    expect(state.sent).toBe(0);
  });

  test("withholds a later lookup when the receiver now has a shorter allowance", async () => {
    const { destination, state, source } = await route(counter, limits);
    expect(await source.receive(send)).toEqual(PENDING);
    const exact = size(JSON.stringify(reply(counter)));
    state.outputLimits = () => ({ ...limits, readBytes: exact - 1 });
    deniedRead(await destination.receive(read));
    expect(state.record?.original).toEqual(counter);
    expect(state.sent).toBe(1);
  });

  test("preserves an unresolved reservation if the limit changes before the first write", async () => {
    for (const stage of ["onReserve", "onRead"] as const) {
      const { source, state } = setup();
      state[stage] = () => {
        state.outputLimits = () => ({ ...limits, deliveryBytes: 1 });
      };
      expect(await source.receive(send)).toEqual(DENIAL);
      expect(state.sent).toBe(0);
      expect(state.record).toEqual({ original, evidence: { state: "reserved" } });
    }
  });

  for (const side of ["delivery", "lookup"] as const) {
    for (const change of ["expiry", "replacement", "turn end"] as const) {
      test(`checks ${change} during the last output lookup before ${side}`, async () => {
        const { state, publish, source, destination } = setup();
        const proof = { ...limits, expiresAtMs: NOW + 1 };
        let refreshes = 0;
        let replacement: Promise<boolean> | undefined;
        let exercised = false;
        state.outputLimits = () => proof;
        if (side === "lookup") {
          state.record = { original, evidence: { state: "reserved" } };
        }
        state.onRead = () => {
          // Lookup checks after the read and again just before the reply.
          // Delivery checks immediately before handing the message to the port.
          state.outputLimits = () => {
            refreshes++;
            if (refreshes === (side === "delivery" ? 1 : 2)) {
              if (change === "expiry") state.now = proof.expiresAtMs;
              // Identical data under a new policy epoch cannot revive this callback.
              else if (change === "replacement") replacement = publish();
              else (side === "lookup" ? destination : source).end();
              exercised = true;
            }
            return proof;
          };
        };
        const outcome =
          side === "lookup" ? await destination.receive(read) : await source.receive(send);
        expect(exercised).toBe(true);
        if (change === "replacement") expect(await replacement).toBe(true);
        else if (change === "expiry") expect(state.now).toBe(proof.expiresAtMs);
        else expect((side === "lookup" ? destination : source).port.active()).toBeUndefined();
        expect(state.sent).toBe(0);
        deniedRead(outcome);
        expect(state.record?.evidence.state).toBe("reserved");
      });
    }
  }

  test("withholds the original when the proof expires during an authorized read", async () => {
    const { destination, state, source } = setup();
    state.outputLimits = () => ({ ...limits, expiresAtMs: NOW + 1 });
    expect(await source.receive(send)).toEqual(PENDING);
    state.onRead = () => {
      state.now = NOW + 1;
    };
    deniedRead(await destination.receive(read));
    expect(state.sent).toBe(1);
  });

  for (const side of ["sender", "recipient"] as const) {
    test(`withholds output until the precise ${side} appointment starts`, async () => {
      // Date.parse alone rounds a positive fractional millisecond down to NOW.
      for (const [suffix, now, allowed] of [
        ["001", NOW, false],
        ["000", NOW, true],
        ["001", NOW + 1, true],
      ] as const) {
        const input = structuredClone(original);
        const since = new Date(NOW).toISOString().replace("Z", `${suffix}Z`);
        input.binding[side].since = since;
        const owners = register();
        owners[side === "sender" ? "rules" : "tests-ci"].since = since;
        const { state, source, destination, publish } = await route(input, {
          ...limits,
          recipient: input.binding.recipient,
        });
        state.now = now;
        state.view.register = JSON.stringify(owners);
        expect(await publish()).toBe(true);
        const result = await source.receive(send);
        if (!allowed) state.record = { original: input, evidence: { state: "reserved" } };
        const lookup = await destination.receive(read);
        expect([state.sent, lookup.state]).toEqual(allowed ? [1, "original"] : [0, DENIAL.state]);
        if (allowed) {
          expect(result).toEqual(PENDING);
          expect(lookup).toEqual(reply(input));
        } else {
          expect(result).toEqual(DENIAL);
          expect(state.writes).toBe(0);
          deniedRead(lookup);
        }
      }
    });
  }

  test("refuses a regressing clock while waiting to expose either message", async () => {
    const sender = setup();
    sender.state.now = NOW + 2;
    sender.state.onReserve = () => {
      sender.state.now = NOW + 1;
    };
    const outcome = await sender.source.receive(send);
    expect(sender.state.sent).toBe(0);
    expect(outcome).toEqual(DENIAL);
    expect(sender.state.record?.evidence.state).toBe("reserved");

    const receiver = setup();
    receiver.state.now = NOW + 2;
    expect(await receiver.source.receive(send)).toEqual(PENDING);
    receiver.state.onRead = () => {
      receiver.state.now = NOW + 1;
    };
    deniedRead(await receiver.destination.receive(read));
  });

  test("cannot revive an expired output proof by moving the clock back between calls", async () => {
    const { state, source, destination, publish } = setup();
    state.outputLimits = () => ({ ...limits, expiresAtMs: NOW + 2 });
    expect(await source.receive(send)).toEqual(PENDING);
    state.now = NOW + 2;
    deniedRead(await destination.receive(read));
    state.now = NOW + 1;
    // Use a new granted callback so replay protection cannot cause the denial.
    const next = callback("new-read");
    state.view.grants = [{ ...LOOKUP, callback: next }];
    await publish();
    deniedRead(await destination.receive({ ...read, params: { ...read.params, ...next } }));
    expect(state.sent).toBe(1);
  });

  test("preserves historical receipt checks without granting an unbounded lookup", async () => {
    const { destination, state, source } = setup();
    expect(await source.receive(send)).toEqual(PENDING);
    state.outputLimits = () => undefined;
    expect(await source.receive(reconcile)).toEqual(INSERTED);
    deniedRead(await destination.receive(read));
    expect(state.record?.evidence.state).toBe("inserted");
    expect(state.sent).toBe(1);
  });
});
