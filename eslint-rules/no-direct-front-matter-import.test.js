/**
 * A direct import of gray-matter fails lint (mt#6372). Run through the repository's own
 * configuration, so this also shows that the rule is registered and on.
 */
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { ESLint } from "eslint";

const REPO = resolve(import.meta.dir, "..");
const RULE = "custom/no-direct-front-matter-import";
const eslint = new ESLint({ cwd: REPO });
const A_SCRIPT = "scripts/made-up.ts";

/** The first run loads the whole configuration. */
const TIMEOUT_MS = 60_000;

async function refusals(code, path) {
  const [result] = await eslint.lintText(code, { filePath: join(REPO, path) });
  return result.messages.filter((message) => message.ruleId === RULE);
}

const DIRECT = [
  'import matter from "gray-matter";\nexport const parsed = matter("");\n',
  'import * as matter from "gray-matter";\nexport const parsed = matter;\n',
  'import type matter from "gray-matter";\nexport type Parsed = matter.GrayMatterFile<string>;\n',
  'export { default } from "gray-matter";\n',
  'export * from "gray-matter/lib/engines";\n',
  'export const loaded = await import("gray-matter");\n',
  "export const loaded = await import(`gray-matter`);\n",
  'export const loaded = require("gray-matter/index.js");\n',
  'import matter = require("gray-matter");\nexport const parsed = matter;\n',
  'export type Loaded = typeof import("gray-matter");\n',
];

const MADE_UP_FILES = [
  "packages/domain/src/made-up.ts",
  "packages/domain/src/made-up.test.ts",
  A_SCRIPT,
  "services/reviewer/src/made-up.ts",
  "tests/made-up.ts",
  "src/made-up.ts",
  "src/cockpit/web/made-up.tsx",
];

describe(RULE, () => {
  test(
    "refuses every way of importing the package",
    async () => {
      for (const code of DIRECT) {
        expect({ code, count: (await refusals(code, A_SCRIPT)).length }).toEqual({
          code,
          count: 1,
        });
      }
    },
    TIMEOUT_MS
  );

  test(
    "refuses it in source, scripts, services and tests",
    async () => {
      for (const path of MADE_UP_FILES) {
        expect({ path, count: (await refusals(DIRECT[0], path)).length }).toEqual({
          path,
          count: 1,
        });
      }
    },
    TIMEOUT_MS
  );

  test(
    "allows the wrapper, its test, and an import of the wrapper",
    async () => {
      for (const path of [
        "packages/domain/src/text/front-matter.ts",
        "packages/domain/src/text/front-matter.test.ts",
      ]) {
        expect(await refusals(DIRECT[0], path)).toEqual([]);
      }
      const wrapped = 'export { parseFrontMatter } from "@minsky/domain/text/front-matter";\n';
      expect(await refusals(wrapped, A_SCRIPT)).toEqual([]);
    },
    TIMEOUT_MS
  );
});
