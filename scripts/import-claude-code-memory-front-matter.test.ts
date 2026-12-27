/**
 * What the memory importer does with a file that names an executing language (mt#6372).
 *
 * The made-up file only sets a variable.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { MemoryServiceSurface } from "@minsky/domain/memory/memory-service";
import { runImport } from "./import-claude-code-memory";

const probe = globalThis as { frontMatterMarker?: string };

afterEach(() => {
  delete probe.frontMatterMarker;
});

describe("a memory file that names an executing language", () => {
  test("is not run, and is an error that names the file", async () => {
    // Only the duplicate scan is reached: a refused file creates nothing.
    const service = {
      list: async () => [],
      count: async () => 0,
    } as unknown as MemoryServiceSurface;

    const report = await runImport(service, {
      dryRun: true,
      forceExisting: false,
      sourceDir: "/made-up",
      fsAdapter: {
        listFiles: () => ["marked.md"],
        readFile: () => '---js\n{ name: (globalThis.frontMatterMarker = "ran") }\n---\nbody\n',
      },
    });

    expect(probe.frontMatterMarker).toBeUndefined();
    expect(report.errors.map((entry) => entry.file)).toEqual(["marked.md"]);
    expect(report.errors[0]?.error).toContain("/made-up/marked.md");
  });
});
