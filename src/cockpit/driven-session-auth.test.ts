/* eslint-disable custom/no-real-fs-in-tests -- Verify the actual private file identity reader against synthetic homes. */
import {
  chmodSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { codexAuth, loginClaims } from "@minsky/domain/capacity/sign-in-fixtures";
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  readLocalSignIn,
  type LocalSignIn,
  type SignInRefusal,
} from "../commands/ops/codex-identity";
import { bindCodexHome, codexAuthCheck, signInAtSpawn } from "./codex-drive-auth";
import type { DrivenSessionRow } from "@minsky/domain/storage/schemas/driven-sessions-schema";
import {
  createDrivenSessionPersistObserver,
  orchestrateDrivenSessionResume,
  type OrchestrateDrivenSessionResumeDeps,
} from "./driven-session-launch";
import {
  DEFAULT_TRANSPORT_ID,
  DrivenSessionRegistry,
  INTERRUPTION_NOTICE_TEXT,
  resumeDrivenSession,
  sendDrivenSessionInput,
  startDrivenSession,
  stopDrivenSession,
  type ProcessLike,
  type SpawnOptions,
} from "./driven-session-host";

class FakeDriver extends EventEmitter implements ProcessLike {
  readonly pid: number | undefined = 999999;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;
  kill(): boolean {
    this.killed = true;
    this.emit("exit", null, "SIGTERM");
    return true;
  }
}

const ANTHROPIC_KEY_NAME = "ANTHROPIC_API_KEY";
const AUTH_STATUS = "authentication/status";
const OTHER_EMAIL = "other@example.invalid";
const PRIVATE_DIAGNOSTIC = "private diagnostic";
const UNEXPECTED_SPAWN = "unexpected spawn";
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
      throw new Error(UNEXPECTED_SPAWN);
    },
  });
  expect(record.status).toBe("unrecoverable");
  expect(record.unrecoverableReason).toContain("codex");
  expect(record.proc.pid).toBeUndefined();
});

const savedId = "019ad561-e8e7-7000-8ca8-7bd5262872cc";

/** Root reads and enters everything, whatever the rights say; Claude's cloud machines run as root. */
const RIGHTS_BIND = process.getuid?.() !== 0;

/** A path that no account can enter, not even root. */
function linkToItself(folder: string): string {
  const link = join(folder, "loop");
  symlinkSync("loop", link);
  return link;
}

function privateHome() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "saved-drive-")));
  const root = join(scratch, "native", "account");
  mkdirSync(root, { recursive: true });
  symlinkSync(join(scratch, "native"), join(scratch, "alias"));
  const auth = codexAuth();
  writeFileSync(join(root, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
  const folder = join(root, "sessions/2026/12/28");
  mkdirSync(folder, { recursive: true });
  const meta = {
    type: "session_meta",
    payload: {
      id: savedId,
      source: "cli",
      account_scoped: true,
      creator_account_id: auth.tokens.account_id,
    },
  };
  writeFileSync(
    join(folder, `rollout-2026-12-28T10-00-00-${savedId}.jsonl`),
    `${JSON.stringify(meta)}\n`
  );
  return { scratch, home: root, alias: join(scratch, "alias", "account") };
}

test.each(["accept", "wrong-login", "reject", "timeout", "closed"])(
  "persisted Codex resume holds publication until authenticated readiness: %s",
  async (scenario) => {
    const { scratch, home, alias } = privateHome();
    const registry = new DrivenSessionRegistry();
    const proc = new FakeDriver();
    const gate = Promise.withResolvers<() => void>();
    const methods: string[] = [];
    const writes: number[] = [];
    let locked = false;
    let launches = 0;
    const row = {
      ...BASE_ROW,
      harnessSessionId: savedId,
      harnessKind: "codex",
      transportId: "acp",
    };
    proc.stdin.on("data", (chunk: Buffer) => {
      const { id, method } = JSON.parse(chunk.toString());
      const reply = (result: unknown) =>
        proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      methods.push(method);
      if (method === "initialize") {
        if (scenario === "timeout") gate.resolve(() => reply({ protocolVersion: 1 }));
        else
          reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      } else if (method === AUTH_STATUS) {
        if (scenario === "wrong-login")
          gate.resolve(() => reply({ type: "chat-gpt", email: OTHER_EMAIL }));
        else reply({ type: "chat-gpt", email: loginClaims().email });
      } else if (method === "session/resume") {
        gate.resolve(() => {
          if (scenario === "closed") proc.stdout.end();
          else if (scenario === "reject")
            proc.stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: -32603, message: PRIVATE_DIAGNOSTIC },
              })}\n`
            );
          else reply({});
        });
      } else if (method === "session/prompt") reply({ stopReason: "end_turn" });
    });
    try {
      const deps: OrchestrateDrivenSessionResumeDeps = {
        getDb: async () => FAKE_DB,
        getPersisted: async () => row,
        withResumeLock: async (_db, _conversationId, fn) => {
          if (locked) return { acquired: false };
          locked = true;
          try {
            return { acquired: true, result: await fn() };
          } finally {
            locked = false;
          }
        },
        registry,
        env: { HOME: scratch, CODEX_HOME: alias },
        onStateChange: (record) => writes.push(record.driverGeneration),
        spawnFn: (_cmd, args, { env }) => {
          if (++launches > 1) throw Object.assign(new Error("second launch"), { code: "ENOENT" });
          expect(args.join(" ")).toContain("codex-acp");
          expect(env?.CODEX_HOME).toBe(home);
          expect(env?.OPENAI_API_KEY).toBeUndefined();
          expect(env?.CODEX_API_KEY).toBeUndefined();
          expect(env?.CODEX_CONFIG).toContain("chatgpt");
          if (scenario === "timeout") clock.useFakeTimers();
          return proc;
        },
      };
      const result = orchestrateDrivenSessionResume(row.localId, deps);
      const release = await Promise.race([gate.promise, result.then(() => null)]);
      expect(locked).toBe(true);
      expect(registry.get(row.localId)).toBeUndefined();
      expect(writes).toEqual([]);
      expect(release).not.toBeNull();
      expect(await orchestrateDrivenSessionResume(row.localId, deps)).toEqual({
        outcome: "locked",
      });
      if (scenario === "timeout") await pass(30_001);
      else release?.();
      const outcome = await result;
      expect(locked).toBe(false);
      if (scenario !== "accept") {
        expect(outcome.outcome).toBe("unrecoverable");
        if (outcome.outcome !== "unrecoverable") throw Error("expected refusal");
        expect(outcome.reason).toMatch(
          scenario === "timeout"
            ? /timed out/
            : scenario === "wrong-login"
              ? /ChatGPT/
              : scenario === "closed"
                ? /connection closed/
                : /resume.*saved conversation/
        );
        expect(outcome.reason).not.toContain(PRIVATE_DIAGNOSTIC);
        if (scenario === "timeout") {
          release?.();
          await pass(1);
          expect(methods).toEqual(["initialize"]);
        }
        expect(methods).not.toContain("session/prompt");
        expect(proc.killed).toBe(true);
        // Was a saved terminal verdict at generation 0. The reason asks for a retry, so a
        // failed attempt must leave the conversation resumable in memory and in the database.
        expect(outcome.retryable).toBe(true);
        // A view that shows this failure subscribes here, and hears of a later good resume.
        expect(registry.get(row.localId)).toMatchObject({
          status: "reconnecting",
          driverGeneration: row.driverGeneration,
          cwd: row.cwd,
        });
        expect(writes).toEqual([]);
        if (scenario === "timeout") clock.useRealTimers();
        expect(await orchestrateDrivenSessionResume(row.localId, deps)).toMatchObject({
          outcome: "unrecoverable",
          reason: expect.stringMatching(/Bun/),
        });
        expect(launches).toBe(2);
        return;
      }
      expect(methods.slice(0, 3)).toEqual(["initialize", AUTH_STATUS, "session/resume"]);
      expect(writes).toEqual([1]);
      expect(outcome.outcome).toBe("resumed");
      if (outcome.outcome !== "resumed") throw new Error("expected a resumed drive");
      // A caller that already read the old row can reach the lock just after release.
      expect(await orchestrateDrivenSessionResume(row.localId, deps)).toEqual({
        outcome: "locked",
      });
      expect(launches).toBe(1);
      expect(registry.get(row.localId)).toBe(outcome.record);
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
        harnessSessionId: savedId,
        driverGeneration: 1,
      });
    } finally {
      if (scenario === "timeout") clock.useRealTimers();
      proc.stdout.end();
      rmSync(scratch, { recursive: true, force: true });
    }
  }
);

test.each([
  ["claude-code", "claude-stream-json", ANTHROPIC_KEY_NAME],
  ["claude-code-acp", "acp", ANTHROPIC_KEY_NAME],
  ["codex", "acp", "OPENAI_API_KEY"],
])(
  "explicit %s key reaches the same provider on start and resume",
  async (harnessKind, transportId, keyName) => {
    const captured: SpawnOptions[] = [];
    const registry = new DrivenSessionRegistry();
    const options = {
      registry,
      getAnthropicApiKey: () => (keyName === ANTHROPIC_KEY_NAME ? "fixture" : null),
      getOpenAiApiKey: () => (keyName === "OPENAI_API_KEY" ? "fixture" : null),
      env: {
        CODEX_HOME: import.meta.dir,
        OPENAI_API_KEY: "ambient",
        ANTHROPIC_API_KEY: "ambient",
        CLAUDE_CODE_OAUTH_TOKEN: "ambient",
      },
      mcpConfig: null,
      spawnFn: (_command: string, _args: string[], opts: SpawnOptions) => {
        captured.push(opts);
        const child = new FakeDriver();
        if (harnessKind === "codex") {
          child.stdin.on("data", (line: Buffer) => {
            const { id, method } = JSON.parse(line.toString());
            const replies: Record<string, unknown> = {
              initialize: {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { resume: {} } },
              },
              [AUTH_STATUS]: { type: "gateway", name: "minsky-openai" },
              "session/new": { sessionId: "prior" },
              "session/resume": {},
            };
            child.stdout.write(
              `${JSON.stringify({ jsonrpc: "2.0", id, result: replies[method] })}\n`
            );
          });
        }
        return child;
      },
    };
    const { record } = startDrivenSession({
      ...options,
      cwd: import.meta.dir,
      harnessKind,
      authMode: "api-key",
    });
    if (harnessKind === "codex") {
      expect(await record.transport.readyForReplay?.(record.proc)).toBe(true);
      record.proc.kill("SIGTERM");
    }
    const resumed = resumeDrivenSession({
      ...options,
      previous: { ...record, harnessSessionId: "prior" },
      skipInterruptionNotice: true,
    });
    expect(resumed.record.authMode).toBe("api-key");
    expect(resumed.record.transportId).toBe(transportId);
    if (harnessKind === "codex") {
      const published = await resumed.ready;
      expect(published?.driverGeneration).toBe(1);
      expect(published?.authMode).toBe("api-key");
      resumed.record.proc.kill("SIGTERM");
    }
    expect(captured).toHaveLength(2);
    for (const { env } of captured) {
      expect(env?.[keyName]).toBe("fixture");
      expect(Object.values(env ?? {})).not.toContain("ambient");
      if (harnessKind === "codex") expect(env?.CODEX_CONFIG).toContain("minsky-openai");
    }
  }
);

test.each([
  ["ENOENT", /Bun.*Cockpit.*PATH/],
  ["EACCES", /Cannot start Codex.*retry/],
])(
  "a %s launch error on persisted Codex resume returns an actionable failure",
  async (code, reason) => {
    const registry = new DrivenSessionRegistry();
    const writes: string[] = [];
    const result = await orchestrateDrivenSessionResume(BASE_ROW.localId, {
      onStateChange: (record) => writes.push(record.status),
      getDb: async () => FAKE_DB,
      getPersisted: async () => ({ ...BASE_ROW, harnessKind: "codex", transportId: "acp" }),
      registry,
      withResumeLock: async (_db, _id, fn) => ({ acquired: true, result: await fn() }),
      spawnFn: () => {
        throw Object.assign(new Error(PRIVATE_DIAGNOSTIC), { code });
      },
    });
    expect(result.outcome).toBe("unrecoverable");
    if (result.outcome !== "unrecoverable") throw Error("expected launch refusal");
    expect(result.reason).toMatch(reason);
    expect(result.reason).not.toContain(PRIVATE_DIAGNOSTIC);
    expect(result.harnessSessionId).toBe(BASE_ROW.harnessSessionId);
    // Was a registered "unrecoverable" record. Fixing the service must be enough to reopen it.
    expect(registry.get(BASE_ROW.localId)?.status).toBe("reconnecting");
    expect(writes).toEqual([]);
  }
);

test("a Codex API resume without its key returns a reason instead of throwing", () => {
  const { record } = resumeDrivenSession({
    previous: {
      ...BASE_ROW,
      permissionMode: "default",
      authMode: "api-key",
      harnessKind: "codex",
      transportId: "acp",
      startedAt: BASE_ROW.startedAt.toISOString(),
    },
    registry: new DrivenSessionRegistry(),
    getOpenAiApiKey: () => null,
    spawnFn: () => {
      throw new Error(UNEXPECTED_SPAWN);
    },
  });
  expect(record.status).toBe("unrecoverable");
  expect(record.unrecoverableReason).toContain("ai.providers.openai.apiKey");
});

test("a persisted Codex resume prepares the adapter before it takes the lock", async () => {
  const steps: string[] = [];
  const result = await orchestrateDrivenSessionResume(BASE_ROW.localId, {
    getDb: async () => FAKE_DB,
    getPersisted: async () => ({ ...BASE_ROW, harnessKind: "codex", transportId: "acp" }),
    registry: new DrivenSessionRegistry(),
    // An installation can take 30 seconds. It must not hold a database transaction open.
    prepareDrive: async () => {
      steps.push("prepare");
      return { adapter: { reason: "no adapter" }, release: () => steps.push("release") };
    },
    withResumeLock: async (_db, _id, fn) => {
      steps.push("lock");
      return { acquired: true, result: await fn() };
    },
    spawnFn: () => {
      throw new Error(UNEXPECTED_SPAWN);
    },
  });
  expect(result).toMatchObject({ outcome: "unrecoverable", reason: "no adapter" });
  expect(steps).toEqual(["prepare", "lock", "release"]);
});

test.each(["idle", "during a reply"])(
  "an adapter that ends %s can be resumed, with a notice only for interrupted work",
  async (moment) => {
    const { scratch, home } = privateHome();
    const registry = new DrivenSessionRegistry();
    const prompts: string[] = [];
    const children: FakeDriver[] = [];
    const options = {
      registry,
      env: { HOME: scratch, CODEX_HOME: home },
      spawnFn: () => {
        const child = new FakeDriver();
        children.push(child);
        child.stdin.on("data", (chunk: Buffer) => {
          for (const line of chunk.toString().split("\n").filter(Boolean)) {
            const { id, method, params } = JSON.parse(line);
            if (method === "session/prompt") {
              prompts.push(params.prompt[0].text);
              continue;
            }
            const replies: Record<string, unknown> = {
              initialize: { protocolVersion: 1 },
              [AUTH_STATUS]: { type: "chat-gpt", email: loginClaims().email },
              "session/new": { sessionId: savedId },
              "session/resume": {},
            };
            child.stdout.write(
              `${JSON.stringify({ jsonrpc: "2.0", id, result: replies[method] })}\n`
            );
          }
        });
        return child;
      },
    };
    const { record } = startDrivenSession({
      ...options,
      cwd: import.meta.dir,
      harnessKind: "codex",
    });
    expect(await record.transport.readyForReplay?.(record.proc)).toBe(true);
    if (moment !== "idle") {
      expect(sendDrivenSessionInput(record, "work")).toBe(true);
      while (prompts.length === 0) await Bun.sleep(1);
    }
    // Nobody asked it to stop, so exit code 0 is no normal end.
    children[0]?.emit("exit", 0, null);
    expect(record.status).toBe("crashed");
    const row = {
      ...BASE_ROW,
      localId: record.localId,
      harnessSessionId: savedId,
      harnessKind: "codex",
      transportId: "acp",
    };
    const result = await orchestrateDrivenSessionResume(record.localId, {
      ...options,
      getDb: async () => FAKE_DB,
      getPersisted: async () => row,
      withResumeLock: async (_db, _id, fn) => ({ acquired: true, result: await fn() }),
      onStateChange: () => {},
    });
    expect(result.outcome).toBe("resumed");
    await Bun.sleep(20);
    expect(prompts).toEqual(moment === "idle" ? [] : ["work", INTERRUPTION_NOTICE_TEXT]);
    for (const child of children) child.stdout.end();
    rmSync(scratch, { recursive: true, force: true });
  }
);

test("a stop that was asked for still ends as a normal exit", () => {
  const child = new FakeDriver();
  const { record } = startDrivenSession({
    cwd: import.meta.dir,
    harnessKind: "codex",
    authMode: "api-key",
    env: { HOME: import.meta.dir },
    getOpenAiApiKey: () => "fixture",
    registry: new DrivenSessionRegistry(),
    spawnFn: () => child,
  });
  stopDrivenSession(record, { graceMs: 1 });
  child.emit("exit", 0, null);
  expect(record.status).toBe("exited");
  child.stdout.end();
});

test("a sign-in that is being written at launch is read again, and a refusal is not", () => {
  const readings: LocalSignIn[] = ["unreadable", "unreadable", { account: "a" }];
  let pauses = 0;
  const pause = () => {
    pauses++;
  };
  const refusal: LocalSignIn = { refused: "missing" };
  expect(signInAtSpawn(() => readings.shift() ?? refusal, pause)).toEqual({ account: "a" });
  expect(pauses).toBe(2);
  expect(signInAtSpawn(() => refusal, pause)).toBe(refusal);
  expect(pauses).toBe(2);
  expect(signInAtSpawn(() => "unreadable", pause)).toBe("unreadable");
  expect(pauses).toBeLessThan(10);
});

test("only a sign-in in the middle of a write is worth another look", () => {
  const { scratch, home } = privateHome();
  try {
    const file = join(home, "auth.json");
    const config = join(home, "config.toml");
    const whole = JSON.stringify(codexAuth());
    const account = codexAuth().tokens.account_id;
    expect(readLocalSignIn(home, loginClaims().email)).toEqual({ account });
    for (const partial of ["", whole.slice(0, 40)]) {
      writeFileSync(file, partial);
      expect(readLocalSignIn(home)).toBe("unreadable");
    }
    writeFileSync(file, whole);

    const refused = (kind: SignInRefusal, change: () => void, repair: () => void) => {
      change();
      expect({ kind, result: readLocalSignIn(home) }).toEqual({ kind, result: { refused: kind } });
      repair();
      expect(readLocalSignIn(home)).toEqual({ account });
    };
    expect(readLocalSignIn(home, OTHER_EMAIL)).toEqual({ refused: "login" });
    refused(
      "unsafe",
      () => chmodSync(file, 0o644),
      () => chmodSync(file, 0o600)
    );
    if (RIGHTS_BIND)
      refused(
        "unsafe",
        () => chmodSync(file, 0o000),
        () => chmodSync(file, 0o600)
      );
    refused(
      "unsafe",
      () => chmodSync(home, 0o777),
      () => chmodSync(home, 0o755)
    );
    refused(
      "missing",
      () => writeFileSync(file, JSON.stringify({ auth_mode: "apikey" })),
      () => writeFileSync(file, whole)
    );
    // Codex replaces its config as a whole, so damage there does not pass by itself.
    for (const damage of ["not = = toml", 'cli_auth_credentials_store = "keyring"'])
      refused(
        "config",
        () => writeFileSync(config, damage, { mode: 0o600 }),
        () => rmSync(config)
      );
    refused(
      "config",
      () => {
        writeFileSync(config, "", { mode: 0o600 });
        chmodSync(config, 0o666);
      },
      () => rmSync(config)
    );
    rmSync(file);
    expect(readLocalSignIn(home)).toEqual({ refused: "missing" });
    symlinkSync(join(home, "elsewhere"), file);
    expect(readLocalSignIn(home)).toEqual({ refused: "unsafe" });
    expect(readLocalSignIn(join(home, "missing"))).toEqual({ refused: "missing" });
    expect(readLocalSignIn(join(linkToItself(scratch), "account"))).toEqual({ refused: "unsafe" });
    if (RIGHTS_BIND) {
      chmodSync(join(home, ".."), 0o000);
      expect(readLocalSignIn(home)).toEqual({ refused: "unsafe" });
      chmodSync(join(home, ".."), 0o755);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const CHATGPT_STATUS: Record<string, unknown> = { type: "chat-gpt", email: loginClaims().email };
const unspoiled = () => {};
test.each<[string, RegExp, (file: string) => void, Record<string, unknown>, string | null]>([
  ["missing", /no file-based ChatGPT sign-in/, (file) => rmSync(file), CHATGPT_STATUS, null],
  ["unsafe", /not private.*chmod 600/, (file) => chmodSync(file, 0o644), CHATGPT_STATUS, null],
  [
    "config",
    /config\.toml/,
    (f) => writeFileSync(join(f, "../config.toml"), "="),
    CHATGPT_STATUS,
    null,
  ],
  ["writing", /was being written/, (file) => writeFileSync(file, "{"), CHATGPT_STATUS, null],
  [
    "login",
    /does not confirm the login/,
    unspoiled,
    { type: "chat-gpt", email: OTHER_EMAIL },
    null,
  ],
  ["mode", /not signed in with ChatGPT/, unspoiled, { type: "api-key" }, null],
  [
    "owner",
    /conversation does not belong/,
    unspoiled,
    CHATGPT_STATUS,
    "019ad561-e8e7-7000-8ca8-7bd5262872cd",
  ],
])(
  "a refused ChatGPT sign-in names its own cause: %s",
  async (_name, message, spoil, status, prior) => {
    const { scratch, home } = privateHome();
    try {
      spoil(join(home, "auth.json"));
      const check = codexAuthCheck("subscription", prior, { HOME: scratch, CODEX_HOME: home });
      const connection = { extMethod: async () => status } as unknown as Parameters<
        typeof check
      >[0];
      const error = await check(connection).then(
        () => null,
        (reason: Error) => reason
      );
      expect(error?.message).toMatch(message);
      expect(error?.message).not.toContain(scratch);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
);

test("a Codex home that cannot be used names its own cause", () => {
  const { scratch, home, alias } = privateHome();
  try {
    symlinkSync(home, join(scratch, "link"));
    const env = (CODEX_HOME: string): NodeJS.ProcessEnv => ({ HOME: scratch, CODEX_HOME });
    const good = env(alias);
    expect(bindCodexHome(good)).toBeNull();
    expect(good.CODEX_HOME).toBe(home);
    expect(bindCodexHome(env("relative"))).toMatch(/absolute path/);
    expect(bindCodexHome(env(join(scratch, "link")))).toMatch(/symlink or not a folder/);
    expect(bindCodexHome(env(join(home, "auth.json")))).toMatch(/symlink or not a folder/);
    const unreadable = /cannot read the Codex folder/;
    expect(bindCodexHome(env(join(linkToItself(scratch), "account")))).toMatch(unreadable);
    if (RIGHTS_BIND) {
      chmodSync(join(home, ".."), 0o000);
      expect(bindCodexHome(env(home))).toMatch(unreadable);
      chmodSync(join(home, ".."), 0o755);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
