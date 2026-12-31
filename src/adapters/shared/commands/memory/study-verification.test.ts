import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { StudyPermit, StudyServices } from "@minsky/domain/memory/study-verifier";
import { createSharedCommandRegistry, sharedCommandRegistry } from "../../command-registry";
import { registerMemoryCommands } from "./index";
import { createStudyController } from "./study-verification";

const name = "memory.verify_study";
const privateName = "PRIVATE-REQUEST-KEY";
const privateValue = "PRIVATE-MEMORY-BODY";
const matched = { inventory_matches: true, eligible_matches: true };
const denied = { outcome: "inconclusive" };
const registration: StudyPermit = {
  study: "PRIVATE-STUDY",
  permit: "PRIVATE-PERMIT",
  owner: "PRIVATE-OWNER",
  project: "PRIVATE-PROJECT",
  source: "PRIVATE-SOURCE",
  indexRevision: "PRIVATE-REVISION",
  recipe: "memory-fixture-v1",
  cutoffUs: 1000,
  latestMs: 0,
  issuedMs: 5,
  expiresMs: 100,
  limitMs: 20,
  inventory: "c".repeat(64),
  eligible: "d".repeat(64),
};

function service() {
  const counts = { claims: 0, reads: 0 };
  const source = {
    source: registration.source,
    indexRevision: registration.indexRevision,
    complete: true,
  };
  const services: StudyServices = {
    authority: () => ({ caller: registration.owner, registered: registration }),
    source: () => source,
    now: () => 10,
    arm: () => () => undefined,
    claim: async () => (++counts.claims === 1 ? "claimed" : "used"),
    begin: async () => {
      counts.reads++;
      return {
        ...source,
        readOnly: true,
        isolation: "repeatable-read",
        compare: async () => [matched],
        rollback: async () => true,
        release: async () => true,
      };
    },
  };
  return { services, counts };
}

async function connected(
  services: StudyServices,
  check: (client: Client) => Promise<void>,
  trace?: unknown[]
) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = createStudyController(registration, services);
  // A client can supply this name. It cannot establish a controller identity.
  const client = new Client({ name: registration.owner, version: "1" });
  if (trace) {
    const recordError = () => {
      trace.push("protocol error");
    };
    const recordNotification = async () => {
      trace.push("notification");
    };
    client.onerror = recordError;
    server.onerror = recordError;
    client.fallbackNotificationHandler = recordNotification;
    server.fallbackNotificationHandler = recordNotification;
  }
  try {
    await server.connect(remote);
    await client.connect(local);
    if (trace) {
      // Observe actual inbound frames after initialization, before SDK parsing
      // can discard an extra field or consume a logging notification.
      const receive = local.onmessage?.bind(local);
      if (!receive) throw new Error("Client transport disconnected");
      local.onmessage = (message, extra) => {
        trace.push(structuredClone(message));
        // The linked transport always supplies { authInfo: undefined }.
        // Only this empty slot is permitted, never an identity or extra field.
        if (
          extra &&
          (extra.authInfo !== undefined || Object.keys(extra).some((k) => k !== "authInfo"))
        )
          trace.push("transport metadata");
        receive(message, extra);
      };
    }
    await check(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function wire(verdict: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(verdict) }] };
}

describe("private controller MCP boundary", () => {
  test("the ordinary populated memory registry remains separate", () => {
    const ordinary = createSharedCommandRegistry();
    registerMemoryCommands(ordinary);
    expect(ordinary.getCommand("memory.search")).toBeDefined();
    expect(ordinary.getCommand("memory.get")).toBeDefined();
    expect(ordinary.getCommand(name)).toBeUndefined();
  });

  test("publishes only the fixed no-input comparison, outside ordinary tool discovery", async () => {
    const { services, counts } = service();
    expect(sharedCommandRegistry.getCommand(name)).toBeUndefined();
    await connected(services, async (client) => {
      expect(sharedCommandRegistry.getCommand(name)).toBeUndefined();
      const list = await client.listTools();
      expect(list.tools).toHaveLength(1);
      expect(list.tools[0]?.name).toBe(name);
      expect(list.tools[0]?.inputSchema).toEqual({
        type: "object",
        properties: {},
        additionalProperties: false,
      });
      expect(JSON.stringify(list)).not.toContain("PRIVATE");
      expect(await client.callTool({ name, arguments: {} })).toEqual(wire(matched));
      expect(await client.callTool({ name })).toEqual(wire(denied));
    });
    expect(counts.reads).toBe(1);
    expect(sharedCommandRegistry.getCommand(name)).toBeUndefined();
  });

  test("even rejected argument names, unknown tools and private values stay out of the reply", async () => {
    const { services, counts } = service();
    await connected(services, async (client) => {
      for (const key of [
        privateName,
        "project",
        "owner",
        "digest",
        "recipe",
        "cutoffUs",
        "source",
        "file",
        "query",
        "sessionId",
        "json",
        "debug",
        "ids",
        "model",
        "_meta",
        "registration",
      ]) {
        const result = await client.callTool({ name, arguments: { [key]: privateValue } });
        expect(result).toEqual(wire(denied));
      }
      expect(await client.callTool({ name: privateName, arguments: {} })).toEqual(wire(denied));
      expect(counts).toEqual({ claims: 0, reads: 0 });
    });
  });

  test("neither an apparent owner nor request metadata establishes authority", async () => {
    const { services, counts } = service();
    services.authority = () => undefined;
    await connected(services, async (client) => {
      const response = await client.callTool({
        name,
        arguments: {},
        _meta: { owner: registration.owner },
      });
      expect(response).toEqual(wire(denied));
    });
    expect(counts).toEqual({ claims: 0, reads: 0 });
  });

  for (const mode of ["cancel", "disconnect"] as const) {
    test(`a client ${mode} during a comparison cancels the reader and releases once`, async () => {
      const { services, counts } = service();
      const started = Promise.withResolvers<AbortSignal>();
      const finish = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const cleanup: string[] = [];
      const begin = services.begin;
      services.begin = async (binding, budget) => {
        const view = await begin(binding, budget);
        return {
          ...view,
          async compare() {
            started.resolve(budget.signal);
            await finish.promise;
            return [matched];
          },
          async rollback() {
            cleanup.push("rollback");
            return true;
          },
          async release() {
            cleanup.push("release");
            released.resolve();
            return true;
          },
        };
      };
      await connected(services, async (client) => {
        const controller = new AbortController();
        const pending = client.callTool({ name }, { signal: controller.signal }).then(
          () => "answered",
          () => "cancelled"
        );
        const signal = await started.promise;
        if (mode === "disconnect") await client.close();
        else controller.abort();
        const outcome = await pending;
        const abortedBeforeCompletion = signal.aborted;
        finish.resolve();
        await released.promise;
        expect(outcome).toBe("cancelled");
        expect(abortedBeforeCompletion).toBe(true);
        expect(cleanup).toEqual(["rollback", "release"]);
        expect(counts).toEqual({ claims: 1, reads: 1 });
      });
    });
  }

  test("success, refusal, timeout and reader errors expose only the public response on every channel", async () => {
    const canary = "PRIVATE-BODY PRIVATE-ROW PRIVATE-VECTOR PRIVATE-CREDENTIAL PRIVATE-COUNT";
    for (const mode of ["success", "refusal", "timeout", "exception"] as const) {
      const { services, counts } = service();
      let expire: (() => void) | undefined;
      let cancelled = false;
      services.arm = (_, cancel) => {
        expire = cancel;
        return () => undefined;
      };
      const begin = services.begin;
      services.begin = async (binding, budget) => {
        const view = await begin(binding, budget);
        return {
          ...view,
          async compare() {
            if (mode === "exception") throw new Error(canary);
            if (mode === "timeout") {
              expire?.();
              cancelled = budget.signal.aborted;
              throw new Error(canary);
            }
            return [matched];
          },
        };
      };
      const trace: unknown[] = [];
      const expected = wire(mode === "success" ? matched : denied);
      await connected(
        services,
        async (client) => {
          const result = await client.callTool({
            name,
            arguments: mode === "refusal" ? { [privateName]: canary } : {},
            _meta: { trace: canary },
          });
          expect(result).toEqual(expected);
        },
        trace
      );
      expect(counts.reads).toBe(mode === "refusal" ? 0 : 1);
      expect(cancelled).toBe(mode === "timeout");
      // Compare the complete envelope, including any SDK-added fields. Any
      // protocol notification or callback, even an empty one, adds an event.
      expect(trace).toEqual([{ jsonrpc: "2.0", id: expect.any(Number), result: expected }]);
    }
  });

  test("a thrown reader error has the same public form as a refusal", async () => {
    const { services } = service();
    services.begin = async () => {
      throw new Error("PRIVATE-VECTOR PRIVATE-ROW PRIVATE-CREDENTIAL");
    };
    await connected(services, async (client) => {
      expect(await client.callTool({ name })).toEqual(wire(denied));
    });
  });
});
