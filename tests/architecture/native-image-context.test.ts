/**
 * The native server image is built from a narrowed build context:
 * `docker/aot.Dockerfile.dockerignore` leaves everything out and then admits paths one by one.
 * A script the build imports, or a folder its asset staging reads, that is not admitted breaks
 * the image build and nothing else. Pull requests build the image only when they touch a path in
 * the list of `docker-build-smoke.yml`, so a path missing there means the break is first seen on
 * `main`.
 *
 * These tests read the ignore file the way Docker does and hold it against what the build needs.
 * Imports are followed through `scripts/` only: `src/` and the package sources are admitted as
 * whole trees.
 */
import { describe, expect, test } from "bun:test";
import { dirname, join, relative } from "node:path";
import { parse } from "yaml";
import { readTextFileSync } from "@minsky/shared/fs";
import {
  COPY_SOURCE_TARGETS,
  HOOK_AUTHORED_DIR,
  SKILL_AUTHORED_DIR,
} from "../../scripts/build-copy-skills";
import { BASELINE_INSTALL_FILES } from "../../packages/domain/src/setup/hook-provisioning";
import { shippedSkillNames } from "../../packages/domain/src/skills/shipped-skills";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const BUILD_ENTRY = "scripts/build-aot.ts";
const IGNORE_TEXT = readTextFileSync(join(REPO_ROOT, "docker/aot.Dockerfile.dockerignore"));

function patterns(ignoreText: string): { glob: string; admits: boolean }[] {
  return ignoreText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) =>
      line.startsWith("!") ? { glob: line.slice(1), admits: true } : { glob: line, admits: false }
    );
}

/** Docker's rule: the last pattern that matches a path, or a folder above it, decides. */
function admitted(ignoreText: string, path: string): boolean {
  const parts = path.split("/");
  const selfAndParents = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  let result = true;
  for (const { glob, admits } of patterns(ignoreText)) {
    // A lone `**` is "everything"; spelled out because glob libraries differ on dot folders.
    const matches =
      glob === "**" || selfAndParents.some((candidate) => new Bun.Glob(glob).match(candidate));
    if (matches) result = admits;
  }
  return result;
}

/** The entry and every file under `scripts/` it imports, directly or through another script. */
function scriptsOfTheBuild(entry: string): { scripts: string[]; imported: string[] } {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const scripts = new Set<string>();
  const imported = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (scripts.has(file)) continue;
    scripts.add(file);
    // The import scanner does not take a `#!` line.
    const source = readTextFileSync(join(REPO_ROOT, file)).replace(/^#!.*\n/, "\n");
    for (const { path } of transpiler.scanImports(source)) {
      if (!path.startsWith(".")) continue;
      const target = relative(REPO_ROOT, Bun.resolveSync(path, dirname(join(REPO_ROOT, file))));
      imported.add(target);
      if (target.startsWith("scripts/")) queue.push(target);
    }
  }
  return { scripts: [...scripts].sort(), imported: [...imported].sort() };
}

describe("the ignore file, read as Docker reads it", () => {
  const sample = ["**", "!scripts/build-aot.ts", "!scripts/lib/**", "**/node_modules"].join("\n");

  test("admits a named file and a folder's contents, and nothing beside them", () => {
    expect(admitted(sample, "scripts/build-aot.ts")).toBe(true);
    expect(admitted(sample, "scripts/lib/native-receipt.ts")).toBe(true);
    expect(admitted(sample, "scripts/build-other.ts")).toBe(false);
    expect(admitted(sample, ".claude/skills/example/SKILL.md")).toBe(false);
  });

  test("a later pattern takes back what an earlier one admitted", () => {
    expect(admitted(sample, "scripts/lib/node_modules/pkg/index.js")).toBe(false);
  });
});

describe("the native image's build context", () => {
  test("the image still starts its build from the script these tests follow", () => {
    const dockerfile = readTextFileSync(join(REPO_ROOT, "docker/aot.Dockerfile"));
    expect(dockerfile).toContain(`from "./${BUILD_ENTRY}"`);
  });

  test("admits every script the build imports", () => {
    const { scripts, imported } = scriptsOfTheBuild(BUILD_ENTRY);
    const leftOut = [...new Set([...scripts, ...imported])].filter(
      (file) => !admitted(IGNORE_TEXT, file)
    );
    expect(leftOut).toEqual([]);
  });

  test("admits the sources of the hooks and skills the build generates", () => {
    const leftOut = [
      ...BASELINE_INSTALL_FILES.map((file) => `${HOOK_AUTHORED_DIR}/${file}`),
      ...shippedSkillNames().flatMap((name) => [
        `${SKILL_AUTHORED_DIR}/${name}/skill.ts`,
        `${SKILL_AUTHORED_DIR}/${name}/SKILL.md`,
        `${SKILL_AUTHORED_DIR}/${name}/references/example.md`,
      ]),
    ].filter((file) => !admitted(IGNORE_TEXT, file));
    expect(shippedSkillNames().length).toBeGreaterThan(0);
    expect(leftOut).toEqual([]);
  });

  // The server's source reaches .minsky/hooks (src/domain/calibration/swept-entries.ts, through
  // scripts/lib/), and the native compile type-checks every file it finds there. A hook source
  // in the build context is therefore one more file whose type error stops the image build.
  test("admits no hook source beside the ones the staging embeds", () => {
    const hookGlobs = patterns(IGNORE_TEXT)
      .filter((pattern) => pattern.admits && pattern.glob.startsWith(`${HOOK_AUTHORED_DIR}/`))
      .map((pattern) => pattern.glob);
    expect(hookGlobs.sort()).toEqual(
      BASELINE_INSTALL_FILES.map((file) => `${HOOK_AUTHORED_DIR}/${file}`).sort()
    );
  });

  test("does not admit the generated folders, so the image shows that the build generates", () => {
    const admittedOutputs = COPY_SOURCE_TARGETS.map(({ output }) => `${output}/example.ts`).filter(
      (file) => admitted(IGNORE_TEXT, file)
    );
    expect(admittedOutputs).toEqual([]);
  });
});

describe("the pull-request check that builds the image", () => {
  test("runs for every path the ignore file admits", () => {
    const workflow = parse(
      readTextFileSync(join(REPO_ROOT, ".github/workflows/docker-build-smoke.yml"))
    ) as { on: { pull_request: { paths: string[] } } };
    const watched = workflow.on.pull_request.paths;
    const unwatched = patterns(IGNORE_TEXT)
      .filter((pattern) => pattern.admits)
      .map((pattern) => pattern.glob)
      // Watched when the list names it, names a path it matches, or covers it with a wider glob.
      .filter(
        (glob) =>
          !watched.some(
            (path) =>
              path === glob || new Bun.Glob(glob).match(path) || new Bun.Glob(path).match(glob)
          )
      );
    expect(unwatched).toEqual([]);
  });
});
