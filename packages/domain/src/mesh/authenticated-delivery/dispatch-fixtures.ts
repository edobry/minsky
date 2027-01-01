import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { InterchatGrant } from "../interchat/contract";
import {
  createInterchatDispatch,
  type DispatchHost,
  type ProtectedArchive,
  type ProtectedWriter,
} from "./dispatch";
import {
  deliveryLink,
  type DispatchPermit,
  type ProtectedAttempt,
  type DeliveryLink,
  type StoredAttempt,
} from "./dispatch-model";
import {
  ATTEMPT,
  GENERATION,
  NOW,
  PROJECT,
  REQUEST,
  TEXT,
  TO,
  TURN,
  example,
} from "./test-fixtures";

export const DELIVERY = "10101010-0000-4000-8000-000000000007";
export const LIMIT = 16_384;
const AREA = "tests-ci";
const APP = "codex";
const TRANSPORT = "transport-1";
export function attemptFor(kind: "chat" | "service"): ProtectedAttempt {
  const { binding } = example();
  const principal: InterchatGrant["principal"] =
    kind === "service"
      ? { kind, serviceId: "fixture-service" }
      : { kind, area: "rules", app: APP, ...binding.sender };
  const { scope, expiresAtMs } = binding;
  return {
    submission: {
      requestId: REQUEST,
      area: AREA,
      scope,
      sourceRef: `event:${REQUEST}`,
      expiresAtMs,
      body: TEXT,
    },
    grant: {
      projectId: PROJECT,
      principal,
      generation: "issuer-1",
      revision: "grant-1",
      area: AREA,
      scope,
      actions: ["submit"],
      expiresAtMs,
      maxBodyBytes: LIMIT,
    },
    appointment: {
      recipient: { ...binding.recipient, area: AREA, app: APP },
      revision: "owner-1",
    },
    hostGeneration: GENERATION,
    transportRevision: TRANSPORT,
    deliveryId: DELIVERY,
    attemptId: ATTEMPT,
  };
}

interface Records {
  record?: StoredAttempt;
  link?: DeliveryLink;
}

const wire = z.object({
  threadId: z.literal(TO),
  toolOutput: z.object({ output: z.string(), retain: z.literal(true) }),
});
const message = z.looseObject({
  body: z.string(),
  sender: z.unknown(),
  recipient: z.unknown(),
  sourceRef: z.string(),
  requestId: z.string(),
  deliveryId: z.string(),
  attemptId: z.string(),
});

/** Fresh logical writer and receiver per test. No process state or real I/O. */
class DispatchFixture {
  now = NOW;
  active = true;
  committed: Records = {};
  sequence: string[] = [];
  writes: unknown[] = [];
  attempt: ProtectedAttempt;
  permission: DispatchPermit;
  onWrite?: () => void;
  afterCommit?: () => void;
  afterRead?: () => void;
  history?: unknown;
  item?: unknown;
  beforeItem?: () => void;
  started: unknown = { turn: { id: TURN } };

  constructor(kind: "chat" | "service") {
    this.attempt = attemptFor(kind);
    this.permission = {
      action: "dispatch",
      attempt: structuredClone(this.attempt),
      generation: GENERATION,
      revision: TRANSPORT,
      expiresAtMs: this.attempt.grant.expiresAtMs,
      maxOutputBytes: LIMIT,
    };
  }

  readonly host: DispatchHost = {
    generation: GENERATION,
    nowMs: () => this.now,
    current: () => (this.active ? this.permission : undefined),
    receiver: {
      threadId: TO,
      call: async (method, input) => {
        if (method === "thread/read") {
          this.sequence.push("history");
          return this.history;
        }
        if (method === "thread/items/read") {
          this.sequence.push("item");
          this.beforeItem?.();
          return this.item;
        }
        this.sequence.push("write");
        this.writes.push(input);
        this.onWrite?.();
        return this.started;
      },
    },
  };

  readonly writer: ProtectedWriter<Records> = {
    transaction: async (work) => {
      const tx = structuredClone(this.committed);
      const result = await work(tx);
      this.sequence.push("commit");
      this.committed = structuredClone(tx);
      this.afterCommit?.();
      return result;
    },
    lock: async () => {
      this.sequence.push("lock");
      return structuredClone(this.attempt);
    },
    link: async (tx, expected) => {
      this.sequence.push("link");
      if (tx.link || !tx.record) return undefined;
      tx.link = deliveryLink(expected);
      return structuredClone(tx.link);
    },
    linked: async () => {
      this.sequence.push("linked");
      return structuredClone(this.committed.link);
    },
  };

  readonly archive: ProtectedArchive<Records> = {
    insert: async (tx, attempt) => {
      this.sequence.push("insert");
      if (tx.record) return false;
      tx.record = { attempt: structuredClone(attempt), evidence: { state: "reserved" } };
      return true;
    },
    read: async () => {
      this.sequence.push("read");
      this.afterRead?.();
      return structuredClone(this.committed.record);
    },
    advance: async (prior, update, fresh) => {
      if (!isDeepStrictEqual(prior, this.committed.record) || !fresh()) return false;
      this.sequence.push(update.state);
      this.committed.record = { attempt: prior.attempt, evidence: update };
      return true;
    },
  };

  output() {
    return wire.parse(this.writes[0]).toolOutput.output;
  }

  message() {
    return message.parse(JSON.parse(this.output()));
  }

  /** Model an independent issuer. Reissuing invalidates prior operations, even at equal values. */
  issue() {
    this.permission = structuredClone(this.permission);
    return this.permission;
  }

  port() {
    return createInterchatDispatch(this.host, this.writer, this.archive, this.issue());
  }
}

export function dispatchFixture(kind: "chat" | "service" = "service") {
  return new DispatchFixture(kind);
}
