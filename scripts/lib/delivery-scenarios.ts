/** A scripted provider controls the synthetic tool ids independently of incoming packets. */
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { DeliveryPolicies } from "@minsky/domain/mesh/authenticated-delivery/authority";
import {
  installDelivery,
  SEND_TOOL,
  RECONCILE_TOOL,
  type AppServer,
} from "@minsky/domain/mesh/authenticated-delivery/host";
import { READ_TOOL, deliveryInput } from "@minsky/domain/mesh/authenticated-delivery/receipts";
import {
  NOW,
  PROJECT,
  example,
  owner,
} from "@minsky/domain/mesh/authenticated-delivery/test-fixtures";
import {
  COUNTER,
  type Archive,
  type Original,
} from "@minsky/domain/mesh/authenticated-delivery/types";
import { fixture, openClient, type Path } from "./delivery-app-server";

type Client = ReturnType<typeof openClient>;
type Provider = ReturnType<typeof fixture>;
type Result = { state: string; body?: string; binding?: { requestId: string } };
type Operation = "send" | "reconcile" | "read" | "denied";
const TOOLS = { send: SEND_TOOL, reconcile: RECONCILE_TOOL, read: READ_TOOL, denied: READ_TOOL };
const NEXT = { input: [{ type: "text", text: "Synthetic check", text_elements: [] }] };
const COMPACT_SAMPLE_COUNT = 12;
const TILES = 7;
const MAX_BODY_BYTES = 4096;
// A synthetic allowance for this pair of controlled routes, never a product default.
const OUTPUT_BYTES = 2048;
const UNAVAILABLE = "unavailable";
const TOOL_OUTPUT = "function_call_output";

type Stage = "delivery" | "tool reply" | "archive" | "original read" | "reopened read";

export class ProbeMismatch extends Error {
  constructor(
    readonly stage: Stage,
    readonly receivedBytes: number,
    readonly expectedBytes: number
  ) {
    super(`${stage} mismatch (received ${receivedBytes} bytes, expected ${expectedBytes} bytes)`);
  }
}

function sizeOf(value: unknown) {
  return Buffer.byteLength(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
}

// Compare the values themselves. Neither assertion operands nor causes may carry them.
export function checkProbeValue(stage: Stage, received: unknown, expected: unknown) {
  if (!isDeepStrictEqual(received, expected)) {
    throw new ProbeMismatch(stage, sizeOf(received), sizeOf(expected));
  }
}

export function exactOutput(
  input: unknown[],
  expected: string,
  key: "call_id" | "name",
  value: string
) {
  const matches = input.filter(
    (item) =>
      !!item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === TOOL_OUTPUT &&
      (key === "call_id"
        ? "call_id" in item && item.call_id === value
        : "name" in item && item.name === value)
  );
  assert.equal(matches.length, 1);
  const item = matches[0];
  assert(item && typeof item === "object" && "output" in item);
  const { output } = item;
  const stage = key === "name" ? "delivery" : "tool reply";
  if (Array.isArray(output)) {
    assert.equal(output.length, 1);
    assert(output[0]?.type === "input_text", "Expected text output");
    checkProbeValue(stage, output[0]?.text, expected);
  } else {
    checkProbeValue(stage, output, expected);
  }
}

function probeOriginal(from: string, to: string, compact: boolean): Original {
  const base = example();
  const binding = {
    ...base.binding,
    requestId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    sender: { ...base.binding.sender, holder: from },
    recipient: { ...base.binding.recipient, holder: to },
  };
  if (!compact) return { ...base, binding };
  const samples = Array.from({ length: COMPACT_SAMPLE_COUNT }, () => TILES);
  const body = samples
    .map((n, i) => `Display sample ${i + 1}. Read-only check succeeded, ${n} tiles visible.`)
    .join("\n");
  return { binding, body, presentation: { kind: COUNTER, samples } };
}

function listen(
  original: Original,
  sender: Client,
  recipient: Client,
  archive: Archive,
  events: Result[]
) {
  const { binding } = original;
  const from = binding.sender.holder;
  const to = binding.recipient.holder;
  const policies = new DeliveryPolicies(new Map());
  const generation = crypto.randomUUID();
  let starts = 0;
  function port(c: Client, threadId: string): AppServer {
    return {
      threadId,
      active: c.active,
      call(method, params) {
        if (method === "turn/start") starts++;
        return c.call(method, params);
      },
      onRequest: (handle) =>
        c.onRequest((input, reply) =>
          handle(input, (result) => {
            events.push(JSON.parse(result.contentItems[0].text));
            reply(result);
          })
        ),
    };
  }
  const detach = installDelivery({
    archive,
    sender: port(sender, from),
    recipient: port(recipient, to),
    nowMs: () => NOW,
    outputLimits: () => ({
      generation,
      projectId: PROJECT,
      recipient: binding.recipient,
      revision: binding.revision,
      expiresAtMs: binding.expiresAtMs,
      deliveryBytes: OUTPUT_BYTES,
      readBytes: OUTPUT_BYTES,
    }),
    authority: {
      projectId: PROJECT,
      generation,
      sender: from,
      recipient: to,
      maxOriginalBytes: MAX_BODY_BYTES,
      policies,
    },
  });
  async function invoke(client: Client, provider: Provider, action: Operation) {
    const id = client === recipient ? to : from;
    const callId = `synthetic_${crypto.randomUUID()}`;
    const count = events.length;
    const ready = provider.pause({
      name: TOOLS[action],
      call_id: callId,
      arguments: JSON.stringify({ requestId: binding.requestId }),
    });
    const pending = client.advance(id, NEXT);
    try {
      await untilPaused(ready, pending);
      const turnId = client.active();
      assert(turnId);
      const callback = { turnId, callId };
      const send = { action, callback, original };
      const read = { action: "read", callback: null, binding };
      const grants =
        action === "send"
          ? [send, read]
          : action === "denied"
            ? []
            : [{ action, callback, binding }];
      assert(
        await policies.replace(
          new Map([
            [
              binding.requestId,
              {
                generation,
                projectId: PROJECT,
                revision: binding.revision,
                register: JSON.stringify({ rules: owner(from), "tests-ci": owner(to) }),
                tenures: { rules: binding.sender.tenure, "tests-ci": binding.recipient.tenure },
                grants,
              },
            ],
          ])
        )
      );
    } finally {
      provider.resume();
    }
    await pending;
    assert.equal(events.length, count + 1);
    const result = events.at(-1);
    assert(result);
    const input = provider.sent.at(-1);
    assert(input);
    exactOutput(input, JSON.stringify(result), "call_id", callId);
    return result;
  }
  return { invoke, detach, starts: () => starts };
}

async function untilPaused(ready: Promise<void>, running: Promise<string>) {
  await Promise.race([
    ready,
    running.then(() => {
      throw new Error("Expected an active turn");
    }),
  ]);
}

async function withClients<T>(
  a: Provider,
  b: Provider,
  run: (sender: Client, recipient: Client) => Promise<T>
) {
  const sender = openClient(a, "sender");
  try {
    const recipient = openClient(b, "recipient");
    try {
      return await run(sender, recipient);
    } finally {
      await recipient.close();
    }
  } finally {
    await sender.close();
  }
}

async function exercise(a: Provider, b: Provider, route: Path, connect: () => Promise<Archive>) {
  const events: Result[] = [];
  let refusedBytes = 0;
  const compact = route === "v2";
  const original = await withClients(a, b, async (sender, recipient) => {
    const from = await sender.initialize();
    const to = await recipient.initialize();
    const original = probeOriginal(from, to, compact);
    const { binding, body } = original;
    const archive = await connect();
    const second = await connect();
    const tooLarge = {
      ...probeOriginal(from, to, false),
      body: `Synthetic hold. ${"\u0001".repeat(OUTPUT_BYTES / 2)}`,
    };
    refusedBytes = Buffer.byteLength(deliveryInput(tooLarge).toolOutput.output);
    assert(Buffer.byteLength(tooLarge.body) < MAX_BODY_BYTES && refusedBytes > OUTPUT_BYTES);
    const refusal = listen(tooLarge, sender, recipient, archive, events);
    try {
      assert.equal((await refusal.invoke(sender, a, "send")).state, UNAVAILABLE);
      assert.equal(refusal.starts(), 0);
      checkProbeValue("archive", await second.read(tooLarge.binding), undefined);
    } finally {
      refusal.detach();
    }
    const { invoke, detach, starts } = listen(original, sender, recipient, archive, events);
    try {
      const paused = b.pause();
      const busy = recipient.advance(to, NEXT);
      let firstIndex: number;
      try {
        await untilPaused(paused, busy);
        firstIndex = b.sent.length;
        assert.equal((await invoke(sender, a, "send")).state, "pending");
        const record = await second.read(binding);
        checkProbeValue("archive", record?.original, original);
        assert(record?.evidence.state === "accepted");
        assert.equal(record.evidence.turnId, recipient.active());
      } finally {
        b.resume();
      }
      const turnId = await busy;
      assert.equal(starts(), 1);
      const expected = deliveryInput(original).toolOutput;
      assert.equal((await invoke(sender, a, "reconcile")).state, "inserted");
      const saved = await second.read(binding);
      assert(saved?.evidence.state === "inserted");
      assert.equal(saved.evidence.receipt.turnId, turnId);
      checkProbeValue("original read", (await invoke(recipient, b, "read")).body, body);
      const first = b.sent[firstIndex];
      assert(first);
      exactOutput(first, expected.output, "name", expected.name);
      assert.equal((await invoke(recipient, b, "denied")).state, UNAVAILABLE);
      await recipient.advance(to);
      const during = b.sent.at(-1);
      assert(during);
      exactOutput(during, expected.output, "name", expected.name);
      await recipient.advance(to, NEXT);
      const input = b.sent.at(-1);
      assert(input);
      exactOutput(input, expected.output, "name", expected.name);
      if (compact) assert(!JSON.stringify(input).includes("Display sample 1."));
      return original;
    } finally {
      detach();
    }
  });
  await withClients(a, b, async (sender, recipient) => {
    const { binding } = original;
    await sender.initialize(binding.sender.holder);
    await recipient.initialize(binding.recipient.holder);
    const { invoke, detach } = listen(original, sender, recipient, await connect(), events);
    try {
      const result = await invoke(recipient, b, "read");
      checkProbeValue("reopened read", result, { state: "original", binding, body: original.body });
    } finally {
      detach();
    }
  });
  const states = events.map((e) => e.state);
  assert.deepEqual(states, [
    UNAVAILABLE,
    "pending",
    "inserted",
    "original",
    UNAVAILABLE,
    "original",
  ]);
  assert(!a.failed() && !b.failed());
  return {
    route,
    compact,
    requests: a.sent.length + b.sent.length,
    states,
    outputLimit: OUTPUT_BYTES,
    refusedBytes,
    deliveryBytes: Buffer.byteLength(deliveryInput(original).toolOutput.output),
    readBytes: Buffer.byteLength(JSON.stringify(events.at(-1))),
    exact: ["first", "compaction", "after", "history", "read", "reopened read"],
  };
}

/** Both generations use the same in-memory fixture key and distinct database connections. */
export async function verifyAppServers(route: Path, connect: () => Promise<Archive>) {
  const a = fixture(route);
  try {
    const b = fixture(route);
    try {
      return await exercise(a, b, route, connect);
    } finally {
      b.close();
    }
  } finally {
    a.close();
  }
}
