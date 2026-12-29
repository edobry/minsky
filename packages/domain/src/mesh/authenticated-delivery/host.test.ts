import { describe, expect, test } from "bun:test";
import {
  installDelivery,
  type AppServer,
  type Reply,
  type OnCall,
  SEND_TOOL,
  RECONCILE_TOOL,
} from "./host";
import { DeliveryPolicies } from "./authority";
import { deliveryInput, READ_TOOL } from "./receipts";
import {
  ATTEMPT,
  FROM,
  GENERATION,
  ITEM,
  NOW,
  PROJECT,
  REQUEST,
  TO,
  TURN,
  example,
  register,
} from "./test-fixtures";
import { type Archive, type RecordState, COUNTER } from "./types";

const original = example();
const { binding } = original;
const CALL = "call-1";
const METHOD = "item/tool/call";
const DELIVER = "turn/start";
const READ = "thread/read";
const CONFIRM = "thread/items/read";
const INSERTED = { state: "inserted" };
const PENDING = { state: "pending" };
const DENIAL = { state: "unavailable" };
const callback = (callId = CALL) => ({ turnId: TURN, callId });
const FIRST = { action: "send", callback: callback(), original };
const LOOKUP = { action: "read", callback: callback(), binding };
const VERIFY = { action: "reconcile", binding, callback: callback("check-1") };

function packet(tool: string, threadId: string, callId = CALL) {
  return {
    method: METHOD,
    id: 1,
    params: {
      threadId,
      turnId: TURN,
      callId,
      namespace: null,
      tool,
      arguments: { requestId: REQUEST },
    },
  };
}
const send = packet(SEND_TOOL, FROM);
const read = packet(READ_TOOL, TO);
const reconcile = packet(RECONCILE_TOOL, FROM, "check-1");

function channel(threadId: string, rpc: AppServer["call"]) {
  let receive: OnCall | undefined;
  let active: string | undefined = TURN;
  const port: AppServer = {
    threadId,
    active: () => active,
    call: rpc,
    onRequest(fn) {
      receive = fn;
      return () => {
        receive = undefined;
      };
    },
  };
  return {
    port,
    activate(turnId: string) {
      active = turnId;
    },
    end: () => {
      active = undefined;
    },
    async receive(input: unknown) {
      const replies: Reply[] = [];
      if (!receive) throw new Error("Missing callback");
      await receive(input, (reply) => {
        replies.push(reply);
      });
      expect(replies).toHaveLength(1);
      const [reply] = replies;
      if (!reply) throw new Error("No reply");
      const result = JSON.parse(reply.contentItems[0].text);
      expect(reply.success).toBe(result.state !== DENIAL.state);
      return result;
    },
  };
}

function setup() {
  const { toolOutput } = deliveryInput(original);
  const item = { ...toolOutput, type: "functionCallOutput", id: ITEM };
  const turn = { id: TURN, status: "completed", itemsView: "full", items: [item] };
  const state = {
    now: NOW,
    sent: 0,
    writes: 0,
    failWrite: false,
    loseAck: false,
    record: undefined as RecordState | undefined,
    view: {
      projectId: PROJECT,
      generation: GENERATION,
      revision: binding.revision,
      register: JSON.stringify(register()),
      tenures: { rules: 1, "tests-ci": 7 },
      grants: [FIRST, LOOKUP, VERIFY] as unknown[],
    },
    onRead: (): void | Promise<void> => undefined,
    onStart: (): void => undefined,
    history: { thread: { id: TO, turns: [turn] } } as unknown,
    item: { data: [{ turnId: TURN, item }] } as unknown,
  };
  const policies = new DeliveryPolicies(new Map([[REQUEST, state.view]]));
  const publish = () => policies.replace(new Map([[REQUEST, state.view]]));
  const archive: Archive = {
    async reserve(input) {
      if (state.failWrite) throw new Error("private database error");
      if (state.record) return false;
      state.record = { original: input, evidence: { state: "reserved" } };
      state.writes++;
      return true;
    },
    async read() {
      await state.onRead();
      return state.record;
    },
    async advance(before, evidence, guard) {
      return guard.commit(async (fresh) => {
        if (!fresh() || before !== state.record || state.failWrite) return false;
        state.record = { ...before, evidence };
        state.writes++;
        return true;
      });
    },
  };
  const source = channel(FROM, async () => {
    throw new Error("wrong peer");
  });
  const destination = channel(TO, async (method, params) => {
    if (params.threadId !== TO) throw new Error("wrong recipient");
    if (method === DELIVER) {
      state.sent++;
      state.onStart();
      if (state.loseAck) throw new Error("uncertain transport result");
      return { turn: { id: TURN } };
    }
    if (method === READ && params.includeTurns === true) return state.history;
    if (
      method === CONFIRM &&
      params.turnId === TURN &&
      JSON.stringify(params.itemIds) === JSON.stringify([ITEM])
    )
      return state.item;
    throw new Error("unexpected RPC");
  });
  const attach = (generation: string) =>
    installDelivery({
      authority: {
        generation,
        projectId: PROJECT,
        sender: FROM,
        recipient: TO,
        maxOriginalBytes: 4096,
        policies,
      },
      sender: source.port,
      recipient: destination.port,
      nowMs: () => state.now,
      archive,
    });
  const close = attach(GENERATION);
  return { source, destination, state, close, attach, publish };
}

describe("host-controlled calls", () => {
  // A turn can contain several callbacks. Only the independently authorized one may run.
  test("refuses a different callback for each operation, including a later read turn", async () => {
    const { state, source, destination } = setup();
    const other = "different-call";
    const unauthorized = [
      await source.receive(packet(SEND_TOOL, FROM, other)),
      await source.receive(packet(RECONCILE_TOOL, FROM, "different-check")),
      await destination.receive(packet(READ_TOOL, TO, other)),
    ];
    expect(unauthorized).toEqual([DENIAL, DENIAL, DENIAL]);
    expect(state.writes).toBe(0);
    expect(await source.receive(send)).toEqual(PENDING);
    expect(await source.receive(reconcile)).toEqual(INSERTED);
    expect(await destination.receive(packet(READ_TOOL, TO, "not-the-reader"))).toEqual(DENIAL);
    expect((await destination.receive(read)).body).toBe(original.body);
    expect(state.sent).toBe(1);
  });

  test("requires new permission in a later active turn even with the same call id", async () => {
    const { source, destination } = setup();
    expect(await source.receive(send)).toEqual(PENDING);
    expect((await destination.receive(read)).body).toBe(original.body);
    const later = "turn-b";
    destination.activate(later);
    expect(
      await destination.receive({ ...read, params: { ...read.params, turnId: later } })
    ).toEqual(DENIAL);
  });

  test("confirms insertion exactly once and reads after restart with no display history", async () => {
    const { state, source, destination, close, attach, publish } = setup();
    expect(await source.receive(send)).toEqual(PENDING);
    expect(state.record?.evidence).toEqual({ state: "accepted", turnId: TURN });
    expect(await source.receive(reconcile)).toEqual(INSERTED);
    state.view.grants = [{ ...VERIFY, callback: callback("again") }];
    await publish();
    expect(await source.receive(packet(RECONCILE_TOOL, FROM, "again"))).toEqual(INSERTED);
    expect(state.writes).toBe(3);
    close();
    state.history = undefined;
    state.item = undefined;
    state.view.generation = ATTEMPT;
    state.view.grants = [LOOKUP];
    await publish();
    attach(ATTEMPT);
    expect(await destination.receive(read)).toEqual({
      state: "original",
      binding,
      body: original.body,
    });
    expect(await source.receive(send)).toEqual(DENIAL);
    expect(state.sent).toBe(1);
    expect(state.writes).toBe(3);
  });

  test("does not repeat an ambiguous delivery, even when callers race or the host restarts", async () => {
    const { state, source, close, attach, publish } = setup();
    state.loseAck = true;
    const results = await Promise.all([
      source.receive(send),
      source.receive(packet(SEND_TOOL, FROM, "second")),
    ]);
    // The second racing call previously got pending. Only the first callback has a grant.
    expect(results).toEqual([PENDING, DENIAL]);
    expect(state.record?.evidence).toEqual({ state: "reserved" });
    close();
    state.view.generation = ATTEMPT;
    await publish();
    attach(ATTEMPT);
    expect(await source.receive(send)).toEqual(PENDING);
    expect(await source.receive(reconcile)).toEqual(INSERTED);
    expect(state.sent).toBe(1);
    expect(state.writes).toBe(2);
  });

  test("treats read permission as separate from holding a receipt, even for the actual receiver", async () => {
    const { state, source, destination, publish } = setup();
    await source.receive(send);
    expect(await source.receive(reconcile)).toEqual(INSERTED);
    state.view.grants = [FIRST, VERIFY];
    await publish();
    expect(await destination.receive(read)).toEqual(DENIAL);
    expect(await source.receive(read)).toEqual(DENIAL);
    state.view.grants = [
      { ...LOOKUP, callback: callback("fresh"), binding: { ...binding, scope: "other" } },
    ];
    await publish();
    expect(await destination.receive(packet(READ_TOOL, TO, "fresh"))).toEqual(DENIAL);
  });

  test("rejects a copied worker call, a different tool, injected claims and a replay", async () => {
    const { state, source, destination, publish } = setup();
    for (const bad of [
      { ...send, method: "tools/call" },
      { ...send, params: { ...send.params, namespace: "spoof" } },
      packet(SEND_TOOL, ATTEMPT),
      { ...send, params: { ...send.params, turnId: "other" } },
      { ...send, params: { ...send.params, arguments: { requestId: REQUEST, approved: true } } },
      { ...send, params: { ...send.params, arguments: { requestId: ATTEMPT } } },
    ])
      expect(await source.receive(bad)).toEqual(DENIAL);
    expect(await destination.receive(send)).toEqual(DENIAL);
    expect(state.sent).toBe(0);
    state.view.grants = [{ ...FIRST, callback: callback("first-valid") }];
    await publish();
    const valid = packet(SEND_TOOL, FROM, "first-valid");
    expect(await source.receive(valid)).toEqual(PENDING);
    expect(await source.receive(valid)).toEqual(DENIAL);
    expect(state.sent).toBe(1);
  });

  test("does not transmit after an unreadable reservation or a changed stored body", async () => {
    const { source, state, publish } = setup();
    state.failWrite = true;
    expect(await source.receive(send)).toEqual(DENIAL);
    state.failWrite = false;
    state.view.grants = [{ ...FIRST, callback: callback("new") }];
    await publish();
    state.onRead = () => {
      state.record = {
        original: { ...original, body: "conflict" },
        evidence: { state: "reserved" },
      };
    };
    expect(await source.receive(packet(SEND_TOOL, FROM, "new"))).toEqual(DENIAL);
    expect(state.sent).toBe(0);
  });

  test("does not promote partial history or a failed receipt write", async () => {
    const { state, source, publish } = setup();
    await source.receive(send);
    const exact = state.item;
    state.item = { data: [] };
    expect(await source.receive(reconcile)).toEqual(PENDING);
    state.item = exact;
    state.view.grants = [{ ...VERIFY, callback: callback("other") }];
    await publish();
    state.failWrite = true;
    expect(await source.receive(packet(RECONCILE_TOOL, FROM, "other"))).toEqual(PENDING);
    expect(state.record?.evidence).toEqual({ state: "accepted", turnId: TURN });
    expect(state.sent).toBe(1);
  });

  test("a transfer back to the same recipient during a read revokes the old request", async () => {
    const { state, source, destination, publish } = setup();
    expect(await source.receive(send)).toEqual(PENDING);
    state.onRead = async () => {
      state.view.tenures["tests-ci"] += 2;
      await publish();
    };
    expect(await destination.receive(read)).toEqual(DENIAL);
    expect(state.sent).toBe(1);
  });

  test("a sender's earlier authorization cannot survive its own transfer before send", async () => {
    const { state, source, publish } = setup();
    state.onRead = async () => {
      state.view.tenures.rules += 2;
      await publish();
    };
    expect(await source.receive(send)).toEqual(DENIAL);
    expect(state.sent).toBe(0);
    expect(state.record?.evidence).toEqual({ state: "reserved" });
  });

  test("checks a new controller generation before the external effect", async () => {
    const { state, source, publish } = setup();
    state.onRead = async () => {
      state.view.generation = ATTEMPT;
      await publish();
    };
    expect(await source.receive(send)).toEqual(DENIAL);
    expect(state.sent).toBe(0);
  });

  test("rechecks the turn and the exact grants after durable reads", async () => {
    const { state, source, destination, publish } = setup();
    await source.receive(send);
    state.onRead = async () => {
      state.view.grants = [];
      await publish();
    };
    expect(await destination.receive(read)).toEqual(DENIAL);
    state.view.grants = [{ ...LOOKUP, callback: callback("after") }];
    await publish();
    state.onRead = destination.end;
    expect(await destination.receive(packet(READ_TOOL, TO, "after"))).toEqual(DENIAL);
    expect(state.sent).toBe(1);
  });

  test("stops recording acceptance if the tenure expires while the send is in flight", async () => {
    const { state, source } = setup();
    state.onStart = () => {
      state.now = binding.expiresAtMs;
    };
    expect(await source.receive(send)).toEqual(DENIAL);
    expect(state.sent).toBe(1);
    expect(state.record?.evidence).toEqual({ state: "reserved" });
  });

  test("never commits a misleading counter with extra instructions", async () => {
    const { state, source, publish } = setup();
    state.view.grants = [
      { ...FIRST, original: { ...original, presentation: { kind: COUNTER, samples: [1, 1] } } },
      LOOKUP,
    ];
    await publish();
    expect(await source.receive(send)).toEqual(DENIAL);
    expect(state.writes).toBe(0);
    expect(state.sent).toBe(0);
  });
});
