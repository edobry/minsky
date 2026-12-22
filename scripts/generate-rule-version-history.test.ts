import { describe, expect, it } from "bun:test";

import { hashRuleVersion } from "../packages/domain/src/init/shipped-rule-versions";
import {
  buildVersionTable,
  collectShippedVersions,
  renderVersionModule,
  type Git,
} from "./generate-rule-version-history";

const DIR = "packages/domain/src/rules/corpus";
const BLOBS: Record<string, string> = { b1: "one\n", b2: "two\n", b3: "gone\n" };

/** Two commits on `origin/main`; the newer one changes `a` and deletes `removed`. */
function fakeGit(overrides: { shallow?: boolean; refs?: string[] } = {}): Git {
  const refs = overrides.refs ?? ["origin/main"];
  const trees: Record<string, string> = {
    new: `100644 blob b2\t${DIR}/a.mdc\n100644 blob b1\t${DIR}/notes.txt\n`,
    old: `100644 blob b1\t${DIR}/a.mdc\n100644 blob b3\t${DIR}/removed.mdc\n`,
  };
  return (args) => {
    const [command] = args;
    if (command === "rev-parse" && args[1] === "--is-shallow-repository") {
      return `${overrides.shallow === true}\n`;
    }
    if (command === "rev-parse") {
      if (refs.includes(String(args.at(-1)).replace("^{commit}", ""))) return "sha\n";
      throw new Error("unknown ref");
    }
    if (command === "log") {
      if (!args.includes("--first-parent")) throw new Error("must follow main only");
      return "new\nold\n";
    }
    if (command === "ls-tree") return trees[String(args[1])] ?? "";
    if (command === "cat-file") return BLOBS[String(args[2])] ?? "";
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

describe("collectShippedVersions", () => {
  it("takes every version of every rule on main, deleted rules included", () => {
    const found = collectShippedVersions(fakeGit()).map((v) => `${v.id}:${v.raw.trim()}`);
    expect(found.sort()).toEqual(["a:one", "a:two", "removed:gone"]);
  });

  it("refuses a shallow clone, which would drop versions", () => {
    expect(() => collectShippedVersions(fakeGit({ shallow: true }))).toThrow("shallow");
  });

  it("refuses when it cannot find main", () => {
    expect(() => collectShippedVersions(fakeGit({ refs: [] }))).toThrow("main");
  });
});

describe("the generated module", () => {
  const table = buildVersionTable([
    { id: "b-rule", raw: "x\r\n" },
    { id: "a", raw: "x\n" },
    { id: "a", raw: "y\n" },
    { id: "a", raw: "x" },
  ]);

  it("records each distinct version once, ids and hashes sorted", () => {
    expect(Object.keys(table)).toEqual(["a", "b-rule"]);
    expect(table.a).toEqual([hashRuleVersion("x\n"), hashRuleVersion("y\n")].sort());
  });

  it("renders a module that says how to regenerate it", () => {
    const text = renderVersionModule(table);
    expect(text).toContain("bun scripts/generate-rule-version-history.ts");
    expect(text).toContain('  "b-rule": [');
    expect(text).toContain("  a: [");
  });
});
