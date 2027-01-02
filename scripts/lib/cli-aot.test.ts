import { describe, expect, test } from "bun:test";
import { type CliAotDeps, checkoutHead, eligibleRead, runLinkedCli, isolatedEnv } from "./cli-aot";

const head = "a".repeat(40);
const branch = `# branch.oid ${head}\0# branch.head main\0`;
const root = "/cli source";
const binary = "/private/release/minsky";

describe("eligible native reads", () => {
  for (const args of [
    ["--version"],
    ["tasks", "list"],
    ["tasks", "list", "--all", "--kind", "task", "--tag", "cli"],
    ["tasks", "list", "--limit", "5", "--json"],
    ["tasks", "list", "--status", "READY", "--limit=4"],
    ["rules", "list", "--since", "365d", "--json"],
    ["rules", "list", "--tag", "two words"],
    ["config", "get", "persistence.backend", "--json"],
    ["tasks", "list", "--all-projects", "--limit", "5", "--json"],
  ]) {
    test(args.join(" "), () => expect(eligibleRead(args)).toBe(true));
  }

  for (const args of [
    [],
    ["mcp", "shim"],
    // eslint-disable-next-line custom/require-isolated-service-start -- an argument to eligibleRead, which only classifies the arguments
    ["mcp", "start", "--local-daemon"],
    // eslint-disable-next-line custom/require-isolated-service-start -- the selector receives data here and starts no process
    ["mcp", "proxy"],
    ["rules", "compile"],
    ["deployment", "status"],
    ["config", "set", "key", "value"],
    ["config", "get"],
    // The CLI takes a positional key. --key is not a registered option.
    ["config", "get", "--key", "persistence.backend"],
    ["config", "get", "--key=persistence.backend"],
    ["config", "get", "x", "--show-secrets"],
    ["config", "get", "x", "y"],
    ["tasks", "edit"],
    ["tasks", "list", "--future"],
    ["tasks", "list", "--offset", "4"],
    ["--version", "tasks", "edit"],
    ["tasks", "list", "--limit", "--json"],
    ["rules", "list", "--", "deploy"],
    ["rules", "list", "--tag="],
    ["tasks", "list", "--limit", "3", "--limit", "2"],
    ["--workspace", "/project", "tasks", "list"],
  ]) {
    test(`Bun for ${JSON.stringify(args)}`, () => expect(eligibleRead(args)).toBe(false));
  }
});

describe("checkout status", () => {
  test("ignores only unrelated untracked editor files and pilot output", () => {
    const noise = [
      ".claude/launch.json",
      ".codex/config.toml",
      ".cursor/permissions.json",
      "evals/pilot/preflight/instance_0123.json",
    ]
      .map((path) => `? ${path}\0`)
      .join("");
    expect(checkoutHead(branch + noise)).toBe(head);
    expect(checkoutHead(branch)).toBe(head);
    expect(checkoutHead(`${branch}# branch.upstream origin/main\0# branch.ab +? -?\0`)).toBe(head);
    expect(checkoutHead(`${branch}# branch.upstream origin/main\0# branch.ab +1 -2\0`)).toBe(head);
  });

  for (const entry of [
    "1 M. N... 100644 100644 100644 a b src/cli.ts",
    "1 .M N... 100644 100644 100644 a b src/cli.ts",
    "1 .M N... 100644 100644 100644 a b .claude/launch.json",
    "? evals/pilot/preflight/instance_test.ts",
    "? src/new.ts",
    "u unresolved",
    "2 R. renamed",
    "? scripts/line\nbreak.ts",
    "? .codex/config.toml/x",
    `# branch.oid ${head}`,
  ]) {
    test(`rejects ${JSON.stringify(entry)}`, () => {
      expect(checkoutHead(`${branch + entry}\0`)).toBeUndefined();
    });
  }
  test("unavailable, initial, truncated and malformed status", () => {
    for (const value of [
      "",
      "# branch.oid (initial)\0",
      branch.slice(0, -1),
      "# branch.oid abcd\0",
    ]) {
      expect(checkoutHead(value)).toBeUndefined();
    }
  });
});

test("builder environment does not inherit caller settings", () => {
  const result = isolatedEnv("/sandbox", {
    PATH: "/bin",
    GIT_DIR: "/caller",
    HOME: "/caller",
    BUN_OPTIONS: "caller",
    DATABASE_URL: "private",
    MINSKY_RUN_MODE: "source",
  });
  expect(result.HOME).toBe("/sandbox");
  expect(result.XDG_CONFIG_HOME).toBe("/sandbox/.config");
  expect(result.XDG_STATE_HOME).toBe("/sandbox/.local/state");
  for (const key of ["GIT_DIR", "BUN_OPTIONS", "DATABASE_URL", "MINSKY_RUN_MODE"]) {
    expect(result).not.toHaveProperty(key);
  }
});

function simulation(overrides: Partial<CliAotDeps> = {}) {
  const calls: string[][] = [];
  const deps: CliAotDeps = {
    enabled: () => true,
    revision: (dir) => (dir === root ? head : undefined),
    active: () => binary,
    backoff: () => false,
    prepare: (dir) => calls.push(["prepare", dir]),
    execute: (file, argv) => {
      calls.push([file, ...argv]);
    },
    ...overrides,
  };
  return { deps, calls };
}

test("uses the CLI checkout, keeps argument boundaries and replaces the process once", () => {
  const { deps, calls } = simulation();
  runLinkedCli(root, ["rules", "list", "--tag", "two words"], deps);
  expect(calls).toEqual([[binary, "rules", "list", "--tag", "two words"]]);
});

test("a miss requests preparation without waiting for a result", () => {
  const { deps, calls } = simulation({ active: () => undefined });
  // The old JS bundle may need a synchronous rebuild. Start native work only after it.
  const prepare = runLinkedCli(root, ["--version"], deps);
  expect(calls).toEqual([]);
  expect(prepare).toBeFunction();
  expect(prepare?.()).toBeUndefined();
  expect(calls).toEqual([["prepare", root]]);
});

test("disabled, dirty, busy or unsupported checkouts leave Bun in control", () => {
  for (const overrides of [
    { enabled: () => false },
    { revision: () => undefined },
    { active: () => undefined, backoff: () => true },
    {
      revision: (): never => {
        throw Error("no git");
      },
    },
  ]) {
    const { deps, calls } = simulation(overrides);
    runLinkedCli(root, ["tasks", "list"], deps);
    expect(calls).toEqual([]);
  }
});

test("unsupported commands do not even inspect the cache", () => {
  let probes = 0;
  const { deps, calls } = simulation({
    enabled: () => {
      probes++;
      return true;
    },
  });
  // eslint-disable-next-line custom/require-isolated-service-start -- the injected launcher only records calls and the test asserts no call
  runLinkedCli(root, ["mcp", "start"], deps);
  expect(probes).toBe(0);
  expect(calls).toEqual([]);
});

test("a pre-exec failure falls through once and does not dispatch a second native command", () => {
  let tries = 0;
  const { deps, calls } = simulation({
    execute: () => {
      tries++;
      throw Error("ENOENT");
    },
  });
  runLinkedCli(root, ["--version"], deps);
  expect(tries).toBe(1);
  expect(calls).toEqual([]);
});

test("an unavailable detached helper does not interrupt the chosen Bun command", () => {
  const { deps } = simulation({
    active: () => undefined,
    prepare: () => {
      throw Error("unavailable");
    },
  });
  const prepare = runLinkedCli(root, ["--version"], deps);
  expect(prepare).toBeFunction();
  expect(() => prepare?.()).not.toThrow();
});
