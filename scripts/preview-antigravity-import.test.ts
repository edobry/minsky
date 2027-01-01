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

interface MadeUpChat {
  text: string;
  cwd?: string;
  /** Antigravity's index does not have it. */
  isUnlisted?: boolean;
}

function files(chats: Record<string, MadeUpChat>): AntigravityFiles {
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
    facts: () =>
      new Map(
        Object.entries(chats)
          .filter(([, { isUnlisted }]) => !isUnlisted)
          .map(([id, { cwd }]) => [id, cwd ? { cwd } : {}])
      ),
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
    expect(preview.redactions).toEqual({ "github-token": 1 });
    const said = JSON.stringify(preview);
    expect(said).not.toContain(SECRET_WORD);
    expect(said).not.toContain(TOKEN.slice(0, 8));
  });

  test("a chat that would fail is named, and the others are counted", async () => {
    const preview = await previewImport(
      files({ good: { text: prompt("Hello"), cwd: "/a" }, bad: { text: "{\n", cwd: "/a" } }),
      HOME
    );
    expect(preview).toMatchObject({ seen: 2, late: 0, total: { chats: 1 } });
    expect(preview.failed).toEqual([{ id: "bad", reason: expect.stringContaining("malformed") }]);
  });

  test("a chat that the import would put off is counted as it is stored later", async () => {
    const preview = await previewImport(
      files({
        listed: { text: prompt("Hello"), cwd: "/a" },
        unlisted: { text: prompt("Hello"), isUnlisted: true },
      }),
      HOME
    );
    expect(preview).toMatchObject({ seen: 2, late: 1, failed: [] });
    expect(preview.total).toMatchObject({ chats: 2, prompts: { person: 1, unknown: 1 } });
  });

  test("an index that cannot be read loses no chat, and is named", async () => {
    const preview = await previewImport(
      {
        ...files({ one: { text: prompt("Hello") } }),
        facts: () => {
          throw new Error("no index");
        },
      },
      HOME
    );
    expect(preview).toMatchObject({ seen: 1, late: 1, total: { chats: 1 } });
    expect(preview.failed).toEqual([{ id: "app: index", reason: "no index" }]);
  });

  test("a prompt of this minute is counted once, with its whole chat", async () => {
    const now = new Date().toISOString();
    const young = prompt("Hello") + step(1, { type: "USER_INPUT", created_at: now, content: "Hi" });
    const preview = await previewImport(files({ one: { text: young, cwd: "/a" } }), HOME);
    expect(preview.total).toMatchObject({ chats: 1, lines: 2 });
  });

  test("a marker that a chat already held is no password taken out", async () => {
    const marker = "[REDACTED:github-token:ghp_aaaa…]";
    const preview = await previewImport(
      files({
        old: { text: prompt(`It says ${marker}`), cwd: "/a" },
        both: { text: prompt(`It says ${marker}`) + call, cwd: "/a" },
      }),
      HOME
    );
    expect(preview.redactions).toEqual({ "github-token": 1 });
  });

  test("a folder beside another one is not taken for a part of it", async () => {
    const text = prompt("Hello");
    const preview = await previewImport(
      files({ a: { text, cwd: `${HOME}2/work` }, b: { text, cwd: "/tmpdata" } }),
      HOME
    );
    expect(Object.keys(preview.folders)).toEqual([`${HOME}2/work`, "/tmpdata"]);
  });
});
