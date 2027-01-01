/**
 * Antigravity rules: the short always-loaded text as `.agents/rules/minsky-<n>.md`.
 *
 * Google's Antigravity cuts a rules file at 24,000 bytes and turns the largest files into bare
 * pointers once all of them together pass 20,000 tokens. The short text is larger than one file
 * may be, so it is cut between sections. It loads `AGENTS.md` too, cut at the same size, and has
 * no setting against that, so the budget here is what `AGENTS.md` leaves over.
 *
 * The part common to all apps is written, then Antigravity's own when the source has one.
 *
 * @see docs/architecture/antigravity.md
 */

import realFs from "fs/promises";
import { join } from "path";
import { COMPILE_GENERATED_BANNER } from "../../rules/compile/banner-constants";
import { loadAntigravityShortText } from "../short-text";
import type { MinskyCompileFsDeps, MinskyCompileTarget } from "../types";

/** https://antigravity.google/docs/rules, and seen with `agy` 1.6.4. */
export const ANTIGRAVITY_RULES_FILE_BYTES = 24_000;
const TOKEN_BUDGET = 20_000;
/** On the safe side: this text has more than four bytes to a token. */
const BYTES_PER_TOKEN = 3;
/** All files together, headers included. */
export const ANTIGRAVITY_RULES_TOTAL_BYTES =
  TOKEN_BUDGET * BYTES_PER_TOKEN - ANTIGRAVITY_RULES_FILE_BYTES;

const RULES_DIR = join(".agents", "rules");
const OWN_FILE = /^minsky-\d+\.md$/;

const bytes = (text: string) => Buffer.byteLength(text, "utf-8");

function header(part: number, of: number): string {
  // Antigravity drops a file without a valid `trigger` and does not say so.
  return [
    "---",
    COMPILE_GENERATED_BANNER,
    "trigger: always_on",
    `description: How Minsky agents work, part ${part} of ${of}. AGENTS.md has the same text, cut short.`,
    "---",
    "",
    "",
  ].join("\n");
}

/**
 * The text as rules files, cut only in front of a `## ` heading.
 * @throws when a section is larger than a file may be, or all files are over the budget
 */
export function splitForAntigravity(text: string): string[] {
  const room = ANTIGRAVITY_RULES_FILE_BYTES - bytes(header(99, 99));
  const parts: string[] = [];
  for (const section of text.split(/^(?=## )/m)) {
    if (bytes(section) > room) {
      const title = section.split("\n", 1)[0];
      throw new Error(
        `The section "${title}" of the short text has ${bytes(section)} bytes. Antigravity reads ` +
          `at most ${ANTIGRAVITY_RULES_FILE_BYTES} bytes of a rules file, and a file is only cut ` +
          `between sections. Shorten the section or divide it.`
      );
    }
    const last = parts.at(-1);
    if (last !== undefined && bytes(last) + bytes(section) <= room) {
      parts[parts.length - 1] = last + section;
    } else {
      parts.push(section);
    }
  }
  const files = parts.map((part, index) => header(index + 1, parts.length) + part);
  const total = files.reduce((sum, file) => sum + bytes(file), 0);
  if (total > ANTIGRAVITY_RULES_TOTAL_BYTES) {
    throw new Error(
      `The short text takes ${total} bytes as Antigravity rules, and ` +
        `${ANTIGRAVITY_RULES_TOTAL_BYTES} are left beside AGENTS.md before Antigravity replaces ` +
        `whole files by pointers. Shorten .minsky/rules/always-loaded/short.md.`
    );
  }
  return files;
}

/** Files of an earlier compile that had more parts. Any other file in the folder is not ours. */
async function leftovers(
  workspacePath: string,
  expected: readonly string[],
  fs: MinskyCompileFsDeps
): Promise<string[]> {
  const dir = join(workspacePath, RULES_DIR);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
    throw error;
  }
  const found: string[] = [];
  for (const path of names.filter((name) => OWN_FILE.test(name)).map((name) => join(dir, name))) {
    if (expected.includes(path)) continue;
    const [, second] = (await fs.readFile(path, "utf-8")).split("\n");
    if (second === COMPILE_GENERATED_BANNER) found.push(path);
  }
  return found;
}

export function makeAntigravityRulesTarget(): MinskyCompileTarget {
  async function outputs(workspacePath: string, fs: MinskyCompileFsDeps) {
    const files = splitForAntigravity(await loadAntigravityShortText(workspacePath, fs));
    return files.map((content, index) => ({
      path: join(workspacePath, RULES_DIR, `minsky-${index + 1}.md`),
      content,
    }));
  }

  return {
    id: "antigravity-rules",
    displayName: "Antigravity Rules",
    // A project's own rules for Antigravity are in the same folder.
    sharedOutputDirectory: true,

    defaultOutputPath: (workspacePath) => join(workspacePath, RULES_DIR),

    async listOutputFiles(_options, workspacePath, fsDeps) {
      const files = await outputs(workspacePath, fsDeps ?? (realFs as MinskyCompileFsDeps));
      return files.map((file) => file.path);
    },

    listLeftoverFiles: (expected, _options, workspacePath, fsDeps) =>
      leftovers(workspacePath, expected, fsDeps),

    async compile(options, workspacePath, fsDeps) {
      const fs = fsDeps ?? (realFs as MinskyCompileFsDeps);
      const files = await outputs(workspacePath, fs);
      const paths = files.map((file) => file.path);
      if (!options.dryRun) {
        await fs.mkdir(join(workspacePath, RULES_DIR), { recursive: true });
        for (const { path, content } of files) await fs.writeFile(path, content, "utf-8");
        for (const path of await leftovers(workspacePath, paths, fs)) await fs.unlink?.(path);
      }
      return {
        target: "antigravity-rules",
        filesWritten: paths,
        definitionsIncluded: ["always-loaded/short.md"],
        definitionsSkipped: [],
        ...(options.dryRun
          ? {
              contentsByPath: new Map(files.map((file) => [file.path, file.content])),
              content: files.map((file) => `// ${file.path}\n${file.content}`).join("\n\n"),
            }
          : {}),
      };
    },
  };
}

export const antigravityRulesTarget = makeAntigravityRulesTarget();
