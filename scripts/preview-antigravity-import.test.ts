import { describe, expect, test } from "bun:test";
import type { AntigravityStore } from "@minsky/domain/transcripts/antigravity-store";
import type { AntigravityFiles } from "../src/cockpit/antigravity-capture";
import { previewImport } from "./preview-antigravity-import";

const APP: AntigravityStore = { kind: "app", root: "/app" };
const HOME = "/home/person";
const TOKEN = `ghp_${"a".repeat(36)}`;
const SECRET_WORD = "walrus";

const step = (step_index: number, more: object) =>
  `${JSON.stringify({ step_index, created_at: "2026-01-01T00:00:00Z", status: "DONE", ...more })}\n`;
const prompt = (text: string) =>
  step(0, { type: "USER_INPUT", source: "USER_EXPLICIT", content: text });
const call = step(1, {
  type: "PLANNER_RESPONSE",
  content: "Yes.",
  tool_calls: [{ name: "run_command", args: { CommandLine: `curl -H ${TOKEN}` } }],
});

function files(chats: Record<string, { text: string; cwd?: string }>): AntigravityFiles {
  return {
    stores: [APP],
    chats: async (store) => ({
      faults: [],
      chats: Object.entries(chats).map(([id, { text }]) => ({
        ...{ id, store, path: `/app/${id}` },
        ...{ size: text.length, mtimeMs: 0 },
      })),
    }),
    text: async ({ id }) => chats[id]?.text ?? "",
    facts: () => new Map(Object.entries(chats).map(([id, { cwd }]) => [id, cwd ? { cwd } : {}])),
    startedInTheWindow: () => true,
    fromPrograms: async () => new Map(),
  };
}

describe("the preview of an import", () => {
  test("counts by folder, and says neither a text nor a password", async () => {
    const preview = await previewImport(
      files({
        one: { text: prompt(SECRET_WORD) + call, cwd: `${HOME}/work` },
        two: { text: prompt("Hello"), cwd: "/tmp/probe" },
        three: { text: prompt("Hello"), cwd: `${HOME}/.local/state/minsky/sessions/abc` },
      }),
      HOME
    );
    expect(preview.total).toEqual({
      ...{ chats: 3, lines: 4, turns: 3, calls: 1 },
      characters: `${SECRET_WORD}Yes.HelloHello`.length,
      prompts: { person: 3, unknown: 0 },
    });
    expect(Object.keys(preview.folders)).toEqual([
      "~/work",
      "(temporary folders)",
      "(task workspaces)",
    ]);
    expect(Object.values(preview.redactions)).toEqual([1]);
    const said = JSON.stringify(preview);
    expect(said).not.toContain(SECRET_WORD);
    expect(said).not.toContain(TOKEN.slice(0, 8));
  });

  test("a chat that would fail is named, and the others are counted", async () => {
    const preview = await previewImport(
      files({ good: { text: prompt("Hello"), cwd: "/a" }, bad: { text: "{\n", cwd: "/a" } }),
      HOME
    );
    expect(preview.total.chats).toBe(1);
    expect(preview.failed).toEqual([{ id: "bad", reason: expect.stringContaining("malformed") }]);
  });
});
