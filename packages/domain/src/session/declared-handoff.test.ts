/** The handoff note a task spec asks for outside the workspace (mt#5610). */
import { describe, expect, test } from "bun:test";
import { declaredHandoffPaths, findDeclaredHandoff } from "./declared-handoff";

const HOME = "/home/someone";
const TASK = "mt#5573";
const STARTED_MS = Date.parse("2026-12-20T19:10:00.000Z");
const NOTE = "/home/someone/.local/share/runs/mt5573/handoff.md";

describe("declaredHandoffPaths", () => {
  test("fills in the task number where the spec leaves a placeholder", () => {
    // The wording of the originating incident's spec.
    const spec =
      "Coordinate privately via ~/.local/share/runs/mt<your numeric task id>/handoff.md. " +
      "Keep all artifacts in that same directory.";
    expect(declaredHandoffPaths(spec, TASK, HOME)).toEqual([NOTE]);
  });

  test("reads quoted, absolute and repeated paths once each", () => {
    const spec = `Write \`${NOTE}\` and (~/.local/share/runs/mt5573/handoff.md) when done.`;
    expect(declaredHandoffPaths(spec, TASK, HOME)).toEqual([NOTE]);
  });

  test("skips notes of other tasks, relative paths and prose", () => {
    const spec =
      "Read ~/runs/mt5552/handoff.md and /srv/mt-5555-handoff.md first. " +
      "Then write .minsky/sessions/abc/handoff.md or a handoff.md note.";
    expect(declaredHandoffPaths(spec, TASK, HOME)).toEqual([]);
  });

  test("keeps a path that carries no task number", () => {
    expect(declaredHandoffPaths("Finish with /srv/audit/handoff.md", TASK, HOME)).toEqual([
      "/srv/audit/handoff.md",
    ]);
  });
});

describe("findDeclaredHandoff", () => {
  const find = (spec: string, files: Record<string, number>) =>
    findDeclaredHandoff({
      spec,
      taskId: TASK,
      startedAtMs: STARTED_MS,
      homeDir: HOME,
      modifiedAtMs: async (filePath) => files[filePath] ?? null,
    });

  test("finds a note written after the dispatch started", async () => {
    const writtenAtMs = STARTED_MS + 80 * 60 * 1000;
    expect(await find(`Handoff: ${NOTE}`, { [NOTE]: writtenAtMs })).toEqual({
      path: NOTE,
      writtenAtMs,
    });
  });

  test("a missing note and one from before the dispatch are no evidence", async () => {
    expect(await find(`Handoff: ${NOTE}`, {})).toBeNull();
    expect(await find(`Handoff: ${NOTE}`, { [NOTE]: STARTED_MS - 1 })).toBeNull();
  });

  test("of several notes it returns the latest", async () => {
    const second = "/srv/audit/handoff.md";
    expect(
      await find(`Write ${NOTE} and ${second}.`, {
        [NOTE]: STARTED_MS + 1000,
        [second]: STARTED_MS + 2000,
      })
    ).toEqual({ path: second, writtenAtMs: STARTED_MS + 2000 });
  });
});
