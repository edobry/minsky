/**
 * Regression test for mt#3194: exercises `getTaskSpecContentFromParams` via the
 * EXACT import path the live CLI/MCP `tasks.spec.get` command uses —
 * `spec-command.ts`'s `import { getTaskSpecContentFromParams } from
 * "@minsky/domain/tasks"` — not the `taskCommands.ts` barrel
 * (`packages/domain/src/tasks/taskCommands.ts`) that historically carried the
 * bulk of the existing test coverage for the sibling copy in
 * `tasks/commands/query-commands.ts`.
 *
 * Before mt#3194, `packages/domain/src/tasks.ts`'s `getTaskSpecContentFromParams`
 * called `taskService.getTaskSpecContent(taskId)` with a SINGLE argument and
 * never forwarded `section` — so `tasks spec --section` / `tasks_spec_get
 * section:` silently ignored the filter and returned the whole spec on this
 * exact path, while the envelope echoed `section` back as if it had been
 * honored. The extraction logic already existed and was exercised against
 * `query-commands.ts` directly, but never against the specifier production
 * actually resolves — so that coverage gave false confidence (mirrors the
 * mt#2783 `listTasksFromParams` incident; see `list-canonical-import-path.test.ts`
 * in this same directory for that precedent).
 *
 * Post-fix, `tasks.ts`'s `getTaskSpecContentFromParams` delegates to
 * `query-commands.ts`'s implementation, so this test doubles as a regression
 * guard against the two diverging again: if `tasks.ts` ever stops delegating
 * (or `query-commands.ts` stops forwarding/extracting `section`), this test —
 * which imports from the same specifier the production command uses — fails.
 */
import { describe, test, expect, mock } from "bun:test";
import { getTaskSpecContentFromParams } from "@minsky/domain/tasks";
import { ResourceNotFoundError, ValidationError } from "@minsky/domain/errors";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { Task } from "@minsky/domain/tasks/types";

const STUB_TASK = { id: "mt#test", title: "Test task", status: "TODO" } as unknown as Task;

const SPEC_CONTENT = [
  "## Summary",
  "",
  "This is the summary section.",
  "",
  "## Success Criteria",
  "",
  "- Criterion one",
  "- Criterion two",
  "",
  "## Scope",
  "",
  "In scope: everything.",
].join("\n");

/**
 * Mirrors the real backend's `getTaskSpecContent` contract (see
 * `packages/domain/src/tasks/minskyTaskBackend.ts` and `multi-backend-service.ts`):
 * it echoes `section` back on the result but does NOT do any extraction
 * itself — extraction is the caller's (query-commands.ts's) job. A stub that
 * did the extraction itself would defeat the point of this test.
 */
function makeStubTaskService(
  getTaskSpecContentMock: (
    taskId: string,
    section?: string
  ) => Promise<{ task: Task; specPath: string; content: string; section?: string }>
): TaskServiceInterface {
  return {
    listTasks: async () => [],
    getTask: async () => STUB_TASK,
    getTaskStatus: async () => undefined,
    setTaskStatus: async () => ({ recordsAffected: 1 }),
    createTaskFromTitleAndSpec: async () => STUB_TASK,
    deleteTask: async () => false,
    getWorkspacePath: () => "/test/path",
    getTaskSpecContent: getTaskSpecContentMock,
  } as unknown as TaskServiceInterface;
}

// mt#4994: callers copy a heading from the spec, including its Markdown marker.
function readSection(section: string, content = SPEC_CONTENT) {
  const taskService = makeStubTaskService(async () => ({ task: STUB_TASK, specPath: "", content }));
  return getTaskSpecContentFromParams({ taskId: STUB_TASK.id, section }, { taskService });
}

describe("spec section arguments", () => {
  test.each(["## Summary", "  Summary\t", "\t##   Summary  "])(
    "%j extracts the same content as the bare heading",
    async (section) => {
      const bare = await readSection("Summary");
      const marked = await readSection(section);

      expect(marked.content).toBe(bare.content);
    }
  );

  test.each(["first", "last"])(
    "prefers copied marker spacing when the spaced heading comes %s",
    async (order) => {
      const copied = "##   Summary";
      const spaced = `${copied}\nFirst`;
      const ordinary = "## Summary revised\nSecond";
      const spec = (order === "first" ? [spaced, ordinary] : [ordinary, spaced]).join("\n");

      expect((await readSection(copied, spec)).content).toBe(spaced);
      expect((await readSection("  ##   sUm  ", spec)).content).toBe(spaced);
      expect((await readSection("Summary", spec)).content).toBe(ordinary);
      expect((await readSection("## Summary", spec)).content).toBe(ordinary);
    }
  );

  test("copies a heading with extra spaces even when the ordinary prefix is absent", async () => {
    const copied = "##   Summary";
    const spec = `${copied}\nDetails\n## Scope\nOther details`;

    const result = await readSection(copied, spec);

    expect(result.content).toBe(`${copied}\nDetails`);
  });

  test.each(["### Detail", "  ", "##  "])(
    "rejects %j before trying a failing backend",
    async (section) => {
      const read = mock(async () => {
        throw new Error("Backend unavailable");
      });
      const taskService = makeStubTaskService(read);

      const request = getTaskSpecContentFromParams(
        { taskId: STUB_TASK.id, section },
        { taskService }
      );

      await expect(request).rejects.toBeInstanceOf(ValidationError);
      expect(read).not.toHaveBeenCalled();
    }
  );

  test("keeps the full normalized name in structured missing-section IDs", async () => {
    const common = "x".repeat(120);
    for (const name of [`${common}A`, `${common}B`]) {
      await expect(readSection(`  ## ${name}  `)).rejects.toMatchObject({
        resourceId: `${STUB_TASK.id}#${name}`,
      });
    }
  });

  test("keeps the first case-insensitive prefix match and its subheadings", async () => {
    const first = "## Implementation findings\nDetails\n### Caveats\nExample";
    const spec = `## Earlier implementation\nContext\n${first}\n## Implementation\nOther details`;

    const result = await readSection("implementation", spec);

    expect(result.content).toBe(first);
  });

  test("a miss names the missing section and lists only the spec's level-two headings", async () => {
    const spec = "## Summary\nPrivate body\n### Detail\n## Scope";
    const failure = await readSection("Missing", spec).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ResourceNotFoundError);
    const { message } = failure as ResourceNotFoundError;
    expect(message).toContain('Section "Missing" not found');
    expect(message).toContain("## Summary");
    expect(message).toContain("## Scope");
    expect(message).not.toContain("Private body");
    expect(message).not.toContain("### Detail");
  });

  test("a miss reports when the spec has no level-two headings", async () => {
    await expect(readSection("Missing", "# Title\n### Detail")).rejects.toThrow(/no ## headings/i);
  });

  test("a miss bounds both long headings and long lists and signals omitted entries", async () => {
    const longName = "x".repeat(5000);
    const headings = Array.from({ length: 100 }, (_, index) => `## Item ${index}`);
    const spec = [`## Long ${longName}`, ...headings].join("\n");
    const failure = await readSection(longName, spec).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ResourceNotFoundError);
    const { message } = failure as ResourceNotFoundError;
    expect(message).toContain("## Long");
    expect(message).toContain("## Item 0");
    expect(message).not.toContain("## Item 99");
    expect(message).toContain("more");
    expect(message.length).toBeLessThan(2000);
  });

  test("rejects a subheading and explains how to request the parent section", async () => {
    const request = readSection("  ### Detail  ");

    await expect(request).rejects.toBeInstanceOf(ValidationError);
    await expect(request).rejects.toThrow(/###.*## Summary/);
  });

  test.each(["", "   ", "##  "])("rejects the empty heading %j", async (section) => {
    const request = readSection(section);

    await expect(request).rejects.toBeInstanceOf(ValidationError);
    await expect(request).rejects.toThrow(/section.*## Summary/i);
  });
});

describe("getTaskSpecContentFromParams via @minsky/domain/tasks (mt#3194 — the live CLI/MCP import path)", () => {
  test("a requested section returns ONLY that section's content, not the whole spec", async () => {
    const getTaskSpecContentMock = mock((taskId: string, section?: string) =>
      Promise.resolve({ task: STUB_TASK, specPath: "", content: SPEC_CONTENT, section })
    );
    const taskService = makeStubTaskService(getTaskSpecContentMock);

    const result = await getTaskSpecContentFromParams(
      { taskId: "mt#test", section: "Summary" },
      { taskService }
    );

    expect(result.content).toBe("## Summary\n\nThis is the summary section.");
    expect(result.content).not.toContain("Success Criteria");
    expect(result.content).not.toContain("Scope");
    expect(result.section).toBe("Summary");
    // Confirms `section` actually reaches the backend call — the exact
    // forwarding that was silently dropped pre-fix.
    expect(getTaskSpecContentMock).toHaveBeenCalledWith("mt#test", "Summary");
  });

  test("no section requested returns the full spec, unchanged", async () => {
    const getTaskSpecContentMock = mock((taskId: string, section?: string) =>
      Promise.resolve({ task: STUB_TASK, specPath: "", content: SPEC_CONTENT, section })
    );
    const taskService = makeStubTaskService(getTaskSpecContentMock);

    const result = await getTaskSpecContentFromParams({ taskId: "mt#test" }, { taskService });

    expect(result.content).toBe(SPEC_CONTENT);
    expect(result.section).toBeUndefined();
  });

  test("a section name that does not exist in the spec throws ResourceNotFoundError, never a silent fallback to the full document", async () => {
    const getTaskSpecContentMock = mock((taskId: string, section?: string) =>
      Promise.resolve({ task: STUB_TASK, specPath: "", content: SPEC_CONTENT, section })
    );
    const taskService = makeStubTaskService(getTaskSpecContentMock);

    await expect(
      getTaskSpecContentFromParams(
        { taskId: "mt#test", section: "Nonexistent Section" },
        { taskService }
      )
    ).rejects.toBeInstanceOf(ResourceNotFoundError);
  });

  test("a session param with no injected taskService does not hit the session-provider throw (workspace resolution falls back to cwd, matching every other command in this file)", async () => {
    // No taskService AND no persistenceProvider injected, with a `session`
    // param present — the shape that would reach
    // tasks/commands/shared-helpers.ts's session-aware resolveRepoPath
    // default, which throws "sessionProvider is required..." immediately,
    // before ever reaching the persistenceProvider check below it. This
    // facade overrides that default to preserve its pre-mt#3194
    // process.cwd()-based resolution (getTaskFromParams,
    // getTaskStatusFromParams, etc. all behave the same way — none of them
    // resolve `session` either). If the override works, resolution succeeds
    // and the call proceeds to (and fails on) the NEXT step instead — the
    // missing persistenceProvider — proving the session-provider throw was
    // avoided. Reviewer finding on PR #2303 (mt#3194).
    await expect(
      getTaskSpecContentFromParams({ taskId: "mt#test", session: "some-session" }, {})
    ).rejects.toThrow(/persistenceProvider is required/);
  });
});
