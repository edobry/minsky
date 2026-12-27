import { describe, expect, test } from "bun:test";
import { FakeCheckout } from "./fake-checkout";
import {
  countComputedLoads,
  findLoadedFiles,
  findLoadedFilesInSlices,
  matchesData,
  type CheckoutReader,
  type LoadSpec,
} from "./loaded-files";

const ENTRY = "src/main.ts";
const DOMAIN_FILE = "packages/domain/src/a.ts";
const DOMAIN_MANIFEST = "packages/domain/package.json";

function load(files: Record<string, string>, spec: Partial<LoadSpec> = {}) {
  return findLoadedFiles(new FakeCheckout(files), { entries: [ENTRY], ...spec });
}

const sorted = (paths: Iterable<string>) => [...paths].sort();

describe("findLoadedFiles", () => {
  test("follows static and dynamic imports, re-exports and require, however deep", () => {
    const loaded = load({
      [ENTRY]: `#!/usr/bin/env bun
        import { a } from "./a";
        export * from "./star";
        const lazy = await import("./lazy");
        const old = require("./old.cjs");
        import data from "./data.json" with { type: "json" };`,
      "src/a.ts": `import { b } from "../lib/b";`,
      "lib/b.ts": `export const b = 1;`,
      "src/star/index.ts": "",
      "src/lazy.tsx": `import "./behind-lazy";`,
      "src/behind-lazy.ts": "",
      "src/old.cjs": "",
      "src/data.json": "{}",
      "src/unrelated.ts": `import "./a";`,
      "src/a.test.ts": `import "./a";`,
    });
    expect(loaded.gaps).toEqual([]);
    expect(sorted(loaded.files)).toEqual([
      "lib/b.ts",
      "src/a.ts",
      "src/behind-lazy.ts",
      "src/data.json",
      "src/lazy.tsx",
      ENTRY,
      "src/old.cjs",
      "src/star/index.ts",
    ]);
  });

  test("a type is not loaded", () => {
    const loaded = load({
      [ENTRY]: `import type { T } from "./types";
        import { type U } from "./more-types";
        type V = import("./inline-types").V;`,
      "src/types.ts": "",
      "src/more-types.ts": "",
      "src/inline-types.ts": "",
    });
    expect(loaded.files.has("src/types.ts")).toBe(false);
    expect(loaded.files.has("src/inline-types.ts")).toBe(false);
    expect(loaded.gaps).toEqual([]);
  });

  test("resolves workspace packages through their exports, and leaves npm packages alone", () => {
    const loaded = load({
      [ENTRY]: `import "@minsky/domain/tasks/service";
        import "@minsky/domain/session";
        import "@minsky/shared";
        import "drizzle-orm";
        import "node:fs";`,
      [DOMAIN_MANIFEST]: JSON.stringify({
        name: "@minsky/domain",
        exports: { "./session": "./src/session/index.ts", "./*": "./src/*.ts" },
      }),
      "packages/domain/src/tasks/service.ts": "",
      "packages/domain/src/session/index.ts": "",
      "packages/shared/package.json": JSON.stringify({
        name: "@minsky/shared",
        exports: { ".": "./src/index.ts" },
      }),
      "packages/shared/src/index.ts": "",
    });
    expect(loaded.gaps).toEqual([]);
    expect(loaded.files).toContain("packages/domain/src/tasks/service.ts");
    expect(loaded.files).toContain("packages/domain/src/session/index.ts");
    expect(loaded.files).toContain("packages/shared/src/index.ts");
  });

  test("counts the package.json and tsconfig.json that govern a loaded file", () => {
    const loaded = load(
      {
        [DOMAIN_FILE]: "",
        [DOMAIN_MANIFEST]: `{"name":"@minsky/domain"}`,
        "packages/domain/tsconfig.json": `{ // comments are allowed here
          "extends": "../../tsconfig.json" }`,
        "tsconfig.json": "{}",
        "package.json": "{}",
        "packages/other/package.json": "{}",
      },
      { entries: [DOMAIN_FILE] }
    );
    expect(sorted(loaded.files)).toEqual([
      DOMAIN_MANIFEST,
      DOMAIN_FILE,
      "packages/domain/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  test("an import that can mean two files counts both, and names what else it would accept", () => {
    const loaded = load({ [ENTRY]: `import "./a";`, "src/a.ts": "", "src/a/index.ts": "" });
    expect(loaded.files).toContain("src/a.ts");
    expect(loaded.files).toContain("src/a/index.ts");
    // Added later, it would be loaded instead, although main.ts does not change.
    expect(loaded.alternatives).toContain("src/a.tsx");
  });

  test("a dynamic import the process never reaches can be left out", () => {
    const files = {
      [ENTRY]: `const { run } = await import("./other"); import "./used";`,
      "src/other.ts": "",
      "src/used.ts": "",
    };
    const loaded = load(files, { skipDynamicImport: (_from, to) => to === "./other" });
    expect(loaded.files).not.toContain("src/other.ts");
    expect(loaded.files).toContain("src/used.ts");
  });

  test("the walk in slices gives the same answer", async () => {
    const checkout = new FakeCheckout({ [ENTRY]: `import "./a";`, "src/a.ts": `import "./gone";` });
    const spec = { entries: [ENTRY] };
    expect(await findLoadedFilesInSlices(checkout, spec)).toEqual(findLoadedFiles(checkout, spec));
  });
});

describe("what cannot be followed is a gap", () => {
  const gapsOf = (files: Record<string, string>, spec: Partial<LoadSpec> = {}) =>
    load(files, spec).gaps;

  test("a missing start file, an import that leads nowhere, an unknown package of our own", () => {
    expect(gapsOf({})).toEqual([`${ENTRY}: a start file that does not exist`]);
    expect(gapsOf({ [ENTRY]: `import "./gone";` })).toEqual([
      `${ENTRY}: its import of ./gone leads to no file`,
    ]);
    expect(gapsOf({ [ENTRY]: `import "@minsky/new/thing";` })).toHaveLength(1);
  });

  test("a checkout that cannot be read, in both forms of the walk", async () => {
    const spec = { entries: [ENTRY] };
    const unreadable: CheckoutReader = {
      read: () => {
        throw new Error("EIO");
      },
      list: () => ["main.ts"],
    };
    const gaps = ["the imports could not be followed: EIO"];
    expect(findLoadedFiles(unreadable, spec).gaps).toEqual(gaps);
    expect((await findLoadedFilesInSlices(unreadable, spec)).gaps).toEqual(gaps);
  });

  test("a module that cannot be scanned", () => {
    expect(gapsOf({ [ENTRY]: `import { from "./a` })).toEqual([
      `${ENTRY}: its imports cannot be scanned`,
    ]);
  });

  test.each([
    ["a computed import", "const m = await import(name);"],
    ["an import built from a template", "const m = await import(`./plugins/${name}`);"],
    ["a path from import.meta", `readFileSync(new URL("./prompt.md", import.meta.url));`],
    ["a path from the directory name", `join(__dirname, "prompt.md");`],
    ["a computed require", "const m = require(name);"],
    ["createRequire", "const r = createRequire(here);"],
    ["a worker", `new Worker("./worker.ts");`],
  ])("%s that nobody declared", (_name, code) => {
    expect(gapsOf({ [ENTRY]: code })).toEqual([
      expect.stringMatching(/^src\/main\.ts: loads files by a computed path .* 0 declared$/),
    ]);
  });

  test("a second computed load in a module that declares one", () => {
    const files = { [ENTRY]: "await import(a); await import(b);" };
    const declared = { computedLoads: { [ENTRY]: { places: 1, why: "" } } };
    expect(gapsOf(files, declared)).toHaveLength(1);
    expect(gapsOf(files, { computedLoads: { [ENTRY]: { places: 2, why: "" } } })).toEqual([]);
  });
});

describe("declared computed loads", () => {
  test("add the data and the modules, with the imports of those", () => {
    const loaded = load(
      {
        [ENTRY]: "await import(plugin);",
        "plugins/one.ts": `import "./static"; const later = () => import("./lazy");`,
        "plugins/static.ts": "",
        "plugins/lazy.ts": "",
      },
      {
        computedLoads: {
          [ENTRY]: {
            places: 1,
            modules: ["plugins/one.ts"],
            staticImportsOnly: true,
            data: ["migrations/"],
            why: "",
          },
        },
      }
    );
    expect(loaded.gaps).toEqual([]);
    expect(loaded.data).toEqual(["migrations/"]);
    expect(loaded.files).toContain("plugins/static.ts");
    expect(loaded.files).not.toContain("plugins/lazy.ts");
  });

  test("do not count when the module is not loaded", () => {
    const loaded = load(
      { [ENTRY]: "", "src/other.ts": "await import(plugin);" },
      { computedLoads: { "src/other.ts": { places: 1, data: ["migrations/"], why: "" } } }
    );
    expect(loaded.data).toEqual([]);
  });
});

describe("countComputedLoads", () => {
  test("ignores comments, types and plain imports", () => {
    const code = `// uses import.meta.url and import(name)
      /** __dirname */
      type T = typeof import("./types");
      const lazy = () => import("./lazy");
      if (import.meta.main) lazy();`;
    expect(countComputedLoads("a.ts", code)).toBe(0);
  });
});

test("matchesData knows files, directories and one-segment wildcards", () => {
  expect(matchesData("a/b/c.sql", "a/b/")).toBe(true);
  expect(matchesData("a/bc.sql", "a/b/")).toBe(false);
  expect(matchesData("a/b", "a/b/")).toBe(false);
  expect(matchesData("services/x/deploy.config.ts", "services/*/deploy.config.ts")).toBe(true);
  expect(matchesData("services/x/y/deploy.config.ts", "services/*/deploy.config.ts")).toBe(false);
});
