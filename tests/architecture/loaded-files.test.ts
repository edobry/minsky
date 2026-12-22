/* eslint-disable custom/no-real-fs-in-tests -- this suite holds the declarations against the checkout itself */
/**
 * What the restart rule believes a service loads, held against this checkout.
 *
 * The rule leaves out every file it does not know to be loaded, so a loaded file it does not know
 * would leave a service on old code. These tests fail when that could happen: on an import that
 * leads nowhere, on a file loaded by a computed path nobody declared, on a declaration that has
 * gone out of date, and on a file Bun's own bundler finds that the rule does not.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { diskCheckout, findLoadedFiles } from "@minsky/domain/deployment/loaded-files";
import {
  COMPUTED_LOADS,
  loadSpecOf,
  SELF_RESTARTING_SERVICES,
  SERVICE_PROCESSES,
} from "@minsky/domain/deployment/service-loads";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const checkout = diskCheckout(REPO_ROOT);
const loadedBy = new Map(
  SELF_RESTARTING_SERVICES.map((service) => [
    service,
    findLoadedFiles(checkout, loadSpecOf(service)),
  ])
);

/** npm packages the build leaves out of the bundle as well (`build` in package.json). */
const NOT_BUNDLED = ["tiktoken", "@pnpm/tabtab", "typescript", "vite"];

describe("what each service loads is known completely", () => {
  for (const [service, loaded] of loadedBy) {
    test(`${service}: every import leads to a file and every computed load is declared`, () => {
      // A gap: declare in COMPUTED_LOADS (packages/domain/src/deployment/service-loads.ts) what the
      // named module loads. Until then the service restarts for every source file.
      expect(loaded.gaps).toEqual([]);
    });
  }

  test("Bun's bundler finds no file the rule does not know", async () => {
    const known = new Set([...loadedBy.values()].flatMap(({ files }) => [...files]));
    // The bundler has no notion of command groups, so it also follows the ones no service runs.
    const everyCommandGroup = findLoadedFiles(checkout, {
      entries: ["src/cli.ts"],
      computedLoads: COMPUTED_LOADS,
    });
    for (const file of everyCommandGroup.files) known.add(file);

    const bundled = new Set<string>();
    const entries = new Set(SELF_RESTARTING_SERVICES.flatMap((s) => SERVICE_PROCESSES[s].entries));
    const result = await Bun.build({
      entrypoints: [...entries].map((entry) => join(REPO_ROOT, entry)),
      target: "bun",
      external: NOT_BUNDLED,
      throw: false,
      plugins: [
        {
          name: "record-inputs",
          setup(build) {
            build.onLoad({ filter: /.*/ }, ({ path }) => {
              const inRepo = path.startsWith(`${REPO_ROOT}/`) && !path.includes("/node_modules/");
              if (inRepo) bundled.add(path.slice(REPO_ROOT.length + 1));
              return undefined;
            });
          },
        },
      ],
    });
    expect(result.success).toBe(true);
    expect(bundled.size).toBeGreaterThan(1000);
    expect([...bundled].filter((file) => !known.has(file))).toEqual([]);
  }, 60_000);
});

describe("the declarations match the checkout", () => {
  test("every declared module is loaded by a service, and what it names exists", () => {
    for (const [module, { modules = [], data = [] }] of Object.entries(COMPUTED_LOADS)) {
      const users = [...loadedBy].filter(([, { files }]) => files.has(module));
      expect({ module, loaded: users.length > 0 }).toEqual({ module, loaded: true });
      for (const path of [...modules, ...data.filter((pattern) => !pattern.includes("*"))]) {
        expect({ path, exists: existsSync(join(REPO_ROOT, path)) }).toEqual({ path, exists: true });
      }
    }
  });

  test("src/cli.ts loads a command group only when it is the one being run", () => {
    // The rule leaves the other groups out for a service started through the CLI.
    const lines = readFileSync(join(REPO_ROOT, "src/cli.ts"), "utf8").toString().split("\n");
    const imported: string[] = [];
    lines.forEach((line, index) => {
      const group = /"\.\/commands\/([^/"]+)\/index"/.exec(line)?.[1];
      if (group === undefined) return;
      imported.push(group);
      // The statement of createCli's body that the import is in.
      const statement = lines.slice(0, index).findLast((earlier) => /^ {2}\S/.test(earlier));
      expect({ group, statement }).toEqual({
        group,
        statement: expect.stringContaining(`if (needsAll || requestedCommand === "${group}"`),
      });
    });
    for (const service of SELF_RESTARTING_SERVICES) {
      const { commandGroup } = SERVICE_PROCESSES[service];
      if (commandGroup !== undefined) expect(imported).toContain(commandGroup);
    }
  });
});
