import { describe, expect, test } from "bun:test";
import { FakeCheckout } from "./fake-checkout";
import { filesThatRestart, filesThatRestartInSlices, servicesToVerify } from "./restart-rule";
import { COMPUTED_LOADS } from "./service-loads";

const SERVER = "services/reviewer/src/server.ts";
const LAUNCHER = "services/reviewer/scripts/local-start.ts";
const MIGRATE = "services/reviewer/src/db/migrate.ts";
const RUN = "packages/domain/src/run.ts";
const TIMEOUT = "packages/domain/src/util/timeout.ts";
const UNUSED = "packages/domain/src/unused.ts";
const CORPUS = "packages/domain/src/rules/corpus.ts";

/**
 * Gives each module as many computed loads as the real one declares, so that a declaration added
 * for the real module does not make these samples incomplete.
 */
function withDeclaredPlaces(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([path, code]) => {
      const places = COMPUTED_LOADS[path]?.places ?? 0;
      return [path, `${code}\n${"use(import.meta.dir);\n".repeat(places)}`];
    })
  );
}

/** A reviewer with one indirect import, its migrations, and a package it uses only in part. */
const REVIEWER: Readonly<Record<string, string>> = withDeclaredPlaces({
  [SERVER]: `import { run } from "@minsky/domain/run"; import "./db/migrate";`,
  [LAUNCHER]: "",
  [MIGRATE]: "",
  "services/reviewer/migrations/pg/0001_init.sql": "",
  "services/reviewer/package.json": `{"name":"@minsky/reviewer"}`,
  "services/reviewer/tsconfig.json": "{}",
  "packages/domain/package.json": `{"name":"@minsky/domain","exports":{"./*":"./src/*.ts"}}`,
  [RUN]: `import { timeout } from "./util/timeout";`,
  [TIMEOUT]: "",
  [UNUSED]: "",
  [CORPUS]: "",
  "package.json": "{}",
});

function reviewerRestartsFor(
  changed: string | string[],
  checkout: Record<string, string> = REVIEWER
): boolean {
  const files = typeof changed === "string" ? [changed] : changed;
  return filesThatRestart("reviewer", files, "", new FakeCheckout(checkout)).length > 0;
}

describe("filesThatRestart", () => {
  test.each([
    [UNUSED, "code it does not import"],
    ["packages/domain/src/util/timeout.test.ts", "a test of code it imports"],
    ["packages/domain/src/rules/corpus/a.mdc", "data only a module it does not load reads"],
    ["packages/zzz-future/src/index.ts", "a package nothing it loads imports"],
    ["services/reviewer/README.md", "documentation"],
    ["services/reviewer/Dockerfile", "the description of the hosted image"],
    ["services/reviewer/deploy.config.ts", "its deploy declaration, which it does not import"],
    ["package.json", "the root manifest, which governs none of its files"],
    ["src/mcp/server.ts", "another service"],
    ["infra/index.ts", "the hosted infrastructure"],
    [".github/workflows/deploy-reviewer.yml", "the hosted deployment"],
  ])("no restart for %s: %s", (file) => {
    expect(reviewerRestartsFor(file)).toBe(false);
  });

  test.each([
    [SERVER, "its own code"],
    [LAUNCHER, "its launcher"],
    [RUN, "an import"],
    [TIMEOUT, "an import of an import"],
    ["services/reviewer/migrations/pg/0002_new.sql", "a new migration"],
    ["services/reviewer/package.json", "the manifest of its own files"],
    ["packages/domain/package.json", "the manifest of a package it imports"],
    ["services/reviewer/tsconfig.json", "its compiler options"],
    ["bun.lock", "the lock file"],
    ["services/reviewer/src/prompt.txt", "a file nothing says is not loaded"],
    ["packages/domain/src/util/words.csv", "such a file in a package"],
    ["packages/domain/src/util/timeout.tsx", "a new file an existing import could now mean"],
  ])("restart for %s: %s", (file) => {
    expect(reviewerRestartsFor(file)).toBe(true);
  });

  test("a file that stops or starts being loaded is noticed through the file that names it", () => {
    // The checkout is the one after the change, in which the server imports something else.
    const after = {
      ...REVIEWER,
      ...withDeclaredPlaces({
        [SERVER]: `import "@minsky/domain/unused"; import "./db/migrate";`,
      }),
    };
    expect(reviewerRestartsFor([TIMEOUT], after)).toBe(false);
    expect(reviewerRestartsFor([SERVER, TIMEOUT], after)).toBe(true);
  });

  test("a deleted file whose place another takes over is noticed", () => {
    const { [TIMEOUT]: _deleted, ...rest } = REVIEWER;
    const after = { ...rest, "packages/domain/src/util/timeout/index.ts": "" };
    expect(reviewerRestartsFor(TIMEOUT, after)).toBe(true);
  });

  test("everything in the source trees counts when the imports cannot be followed", () => {
    const broken: Array<[string, Record<string, string>]> = [
      ["an import that leads nowhere", { ...REVIEWER, [TIMEOUT]: `import "./gone";` }],
      ["an undeclared computed import", { ...REVIEWER, [TIMEOUT]: "await import(name);" }],
      ["no checkout at all", {}],
    ];
    for (const [name, checkout] of broken) {
      for (const file of [UNUSED, "services/reviewer/src/server.test.ts"]) {
        expect({ name, file, restarts: reviewerRestartsFor(file, checkout) }).toEqual({
          name,
          file,
          restarts: true,
        });
      }
      expect(reviewerRestartsFor("docs/notes.md", checkout)).toBe(false);
    }
  });

  test("keeps only the files that count, in order", async () => {
    const files = ["docs/notes.md", TIMEOUT, UNUSED, SERVER];
    const checkout = new FakeCheckout(REVIEWER);
    expect(filesThatRestart("reviewer", files, "", checkout)).toEqual([TIMEOUT, SERVER]);
    expect(await filesThatRestartInSlices("reviewer", files, "", checkout)).toEqual([
      TIMEOUT,
      SERVER,
    ]);
  });
});

describe("services started through the CLI", () => {
  const MCP_GROUP = "src/commands/mcp/index.ts";
  const OPS_GROUP = "src/commands/ops/index.ts";
  const CLI: Readonly<Record<string, string>> = {
    "src/cli.ts": `import pkg from "../package.json" with { type: "json" };
      import "./shared";
      if (group === "mcp") await import("./commands/mcp/index");
      if (group === "ops") await import("./commands/ops/index");`,
    "src/shared.ts": "",
    [MCP_GROUP]: "",
    [OPS_GROUP]: "",
    "package.json": "{}",
    "tsconfig.json": "{}",
  };
  const restarts = (service: "minsky-mcp" | "minsky-ops", file: string) =>
    filesThatRestart(service, [file], "", new FakeCheckout(CLI)).length > 0;

  test("each loads the shared code and its own command group", () => {
    expect(restarts("minsky-mcp", "src/shared.ts")).toBe(true);
    expect(restarts("minsky-ops", "src/shared.ts")).toBe(true);
    expect(restarts("minsky-mcp", MCP_GROUP)).toBe(true);
    expect(restarts("minsky-mcp", OPS_GROUP)).toBe(false);
    expect(restarts("minsky-ops", MCP_GROUP)).toBe(false);
  });

  test("the repository's manifests restart ops and not the Minsky server", () => {
    for (const file of ["package.json", "tsconfig.json", "bun.lock"]) {
      expect(restarts("minsky-ops", file)).toBe(true);
      expect(restarts("minsky-mcp", file)).toBe(false);
    }
  });

  test("the web frontend restarts neither", () => {
    expect(restarts("minsky-mcp", "src/cockpit/web/index.css")).toBe(false);
    expect(restarts("minsky-ops", "src/cockpit/web/App.tsx")).toBe(false);
  });
});

describe("servicesToVerify", () => {
  const LOCAL = ["cockpit", "minsky-mcp", "minsky-ops", "reviewer"];
  const toVerify = (
    changedFiles: string[],
    restarts: Record<string, string[]>,
    localServices: string[] = LOCAL
  ) =>
    servicesToVerify({
      changedFiles,
      availableServices: LOCAL,
      localServices,
      restarts: new Map(Object.entries(restarts)),
    }).services;

  test("names a local service only when it restarts", () => {
    expect(toVerify([RUN], { reviewer: [RUN] })).toEqual(["reviewer"]);
    expect(toVerify([UNUSED], {})).toEqual([]);
    // Broad deploy surface: attributed to every service, and none of them restarts for it.
    expect(toVerify(["infra/index.ts"], {})).toEqual([]);
  });

  test("keeps naming a local service whose restarts nobody has described", () => {
    const { services } = servicesToVerify({
      changedFiles: ["infra/index.ts"],
      availableServices: ["cockpit", "newcomer"],
      localServices: ["cockpit", "newcomer"],
      restarts: new Map(),
    });
    expect(services).toEqual(["newcomer"]);
  });

  test("names a hosted service by its deploy surface", () => {
    expect(toVerify([UNUSED], {}, ["reviewer"])).toEqual(["minsky-mcp"]);
  });

  test("names the ops daemon for a change only it loads, and not for one the server loads too", () => {
    const opsOnly = "src/commands/ops/loop-host.ts";
    const shared = "src/shared.ts";
    expect(toVerify([opsOnly], { "minsky-ops": [opsOnly] })).toEqual(["minsky-ops"]);
    expect(toVerify([shared], { "minsky-mcp": [shared], "minsky-ops": [shared] })).toEqual([
      "minsky-mcp",
    ]);
    expect(
      toVerify([shared, opsOnly], { "minsky-mcp": [shared], "minsky-ops": [shared, opsOnly] })
    ).toEqual(["minsky-mcp", "minsky-ops"]);
  });
});
