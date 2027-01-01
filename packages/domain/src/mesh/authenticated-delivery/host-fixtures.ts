import { expect } from "bun:test";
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
import { type Archive, type RecordState } from "./types";

export const original = example();
const { binding } = original;
const FIXTURE_BYTES = 8192;
export const limits = {
  projectId: PROJECT,
  generation: GENERATION,
  recipient: binding.recipient,
  revision: binding.revision,
  expiresAtMs: binding.expiresAtMs,
  deliveryBytes: FIXTURE_BYTES,
  readBytes: FIXTURE_BYTES,
};
const CALL = "call-1";
const METHOD = "item/tool/call";
const DELIVER = "turn/start";
const READ = "thread/read";
const CONFIRM = "thread/items/read";
export const INSERTED = { state: "inserted" };
export const PENDING = { state: "pending" };
export const DENIAL = { state: "unavailable" };
export const callback = (callId = CALL) => ({ turnId: TURN, callId });
export const FIRST = { action: "send", callback: callback(), original };
export const LOOKUP = { action: "read", callback: callback(), binding };
export const VERIFY = { action: "reconcile", binding, callback: callback("check-1") };

export function packet(tool: string, threadId: string, callId = CALL) {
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
export const send = packet(SEND_TOOL, FROM);
export const read = packet(READ_TOOL, TO);
export const reconcile = packet(RECONCILE_TOOL, FROM, "check-1");

function channel(threadId: string, rpc: AppServer["call"]) {
  let receive: OnCall | undefined;
  let text: string | undefined;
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
    lastText: () => text,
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
      text = reply.contentItems[0].text;
      const result = JSON.parse(text);
      expect(reply.success).toBe(result.state !== DENIAL.state);
      return result;
    },
  };
}

export function setup() {
  const { toolOutput } = deliveryInput(original);
  const item = { ...toolOutput, type: "functionCallOutput", id: ITEM };
  const turn = { id: TURN, status: "completed", itemsView: "full", items: [item] };
  // These values cross the untyped App Server boundary. Tests also supply malformed replies.
  const events: { sentParams: unknown; history: unknown; item: unknown; record?: RecordState } = {
    sentParams: undefined,
    history: { thread: { id: TO, turns: [turn] } },
    item: { data: [{ turnId: TURN, item }] },
  };
  const grants: unknown[] = [FIRST, LOOKUP, VERIFY];
  const state = {
    ...events,
    now: NOW,
    outputLimits: (generation: string): unknown => ({ ...limits, generation }),
    onReserve: (): void => undefined,
    sent: 0,
    writes: 0,
    failWrite: false,
    loseAck: false,
    view: {
      projectId: PROJECT,
      generation: GENERATION,
      revision: binding.revision,
      register: JSON.stringify(register()),
      tenures: { rules: 1, "tests-ci": 7 },
      grants,
    },
    onRead: (): void | Promise<void> => undefined,
    onStart: (): void => undefined,
  };
  const policies = new DeliveryPolicies(new Map([[REQUEST, state.view]]));
  const publish = () => policies.replace(new Map([[REQUEST, state.view]]));
  const archive: Archive = {
    async reserve(input) {
      if (state.failWrite) throw new Error("private database error");
      if (state.record) return false;
      state.record = { original: input, evidence: { state: "reserved" } };
      state.writes++;
      state.onReserve();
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
      state.sentParams = params;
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
      outputLimits: () => state.outputLimits(generation),
      sender: source.port,
      recipient: destination.port,
      nowMs: () => state.now,
      archive,
    });
  const close = attach(GENERATION);
  return { source, destination, state, close, attach, publish };
}
