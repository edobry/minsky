/**
 * Emit the shipped skills next to the bundle, and generate the two folders the builds copy from.
 * Part of `bun run build` (`build.ts`) and of the native asset staging.
 *
 * `resolveSkillCorpusDir()` (packages/domain/src/skills/corpus.ts) looks for
 * `./skills/corpus` beside the compiled module first. This script is what puts
 * it there, the way `build-copy-hooks.ts` does for the hooks `init` installs.
 *
 * The names come from `SHIPPED_SKILLS`, the single list of what ships, so
 * adding a skill there ships it. The files are copied from `.claude/skills/`,
 * the COMPILED form: half of the shipped skills are `skill.ts` sources that only
 * load inside this repository. Only what the compile step emits for a skill is
 * copied: `SKILL.md` and `references/*.md`.
 *
 * Throws if a shipped skill is missing. A silent skip would ship rules that
 * name a skill the project then does not get.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
// By path, and a file with built-in imports only: the native image has no git hooks installed
// and admits `packages/domain/src/**` as a tree.
import {
  COMPILE_REPORT_FILE_ENV,
  MANUAL_COMPILE_COMMAND,
  describeSkippedSource,
  parseCompileReport,
  runProcess,
  type ReportFiles,
  type RunProcess,
} from "../packages/domain/src/compile/run-checkout-compile";
import { SKILL_MAIN_FILE, SKILL_REFERENCES_DIR } from "../packages/domain/src/skills/corpus";
import { shippedSkillNames } from "../packages/domain/src/skills/shipped-skills";

/**
 * Where the compiled skills are read from, relative to the repository root. The folder is
 * generated: `generateCopySources` writes it before a build copies from it.
 */
export const SKILL_SOURCE_DIR = ".claude/skills";

/** Where the compiled hooks are read from, relative to the repository root. Generated as well. */
export const HOOK_SOURCE_DIR = ".claude/hooks";

/** Where the hooks are written by hand, relative to the repository root. */
export const HOOK_AUTHORED_DIR = ".minsky/hooks";

/** Where the skills are written by hand, relative to the repository root. */
export const SKILL_AUTHORED_DIR = ".minsky/skills";

/**
 * The compile targets that write the two generated folders, each with the folder of `.minsky/`
 * it reads. A build that runs from a narrowed copy of the repository has to admit the sources:
 * the native image's ignore file does, and a test holds the two together.
 */
export const COPY_SOURCE_TARGETS = [
  { target: "claude-hooks", sources: HOOK_AUTHORED_DIR, output: HOOK_SOURCE_DIR },
  { target: "claude-skills", sources: SKILL_AUTHORED_DIR, output: SKILL_SOURCE_DIR },
] as const;

/**
 * The limit of one target's compile. The same as the compile an install runs
 * (`PREPARE_COMPILE_LIMIT_MS` in `src/hooks/compile-after-move.ts`), which is where it is derived:
 * a tenth of the install around it. A build step is bounded by nothing shorter (10 minutes for
 * the bundle and for the native compile).
 */
export const GENERATE_LIMIT_MS = 60_000;

const OUTPUT_TAIL_LINES = 20;

const reportFiles: ReportFiles = {
  reserve: () => join(mkdtempSync(join(tmpdir(), "build-generate-")), "report.json"),
  read: (path) => (existsSync(path) ? readFileSync(path, "utf-8") : null),
  release: (path) => rmSync(dirname(path), { recursive: true, force: true }),
};

/**
 * The file system's own time, in `repoRoot`, at this moment: the modification time of a folder
 * made there and removed again. Read from the same file system as the generated folders and not
 * from the process's clock, so that it compares with a file's time whatever that file system
 * rounds to.
 */
function fileSystemNow(repoRoot: string): number {
  const marker = mkdtempSync(join(repoRoot, ".minsky-generate-"));
  try {
    return statSync(marker).mtimeMs;
  } finally {
    rmdirSync(marker);
  }
}

export interface GenerateDeps {
  run?: RunProcess;
  reports?: ReportFiles;
  /** The bun that runs the compile. The native image build passes its own. */
  bunPath?: string;
  /** The file system's time before the first compile. A test passes its own. */
  now?: (repoRoot: string) => number;
}

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n");
}

/**
 * Writes `.claude/hooks` and `.claude/skills` in `repoRoot` from their sources under `.minsky/`,
 * with the checkout's own command line, one compile per target. A build calls this before it
 * copies from those folders, so it does not depend on a compile that ran earlier (the install's
 * `prepare` script does not run where scripts are ignored, as in the native image).
 *
 * Only these two targets: the builds read nothing else that is generated, and a rule source that
 * cannot be read then does not stand in the way of a build.
 *
 * In place, not into a folder of the build's own: the two targets write only to those folders
 * (the command line's `--output` does not move them). They are the files every compile of this
 * checkout rewrites, with the same bytes while the sources are the same. A compile that is
 * stopped half way can leave one file half written, as any compile can; the next compile
 * writes it again.
 *
 * Throws when a compile fails, and when it left a source out. The compile exits 0 also after
 * leaving out a source it could not read, so its report is read (the protocol of
 * `run-checkout-compile.ts`), and the message names each source. A compile that wrote no report
 * throws too: it is this checkout's own command line, which always writes one, so without it
 * nothing says that every source was read.
 *
 * Returns the file system's time from before the first compile. The compile does not report a
 * source that is gone, or one in a folder it cannot list, and it removes no file. A file of an
 * earlier compile would then be copied as if it were current. So the copies take this time and
 * refuse a file that is older: every compile writes every file it generates, changed or not.
 */
export function generateCopySources(repoRoot: string, deps: GenerateDeps = {}): number {
  const run = deps.run ?? runProcess;
  const reports = deps.reports ?? reportFiles;
  const [, ...compile] = MANUAL_COMPILE_COMMAND.split(" ");
  const startedAt = (deps.now ?? fileSystemNow)(repoRoot);
  for (const { target, sources, output } of COPY_SOURCE_TARGETS) {
    const what = `Generating ${output} from ${sources} (compile target ${target})`;
    const reportPath = reports.reserve();
    if (!reportPath) throw new Error(`${what}: no place for the compile's report`);
    try {
      const ended = run(deps.bunPath ?? process.execPath, [...compile, "--target", target], {
        cwd: repoRoot,
        timeout: GENERATE_LIMIT_MS,
        env: { [COMPILE_REPORT_FILE_ENV]: reportPath },
      });
      if (ended.error || ended.status !== 0) {
        const how = ended.error
          ? ended.error.message
          : ended.status === null
            ? `signal ${ended.signal}`
            : `exit code ${ended.status}`;
        const tail = lastLines(`${ended.stdout}\n${ended.stderr}`);
        throw new Error(`${what} failed (${how})${tail ? `:\n${tail}` : ""}`, {
          cause: ended.error,
        });
      }
      const text = reports.read(reportPath);
      const report = text === null ? null : parseCompileReport(text);
      if (!report) {
        throw new Error(
          `${what} wrote no report, so whether a source was left out is unknown. ` +
            `Run it by hand: ${MANUAL_COMPILE_COMMAND} --target ${target}`
        );
      }
      if (report.skippedSources.length > 0) {
        throw new Error(
          `${what} left out ${report.skippedSources.length} source(s) that cannot be read: ` +
            `${report.skippedSources.map(describeSkippedSource).join("; ")}. ` +
            `Repair each source, then build again`
        );
      }
      console.log(`Generated ${output} from ${sources}`);
    } finally {
      reports.release(reportPath);
    }
  }
  return startedAt;
}

/**
 * Whether the file was written at or after `since`. Without `since` nothing is asked: a caller
 * that did not compile itself (the check of the packed tarball) takes the files as they are.
 */
export function isWrittenSince(path: string, since: number | undefined): boolean {
  return since === undefined || statSync(path).mtimeMs >= since;
}

/** Whether nothing is at the path. A path that cannot be looked at counts as something. */
function isGone(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/** The end of an error about a generated file this build's compile did not write. */
export function notGeneratedBy(generated: string, source: string): string {
  return (
    `was not generated by this build: ${generated} is from an earlier compile. ` +
    `Its source ${source} is missing or cannot be read`
  );
}

/**
 * Copy every shipped skill into `outDir`; returns the files written, relative to it.
 *
 * With `writtenSince` (the time `generateCopySources` returns) a file that is older is not
 * copied. For `SKILL.md` that is an error naming the skill's source folder. A reference file
 * whose source is gone is left out, with or without `writtenSince`: the source was removed, and
 * the compile does not remove what it generated from it earlier. An older reference file whose
 * source is there, or cannot be looked at, is an error.
 */
export function copySkills(repoRoot: string, outDir: string, writtenSince?: number): string[] {
  const sourceDir = join(repoRoot, SKILL_SOURCE_DIR);
  const written: string[] = [];
  for (const name of shippedSkillNames()) {
    const authored = `${SKILL_AUTHORED_DIR}/${name}`;
    const main = join(sourceDir, name, SKILL_MAIN_FILE);
    if (!existsSync(main)) {
      throw new Error(
        `Shipped skill "${name}" is not compiled: ${main} is missing. ` +
          `Its source is ${authored}/ (skill.ts or SKILL.md)`
      );
    }
    if (!isWrittenSince(main, writtenSince)) {
      throw new Error(
        `Shipped skill "${name}" ${notGeneratedBy(main, `${authored}/ (skill.ts or SKILL.md)`)}`
      );
    }
    mkdirSync(join(outDir, name), { recursive: true });
    copyFileSync(main, join(outDir, name, SKILL_MAIN_FILE));
    written.push(join(name, SKILL_MAIN_FILE));

    const references = join(sourceDir, name, SKILL_REFERENCES_DIR);
    if (!existsSync(references)) continue;
    for (const entry of readdirSync(references)
      .filter((e) => e.endsWith(".md"))
      .sort()) {
      const authoredReference = `${authored}/${SKILL_REFERENCES_DIR}/${entry}`;
      if (isGone(join(repoRoot, authoredReference))) continue;
      const generated = join(references, entry);
      if (!isWrittenSince(generated, writtenSince)) {
        throw new Error(
          `Reference file ${entry} of shipped skill "${name}" ` +
            `${notGeneratedBy(generated, authoredReference)}`
        );
      }
      mkdirSync(join(outDir, name, SKILL_REFERENCES_DIR), { recursive: true });
      copyFileSync(generated, join(outDir, name, SKILL_REFERENCES_DIR, entry));
      written.push(join(name, SKILL_REFERENCES_DIR, entry));
    }
  }
  return written;
}
