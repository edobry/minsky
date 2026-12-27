/**
 * The trust check without Codex: a scripted app-server answers in the shape Codex 0.179.0 gives.
 * The fields and the key were compared with a real answer from an empty Codex home, for hooks
 * given on the command line. No run has listed a project's own `hooks.json` yet: Codex reads one
 * only in a project that home trusts.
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

const CHECKOUT = "/checkout";
const LIST = "/checkout/.codex/hooks.json";
const HOOKS_LIST = "hooks/list";

/** The key Codex builds: path, event in snake case, group, handler. */
const listed = (event: string, group: number, trustStatus: string): ListedHook => ({
  key: `${LIST}:${event}:${group}:0`,
  sourcePath: LIST,
  enabled: true,
  trustStatus,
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
    codexVersion: async () => "0.179.0",
    listHooks: async () => ({ hooks, problems: [] }),
    ...over,
  };
}
const FIRST = listed("pre_tool_use", 0, "trusted");
const TRUSTED = [FIRST, listed("pre_tool_use", 1, "trusted")];

/** A digest that differs on every read, as when something writes to the file in between. */
function changingDigest(): () => string {
  let reads = 0;
  return () => `digest-${reads++}`;
}
const CHANGED = "config.toml changed";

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
      const report = await checkTrust(CHECKOUT, deps([FIRST, listed("pre_tool_use", 1, state)]));
      expect([state, report.exitCode, report.trusted]).toEqual([state, 1, 1]);
      expect(render(report)).toContain(state);
    }
    const missing = await checkTrust(CHECKOUT, deps([FIRST]));
    expect(missing.exitCode).toBe(1);
    expect(missing.entries[1]?.trust).toBe("not listed");
  });

  test("a trusted entry that is switched off counts as off", async () => {
    const off = { ...listed("pre_tool_use", 1, "trusted"), enabled: false };
    const report = await checkTrust(CHECKOUT, deps([FIRST, off]));
    expect(report.exitCode).toBe(1);
    expect(report.entries[1]?.trust).toBe("disabled");
  });

  test("a hook from another file does not stand in for one of the list", async () => {
    const other = { ...listed("pre_tool_use", 1, "trusted"), sourcePath: "/home/hooks.json" };
    expect((await checkTrust(CHECKOUT, deps([FIRST, other]))).exitCode).toBe(1);
  });

  test("when Codex lists nothing from the file, says what that can mean", async () => {
    const text = render(await checkTrust(CHECKOUT, deps([])));
    expect(text).toContain("does not trust this project");
    expect(render(await checkTrust(CHECKOUT, deps([FIRST])))).not.toContain("this project");
  });

  test("passes on what Codex says is wrong with the file", async () => {
    const problems = ["hooks.json: bad field"];
    const report = await checkTrust(
      CHECKOUT,
      deps(TRUSTED, { listHooks: async () => ({ hooks: TRUSTED, problems }) })
    );
    expect(render(report)).toContain("bad field");
  });

  test("an absent or empty list is named with the command that writes it", async () => {
    const absent = () => {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    };
    for (const readList of [absent, () => ""]) {
      await expect(checkTrust(CHECKOUT, deps([], { readList }))).rejects.toThrow(
        /absent or empty: .*hooks\.json\. .*bun run src\/cli\.ts compile/
      );
    }
  });

  test("an empty list is not a pass", async () => {
    const report = await checkTrust(CHECKOUT, deps([], { readList: () => '{"hooks":{}}' }));
    expect(report.exitCode).toBe(1);
  });

  test("names the contract's rows that were measured on another version", async () => {
    const text = render(await checkTrust(CHECKOUT, deps(TRUSTED)));
    expect(text).toContain("0.177.4");
  });
});

describe("checkTrust — the person's Codex configuration", () => {
  const WHY = "app-server ended";
  const failing = async () => {
    throw new Error(WHY);
  };

  test("a change is its own outcome when the check worked", async () => {
    const report = await checkTrust(CHECKOUT, deps(TRUSTED, { configDigest: changingDigest() }));
    expect(report.exitCode).toBe(2);
    expect(render(report)).toContain(CHANGED);
  });

  test("a change is reported as well when Codex failed, together with the failure", async () => {
    const report = await checkTrust(
      CHECKOUT,
      deps([], { configDigest: changingDigest(), listHooks: failing })
    );
    expect(report.exitCode).toBe(2);
    expect(render(report)).toContain(CHANGED);
    expect(render(report)).toContain(WHY);
  });

  test("a failure without a change exits 1 and claims nothing about any entry", async () => {
    const report = await checkTrust(CHECKOUT, deps([], { listHooks: failing }));
    expect(report.exitCode).toBe(1);
    expect(report.entries).toEqual([]);
    expect(render(report)).toContain(WHY);
    expect(render(report)).not.toContain(CHANGED);
  });

  test("the first reading comes before any Codex process starts", async () => {
    const order: string[] = [];
    await checkTrust(
      CHECKOUT,
      deps(TRUSTED, {
        configDigest: () => (order.push("digest"), "same"),
        codexVersion: async () => (order.push("version"), null),
        listHooks: async () => (order.push("list"), { hooks: TRUSTED, problems: [] }),
      })
    );
    expect(order).toEqual(["digest", "version", "list", "digest"]);
  });

  test("a configuration that can no longer be read counts as changed", async () => {
    let reads = 0;
    const configDigest = () => {
      if (reads++ > 0) throw new Error("EACCES");
      return "same";
    };
    expect((await checkTrust(CHECKOUT, deps(TRUSTED, { configDigest }))).exitCode).toBe(2);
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
    const entry = {
      hooks: TRUSTED,
      warnings: ["careful"],
      errors: [{ path: LIST, message: "bad field" }],
    };
    const s = scripted({
      initialize: { result: {} },
      [HOOKS_LIST]: { result: { data: [entry] } },
    });
    expect(await listCodexHooks(s.server, CHECKOUT)).toEqual({
      hooks: TRUSTED,
      problems: ["careful", `${LIST}: bad field`],
    });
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
