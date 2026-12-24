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
  rmSync,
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

/**
 * The compile targets that write the two folders above, each with the folder of `.minsky/` it
 * reads. A build that runs from a narrowed copy of the repository has to admit these source
 * folders: the native image's ignore file does, and a test holds the two together.
 */
export const COPY_SOURCE_TARGETS = [
  { target: "claude-hooks", sources: ".minsky/hooks", output: HOOK_SOURCE_DIR },
  { target: "claude-skills", sources: ".minsky/skills", output: SKILL_SOURCE_DIR },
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

export interface GenerateDeps {
  run?: RunProcess;
  reports?: ReportFiles;
  /** The bun that runs the compile. The native image build passes its own. */
  bunPath?: string;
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
 * Throws when a compile fails, and when it left a source out. The compile exits 0 also after
 * leaving out a source it could not read, so its report is read (the protocol of
 * `run-checkout-compile.ts`), and the message names each source. A compile that wrote no report
 * throws too: it is this checkout's own command line, which always writes one, so without it
 * nothing says that every source was read.
 */
export function generateCopySources(repoRoot: string, deps: GenerateDeps = {}): void {
  const run = deps.run ?? runProcess;
  const reports = deps.reports ?? reportFiles;
  const [, ...compile] = MANUAL_COMPILE_COMMAND.split(" ");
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
}

/** Copy every shipped skill into `outDir`; returns the files written, relative to it. */
export function copySkills(repoRoot: string, outDir: string): string[] {
  const sourceDir = join(repoRoot, SKILL_SOURCE_DIR);
  const written: string[] = [];
  for (const name of shippedSkillNames()) {
    const main = join(sourceDir, name, SKILL_MAIN_FILE);
    if (!existsSync(main)) throw new Error(`Shipped skill is not compiled: ${main}`);
    mkdirSync(join(outDir, name), { recursive: true });
    copyFileSync(main, join(outDir, name, SKILL_MAIN_FILE));
    written.push(join(name, SKILL_MAIN_FILE));

    const references = join(sourceDir, name, SKILL_REFERENCES_DIR);
    if (!existsSync(references)) continue;
    mkdirSync(join(outDir, name, SKILL_REFERENCES_DIR), { recursive: true });
    for (const entry of readdirSync(references)
      .filter((e) => e.endsWith(".md"))
      .sort()) {
      copyFileSync(join(references, entry), join(outDir, name, SKILL_REFERENCES_DIR, entry));
      written.push(join(name, SKILL_REFERENCES_DIR, entry));
    }
  }
  return written;
}
