import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { DrivenSessionRow } from "@minsky/domain/storage/schemas/driven-sessions-schema";
import {
  createDrivenSessionPersistObserver,
  orchestrateDrivenSessionResume,
} from "./driven-session-launch";
import {
  DEFAULT_TRANSPORT_ID,
  DrivenSessionRegistry,
  resumeDrivenSession,
  startDrivenSession,
  type ProcessLike,
  type SpawnOptions,
} from "./driven-session-host";

class FakeDriver extends EventEmitter implements ProcessLike {
  readonly pid: number | undefined = 999999;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  kill(): boolean {
    return true;
  }
}

const ANTHROPIC_KEY_NAME = "ANTHROPIC_API_KEY";
const FAKE_DB = {
  __marker: "fake-db",
} as unknown as import("drizzle-orm/postgres-js").PostgresJsDatabase;

const BASE_ROW = {
  localId: "local-1",
  harnessSessionId: "harness-1",
  harnessKind: "claude-code",
  transportId: "claude-stream-json",
  harnessConversationId: "harness-1",
  authMode: "subscription",
  cwd: import.meta.dir,
  permissionMode: "bypassPermissions",
  taskId: "mt#3038",
  minskySessionId: "session-1",
  status: "reconnecting",
  unrecoverableReason: null,
  pid: null,
  pidCmdline: null,
  model: null,
  driverGeneration: 0,
  startedAt: new Date("2026-07-22T18:00:00.000Z"),
  updatedAt: new Date("2026-07-22T18:05:00.000Z"),
} satisfies DrivenSessionRow;

test("resume refuses a persisted Codex drive paired with Claude transport", () => {
  const { record } = resumeDrivenSession({
    previous: {
      localId: "wrong-pair",
      cwd: import.meta.dir,
      harnessSessionId: "prior",
      harnessKind: "codex",
      transportId: DEFAULT_TRANSPORT_ID,
      authMode: "subscription",
      permissionMode: "default",
      taskId: null,
      minskySessionId: null,
      driverGeneration: 1,
      startedAt: "2026-01-01T00:00:00Z",
    },
    registry: new DrivenSessionRegistry(),
    spawnFn: () => {
      throw new Error("unexpected spawn");
    },
  });
  expect(record.status).toBe("unrecoverable");
  expect(record.unrecoverableReason).toContain("codex");
  expect(record.proc.pid).toBeUndefined();
});

test("a persisted Codex subscription resumes under the same provider and saves that selection", async () => {
  const registry = new DrivenSessionRegistry();
  const outcome = await orchestrateDrivenSessionResume("local-1", {
    getDb: async () => FAKE_DB,
    getPersisted: async () => ({ ...BASE_ROW, harnessKind: "codex", transportId: "acp" }),
    withResumeLock: async (_db, _conversationId, fn) => ({ acquired: true, result: await fn() }),
    registry,
    spawnFn: (_cmd, args, { env }) => {
      expect(args.join(" ")).toContain("codex-acp");
      expect(env?.OPENAI_API_KEY).toBeUndefined();
      expect(env?.CODEX_API_KEY).toBeUndefined();
      expect(env?.CODEX_CONFIG).toContain("chatgpt");
      return new FakeDriver();
    },
  });
  expect(outcome.outcome).toBe("resumed");
  if (outcome.outcome !== "resumed") throw new Error("expected a resumed drive");
  const persisted = Promise.withResolvers<unknown>();
  const observer = createDrivenSessionPersistObserver({
    getDb: async () => FAKE_DB,
    upsert: async (_db, input) => {
      persisted.resolve(input);
      return "written";
    },
  });
  observer(outcome.record);
  expect(await persisted.promise).toMatchObject({
    harnessKind: "codex",
    transportId: "acp",
    authMode: "subscription",
    harnessSessionId: BASE_ROW.harnessSessionId,
    driverGeneration: 1,
  });
});

test.each([
  ["claude-code", "claude-stream-json", ANTHROPIC_KEY_NAME],
  ["claude-code-acp", "acp", ANTHROPIC_KEY_NAME],
  ["codex", "acp", "OPENAI_API_KEY"],
])(
  "explicit %s key reaches the same provider on start and resume",
  (harnessKind, transportId, keyName) => {
    const captured: SpawnOptions[] = [];
    const registry = new DrivenSessionRegistry();
    const options = {
      registry,
      getAnthropicApiKey: () => (keyName === ANTHROPIC_KEY_NAME ? "fixture" : null),
      getOpenAiApiKey: () => (keyName === "OPENAI_API_KEY" ? "fixture" : null),
      env: {
        OPENAI_API_KEY: "ambient",
        ANTHROPIC_API_KEY: "ambient",
        CLAUDE_CODE_OAUTH_TOKEN: "ambient",
      },
      mcpConfig: null,
      spawnFn: (_command: string, _args: string[], opts: SpawnOptions) => {
        captured.push(opts);
        return new FakeDriver();
      },
    };
    const { record } = startDrivenSession({
      ...options,
      cwd: import.meta.dir,
      harnessKind,
      authMode: "api-key",
    });
    const resumed = resumeDrivenSession({
      ...options,
      previous: { ...record, harnessSessionId: "prior" },
      skipInterruptionNotice: true,
    });
    expect(resumed.record.authMode).toBe("api-key");
    expect(resumed.record.transportId).toBe(transportId);
    expect(captured).toHaveLength(2);
    for (const { env } of captured) {
      expect(env?.[keyName]).toBe("fixture");
      expect(Object.values(env ?? {})).not.toContain("ambient");
      if (harnessKind === "codex") expect(env?.CODEX_CONFIG).toContain("minsky-openai");
    }
  }
);

test("a missing Bun executable on persisted Codex resume returns an actionable failure", async () => {
  const registry = new DrivenSessionRegistry();
  const result = await orchestrateDrivenSessionResume(BASE_ROW.localId, {
    getDb: async () => FAKE_DB,
    getPersisted: async () => ({ ...BASE_ROW, harnessKind: "codex", transportId: "acp" }),
    registry,
    withResumeLock: async (_db, _id, fn) => ({ acquired: true, result: await fn() }),
    spawnFn: () => {
      throw Object.assign(new Error("missing executable"), { code: "ENOENT" });
    },
  });
  expect(result.outcome).toBe("unrecoverable");
  if (result.outcome !== "unrecoverable") throw Error("expected launch refusal");
  expect(result.reason).toMatch(/Bun.*Cockpit.*PATH/);
  expect(result.harnessSessionId).toBe(BASE_ROW.harnessSessionId);
  expect(registry.get(BASE_ROW.localId)?.status).toBe("unrecoverable");
});
