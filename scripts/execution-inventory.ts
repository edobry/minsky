#!/usr/bin/env bun
import ts from "typescript";

type Row = Record<string, string>;
function requireFields<K extends string>(
  rows: Row[],
  ...keys: K[]
): asserts rows is (Row & Record<K, string>)[] {
  for (const row of rows) {
    for (const key of keys) {
      if (typeof row[key] !== "string") throw new Error(`Missing column: ${key}`);
    }
  }
}

const main = "main";
const reviewer = "reviewer";
const docker = "reviewer DB";
const empty = "main / empty file";
const switched = "flags required inside reviewer";
const revision = "2232f859dbbe4c16ab93514953180e9ce5d63be6";

// The export uses quoted multiline cells, doubled quotes and a UTF-8 BOM.
export function parseRows(input: string): Row[] {
  const rows: Row[] = [];
  let header: string[] = [];
  let cells: string[] = [];
  let field = "";
  let quoted = false;
  const text = `${input.replace(/^\uFEFF/, "")}\n`;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        field += char;
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (char === "," || char === "\n")) {
      if (char === "\n" && !cells.length && !field) continue;
      cells.push(field);
      field = "";
      if (char === ",") continue;
      if (!header.length) header = cells;
      else {
        if (header.length !== cells.length) throw new Error("Partial CSV row");
        rows.push(Object.fromEntries(header.map((key, n) => [key, cells[n] ?? ""])));
      }
      cells = [];
    } else if (quoted || char !== "\r") field += char;
  }
  if (quoted || !rows.length) throw new Error("Incomplete CSV");
  return rows;
}

export function classify(source: string, path = "file.ts") {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  const diagnostics = (file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  if (diagnostics.length) throw new Error(`Invalid source: ${path}`);
  const runtime = file.statements.filter(
    (s) =>
      !(
        ts.isInterfaceDeclaration(s) ||
        ts.isTypeAliasDeclaration(s) ||
        (ts.canHaveModifiers(s) &&
          ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) ||
        (ts.isImportDeclaration(s) && s.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(s) && s.isTypeOnly)
      )
  );
  if (!runtime.length) return "type-only-or-empty";
  if (runtime.every((s) => ts.isExportDeclaration(s) && s.moduleSpecifier)) return "forwarding";
  return "executable-candidate";
}

const areas: Record<string, string> = {
  "Cockpit web": "components",
  hooks: "hooks",
  MCP: "MCP",
  reviewer,
  deploy: "minikube",
};
const routes: Record<string, string[]> = {
  [empty]: [main],
  [switched]: [reviewer, docker],
  "hooks / registered by importing test": ["hooks"],
  "partial / needs DB flag": [main, "OAuth DB"],
  "Docker / scheduled or manual": ["containers"],
  "CI allowlist / manual": ["root exemptions"],
  "CI allowlist / local Postgres": ["fresh PG"],
  "integration / Morph prerequisite": ["edit parity"],
  "ESLint suite": ["eslint"],
};

function suites(file: Row & Record<"path" | "route" | "area", string>) {
  if (file.route === "PR scope by repository check") {
    if (file.area === "evals") return [(file.path.split("/")[2] ?? file.path).replace("_", "-")];
    return [areas[file.area] ?? main];
  }
  if (file.route === "integration workflow (path filters)") return ["fresh PG"];
  return routes[file.route] ?? [];
}

export function reconcile(selection: Row[], observations: Row[], finished = true) {
  requireFields(selection, "area", "route", "path", "runs");
  requireFields(observations, "suite", "path", "reported_file", "title", "status", "observation");
  const byFile = new Map<string, Row[]>();
  const importers = new Set<string>();
  const key = (suite: string, path: string) => JSON.stringify([suite, path]);
  for (const row of observations) {
    const id = key(row.suite, row.path);
    const cases = byFile.get(id) ?? [];
    cases.push(row);
    byFile.set(id, cases);
    if (row.reported_file !== row.path) importers.add(key(row.suite, row.reported_file));
  }
  const mismatches = selection
    .filter(
      (f) =>
        suites(f).length &&
        Number(f.runs) !==
          suites(f).reduce((n, suite) => n + (byFile.get(key(suite, f.path))?.length ?? 0), 0)
    )
    .map((f) => f.path);
  const selected = new Map(selection.map((f) => [f.path, suites(f)]));
  const unexpected = observations.some(
    (row) =>
      !selected.has(row.path) ||
      (selected.get(row.path)?.length && !selected.get(row.path)?.includes(row.suite))
  );
  const complete = finished && !unexpected && mismatches.length === 0;
  const files = selection.flatMap((file) =>
    suites(file).map((suite) => {
      const id = key(suite, file.path);
      const rows = byFile.get(id) ?? [];
      byFile.delete(id);
      const cases = rows.filter((row) => row.title && row.title !== "(unnamed)");
      const unnamed = rows.filter((row) => !cases.includes(row));
      function state() {
        if (rows.some((row) => row.status === "fail")) return "failed";
        if (cases.length) return "observed";
        if (importers.has(id)) return "importer";
        if (file.route === switched && suite === reviewer) return "disabled";
        if (!complete) return mismatches.includes(file.path) ? "missing" : "unknown";
        return file.route === empty ? "empty" : "missing";
      }
      return {
        suite,
        path: file.path,
        route: file.route,
        state: state(),
        cases,
        unnamed,
        ...(file.route === switched
          ? {
              requires: ["RUN_INTEGRATION_TESTS", "RUN_TESTCONTAINER_TESTS"],
              enabled: suite === docker,
            }
          : {}),
        reportedBy: [
          ...new Set(rows.map((r) => r.reported_file).filter((path) => path !== file.path)),
        ],
      };
    })
  );
  return {
    complete,
    mismatches,
    files,
    excluded: selection
      .filter((f) => !suites(f).length)
      .map(({ path, route }) => ({ path, route })),
    unmatched: Array.from(byFile.values()).flat(),
    externalAssertions: observations.filter((row) => row.observation === "RuleTester registration")
      .length,
  };
}

async function inventory(directory: string) {
  const read = async (name: string) => parseRows(await Bun.file(`${directory}/${name}.csv`).text());
  const selection = await read("files");
  const observations = await read("bun-cases");
  const coverage = (await read("coverage")).filter((row) => row.state === "absent");
  requireFields(coverage, "path");
  const paths = coverage.map((row) => row.path.replaceAll("%2D", "-"));
  if (new Set(paths).size !== 633 || paths.length !== 633)
    throw new Error("Expected 633 distinct absent paths");
  const git = Bun.spawn(["git", "cat-file", "--batch"], {
    stdin: new Blob([paths.map((path) => `${revision}:${path}\n`).join("")]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const data = Buffer.from(await new Response(git.stdout).arrayBuffer());
  if (await git.exited) throw new Error("Cannot read pinned revision");
  let offset = 0;
  const absent = paths.map((path) => {
    const end = data.indexOf(10, offset);
    const header = data.toString("utf8", offset, end).match(/^[a-f0-9]+ blob (\d+)$/);
    if (!header) throw new Error(`Missing pinned blob: ${path}`);
    offset = end + 1 + Number(header[1]);
    const kind = classify(data.toString("utf8", end + 1, offset), path);
    offset++;
    return { path, kind, coverage: "unknown" };
  });
  return {
    revision,
    ...reconcile(selection, observations, !Bun.argv.includes("--incomplete")),
    absent,
    zeroExpectations: await read("zero-bun-expects"),
    variants: await read("alternate-cases"),
    order: {
      seed: 20261221,
      source: "Audit.md",
      seedOnly: "unchanged",
      randomizationEnabled: "changed",
      fullPermutationAvailable: false,
    },
  };
}

if (import.meta.main) {
  if (!Bun.argv[2]) throw new Error("Pass the pinned audit data directory");
  const report = await inventory(Bun.argv[2]);
  console.log(JSON.stringify({ ...report, runtimeMs: performance.now() }));
}
