/**
 * Tests for the `principal.notify` shared command (mt#3228, `taskId` mt#3507).
 *
 * Registers into an ISOLATED `createSharedCommandRegistry()` instance (the
 * `registerAuthorshipCommands` pattern this mirrors) rather than the
 * module-level singleton every other command test file also touches, so
 * this file's `beforeEach` re-registration can never collide with another
 * test file's registration of the same command id.
 *
 * Credential injection (mt#3557, made mandatory by mt#3609).
 * `registerPrincipalCommands` takes a REQUIRED `channelDeps` parameter. It
 * exists because a test asserting the "not configured" branch must be able to
 * GUARANTEE that branch, and once could not: `resolvePrincipalChannel` read
 * the real environment, and when that was empty it fell through to spawning
 * the `pulumi` CLI. On any machine with Pulumi config the resolution therefore
 * SUCCEEDED and the command sent over the real global `fetch` — three tests in
 * the outer describe below were delivering live Telegram messages to the
 * principal on every full-suite run, and the two that assert
 * `delivered: false` failed with `delivered: true`. In CI, with no route to
 * Telegram, the same tests instead hung to the 15s timeout, which is why they
 * were first misfiled as a load-dependent flake (mt#3557).
 *
 * The outer describe registers with `FORCE_NOT_CONFIGURED` so that branch is
 * reachable deterministically and no test can reach the network. The inner
 * "credentials resolvable" describe registers its own deps instead — a
 * `readEnv` over the `process.env` it populates, explicitly-stubbed Pulumi
 * readers, and a `fetchFn` delegating to the `globalThis.fetch` it stubs per
 * test. Before mt#3609 that block passed NO deps and relied on the real
 * readers, avoiding `pulumi` only by the accident that env wins when set.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSharedCommandRegistry, type SharedCommandRegistry } from "../command-registry";
import type { CommandExecutionContext } from "../command-registry";
import { registerPrincipalCommands } from "./principal";
import { boundWireResult } from "../../mcp/bound-wire-result";
import {
  clearPrincipalChannelCache,
  type PrincipalChannelDeps,
} from "@minsky/domain/notify/principal-channel";
import type {
  ComposeDeps,
  ComposeLogFields,
  ComposeRunRequest,
  ComposeRunResult,
} from "@minsky/domain/principal/compose-message";
import {
  COMPOSE_LAST_MESSAGES_LIMIT,
  COMPOSE_SHEET_PARTS,
} from "@minsky/domain/principal/compose-instructions";

const NOTIFY_ID = "principal.notify";
const TOKEN_ENV_KEY = "TELEGRAM_BOT_TOKEN";
const CHAT_ENV_KEY = "TELEGRAM_CHAT_ID";

function getNotifyCommand(registry: SharedCommandRegistry) {
  const cmd = registry.getCommand(NOTIFY_ID);
  if (!cmd) throw new Error(`${NOTIFY_ID} not registered`);
  return cmd;
}

/** A container whose `get("persistence")` resolves to a fake SQL provider. */
function containerWithDb(
  execute: (query: unknown) => Promise<unknown>
): CommandExecutionContext["container"] {
  const provider = { getDatabaseConnection: async () => ({ execute }) };
  return {
    get: (key: string) => (key === "persistence" ? provider : undefined),
  } as unknown as CommandExecutionContext["container"];
}

// The real interface requires a context object; a bare CLI/MCP invocation
// with nothing set up still supplies an empty one — this is what "no
// container available" looks like at the type level.
const NO_CONTAINER = {} as CommandExecutionContext;

/**
 * Deps that make the "not configured" branch REACHABLE (mt#3557).
 *
 * Both credential sources are stubbed to empty — the env reader AND the two
 * Pulumi readers. Stubbing only the env is not enough: an empty env is exactly
 * what falls through to the `pulumi` CLI, which is how these tests were
 * resolving real credentials.
 *
 * `fetchFn` is a TRIPWIRE, not a stub. Nothing should reach it, because the
 * resolution above should never report configured. If a future change makes
 * resolution succeed anyway, this throws and the test fails loudly — rather
 * than silently sending a live Telegram message, which is the exact failure
 * being fixed here.
 */
const FORCE_NOT_CONFIGURED: PrincipalChannelDeps = {
  readEnv: () => undefined,
  readPulumiToken: async () => null,
  readPulumiPlain: async () => null,
  now: Date.now,
  // `async`, so this rejects rather than throwing synchronously — same reason
  // as the sibling tripwire in principal-channel.test.ts (PR #3168 R1). The
  // `as unknown as typeof fetch` cast is also gone: `fetchFn` is typed
  // `FetchFn`, which this satisfies directly.
  fetchFn: async () => {
    throw new Error(
      "principal.test.ts: fetch reached under FORCE_NOT_CONFIGURED — credential resolution " +
        "succeeded when it should not have. Do NOT relax this into a no-op stub; it is the " +
        "guard against re-introducing live Telegram sends from the test suite (mt#3557)."
    );
  },
};

/**
 * Writer dependencies for the `principal.notify` tests, which must never compose. Like `fetchFn`
 * above it is a tripwire: a test that reaches the writer through these fails instead of starting
 * the `claude` CLI on the machine's subscription.
 */
function composeTripwire(what: string): never {
  throw new Error(
    `principal.test.ts: ${what} reached from a principal.notify test. These tests do not compose.`
  );
}
const NEVER_COMPOSE: ComposeDeps = {
  run: async () => composeTripwire("the writer's run"),
  env: {},
  makeWorkDir: async () => composeTripwire("the writer's working directory"),
  removeWorkDir: async () => composeTripwire("the writer's cleanup"),
  now: () => composeTripwire("the writer's clock"),
  logEvent: () => composeTripwire("the writer's log"),
};

describe("principal.notify (mt#3228 base + mt#3507 taskId)", () => {
  let registry: SharedCommandRegistry;

  beforeEach(() => {
    registry = createSharedCommandRegistry();
    registerPrincipalCommands(FORCE_NOT_CONFIGURED, NEVER_COMPOSE, registry);
    clearPrincipalChannelCache();
  });

  test("registers with message, title, taskId, and json parameters", () => {
    const cmd = getNotifyCommand(registry);
    expect(Object.keys(cmd.parameters)).toEqual(
      expect.arrayContaining(["message", "title", "taskId", "json"])
    );
  });

  test("reports not-configured on a bare machine, without crashing on a missing container", async () => {
    const cmd = getNotifyCommand(registry);
    const result = (await cmd.execute({ message: "hi", json: true }, NO_CONTAINER)) as Record<
      string,
      unknown
    >;
    // Not configured is a benign absence (per this command's own contract),
    // not a thrown error — asserted here because the taskId wiring added a
    // new code path (reading the DI container) that runs before
    // notifyPrincipal, and it must degrade the same way with no container.
    expect(result["delivered"]).toBe(false);
    expect(result["reason"]).toBe("not-configured");
  });

  test("regression: a call with no taskId never touches the container", async () => {
    const cmd = getNotifyCommand(registry);
    let containerTouched = false;
    const ctx = {
      json: true,
      container: {
        get: () => {
          containerTouched = true;
          return undefined;
        },
      } as unknown as CommandExecutionContext["container"],
    } as CommandExecutionContext;

    await cmd.execute({ message: "hi", json: true }, ctx);
    expect(containerTouched).toBe(false);
  });

  test("a taskId with a persistence-less container degrades to standing (no crash)", async () => {
    const cmd = getNotifyCommand(registry);
    const ctx = {
      json: true,
      container: { get: () => undefined } as unknown as CommandExecutionContext["container"],
    } as CommandExecutionContext;

    const result = (await cmd.execute(
      { message: "hi", taskId: "mt#3507", json: true },
      ctx
    )) as Record<string, unknown>;
    expect(result["delivered"]).toBe(false);
    expect(result["reason"]).toBe("not-configured");
  });

  describe("with credentials resolvable (env) and the network stubbed", () => {
    const ORIGINAL_TOKEN = process.env[TOKEN_ENV_KEY];
    const ORIGINAL_CHAT = process.env[CHAT_ENV_KEY];
    const ORIGINAL_FETCH = globalThis.fetch;

    beforeEach(() => {
      // This block needs env-based resolution to SUCCEED, so it injects a
      // reader that reads the real `process.env` it populates below — rather
      // than passing no deps at all, which is what it used to do.
      //
      // That old form is the defect mt#3609 fixes: "no deps" meant "fall
      // through to the real readers", and the `pulumi` fallback was avoided
      // only by the happy accident that env wins when it is set. The Pulumi
      // readers are now stubbed EXPLICITLY, so this block cannot reach the
      // `pulumi` CLI even if the env setup below were to fail. `fetchFn`
      // delegates to `globalThis.fetch`, which each test in this block stubs.
      registry = createSharedCommandRegistry();
      registerPrincipalCommands(
        {
          readEnv: (name) => process.env[name],
          readPulumiToken: async () => null,
          readPulumiPlain: async () => null,
          now: Date.now,
          fetchFn: (url, init) => globalThis.fetch(url, init),
        },
        NEVER_COMPOSE,
        registry
      );
      clearPrincipalChannelCache();
      process.env[TOKEN_ENV_KEY] = "test-token";
      process.env[CHAT_ENV_KEY] = "999";
    });

    afterEach(() => {
      if (ORIGINAL_TOKEN === undefined) delete process.env[TOKEN_ENV_KEY];
      else process.env[TOKEN_ENV_KEY] = ORIGINAL_TOKEN;
      if (ORIGINAL_CHAT === undefined) delete process.env[CHAT_ENV_KEY];
      else process.env[CHAT_ENV_KEY] = ORIGINAL_CHAT;
      globalThis.fetch = ORIGINAL_FETCH;
    });

    test("a taskId with persistence available queries the topic store before sending", async () => {
      const cmd = getNotifyCommand(registry);
      const queries: unknown[] = [];
      let sentThreadId: unknown;

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentThreadId = body["message_thread_id"];
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      }) as typeof fetch;

      const ctx = {
        json: true,
        container: containerWithDb(async (query) => {
          queries.push(query);
          return []; // no bound topic
        }),
      } as CommandExecutionContext;

      const result = (await cmd.execute(
        { message: "hi", taskId: "mt#3507", json: true },
        ctx
      )) as Record<string, unknown>;

      expect(queries.length).toBeGreaterThan(0);
      expect(result["delivered"]).toBe(true);
      // No bound topic found -> falls back to the standing conversation.
      expect(sentThreadId).toBeUndefined();
    });

    test("regression: omitting taskId sends the exact same body as before this parameter existed", async () => {
      const cmd = getNotifyCommand(registry);
      let rawBody = "";
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        rawBody = String(init?.body);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      }) as typeof fetch;

      await cmd.execute({ message: "soak test is green", json: true }, NO_CONTAINER);

      expect(rawBody).toBe(
        JSON.stringify({
          chat_id: "999",
          text: "soak test is green",
          disable_web_page_preview: true,
        })
      );
    });
  });
});

/**
 * `principal.compose` (mt#6125). The run is a fake: no test starts the CLI or reaches a model.
 * The sheet is made up.
 */
describe("principal.compose (mt#6125)", () => {
  const COMPOSE_ID = "principal.compose";
  const MESSAGE = "The report is done: four pages, sent on Tuesday.";
  const SHEET_PARAMS = {
    asked: "Is the report done?",
    trueNow: "Yes. Four pages, sent on Tuesday.",
    decisions: "None",
    needed: "None",
    problems: "None",
    words: "None",
    lastMessages: "Person: Is the report done?",
    json: true,
  };

  function composeRegistry(run: (request: ComposeRunRequest) => Promise<ComposeRunResult>) {
    const requests: ComposeRunRequest[] = [];
    const logged: ComposeLogFields[] = [];
    const deps: ComposeDeps = {
      run: async (request) => {
        requests.push(request);
        return run(request);
      },
      env: { PATH: "/bin", ANTHROPIC_API_KEY: "metered" },
      makeWorkDir: async () => "/work/compose-test",
      removeWorkDir: async () => undefined,
      now: () => 0,
      logEvent: (fields) => {
        logged.push(fields);
      },
    };
    const registry = createSharedCommandRegistry();
    registerPrincipalCommands(FORCE_NOT_CONFIGURED, deps, registry);
    const cmd = registry.getCommand(COMPOSE_ID);
    if (!cmd) throw new Error(`${COMPOSE_ID} not registered`);
    return { cmd, requests, logged };
  }

  const answered = async (): Promise<ComposeRunResult> => ({
    exitCode: 0,
    stdout: JSON.stringify({
      is_error: false,
      result: MESSAGE,
      usage: { input_tokens: 40, output_tokens: 12 },
    }),
    stderr: "",
    stopped: null,
  });

  test("takes the six parts of the sheet and the last messages", () => {
    const { cmd } = composeRegistry(answered);
    expect(Object.keys(cmd.parameters)).toEqual([
      "asked",
      "trueNow",
      "decisions",
      "needed",
      "problems",
      "words",
      "lastMessages",
      "conversationId",
      "json",
    ]);
    for (const part of ["asked", "trueNow", "decisions", "needed", "problems", "words"]) {
      expect(cmd.parameters[part]?.required).toBe(true);
      expect(cmd.parameters[part]?.schema.safeParse("  ").success).toBe(false);
    }
  });

  test("each part is described by its own heading, and the limits by their constants", () => {
    const { cmd } = composeRegistry(answered);
    COMPOSE_SHEET_PARTS.forEach(({ key, heading }, index) => {
      expect(cmd.parameters[key]?.description).toContain(`Sheet part ${index + 1}: ${heading}`);
    });
    expect(cmd.parameters["lastMessages"]?.description).toContain(
      `last ${COMPOSE_LAST_MESSAGES_LIMIT} characters`
    );
    expect(cmd.description).toContain("up to 45 seconds");
  });

  test("each part reaches the writer under its own heading", async () => {
    const { cmd, requests } = composeRegistry(answered);
    const params = {
      ...SHEET_PARAMS,
      asked: "text-of-asked",
      trueNow: "text-of-trueNow",
      decisions: "text-of-decisions",
      needed: "text-of-needed",
      problems: "text-of-problems",
      words: "text-of-words",
    };
    await cmd.execute(params, NO_CONTAINER);
    COMPOSE_SHEET_PARTS.forEach(({ key, heading }, index) => {
      expect(requests[0]?.stdin).toContain(`${index + 1}. ${heading}\ntext-of-${key}`);
    });
  });

  test("the notify tests' writer dependencies fail when used", async () => {
    const registry = createSharedCommandRegistry();
    registerPrincipalCommands(FORCE_NOT_CONFIGURED, NEVER_COMPOSE, registry);
    const cmd = registry.getCommand(COMPOSE_ID);
    if (!cmd) throw new Error(`${COMPOSE_ID} not registered`);
    await expect(cmd.execute(SHEET_PARAMS, NO_CONTAINER)).rejects.toThrow(/do not compose/);
  });

  test("returns the finished message with seconds and tokens", async () => {
    const { cmd, requests, logged } = composeRegistry(answered);
    const result = (await cmd.execute(
      { ...SHEET_PARAMS, conversationId: "chat-7" },
      NO_CONTAINER
    )) as Record<string, unknown>;
    expect(result).toMatchObject({
      success: true,
      composed: true,
      message: MESSAGE,
      seconds: 0,
      inputTokens: 40,
      outputTokens: 12,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.env).toEqual({ PATH: "/bin" });
    expect(requests[0]?.stdin).toContain(SHEET_PARAMS.trueNow);
    expect(logged[0]).toMatchObject({ chat: "chat-7", result: "composed" });
  });

  test("a failed run tells the agent to post its own message, with the reason", async () => {
    const { cmd, logged } = composeRegistry(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      stopped: "timeout",
    }));
    const result = (await cmd.execute(SHEET_PARAMS, NO_CONTAINER)) as Record<string, unknown>;
    expect(result).toMatchObject({
      success: false,
      composed: false,
      reason: "timeout",
      inputTokens: null,
      outputTokens: null,
      model: null,
    });
    expect(result["message"]).toBeUndefined();
    expect(String(result["error"])).toMatch(
      /^Not composed \(timeout: .+\)\. Post your own message\.$/
    );
    expect(logged[0]).toMatchObject({ chat: null, result: "timeout" });
  });

  test("a failed run arrives readable through the MCP result path, with its reason", async () => {
    // What an MCP client gets: the command's result, bounded for the wire
    // (`shared-command-integration.ts`), then written as indented JSON into one text block
    // (`src/mcp/server.ts`).
    const { cmd } = composeRegistry(async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "usage limit reached",
      stopped: null,
    }));
    const result = await cmd.execute(SHEET_PARAMS, NO_CONTAINER);
    const text = JSON.stringify(boundWireResult(result, SHEET_PARAMS, COMPOSE_ID), null, 2);

    const read = JSON.parse(text) as Record<string, unknown>;
    expect(read).toMatchObject({ success: false, composed: false, reason: "cli-failed" });
    expect(read["message"]).toBeUndefined();
    expect(String(read["detail"]).length).toBeGreaterThan(0);
    expect(String(read["error"])).toMatch(
      /^Not composed \(cli-failed: .+\)\. Post your own message\.$/
    );
    // The sheet is not sent back with the answer.
    expect(text).not.toContain(SHEET_PARAMS.trueNow);
  });

  test("the caller giving up reaches the run", async () => {
    const { cmd, requests } = composeRegistry(answered);
    const controller = new AbortController();
    await cmd.execute(SHEET_PARAMS, { callSignal: controller.signal } as CommandExecutionContext);
    expect(requests[0]?.signal).toBe(controller.signal);
  });
});
