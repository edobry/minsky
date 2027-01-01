/**
 * Grok Build / Cursor Hooks Compile Target (mt#6885)
 *
 * Writes `.cursor/hooks.json` from `.claude/settings.json` and copies the
 * Grok adapter to `.cursor/hooks/grok-hook-adapter.ts`. Claude hook scripts
 * stay in `.claude/hooks/`; the adapter translates payloads.
 *
 * Sibling of `codex-hooks`. ADR-016 compile pipeline.
 */

import { join } from "path";
import realFs from "fs/promises";
import {
  buildCursorHookManifest,
  CURSOR_HOOK_LIST_DESCRIPTION,
  type ClaudeHooksBlock,
} from "./cursor-hook-manifest";
import type {
  MinskyCompileFsDeps,
  MinskyCompileTarget,
  MinskyTargetOptions,
  MinskyCompileResult,
} from "../types";

const LIST_REL = ".cursor/hooks.json";
const ADAPTER_REL = ".cursor/hooks/grok-hook-adapter.ts";
const WITHHELD_REL = ".cursor/hooks.withheld.md";

function adapterSourceCandidates(): string[] {
  const here = import.meta.dir;
  return [
    join(here, "grok-hook-adapter.ts"),
    join(here, "..", "grok-hook-adapter.ts"),
    join(here, "..", "packages", "domain", "src", "compile", "grok-hook-adapter.ts"),
  ];
}

async function readAdapterSource(): Promise<string> {
  for (const path of adapterSourceCandidates()) {
    try {
      return String(await realFs.readFile(path, "utf-8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
    }
  }
  throw new Error("Grok hook adapter source not found beside the compile target or the bundle");
}

async function existingListIsForeign(listPath: string, fs: MinskyCompileFsDeps): Promise<boolean> {
  try {
    const text = String(await fs.readFile(listPath, "utf-8"));
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { description?: unknown }).description !== CURSOR_HOOK_LIST_DESCRIPTION
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return false;
    // intentional-swallow: unreadable or non-JSON existing list is treated as foreign.
    return true;
  }
}

function makeCursorHooksTarget(): MinskyCompileTarget {
  return {
    id: "cursor-hooks",
    displayName: "Cursor Hooks",

    defaultOutputPath(workspacePath: string) {
      return join(workspacePath, ".cursor", "hooks.json");
    },

    async listOutputFiles(_options, workspacePath) {
      return [
        join(workspacePath, LIST_REL),
        join(workspacePath, ADAPTER_REL),
        join(workspacePath, WITHHELD_REL),
      ];
    },

    async compile(
      options: MinskyTargetOptions,
      workspacePath: string,
      fsDeps?: MinskyCompileFsDeps
    ): Promise<MinskyCompileResult> {
      const fs = fsDeps ?? (realFs as MinskyCompileFsDeps);
      const settingsPath = join(workspacePath, ".claude", "settings.json");
      let settingsText: string;
      try {
        settingsText = String(await fs.readFile(settingsPath, "utf-8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
        return {
          target: "cursor-hooks",
          filesWritten: [],
          definitionsIncluded: [],
          definitionsSkipped: [],
          skipReasons: ["Cursor hook list: not written, there is no .claude/settings.json"],
        };
      }
      let settings: { hooks?: ClaudeHooksBlock };
      try {
        settings = JSON.parse(settingsText) as { hooks?: ClaudeHooksBlock };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot parse ${settingsPath}: ${message}`, { cause: error });
      }
      const listPath = join(workspacePath, LIST_REL);
      if (await existingListIsForeign(listPath, fs)) {
        return {
          target: "cursor-hooks",
          filesWritten: [],
          definitionsIncluded: [],
          definitionsSkipped: [],
          skipReasons: [
            "Cursor hook list: not written, .cursor/hooks.json exists and is not a Minsky compile output",
          ],
        };
      }
      const manifest = buildCursorHookManifest(settings.hooks ?? {});
      const adapter = await readAdapterSource();
      const files = [
        { path: listPath, content: manifest.json },
        { path: join(workspacePath, ADAPTER_REL), content: adapter },
        { path: join(workspacePath, WITHHELD_REL), content: manifest.withheld },
      ];

      if (!options.dryRun) {
        await fs.mkdir(join(workspacePath, ".cursor", "hooks"), { recursive: true });
        for (const file of files) {
          await fs.writeFile(file.path, file.content, "utf-8");
        }
      }

      const contentsByPath = new Map(files.map((file) => [file.path, file.content]));
      return {
        target: "cursor-hooks",
        filesWritten: files.map((file) => file.path),
        definitionsIncluded: ["hooks.json", "grok-hook-adapter.ts", "hooks.withheld.md"],
        definitionsSkipped: [],
        skipReasons: [manifest.summary],
        ...(options.dryRun
          ? {
              contentsByPath,
              content: files.map((file) => `// ${file.path}\n${file.content}`).join("\n\n"),
            }
          : {}),
      };
    },
  };
}

export const cursorHooksTarget = makeCursorHooksTarget();
export { makeCursorHooksTarget };
