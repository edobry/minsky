/**
 * The repository's lint configuration refuses an import, in a module of the domain package or one
 * the compile loads, of a package that its `package.json` does not declare (mt#6358, mt#6369).
 *
 * Runs ESLint with `eslint.config.js` itself on made-up source text, so that dropping or narrowing
 * that block fails here.
 */
import { describe, expect, test } from "bun:test";
import { ESLint } from "eslint";
import { existsSync, readFileSync, statSync } from "fs";
import { dirname, join, relative, resolve } from "path";

const REPO = join(import.meta.dir, "..");
const COMPILE_MODULE = "packages/domain/src/compile/made-up-module.ts";
const RULES_MODULE = "packages/domain/src/rules/made-up-module.ts";
/** A module of the domain package that loading the compile does not load. */
const DOMAIN_MODULE = "packages/domain/src/session/made-up-module.ts";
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

describe("the imports of the domain package's other modules", () => {
  test(
    "a package that is installed but not declared is refused",
    async () => {
      expect(await importRules(importOf("commander"), DOMAIN_MODULE)).toEqual([EXTRANEOUS]);
    },
    LINT_TIMEOUT_MS
  );

  test(
    "a declared package is accepted",
    async () => {
      expect(await importRules(importOf("drizzle-orm"), DOMAIN_MODULE)).toEqual([]);
    },
    LINT_TIMEOUT_MS
  );
});

const RULE = "import/no-extraneous-dependencies";

const asFile = (path) =>
  [path, `${path}.ts`, join(path, "index.ts")].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile()
  );

/** The repository's modules that loading the compile loads: imports followed from its entry. */
function loadedByTheCompile() {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const queue = [join(REPO, "packages/domain/src/compile/compile.ts")];
  const seen = new Set();
  while (queue.length > 0) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    for (const { path: name } of transpiler.scanImports(readFileSync(path, "utf-8"))) {
      const [scope, pkg, ...rest] = name.split("/");
      let next;
      if (name.startsWith(".")) next = resolve(dirname(path), name);
      else if (scope === "@minsky") next = join(REPO, "packages", pkg, "src", ...rest);
      else continue;
      const file = asFile(next);
      if (!file) throw new Error(`cannot follow ${name} from ${path}`);
      queue.push(file);
    }
  }
  return [...seen];
}

describe("the check covers what the compile loads", () => {
  test("every module of the load set is held to its own package's declarations", async () => {
    const loaded = loadedByTheCompile();
    // A walk that stopped early would pass for nothing.
    expect(loaded.map((path) => relative(REPO, path))).toContain("packages/shared/src/logger.ts");

    const uncovered = [];
    for (const path of loaded) {
      const config = await eslint.calculateConfigForFile(path);
      const [severity, options] = config.rules[RULE] ?? [];
      const own = join(REPO, ...relative(REPO, path).split("/").slice(0, 2));
      if (severity !== 2 || options?.packageDir?.map((dir) => resolve(dir))[0] !== own) {
        uncovered.push(relative(REPO, path));
      }
    }
    expect(uncovered).toEqual([]);
  });
});
