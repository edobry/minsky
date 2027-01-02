import { describe, expect, test } from "bun:test";
import { memoriesFor } from "./antigravity-memory";
import { join } from "node:path";
import { lookupClient, run, type LogEntry, type MemoryHookDeps } from "./memory-search";

const QUESTION = "How do the rules tied to a file reach an agent in a workspace?";

const found = {
  results: [
    {
      record: {
        id: "00000000-0000-0000-0000-000000000001",
        type: "project",
        name: "rules_arrive_with_files",
        description: "Where the rules come from.",
        content: "They come with the answer of the file tool.",
      },
      score: 0.4,
    },
  ],
  backend: "embeddings",
  degraded: false,
};

/** The lookup with a search program that ends as given. */
async function lookup(
  prompt: string,
  ending: { stdout?: string; exitCode?: number | null },
  argv?: string[]
) {
  const calls: { cmd: string[]; timeout?: number }[] = [];
  const logged: LogEntry[] = [];
  const sent: unknown[] = [];
  const deps: MemoryHookDeps = {
    nowMs: () => 100,
    spawn: (cmd, { timeout }) => {
      calls.push({ cmd, timeout });
      const { stdout = "", exitCode = 0 } = ending;
      return {
        exitCode,
        stdout: Buffer.from(stdout),
        stderr: Buffer.from(""),
        ...(exitCode === null ? { signalCode: "SIGTERM" } : {}),
      } as ReturnType<NonNullable<MemoryHookDeps["spawn"]>>;
    },
    write: (entry) => void logged.push(entry),
    emit: async (event) => void sent.push(event),
  };
  const told: string[] = [];
  const input = {
    hook_event_name: "UserPromptSubmit",
    session_id: "main",
    cwd: "/work",
    prompt,
    client: argv ? "antigravity" : "claude-code",
  } as const;
  const text = argv
    ? (
        await run(
          input,
          {
            event: "UserPromptSubmit",
            hostCapSec: 250,
            budgets: { overallBudgetMs: 150000, fetchTimeoutMs: 82500, gitTimeoutMs: 25500 },
            transcriptCandidates: [],
            transcriptLines: [],
          },
          { ...deps, argv }
        )
      )?.additionalContext
    : await memoriesFor(input, (line) => told.push(line), deps);
  return { text, calls, logged, sent, told };
}

const dispatcher = join(import.meta.dir, "dispatch-userpromptsubmit.ts");
const marker = "--minsky-claude-entry";
const claude = ["bun", dispatcher, marker];

describe("client attribution stays in the local diagnostic", () => {
  test.each([
    ["skip", "ok", {}],
    ["empty", QUESTION, { stdout: JSON.stringify({ ...found, results: [] }) }],
    ["timeout", QUESTION, { exitCode: null }],
    ["result", QUESTION, { stdout: JSON.stringify(found) }],
    ["warning", QUESTION, { stdout: JSON.stringify({ ...found, degraded: true }) }],
  ])("%s keeps the same search and telemetry", async (name, prompt, end) => {
    const local = await lookup(prompt, end, claude);
    const other = await lookup(prompt, end);
    const generic = await lookup(prompt, end, ["bun", dispatcher]);
    expect(local.logged).toHaveLength(1);
    const [record] = local.logged;
    if (!record) throw new Error("Missing local observation");
    expect(record.client).toBe("claude-code");
    expect(other.logged).toEqual([{ ...record, client: "antigravity" }]);
    expect(generic.logged).toEqual([{ ...record, client: "unknown" }]);
    expect(local.calls).toEqual(generic.calls);
    expect(local.calls.map((call) => call.cmd)).toEqual(other.calls.map((call) => call.cmd));
    if (name !== "skip") {
      expect(local.calls[0]?.timeout).toBe(10_000);
      expect(other.calls[0]?.timeout).toBe(4_000);
    }
    expect([local.text]).toEqual([generic.text]);
    if (name === "warning") {
      expect(local.text).toContain("unavailable");
      expect(other.text).toBeUndefined();
    } else {
      expect([local.text]).toEqual([other.text]);
    }
    expect(other.sent).toEqual([]);
    expect(local.sent).toHaveLength(1);
    expect(JSON.stringify(local.sent)).not.toContain('"client"');
    expect(local.sent).toEqual(generic.sent);
  });

  test("a mixed log preserves older and unknown rows without guessing", () => {
    const rows = [
      { v: "4" },
      { v: "4", client: "antigravity" },
      { v: "4", client: "claude-code" },
      { v: "4", client: "unknown" },
      { v: "4", client: "other" },
    ];
    expect(Object.groupBy(rows, (row) => lookupClient(row.client))).toEqual({
      unknown: [{ v: "4" }, ...rows.slice(3)],
      antigravity: rows.slice(1, 2),
      "claude-code": rows.slice(2, 3),
    });
  });

  test("lookalike calls cannot pick a client through the prompt payload", async () => {
    for (const argv of [
      [...claude, marker],
      ["bun", dispatcher, "other"],
      ["bun", "/other/dispatch-userpromptsubmit.ts", marker],
      ["bun", join(import.meta.dir, "memory-search.ts"), marker],
    ]) {
      const { logged } = await lookup("ok", {}, argv);
      expect(logged[0]?.client).toBe("unknown");
    }
  });
});

describe("the memories that match a message", () => {
  test("are those of Claude Code's lookup, within four seconds", async () => {
    const { text, calls } = await lookup(QUESTION, { stdout: JSON.stringify(found) });
    expect(text).toContain("rules_arrive_with_files");
    expect(text).toContain("They come with the answer of the file tool.");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd.join(" ")).toContain("memory search -");
    expect(calls[0]?.timeout).toBe(4_000);
  });

  test("a short message is not looked up", async () => {
    const { text, calls, told } = await lookup("go on", { stdout: JSON.stringify(found) });
    expect(text).toBeUndefined();
    expect(told).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test.each([
    ["the search fails", { exitCode: 1 }, ["memory lookup: cli-exit"]],
    ["the search runs out of time", { exitCode: null }, ["memory lookup: timeout"]],
    ["the search says nonsense", { stdout: "oops" }, ["memory lookup: unparseable output"]],
    [
      "the search is unavailable",
      { stdout: JSON.stringify({ ...found, degraded: true }) },
      ["memory lookup: degraded"],
    ],
    ["nothing matches", { stdout: JSON.stringify({ ...found, results: [] }) }, []],
  ])("nothing is added when %s, and a fault is told", async (_name, ending, faults) => {
    const { text, logged, told } = await lookup(QUESTION, ending);
    expect(text).toBeUndefined();
    expect(logged.map((entry) => entry.skipped)).toEqual([true]);
    expect(told).toEqual(faults);
  });

  test("the chat does not wait for measurements to be sent", async () => {
    const { logged, sent } = await lookup(QUESTION, { stdout: JSON.stringify(found) });
    expect(logged).toHaveLength(1);
    expect(sent).toEqual([]);
  });
});
