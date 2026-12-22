/**
 * mt#6011: two files that get a line from most changes to a rule or a hook, the
 * shipped-rule version list and the hook module inventory, merge without a
 * conflict. Real git in a temporary repository, because the claim is about what
 * git's merge does.
 */
/* eslint-disable custom/no-real-fs-in-tests -- git needs a real repository; a per-run mkdtemp has no fixed-path race. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { hashRuleVersion } from "../packages/domain/src/init/shipped-rule-versions";
import {
  buildShippedModule,
  buildVersionTable,
  collectShippedVersions,
  CORPUS_PATHS,
  findUnlistedReplacedVersions,
  gitIn,
  OUTPUT_PATH,
  type Git,
} from "./generate-rule-version-history";
import { GIT_REPO_LOCAL_ENV_VARS } from "./run-related-tests";

const RULES = CORPUS_PATHS[0] as string;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A rule with room for two edits that git can tell apart. */
const rule = (first: string, last: string) =>
  `# Rule\n\n${first}\n\none\n\ntwo\n\nthree\n\n${last}\n`;

function repository() {
  const root = mkdtempSync(path.join(tmpdir(), "mt6011-rules-"));
  dirs.push(root);
  // A git hook's own repository variables would point these commands elsewhere.
  const env = { ...process.env };
  for (const name of GIT_REPO_LOCAL_ENV_VARS) delete env[name];
  const git = gitIn(root, env);
  git(["init", "-q", "-b", "main"]);
  for (const [key, value] of [
    ["user.name", "test"],
    ["user.email", "test@example.invalid"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", "/dev/null"],
  ] as const) {
    git(["config", key, value]);
  }
  mkdirSync(path.join(root, RULES), { recursive: true });
  mkdirSync(path.dirname(path.join(root, OUTPUT_PATH)), { recursive: true });

  const write = (id: string, content: string) =>
    writeFileSync(path.join(root, RULES, `${id}.mdc`), content);
  const read = (file: string) => String(readFileSync(path.join(root, file), "utf-8"));
  const commit = (message: string) => {
    git(["add", "-A"]);
    git(["commit", "-q", "-m", message]);
  };
  const record = () => writeFileSync(path.join(root, OUTPUT_PATH), buildShippedModule(git));
  /** A branch as a pull request leaves it: the change, then the generator's run. */
  const branch = (name: string, id: string, content: string) => {
    git(["checkout", "-q", "-b", name, "main"]);
    write(id, content);
    commit("change the rule");
    record();
    commit("record versions");
  };
  const merge = (name: string) => {
    git(["checkout", "-q", "main"]);
    git(["merge", "-q", "--no-ff", "-m", `merge ${name}`, name]);
  };
  return { root, git, write, read, commit, record, branch, merge };
}

const table = (git: Git) => buildVersionTable(collectShippedVersions(git));

/** Main with two rules, each of which has had one earlier version. */
function mainWithHistory() {
  const repo = repository();
  repo.write("alpha", rule("first", "last"));
  repo.write("beta", rule("first", "last"));
  repo.commit("v0");
  repo.record();
  repo.commit("list");
  repo.write("alpha", rule("first v1", "last"));
  repo.write("beta", rule("first v1", "last"));
  repo.commit("v1");
  return repo;
}

describe("two branches and the version list", () => {
  test("changing one rule in different places, both merge and what they replaced is listed", () => {
    const repo = mainWithHistory();
    repo.branch("a", "alpha", rule("first by a", "last"));
    expect(findUnlistedReplacedVersions(repo.git, table(repo.git))).toEqual([]);
    repo.branch("b", "alpha", rule("first v1", "last by b"));
    expect(findUnlistedReplacedVersions(repo.git, table(repo.git))).toEqual([]);

    repo.merge("a");
    repo.merge("b"); // throws on a conflict

    const merged = repo.read(`${RULES}/alpha.mdc`);
    expect(merged).toBe(rule("first by a", "last by b"));
    const list = repo.read(OUTPUT_PATH);
    expect(list).toContain(hashRuleVersion(rule("first", "last")));
    expect(list).toContain(hashRuleVersion(rule("first v1", "last")));
    // Nobody wrote the merged text down, and nothing asks for it.
    expect(list).not.toContain(hashRuleVersion(merged));
    expect(findUnlistedReplacedVersions(repo.git, table(repo.git), "main")).toEqual([]);
  });

  test("changing two neighbouring rules, both merge", () => {
    const repo = mainWithHistory();
    repo.branch("a", "alpha", rule("first by a", "last"));
    repo.branch("b", "beta", rule("first by b", "last"));
    repo.merge("a");
    repo.merge("b");
    expect(repo.read(`${RULES}/beta.mdc`)).toBe(rule("first by b", "last"));
  });
});

describe("the check on a pull request", () => {
  test("names a changed rule whose replaced version is not listed", () => {
    const repo = mainWithHistory();
    repo.git(["checkout", "-q", "-b", "a", "main"]);
    repo.write("alpha", rule("first by a", "last"));
    repo.commit("change without recording");
    expect(findUnlistedReplacedVersions(repo.git, {})).toEqual(["alpha"]);
  });

  test("asks nothing about a rule only main changed", () => {
    const repo = mainWithHistory();
    repo.git(["branch", "a"]);
    repo.write("alpha", rule("first on main", "last"));
    repo.commit("main moves on");
    expect(findUnlistedReplacedVersions(repo.git, {}, "a")).toEqual([]);
  });
});

describe("two branches and the hook module inventory", () => {
  const INVENTORY = "docs/architecture/hook-module-inventory.md";

  test("each adding a module's row at its own place in one table, both merge", () => {
    const repo = repository();
    const page = String(readFileSync(path.join(import.meta.dir, "..", INVENTORY), "utf-8"));
    const rows = page
      .slice(page.indexOf("\n## immovable"), page.indexOf("\n## Divergence"))
      .split("\n")
      .filter((line) => line.startsWith("| `"));
    expect(rows.length).toBeGreaterThan(10);
    const added = (name: string) =>
      `| \`${name}\` | library | no decision to lift. | decides-only | plant |`;
    const file = path.join(repo.root, INVENTORY);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, page);
    repo.commit("the page");

    for (const [branch, after] of [
      ["a", rows[2]],
      ["b", rows[rows.length - 3]],
    ] as const) {
      repo.git(["checkout", "-q", "-b", branch, "main"]);
      writeFileSync(file, page.replace(`${after}\n`, `${after}\n${added(`new-${branch}.ts`)}\n`));
      repo.commit(`add new-${branch}`);
    }
    repo.merge("a");
    repo.merge("b"); // throws on a conflict

    expect(repo.read(INVENTORY)).toContain(added("new-a.ts"));
    expect(repo.read(INVENTORY)).toContain(added("new-b.ts"));
  });
});
