import "reflect-metadata";
import { expect, test } from "bun:test";
import { textDigest } from "@minsky/domain/session/worker-receipt";
import { probeAgyTransport, probeChild } from "./probe";
import { decodeAgyInput } from "./agy-fixture";

const prompt = "Read AGENTS.md. Use memory_search then memory_get. Return the larger of 13 and 27.";

for (const client of ["codex", "antigravity"] as const) {
  test(`a separate ${client} fixture reads the instructions and opens the search hit over MCP`, async () => {
    const run = await probeChild(client, prompt);
    expect(run.pid).toBeGreaterThan(0);
    expect(run.pid).not.toBe(process.pid);
    expect(run.promptDigest).toBe(textDigest(prompt));
    expect(run.tools).toEqual(["memory_search", "memory_get"]);
    expect(run.instructionsRead).toBe(true);
    expect(run.memorySearch).toBe(true);
    expect(run.memoryGet).toBe(true);
    expect(run.hook).toBe("unknown");
    expect(run.files).toBe(0);
    expect(run.reply).toBe("27");
  });
}

test("the child cannot request a third memory tool", async () => {
  const run = await probeChild("codex", prompt, "try-denied");
  expect(run.tools).toEqual(["memory_delete"]);
  expect(run.denied).toBe(true);
  expect(run.memorySearch).toBe(false);
  expect(run.memoryGet).toBe(false);
  expect(run.reply).toBeUndefined();
});

test("the child cannot guess the answer if it never received its instruction source", async () => {
  await expect(probeChild("antigravity", prompt.replace("AGENTS.md", "elsewhere"))).rejects.toThrow(
    "Child fixture failed"
  );
});

test("a restricted child gets the math problem and no MCP connection or project files", async () => {
  const run = await probeChild("antigravity", "Return the larger of 13 and 27.", "restricted");
  expect(run.pid).not.toBe(process.pid);
  expect(run.tools).toEqual([]);
  expect(run.instructionsRead).toBe(false);
  // This local child proves the transport only. It never observes the Gemini client's hooks.
  expect(run.hook).toBe("unknown");
  expect(run.files).toBe(0);
  expect(run.reply).toBe("27");
});

test("the server refuses an unrelated id even after the child saw a search hit", async () => {
  const run = await probeChild("antigravity", prompt, "wrong-id");
  expect(run.tools).toEqual(["memory_search", "memory_get"]);
  expect(run.memorySearch).toBe(true);
  expect(run.memoryGet).toBe(false);
  expect(run.denied).toBe(true);
  expect(run.reply).toBeUndefined();
});

const publicChannel = "public-synthetic";
const publicText = "--sample\nChoose '青' or \"blue\" $HOME $(false)  \n";
const options = ["--no-server", "--model", "gemini-test", "--mode", "plan", "--sandbox"];
const outputFormat = ["--output-format", "stream-json"];
const deny = [
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "download_url(*)",
  "command(*)",
  "mcp(*)",
];
const printArgs = [
  ...options,
  "--disable-slash-commands",
  "--settings",
  JSON.stringify({ useG1Credits: false, permissions: { deny } }),
  ...outputFormat,
  "--print",
];
const streamArgs = [
  "--no-server",
  "--model",
  "gemini-test",
  "--settings",
  JSON.stringify({ useG1Credits: false }),
  ...outputFormat,
  "--input-format",
  "stream-json",
];
const line = `${JSON.stringify({ event: "user", message: { content: publicText } })}\n`;

test("the fake agy process receives a separate literal argument or a single private user line", async () => {
  expect(await probeAgyTransport({ args: [...printArgs, publicText] }, publicChannel)).toBe(
    textDigest(publicText)
  );
  expect(await probeAgyTransport({ args: streamArgs, stdin: line }, "project")).toBe(
    textDigest(publicText)
  );
  expect(decodeAgyInput({ args: [...printArgs, "--print"] }, publicChannel)).toBe("--print");
  await expect(
    probeAgyTransport({ args: [...printArgs, publicText] }, "project")
  ).rejects.toThrow();
});

test("the fake agy parser rejects bare --print even with the original plain stdin", () => {
  for (const input of [
    { args: printArgs, stdin: publicText },
    { args: printArgs },
    { args: [...printArgs, publicText], stdin: line },
    { args: [...printArgs, publicText, "additional"] },
    { args: [...printArgs.filter((a) => a !== "--sandbox"), publicText] },
    { args: [...printArgs.map((a) => (a.startsWith("{") ? "{}" : a)), publicText] },
  ])
    expect(() => decodeAgyInput(input, publicChannel)).toThrow();
});

test("project framing requires exactly one complete user event and no other input", () => {
  for (const stdin of [
    undefined,
    publicText,
    line.trimEnd(),
    line.repeat(2),
    `${line}\n`,
    line.replace("user", "assistant"),
    line.replace("content", "other"),
    line.replace('"message"', '"extra":1,"message"'),
  ]) {
    expect(() => decodeAgyInput({ args: streamArgs, stdin }, "project")).toThrow();
  }
  expect(() =>
    decodeAgyInput({ args: [...streamArgs, "--print", publicText], stdin: line }, "project")
  ).toThrow();
  expect(() => decodeAgyInput({ args: streamArgs.slice(0, -2), stdin: line }, "project")).toThrow();
});

test("the requested project profile decides whether both plan and sandbox are required", async () => {
  const readOnly = "project-read-only";
  const protectedArgs = [...options, ...streamArgs.slice(3)];
  expect(() => decodeAgyInput({ args: streamArgs, stdin: line }, readOnly)).toThrow();
  expect(() => decodeAgyInput({ args: protectedArgs, stdin: line }, "project")).toThrow();
  for (const flag of ["--mode", "plan", "--sandbox"]) {
    expect(() =>
      decodeAgyInput({ args: protectedArgs.filter((arg) => arg !== flag), stdin: line }, readOnly)
    ).toThrow();
  }
  expect(await probeAgyTransport({ args: protectedArgs, stdin: line }, readOnly)).toBe(
    textDigest(publicText)
  );
});
