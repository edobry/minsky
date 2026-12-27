import "reflect-metadata";
import { expect, test } from "bun:test";
import { textDigest } from "@minsky/domain/session/worker-receipt";
import { probeChild } from "./probe";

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
  expect(run.hook).toBe("absent");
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
