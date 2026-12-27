#!/usr/bin/env bun
/**
 * Writes `packages/domain/src/init/rule-version-history.generated.ts`: a hash of
 * every content each product corpus rule has had on `main` (mt#5874).
 *
 * Run it after changing a rule in `packages/domain/src/rules/corpus/`. It needs
 * full history and refuses a shallow clone.
 *
 * ## A branch's own new text is never listed (mt#6011)
 *
 * The working tree is not read. A branch records what was already on `main`, so
 * two branches that change the same rule add the same lines and merge cleanly,
 * and the merged text, which neither of them wrote, needs no entry: the current
 * text counts as shipped by being current. `--check [ref]` is what CI runs on a
 * pull request: each commit of the branch that changes a rule must have the
 * version it replaced listed, when that version was on `main`. Commits are
 * asked one by one, not the branch's merge base with `main`: an update from
 * `main` moves that base, and would turn a green branch red over another pull
 * request's text.
 *
 * A version that was on `main` only between two merges is added by the next
 * change to any shipped rule, which runs this script. There is no time limit on
 * that. Until then a project holding exactly that version is told it has local
 * edits and keeps its file.
 *
 * Only the corpus folder counts as shipped. A content that was only ever in
 * this repository's `.minsky/rules/` was never installed anywhere by `init`.
 */

import { execFileSync } from "child_process";
import { writeFileSync } from "fs";
import path from "path";

import { CORPUS_RULE_VERSIONS } from "../packages/domain/src/init/rule-version-history.generated";
import {
  GENERATE_VERSIONS_COMMAND,
  hashRuleVersion,
  isShippedRuleVersion,
  type RuleVersionTable,
} from "../packages/domain/src/init/shipped-rule-versions";

/** Every path the corpus folder has had. Add the old one if it ever moves. */
export const CORPUS_PATHS = ["packages/domain/src/rules/corpus"];
/** Both, so a stale `origin/main` cannot hide a version the local `main` has. */
export const MAIN_REFS = ["origin/main", "main"];
export const OUTPUT_PATH = "packages/domain/src/init/rule-version-history.generated.ts";

export type Git = (args: string[]) => string;

export interface RuleVersion {
  id: string;
  raw: string;
}

function refExists(git: Git, ref: string): boolean {
  try {
    git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    // intentional-swallow: `rev-parse --verify` fails exactly when the ref is absent
    return false;
  }
}

export function gitIn(root: string, env: NodeJS.ProcessEnv = process.env): Git {
  return (args) =>
    execFileSync("git", args, {
      cwd: root,
      env,
      encoding: "utf-8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
}

/** The refs for `main` that exist here. Refuses a clone without the history. */
function mainRefs(git: Git): string[] {
  if (git(["rev-parse", "--is-shallow-repository"]).trim() !== "false") {
    throw new Error("This clone is shallow. Run `git fetch --unshallow`, then run this again.");
  }
  const refs = MAIN_REFS.filter((ref) => refExists(git, ref));
  if (refs.length === 0) {
    throw new Error(`Cannot find main (tried ${MAIN_REFS.join(", ")}). Fetch it first.`);
  }
  return refs;
}

/** The rule files in the corpus folder of one commit. */
function rulesAt(git: Git, commit: string, dir: string): Array<{ id: string; blob: string }> {
  return git(["ls-tree", commit, `${dir}/`])
    .split("\n")
    .flatMap((line) => {
      const match = /^\d+ blob (\S+)\t(.+)\.mdc$/.exec(line);
      if (!match) return [];
      const [, blob = "", file = ""] = match;
      return [{ id: path.basename(file), blob }];
    });
}

/** Each rule content that was ever at the tip of `main` in the corpus folder. */
export function collectShippedVersions(git: Git): RuleVersion[] {
  const refs = mainRefs(git);
  const seen = new Set<string>();
  const versions: RuleVersion[] = [];
  for (const ref of refs) {
    for (const dir of CORPUS_PATHS) {
      // First parent only: a commit inside a merged branch was never on main.
      const commits = git(["log", "--first-parent", "--format=%H", ref, "--", dir]);
      for (const commit of commits.split("\n").filter(Boolean)) {
        for (const { id, blob } of rulesAt(git, commit, dir)) {
          if (seen.has(`${id} ${blob}`)) continue;
          seen.add(`${id} ${blob}`);
          versions.push({ id, raw: git(["cat-file", "blob", blob]) });
        }
      }
    }
  }
  return versions;
}

/** Rule id to its distinct version hashes, both sorted so the output is stable. */
export function buildVersionTable(versions: ReadonlyArray<RuleVersion>): Record<string, string[]> {
  const byId = new Map<string, Set<string>>();
  for (const { id, raw } of versions) {
    byId.set(id, (byId.get(id) ?? new Set<string>()).add(hashRuleVersion(raw)));
  }
  return Object.fromEntries(
    [...byId.keys()].sort().map((id) => [id, [...(byId.get(id) ?? [])].sort()])
  );
}

/**
 * The generated module. One hash to a line, whatever the line would hold, so two
 * branches that add different hashes change different lines. `prettier-ignore`
 * keeps Prettier from joining them.
 */
export function renderVersionModule(table: Record<string, string[]>): string {
  const entries = Object.entries(table).flatMap(([id, hashes]) => {
    const key = /^[a-z_$][\w$]*$/i.test(id) ? id : `"${id}"`;
    return [`  ${key}: [`, ...hashes.map((hash) => `    "${hash}",`), "  ],"];
  });
  return [
    "/**",
    ` * Generated by \`${GENERATE_VERSIONS_COMMAND}\`. Do not edit by hand.`,
    " *",
    " * Rule id to a hash of every content each rule has had on `main`. The current",
    " * content need not be listed. See `./shipped-rule-versions.ts`.",
    " */",
    "",
    "// prettier-ignore",
    "export const CORPUS_RULE_VERSIONS: Readonly<Record<string, readonly string[]>> = {",
    ...entries,
    "};",
    "",
  ].join("\n");
}

/** What the script writes: `main`'s versions, never the working tree's. */
export function buildShippedModule(git: Git): string {
  return renderVersionModule(buildVersionTable(collectShippedVersions(git)));
}

/**
 * Rules whose replaced version is not listed, asking each of `head`'s own
 * commits about the text it had in front of it. Text that was never on `main`,
 * such as the branch's own earlier draft, is not asked for. Neither are merge
 * commits, so an update from `main` adds no requirement.
 */
export function findUnlistedReplacedVersions(
  git: Git,
  versions: RuleVersionTable,
  head = "HEAD"
): string[] {
  const [main = "main"] = mainRefs(git);
  const onMain = buildVersionTable(collectShippedVersions(git));
  const range = ["--first-parent", "--no-merges", "--parents", head, `^${main}`];
  const missing = new Set<string>();
  for (const line of git(["rev-list", ...range]).split("\n")) {
    const [commit, parent] = line.split(" ");
    if (!commit || !parent) continue;
    for (const dir of CORPUS_PATHS) {
      const after = new Map(rulesAt(git, commit, dir).map((r) => [r.id, r.blob]));
      for (const { id, blob } of rulesAt(git, parent, dir)) {
        const changed = after.get(id);
        if (changed === undefined || changed === blob) continue;
        const before = git(["cat-file", "blob", blob]);
        if (hashRuleVersion(git(["cat-file", "blob", changed])) === hashRuleVersion(before)) {
          continue;
        }
        if (!isShippedRuleVersion(id, before, onMain)) continue;
        if (!isShippedRuleVersion(id, before, versions)) missing.add(id);
      }
    }
  }
  return [...missing].sort();
}

function main(argv: string[]): void {
  const root = path.resolve(import.meta.dir, "..");
  const git = gitIn(root);
  if (argv[0] === "--check") {
    const missing = findUnlistedReplacedVersions(git, CORPUS_RULE_VERSIONS, argv[1] || "HEAD");
    if (missing.length === 0) {
      process.stdout.write("Every replaced rule version is listed.\n");
      return;
    }
    process.stderr.write(
      `The version a change replaces is not listed for: ${missing.join(", ")}. ` +
        `Fetch main, run \`${GENERATE_VERSIONS_COMMAND}\` and commit the result, or projects ` +
        `that have the replaced version will be told their copy was edited.\n`
    );
    process.exitCode = 1;
    return;
  }
  writeFileSync(path.join(root, OUTPUT_PATH), buildShippedModule(git));
  process.stdout.write(`Wrote ${OUTPUT_PATH}.\n`);
}

if (import.meta.main) main(process.argv.slice(2));
