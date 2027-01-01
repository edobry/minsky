/**
 * Which entries are Minsky's, and what registering does to the others (mt#5163).
 */

import { describe, test, expect } from "bun:test";
import { getRegistrar, registerWithClient } from "./registration";
import { isOwnEntry, planRegistration, DEFAULT_LOCAL_DAEMON_MCP_URL } from "./registration-entry";
import { createMockFs } from "../interfaces/mock-fs";

const ROOT = "/entry-project";
const STDIO = { transport: "stdio" };
const CURSOR_FILE = getRegistrar("cursor").configPath(ROOT);
const CLAUDE_FILE = getRegistrar("claude-code").configPath(ROOT);

const START = { command: "minsky", args: ["mcp", "start"] };
const SHIM = { command: "minsky", args: ["mcp", "shim", "--url", DEFAULT_LOCAL_DAEMON_MCP_URL] };
const REMOTE = { type: "http", url: "https://example.test/mcp", headers: { A: "b" } };
const OTHER = { command: "other", args: ["run"] };
const LEGACY = "minsky-server";

/** Register against a JSON file holding `servers`; returns the result and what is left. */
async function register(
  client: "cursor" | "claude-code",
  servers: Record<string, unknown>,
  overwrite = false
) {
  const filePath = client === "cursor" ? CURSOR_FILE : CLAUDE_FILE;
  const before = `${JSON.stringify({ mcpServers: servers, keep: 1 }, undefined, 2)}\n`;
  const mockFs = createMockFs({ [filePath]: before });
  const result = await registerWithClient(ROOT, STDIO, client, mockFs, overwrite);
  const after = mockFs.files.get(filePath) ?? "";
  return { result, before, after, servers: JSON.parse(after).mcpServers, mockFs, filePath };
}

describe("isOwnEntry", () => {
  test("accepts the minsky command, bare or by path, running mcp start or shim", () => {
    expect(isOwnEntry(START)).toBe(true);
    expect(isOwnEntry({ command: "/opt/bin/minsky", args: ["mcp", "shim"] })).toBe(true);
  });

  test("rejects other commands, subcommands, URLs and headers", () => {
    expect(isOwnEntry({ command: "not-minsky", args: ["mcp", "start"] })).toBe(false);
    expect(isOwnEntry({ command: "minsky", args: ["tasks", "list"] })).toBe(false);
    expect(isOwnEntry({ ...START, url: "https://example.test" })).toBe(false);
    expect(isOwnEntry({ ...START, headers: {} })).toBe(false);
  });
});

describe("a new entry is named minsky", () => {
  for (const client of [
    "cursor",
    "claude-desktop",
    "claude-code",
    "vscode",
    "windsurf",
    "junie",
    "codex",
    "openhands",
  ]) {
    test(client, () => {
      const generated = getRegistrar(client).generateConfig("stdio");
      expect(generated).toContain("minsky");
      expect(generated).not.toContain(LEGACY);
    });
  }
});

describe("an old minsky-server entry", () => {
  test("is renamed in place, keeping its env and command path", async () => {
    const old = { command: "/opt/bin/minsky", args: ["mcp", "start"], env: { TOKEN: "t" } };

    const { result, servers } = await register("cursor", { a: OTHER, [LEGACY]: old, z: OTHER });

    expect(result.outcome).toBe("renamed");
    expect(Object.keys(servers)).toEqual(["a", "minsky", "z"]);
    // Updating test expectation: Cursor registration now writes the shim, so a
    // rename keeps the command path and env and rewrites args to the shim form.
    expect(servers.minsky).toEqual({
      command: "/opt/bin/minsky",
      args: ["mcp", "shim", "--url", DEFAULT_LOCAL_DAEMON_MCP_URL],
      env: { TOKEN: "t" },
    });
  });

  test("is removed beside an already correct minsky entry, and its env carried over", async () => {
    const { result, servers } = await register("claude-code", {
      minsky: { ...SHIM, env: { KEPT: "mine" } },
      [LEGACY]: { ...SHIM, env: { KEPT: "old", EXTRA: "e" } },
    });

    expect(result.outcome).toBe("renamed");
    expect(Object.keys(servers)).toEqual(["minsky"]);
    expect(servers.minsky.env).toEqual({ KEPT: "mine", EXTRA: "e" });
  });

  test("that is not Minsky's own is left alone and reported", async () => {
    const { result, servers } = await register("cursor", { [LEGACY]: REMOTE });

    expect(result.outcome).toBe("added");
    expect(result.message).toContain("is not Minsky's own");
    expect(servers[LEGACY]).toEqual(REMOTE);
    // Updating test expectation: Cursor registration now writes SHIM, not START.
    expect(servers.minsky).toEqual(SHIM);
  });

  test("a shim entry stays a shim when Cursor re-registers", async () => {
    const { servers } = await register("cursor", { [LEGACY]: SHIM });

    expect(servers).toEqual({ minsky: SHIM });
  });
});

describe("an entry named minsky that is not Minsky's own", () => {
  for (const [label, foreign] of [
    ["another command", OTHER],
    ["a remote URL", REMOTE],
  ] as const) {
    test(`${label}: left alone and reported without --overwrite`, async () => {
      const { result, before, after } = await register("cursor", { minsky: foreign });

      expect(result.outcome).toBe("left-alone");
      expect(result.message).toContain("NOT registered");
      expect(after).toBe(before);
    });

    test(`${label}: only that entry is replaced with --overwrite`, async () => {
      const { result, servers } = await register(
        "cursor",
        { minsky: foreign, other: OTHER, [LEGACY]: REMOTE },
        true
      );

      expect(result.outcome).toBe("replaced");
      // Updating test expectation: Cursor overwrite now writes SHIM, not START.
      expect(servers).toEqual({ minsky: SHIM, other: OTHER, [LEGACY]: REMOTE });
    });
  }
});

describe("another name already starting the local daemon", () => {
  // AT1
  test("claude-code: nothing is written and the name is reported", async () => {
    const { result, before, after } = await register("claude-code", { mine: SHIM });

    expect(result.outcome).toBe("already-registered");
    expect(result.name).toBe("mine");
    expect(result.message).toContain('already registered as "mine"');
    expect(after).toBe(before);
  });

  test("localhost, --overwrite and the environment override are all accounted for", () => {
    const local = {
      command: "minsky",
      args: ["mcp", "shim", "--url", "http://localhost:48765/mcp"],
    };
    expect(planRegistration({ mine: local }, SHIM, true).entry).toBeUndefined();

    const elsewhere = { ...SHIM, env: { MINSKY_SHIM_DAEMON_URL: "http://127.0.0.1:1/mcp" } };
    expect(planRegistration({ mine: elsewhere }, SHIM, false).outcome).toBe("added");
  });

  // AT2
  test("an entry for a different daemon does not count", async () => {
    const elsewhere = {
      command: "minsky",
      args: ["mcp", "shim", "--url", "http://127.0.0.1:1/mcp"],
    };

    const { result, servers } = await register("claude-code", { mine: elsewhere });

    expect(result.outcome).toBe("added");
    expect(servers).toEqual({ mine: elsewhere, minsky: SHIM });
  });

  // AT3
  test("Minsky's own minsky entry for a different URL is replaced, and the result says so", async () => {
    const { result, servers } = await register("claude-code", {
      minsky: { command: "minsky", args: ["mcp", "shim", "--url", "http://127.0.0.1:1/mcp"] },
    });

    expect(result.outcome).toBe("replaced");
    expect(servers.minsky).toEqual(SHIM);
  });
});

describe("registering twice", () => {
  for (const client of [
    "cursor",
    "claude-desktop",
    "claude-code",
    "vscode",
    "windsurf",
    "junie",
    "codex",
    "openhands",
  ]) {
    test(`${client}: the second run changes nothing`, async () => {
      const mockFs = createMockFs();
      await registerWithClient(ROOT, STDIO, client, mockFs);
      const first = [...mockFs.files.entries()];

      const second = await registerWithClient(ROOT, STDIO, client, mockFs);

      expect(second.outcome).toBe("already-registered");
      expect([...mockFs.files.entries()]).toEqual(first);
    });
  }
});

describe("a JSON file that cannot be edited safely", () => {
  for (const [label, existing] of [
    ["comments", '{\n  // mine\n  "servers": {}\n}\n'],
    ["a server table that is not an object", '{"servers": []}'],
    ["a number that would be rounded", '{"servers": {}, "id": 12345678901234567890}'],
  ] as const) {
    test(`${label}: the file is untouched and the error shows what to add`, async () => {
      const filePath = getRegistrar("vscode").configPath(ROOT);
      const mockFs = createMockFs({ [filePath]: existing });

      await expect(registerWithClient(ROOT, STDIO, "vscode", mockFs, true)).rejects.toThrow(
        /was not changed[\s\S]*"minsky"/
      );
      expect(mockFs.files.get(filePath)).toBe(existing);
    });
  }

  test("an empty file is filled in", async () => {
    const mockFs = createMockFs({ [CURSOR_FILE]: "" });

    await registerWithClient(ROOT, STDIO, "cursor", mockFs);

    // Updating test expectation: Cursor registration now writes SHIM, not START.
    expect(JSON.parse(mockFs.files.get(CURSOR_FILE) ?? "").mcpServers.minsky).toEqual(SHIM);
  });

  test("a CRLF file with a byte order mark keeps both", async () => {
    const mockFs = createMockFs({ [CURSOR_FILE]: '\uFEFF{\r\n  "mcpServers": {}\r\n}\r\n' });

    await registerWithClient(ROOT, STDIO, "cursor", mockFs);

    const after = mockFs.files.get(CURSOR_FILE) ?? "";
    expect(after.startsWith("\uFEFF{\r\n")).toBe(true);
    expect(after.endsWith("}\r\n")).toBe(true);
    expect(after.replace(/\r\n/g, "")).not.toContain("\n");
  });
});
