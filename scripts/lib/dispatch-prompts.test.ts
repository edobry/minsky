/* eslint-disable custom/no-real-fs-in-tests -- the function under test reads every transcript in
   a directory; each case writes one made-up transcript to a throwaway directory. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDispatchPrompts } from "./dispatch-prompts";

describe("collectDispatchPrompts", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dispatch-prompts-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a dispatch is collected once, although the transcript also holds a copy of it", () => {
    const message = {
      role: "assistant",
      content: [{ type: "tool_use", name: "Agent", input: { prompt: "made-up prompt" } }],
    };
    const lines = [
      { type: "assistant", message },
      { type: "api-request-blob", message },
    ];
    writeFileSync(join(dir, "chat.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));

    expect(collectDispatchPrompts(dir)).toEqual(["made-up prompt"]);
  });
});
