/**
 * Editing Codex and OpenHands settings as text: only Minsky's section changes (mt#5163).
 */

import { describe, test, expect } from "bun:test";
import { getRegistrar, registerWithClient } from "./registration";
import { createMockFs } from "../interfaces/mock-fs";

const ROOT = "/toml-project";
const STDIO = { transport: "stdio" };
const HTTP = { transport: "httpStream", port: 3000, host: "localhost" };

async function register(
  client: "codex" | "openhands",
  existing: string,
  overwrite = false,
  config: { transport: string; port?: number; host?: string } = STDIO
) {
  const filePath = getRegistrar(client).configPath(ROOT);
  const mockFs = createMockFs({ [filePath]: existing });
  const result = await registerWithClient(ROOT, config, client, mockFs, overwrite);
  return { result, after: mockFs.files.get(filePath) ?? "" };
}

const START_ARGS = 'args = ["mcp", "start"]';
const lines = (...all: string[]) => `${all.join("\n")}\n`;

const BEFORE = lines(
  "# top comment",
  'model = "gpt-4" # trailing',
  'banner = """',
  "[mcp_servers.minsky-server]",
  '"""',
  "",
  "[mcp_servers.other]",
  'command = "other"',
  'args = ["a", # why',
  '  "b"]',
  ""
);
const AFTER = lines("", "# about the profile", "[profiles.work]", 'approval_mode = "suggest"');

const SECTION = lines(
  "[mcp_servers.minsky] # mine",
  'command = "minsky"',
  "# why these args",
  START_ARGS,
  "enabled = true"
);
const OLD_HEADER = "[mcp_servers.minsky-server] # mine";

describe("codex", () => {
  test("renaming changes only the header lines, subtables included", async () => {
    const old = SECTION.replace("[mcp_servers.minsky] # mine", OLD_HEADER);
    const env = lines("", "[mcp_servers.minsky-server.env]", 'TOKEN = "t" # secret');

    const { result, after } = await register("codex", BEFORE + old + env + AFTER);

    expect(result.outcome).toBe("renamed");
    expect(after).toBe(BEFORE + SECTION + env.replace("minsky-server.env", "minsky.env") + AFTER);
  });

  test("updating arguments changes only the args line", async () => {
    const { result, after } = await register("codex", BEFORE + SECTION + AFTER, false, HTTP);

    expect(result.outcome).toBe("replaced");
    expect(after).toBe(
      BEFORE +
        SECTION.replace(
          START_ARGS,
          'args = ["mcp", "start", "--http-stream", "--port", "3000", "--host", "localhost"]'
        ) +
        AFTER
    );
  });

  test("an already registered file is byte for byte unchanged", async () => {
    const existing = BEFORE + SECTION + AFTER;

    const { result, after } = await register("codex", existing);

    expect(result.outcome).toBe("already-registered");
    expect(after).toBe(existing);
  });

  test("a duplicate minsky-server is removed and its env carried over", async () => {
    const old =
      lines("", "[mcp_servers.minsky-server]", 'command = "minsky"') +
      lines(START_ARGS, 'env = {TOKEN = "t"}');

    const { after } = await register("codex", BEFORE + SECTION + old + AFTER);

    const servers = (Bun.TOML.parse(after) as { mcp_servers: Record<string, unknown> }).mcp_servers;
    expect(Object.keys(servers)).toEqual(["other", "minsky"]);
    expect((servers["minsky"] as { env: unknown }).env).toEqual({ TOKEN: "t" });
    expect(after.startsWith(BEFORE)).toBe(true);
    expect(after.endsWith(AFTER)).toBe(true);
  });

  test("a foreign minsky section is left alone, then replaced only with --overwrite", async () => {
    const foreign = lines("[mcp_servers.minsky]", 'url = "https://example.test/mcp"');
    const existing = BEFORE + foreign + AFTER;

    const kept = await register("codex", existing);
    expect(kept.result.outcome).toBe("left-alone");
    expect(kept.after).toBe(existing);

    const replaced = await register("codex", existing, true);
    expect(replaced.result.outcome).toBe("replaced");
    expect(replaced.after.startsWith(BEFORE)).toBe(true);
    expect(replaced.after.endsWith(AFTER)).toBe(true);
    expect(replaced.after).not.toContain("example.test");
  });

  test("a CRLF file stays CRLF", async () => {
    const existing = (BEFORE + SECTION.replace("minsky]", "minsky-server]")).replace(/\n/g, "\r\n");

    const { after } = await register("codex", existing, false, HTTP);

    expect(after).toContain('"--http-stream"');
    expect(after.replace(/\r\n/g, "")).not.toContain("\n");
  });

  for (const [label, existing] of [
    ["invalid TOML", "a = 1\na = 2\n"],
    [
      "an inline entry",
      '[mcp_servers]\nminsky-server = {command = "minsky", args = ["mcp", "start"]}\n',
    ],
    [
      "a dotted entry",
      'mcp_servers.minsky-server.command = "minsky"\nmcp_servers.minsky-server.args = ["mcp", "start"]\n',
    ],
    ["an inline server table", 'mcp_servers = {other = {command = "x"}}\n'],
  ] as const) {
    test(`${label}: refused, untouched, with the lines to add`, async () => {
      const filePath = getRegistrar("codex").configPath(ROOT);
      const mockFs = createMockFs({ [filePath]: existing });

      await expect(registerWithClient(ROOT, STDIO, "codex", mockFs)).rejects.toThrow(
        /was not changed[\s\S]*\[mcp_servers\.minsky\]/
      );
      expect(mockFs.files.get(filePath)).toBe(existing);
    });
  }
});

const OTHER_ITEM = '  {name = "other", command = "other"}, # keep';
const NEW_ITEM = '{name = "minsky", command = "minsky", args = ["mcp", "start"]}';
const OLD_ITEM = NEW_ITEM.replace('"minsky",', '"minsky-server",');
const openhands = (...items: string[]) =>
  lines("# head", "[mcp]", "stdio_servers = [", ...items, "] # end", "", "[llm]", 'model = "m"');

describe("openhands", () => {
  test("renaming changes only Minsky's element", async () => {
    const { result, after } = await register("openhands", openhands(OTHER_ITEM, `  ${OLD_ITEM}`));

    expect(result.outcome).toBe("renamed");
    expect(after).toBe(openhands(OTHER_ITEM, `  ${NEW_ITEM}`));
  });

  test("adds to an existing array, with or without a trailing comma", async () => {
    for (const item of ['  {name = "other", command = "other"}', OTHER_ITEM]) {
      const { result, after } = await register("openhands", openhands(item));

      expect(result.outcome).toBe("added");
      expect(after).toContain(`  ${NEW_ITEM}\n] # end`);
      expect(Bun.TOML.parse(after)).toBeDefined();
    }
  });

  test("adds the array to an [mcp] table that has none", async () => {
    const { after } = await register("openhands", "[mcp]\nsse_servers = []\n");

    expect(Bun.TOML.parse(after)).toEqual({
      mcp: {
        sse_servers: [],
        stdio_servers: [{ name: "minsky", command: "minsky", args: ["mcp", "start"] }],
      },
    });
  });

  test("removes a duplicate minsky-server element and its line", async () => {
    const { after } = await register(
      "openhands",
      openhands(`  ${OLD_ITEM},`, OTHER_ITEM, `  ${NEW_ITEM}`)
    );

    expect(after).toBe(openhands(OTHER_ITEM, `  ${NEW_ITEM}`));
  });

  test("leaves a foreign minsky element alone", async () => {
    const existing = openhands('  {name = "minsky", command = "something-else"}');

    const { result, after } = await register("openhands", existing);

    expect(result.outcome).toBe("left-alone");
    expect(after).toBe(existing);
  });

  test("http replaces Minsky's stdio element with the endpoint", async () => {
    const { result, after } = await register(
      "openhands",
      openhands(OTHER_ITEM, `  ${OLD_ITEM}`),
      false,
      HTTP
    );

    expect(result.outcome).toBe("replaced");
    expect(Bun.TOML.parse(after)).toEqual({
      mcp: {
        stdio_servers: [{ name: "other", command: "other" }],
        shttp_servers: [{ url: "http://localhost:3000/mcp" }],
      },
      llm: { model: "m" },
    });

    const again = await register("openhands", after, false, HTTP);
    expect(again.result.outcome).toBe("already-registered");
    expect(again.after).toBe(after);
  });

  test("an array it cannot edit is refused and untouched", async () => {
    const existing = 'mcp.stdio_servers = [{name = "other", command = "other"}]\n';
    const filePath = getRegistrar("openhands").configPath(ROOT);
    const mockFs = createMockFs({ [filePath]: existing });

    await expect(registerWithClient(ROOT, STDIO, "openhands", mockFs)).rejects.toThrow(
      /was not changed/
    );
    expect(mockFs.files.get(filePath)).toBe(existing);
  });
});
