/**
 * The repository's lint configuration refuses an import, in a module of the compile, of a package
 * that `packages/domain/package.json` does not declare (mt#6358).
 *
 * Runs ESLint with `eslint.config.js` itself on made-up source text, so that dropping or narrowing
 * that block fails here.
 */
import { describe, expect, test } from "bun:test";
import { ESLint } from "eslint";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const COMPILE_MODULE = "packages/domain/src/compile/made-up-module.ts";
const RULES_MODULE = "packages/domain/src/rules/made-up-module.ts";
const EXTRANEOUS = "import/no-extraneous-dependencies";
const UNRESOLVED = "import/no-unresolved";
/** A linter start reads the whole configuration and its resolver. */
const LINT_TIMEOUT_MS = 60_000;

const eslint = new ESLint({ cwd: REPO });

/** The import rules that report the module text at `path`. */
async function importRules(text, path = COMPILE_MODULE) {
  const [result] = await eslint.lintText(text, { filePath: join(REPO, path) });
  return result.messages
    .map((message) => message.ruleId)
    .filter((ruleId) => ruleId?.startsWith("import/"))
    .sort();
}

const importOf = (name) => `import value from "${name}";\nexport const used = value;\n`;

describe("the imports of the compile's modules", () => {
  test(
    "a package that is installed but not declared is refused",
    async () => {
      // `commander` is a dependency of the root package only.
      expect(await importRules(importOf("commander"))).toEqual([EXTRANEOUS]);
      expect(await importRules(importOf("commander"), RULES_MODULE)).toEqual([EXTRANEOUS]);
    },
    LINT_TIMEOUT_MS
  );

  test(
    "a made-up package that is not installed is refused",
    async () => {
      expect(await importRules(importOf("made-up-undeclared-package"))).toEqual([UNRESOLVED]);
    },
    LINT_TIMEOUT_MS
  );

  test(
    "a declared package is accepted",
    async () => {
      expect(await importRules(importOf("js-yaml"))).toEqual([]);
      expect(await importRules(importOf("gray-matter"))).toEqual([]);
    },
    LINT_TIMEOUT_MS
  );
});
