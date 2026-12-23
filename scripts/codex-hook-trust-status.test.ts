/**
 * The trust check without Codex: a scripted app-server answers in the shape the two probes under
 * `evals/feasibility/` read from the real one (0.172.0 and 0.179.0): `key`, `sourcePath`,
 * `currentHash`, `trustStatus`, `eventName`, `command`. It has NOT been run against a real Codex
 * home.
 */
import { describe, expect, test } from "bun:test";
import {
  checkTrust,
  listCodexHooks,
  render,
  type AppServer,
  type ListedHook,
  type TrustCheckDeps,
} from "./codex-hook-trust-status";
import { CODEX_CONTRACT_VERSION } from "../packages/domain/src/compile/targets/codex-hook-contract";

const CHECKOUT = "/checkout";
const LIST = "/checkout/.codex/hooks.json";
const HOOKS_LIST = "hooks/list";

/** The key Codex builds: path, event in snake case, group, handler. */
const listed = (event: string, group: number, script: string, trustStatus: string): ListedHook => ({
  key: `${LIST}:${event}:${group}:0`,
  sourcePath: LIST,
  currentHash: "sha256:ab",
  trustStatus,
  eventName: event,
  command: `"/x/.codex/hooks/${script}.ts"`,
});
const file = (...scripts: string[]) =>
  JSON.stringify({
    hooks: {
      PreToolUse: scripts.map((s) => ({
        matcher: "Bash",
        hooks: [{ type: "command", command: `"/x/.codex/hooks/${s}.ts"` }],
      })),
    },
  });

function deps(hooks: ListedHook[], over: Partial<TrustCheckDeps> = {}): TrustCheckDeps {
  return {
    readList: () => file("a", "b"),
    configDigest: () => "same",
    codexVersion: async () => CODEX_CONTRACT_VERSION,
    listHooks: async () => hooks,
    ...over,
  };
}
const TRUSTED = [
  listed("pre_tool_use", 0, "a", "trusted"),
  listed("pre_tool_use", 1, "b", "trusted"),
];

describe("checkTrust", () => {
  test("exits 0 only when every entry of the list is trusted", async () => {
    const report = await checkTrust(CHECKOUT, deps(TRUSTED));
    expect(report.exitCode).toBe(0);
    expect(report.entries.map((e) => [e.script, e.trust])).toEqual([
      ["a", "trusted"],
      ["b", "trusted"],
    ]);
  });

  test("modified, untrusted and not listed all count as off", async () => {
    for (const state of ["modified", "untrusted", "some-new-state"]) {
      const hooks = [...TRUSTED.slice(0, 1), listed("pre_tool_use", 1, "b", state)];
      const report = await checkTrust(CHECKOUT, deps(hooks));
      expect([state, report.exitCode, report.trusted]).toEqual([state, 1, 1]);
      expect(render(report)).toContain(state);
    }
    const missing = await checkTrust(CHECKOUT, deps(TRUSTED.slice(0, 1)));
    expect(missing.exitCode).toBe(1);
    expect(missing.entries[1]?.trust).toBe("not listed by Codex");
  });

  test("a hook from another file does not stand in for one of the list", async () => {
    const other = { ...TRUSTED[1], sourcePath: "/home/.codex/hooks.json" } as ListedHook;
    const report = await checkTrust(CHECKOUT, deps([TRUSTED[0] as ListedHook, other]));
    expect(report.exitCode).toBe(1);
  });

  test("an empty list is not a pass", async () => {
    const report = await checkTrust(CHECKOUT, deps([], { readList: () => '{"hooks":{}}' }));
    expect(report.exitCode).toBe(1);
  });

  test("exits 2 when the person's Codex configuration changed during the check", async () => {
    let reads = 0;
    const report = await checkTrust(
      CHECKOUT,
      deps(TRUSTED, { configDigest: () => `digest-${reads++}` })
    );
    expect(report.exitCode).toBe(2);
    expect(render(report)).toContain("config.toml changed");
  });

  test("says when the installed Codex is not the one the contract was checked against", async () => {
    const report = await checkTrust(CHECKOUT, deps(TRUSTED, { codexVersion: async () => "9.9.9" }));
    expect(report.exitCode).toBe(0);
    expect(render(report)).toContain("9.9.9");
    expect(render(await checkTrust(CHECKOUT, deps(TRUSTED)))).not.toContain("was checked against");
  });
});

describe("listCodexHooks", () => {
  /** Answers each request by method; records everything it was sent. */
  function scripted(answers: Record<string, unknown>) {
    const sent: { id?: number; method: string; params?: unknown }[] = [];
    const queue: string[] = [];
    let closed = false;
    const server: AppServer = {
      send(message) {
        sent.push(message);
        if (message.id !== undefined && message.method in answers) {
          queue.push("not json", JSON.stringify({ method: "some/notification" }));
          queue.push(JSON.stringify({ id: message.id, ...(answers[message.method] as object) }));
        }
      },
      async *lines() {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) yield next;
      },
      close: async () => {
        closed = true;
      },
    };
    return { server, sent, isClosed: () => closed };
  }

  test("sends the handshake and hooks/list for the checkout, and nothing else", async () => {
    const s = scripted({
      initialize: { result: {} },
      [HOOKS_LIST]: { result: { data: [{ hooks: TRUSTED }] } },
    });
    expect(await listCodexHooks(s.server, CHECKOUT)).toEqual(TRUSTED);
    expect(s.sent.map((m) => m.method)).toEqual(["initialize", "initialized", HOOKS_LIST]);
    expect(s.sent[2]?.params).toEqual({ cwds: [CHECKOUT] });
    expect(s.isClosed()).toBe(true);
  });

  test("an error answer or a closed stream fails, and the server is still closed", async () => {
    const refused = scripted({
      initialize: { result: {} },
      [HOOKS_LIST]: { error: { message: "no such method" } },
    });
    await expect(listCodexHooks(refused.server, CHECKOUT)).rejects.toThrow("no such method");
    expect(refused.isClosed()).toBe(true);

    const silent = scripted({ initialize: { result: {} } });
    await expect(listCodexHooks(silent.server, CHECKOUT)).rejects.toThrow(HOOKS_LIST);
    expect(silent.isClosed()).toBe(true);
  });
});
