/**
 * The `eslint-custom-rules` rule must load for every file a custom lint rule covers. Its paths are
 * compared with the `files` patterns of the ESLint configuration.
 */
import { describe, expect, test } from "bun:test";
import eslintConfig from "../../eslint.config";

interface LintBlock {
  files?: string[];
  rules?: Record<string, unknown>;
}

const RULE = `${import.meta.dir}/../../.minsky/rules/eslint-custom-rules.mdc`;

const isOn = (entry: unknown): boolean => (Array.isArray(entry) ? entry[0] : entry) !== "off";

/** One file path that a `files` pattern matches, per alternative of its braces. */
function samples(pattern: string): string[] {
  const braces = /\{([^}]*)\}/.exec(pattern);
  if (braces) {
    return (braces[1] ?? "")
      .split(",")
      .flatMap((choice) => samples(pattern.replace(braces[0], choice)));
  }
  const path = pattern.replace(/\*\*$/, "x.ts").replaceAll("**/", "a/b/").replaceAll("*", "x");
  return [path];
}

describe("eslint-custom-rules paths", () => {
  test("cover every file pattern that has a custom rule switched on", async () => {
    const text = await Bun.file(RULE).text();
    const frontmatter = text.split("---")[1] ?? "";
    const globs = [...frontmatter.matchAll(/^ {2}- '(.+)'$/gm)].map(
      (m) => new Bun.Glob(m[1] ?? "")
    );

    const covered = (eslintConfig as LintBlock[])
      .filter((block) =>
        Object.entries(block.rules ?? {}).some(([id, v]) => id.startsWith("custom/") && isOn(v))
      )
      .flatMap((block) => (block.files ?? []).flatMap(samples));

    expect(covered.length).toBeGreaterThan(0);
    expect(covered.filter((path) => !globs.some((glob) => glob.match(path)))).toEqual([]);
  });
});
