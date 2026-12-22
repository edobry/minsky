/* eslint-disable custom/no-real-fs-in-tests -- this suite holds the declarations against the checkout itself */
/**
 * What the restart rule believes a service loads, held against this checkout.
 *
 * The rule leaves out every file it does not know to be loaded, so a loaded file it does not know
 * would leave a service on old code. These tests fail when that could happen: on an import that
 * leads nowhere, on a file loaded by a computed path nobody declared, on a declaration that has
 * gone out of date, on a file Bun's own bundler finds that the rule does not, and on a file a real
 * start of the command opens that the rule does not know.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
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

const DECLARATIONS = "packages/domain/src/deployment/service-loads.ts";
/** Shown beside each finding when a test here fails: what the next person has to add. */
const DECLARE_THE_MODULE =
  `Look at what the module loads there and enter it in COMPUTED_LOADS (${DECLARATIONS}): ` +
  "`places` is the number reported here, `data` the files it reads or `modules` the code it " +
  "loads, if any, and `why` one clause that says why that is all.";
const DECLARE_THE_FILE = `Add the file to \`alsoLoads\` of the service in ${DECLARATIONS}.`;

describe("what each service loads is known completely", () => {
  for (const [service, loaded] of loadedBy) {
    test(`${service}: every import leads to a file and every computed load is declared`, () => {
      // Until a gap is closed, the service restarts for every source file.
      expect(loaded.gaps.map((gap) => ({ gap, whatToDo: DECLARE_THE_MODULE }))).toEqual([]);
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

describe("a real start opens no file of the repository that the rule does not know", () => {
  // What a module reads through the working directory (`.minsky/config.yaml`) is in no import and in
  // no path the walk can see. The reviewer is not started here: its launcher needs its secrets.
  for (const service of ["minsky-mcp", "minsky-ops"] as const) {
    test(
      service,
      () => {
        const { commandGroup = "", alsoLoads, ignores } = SERVICE_PROCESSES[service];
        const scratch = mkdtempSync(join(tmpdir(), "opened-files-"));
        const log = join(scratch, "opened");
        try {
          // `--help` ends the command after everything it loads at the start, without a database.
          const { exitCode, stderr } = Bun.spawnSync(
            [
              process.execPath,
              "--preload",
              join(import.meta.dir, "record-opened-files.ts"),
              join(REPO_ROOT, "src/cli.ts"),
              commandGroup,
              "start",
              "--help",
            ],
            {
              cwd: REPO_ROOT,
              // No configuration of the machine's user, and none of this test run's own.
              env: { PATH: process.env["PATH"], HOME: scratch, OPENED_FILES_LOG: log },
              stdout: "ignore",
              stderr: "pipe",
              timeout: 60_000,
            }
          );
          expect({ exitCode, stderr: exitCode === 0 ? "" : stderr.toString() }).toEqual({
            exitCode: 0,
            stderr: "",
          });
          const opened = new Set(
            readFileSync(log, "utf8")
              .toString()
              .split("\n")
              .filter((path) => path.startsWith(`${REPO_ROOT}/`))
              .map((path) => path.slice(REPO_ROOT.length + 1))
              .filter((path) => !/(?:^|\/)(?:node_modules|\.git)\//.test(path))
              .filter((path) =>
                statSync(join(REPO_ROOT, path), { throwIfNoEntry: false })?.isFile()
              )
          );
          // The recording works: hundreds of modules, and the one file that is known to be read.
          expect(opened.size).toBeGreaterThan(500);
          expect([...opened]).toContain(".minsky/config.yaml");

          const files = loadedBy.get(service)?.files;
          const recorder = "tests/architecture/record-opened-files.ts";
          const known = (path: string) =>
            files?.has(path) || alsoLoads.includes(path) || ignores.includes(path);
          const unknown = [...opened].filter((path) => path !== recorder && !known(path));
          expect(unknown.map((file) => ({ file, whatToDo: DECLARE_THE_FILE }))).toEqual([]);
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      },
      90_000
    );
  }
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
