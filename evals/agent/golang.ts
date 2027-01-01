/**
 * Go repositories in the offline development environment. The port of `agent/golang.py`; its
 * behaviour is specified in `docs/architecture/evals/golang.md`.
 *
 * Go keeps a package's tests beside its sources (`x.go` and `x_test.go` in one directory), so
 * there is no separate test root: every synced Go root holds both. What makes a file a test is its
 * `_test.go` suffix, and what `go test` runs is a package directory, not a file. So
 * `./dev test internal/config/config_test.go` runs `go test -v` on `./internal/config`, as the
 * task's own verifier does.
 *
 * Executed tests are counted the way the verifier counts them: every `--- PASS|FAIL|SKIP|ERROR:`
 * line of `go test -v`, subtests included. A package that fails to build prints
 * `FAIL <pkg> [build failed]` and no result line, so it adds nothing to the count.
 *
 * Paths reach these commands only after the caller has validated them, and as positional
 * arguments: the scripts never put them into shell text.
 */
import { pySorted } from "../parity/py/order";
import { pyRegex } from "../parity/py/regex";
import { pyRepr } from "../parity/py/repr";
import { pyLen } from "../parity/py/text";
import { PyError } from "../parity/py/values";
import type { Toolchain } from "./toolchain";

/** The verifier's own pattern for a result line. */
export const RESULT = pyRegex(String.raw`^\s*--- (PASS|FAIL|SKIP|ERROR):\s+(.+?)\s+\(.*\)$`, {
  multiline: true,
});
/** A package summary: `ok  \t<pkg>\t0.1s`, `FAIL\t<pkg> [build failed]`, `?   \t<pkg>\t[no test files]`. */
export const SUMMARY = pyRegex(String.raw`^(ok|FAIL|\?)[ \t]+(\S+)`, { multiline: true });
export const TEST_FILE = pyRegex(String.raw`^(?:[\w.@+-]+/)*[\w.@+-]+_test\.go$`);
export const SOURCE_FILE = pyRegex(String.raw`^(?:[\w.@+-]+/)*[\w.@+-]+\.go$`);

/**
 * Offline Go: no module proxy (a missing module fails at once instead of waiting on DNS), no
 * toolchain download, no telemetry. `-p=2` matches the two CPUs of the development container.
 */
export const ENV: Readonly<Record<string, string>> = {
  CI: "true",
  GOPROXY: "off",
  GOTOOLCHAIN: "local",
  GOTELEMETRY: "off",
  GOFLAGS: "-p=2",
};

/**
 * Turns each file argument into its package directory, each named once: `x/y/a_test.go` gives
 * `./x/y` and `a_test.go` gives `./.`. The shell reads one backslash before the `n`. The patterns
 * start with `(` because a `)` alone inside `$(...)` ends the substitution in bash.
 */
const PACKAGES =
  'set -- $(for f do case $f in (*/*) d=${f%/*};; (*) d=.;; esac; printf "./%s\\n" "$d"; done | sort -u)';

/** `go test -v` over the packages of the given test files. `-count=1`: never a cached result. */
export function testCommand(tags: readonly string[] = []): string[] {
  const flags = ["-v", "-count=1", ...(tags.length > 0 ? ["-tags", tags.join(",")] : [])].join(" ");
  return ["sh", "-c", `${PACKAGES}; exec go test ${flags} "$@"`, "gotest"];
}

/** `go vet` over the packages of the given source files: the type check behind `./dev lint`. */
export function vetCommand(tags: readonly string[] = []): string[] {
  const flags = tags.length > 0 ? ` -tags ${tags.join(",")}` : "";
  return ["sh", "-c", `${PACKAGES}; exec go vet${flags} "$@"`, "govet"];
}

/**
 * The check of the whole project: gofmt's parser over every Go root. Syntax errors go to stderr
 * and exit 2. The list of unformatted files on stdout is thrown away, so a file that is valid and
 * unformatted is no diagnostic. It builds nothing and reads no module cache.
 */
export function syntaxCheck(dirs: readonly string[]): string[] {
  return ["sh", "-c", 'gofmt -e -l "$@" >/dev/null', "gofmt", ...dirs];
}

/** A Go file with a syntax error that the check must report, and forget once it is removed. */
export function control(directory: string): string[] {
  return [
    `${directory}/preflight_control.go`,
    "package preflight\n\nfunc preflightControl( {\n}\n",
    "expected ')'",
  ];
}

/** The tests the verifier would count, or null when no package summary shows a result. */
export function executed(out: string): bigint | null {
  if (SUMMARY.search(out) === null) return null;
  return BigInt(RESULT.findallGroups(out).length);
}

/** The directory part of a path, or the whole of a path without a slash: `rsplit('/', 1)[0]`. */
function beforeLastSlash(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(0, slash);
}

/**
 * The public test files whose package failed to build or to pass, and the import path of a failing
 * package that holds none of them. Null when there is no package summary at all.
 */
export function failing(publicTests: readonly string[], out: string): string[] | null {
  const summaries = SUMMARY.findallGroups(out);
  if (summaries.length === 0) return null;
  // Longest directory first: a package whose path ends in two public directories belongs to the
  // more specific one. Two directories of one length cannot both end the same path.
  const dirs = pySorted(
    new Set(publicTests.filter((test) => test.includes("/")).map(beforeLastSlash)),
    { key: (dir) => BigInt(pyLen(dir)), reverse: true }
  );
  const bad = new Set<string>();
  for (const [status, pkg = ""] of summaries) {
    if (status !== "FAIL") continue;
    // An empty directory, from a path such as `/a_test.go`, counts as no directory found.
    const dir = dirs.find((it) => pkg.endsWith(`/${it}`));
    const held = dir ? publicTests.filter((test) => beforeLastSlash(test) === dir) : [pkg];
    for (const it of held) bad.add(it);
  }
  return pySorted(bad);
}

/**
 * Accepts the paths of `./dev test` (`_test.go` files under the synced Go roots) and of
 * `./dev lint` (other `.go` files under the editable roots). Raises ValueError otherwise. The
 * caller has already refused `..`, absolute paths and unusual characters.
 */
export function checkFiles(
  op: string,
  files: readonly string[],
  roots: readonly string[],
  editable: readonly string[]
): void {
  const under = (path: string, folders: readonly string[]) =>
    folders.some((folder) => path.startsWith(`${folder}/`));
  const isTest = (path: string) => TEST_FILE.match(path) !== null;
  if (op === "test" && files.every((path) => isTest(path) && under(path, roots))) return;
  const isSource = (path: string) => SOURCE_FILE.match(path) !== null && !isTest(path);
  if (op === "lint" && files.every((path) => isSource(path) && under(path, editable))) return;
  throw new PyError(
    "ValueError",
    `Expected check, test <path/x_test.go> or lint <path/x.go> under ${roots.join(", ")}`
  );
}

/**
 * Repository-root files a profile may list as a root. Only these match a root by their exact
 * path. Every other root is a directory, so a file that merely has a root's name is outside it.
 */
export const FILE_ROOTS: ReadonlySet<string> = new Set(["go.mod", "go.sum", "go.work.sum"]);

export interface GoToolchainOptions {
  /** The production roots, when a Go root holds only test helpers. All Go roots by default. */
  editable?: readonly string[] | null;
  /** Roots without Go (schemas, translations, UI sources), never checked or tested. */
  assets?: readonly string[];
  tags?: readonly string[];
  /** The Go root the control file is written to. */
  controlDir: string;
}

/**
 * The toolchain of a Go repository. `goRoots` are directories holding Go packages and their
 * tests. `files` are module files at the root of the repository, synced and editable as they are.
 */
export function toolchain(
  goRoots: readonly string[],
  files: readonly string[],
  { editable, assets = [], tags = [], controlDir }: GoToolchainOptions
): Toolchain {
  const unknown = new Set(files.filter((file) => !FILE_ROOTS.has(file)));
  if (unknown.size > 0) {
    throw new PyError(
      "ValueError",
      `Not a known repository-root file: ${pyRepr(pySorted(unknown))}`
    );
  }
  return {
    language: "go",
    roots: [...goRoots, ...files],
    editable: [...(editable ?? goRoots), ...files],
    assets: [...assets],
    check: syntaxCheck(goRoots),
    lint: vetCommand(tags),
    test: testCommand(tags),
    runner: "gotest",
    mounts: [],
    env: { ...ENV },
    compose: [],
    hook_typecheck: false,
    control: control(controlDir),
  };
}

/**
 * Roots are the directories the reference and grading patches of the benchmark reach, and the
 * module files. Nothing else in these repositories is synced.
 */
export const TOOLCHAINS: ReadonlyMap<string, Toolchain> = new Map([
  // Flipt keeps its CI module (build/) and examples in a go.work workspace beside the main module.
  [
    "flipt",
    toolchain(
      ["internal", "cmd", "config", "build", "examples"],
      ["go.mod", "go.sum", "go.work.sum"],
      { controlDir: "internal" }
    ),
  ],
  // Navidrome's tests/ holds shared test helpers, which grading patches change and references
  // never do. Its verifier builds with -tags netgo. resources/i18n and ui/src are production
  // assets that the Go verifier never runs.
  [
    "navidrome",
    toolchain(
      ["core", "db", "model", "persistence", "scanner", "server", "utils", "tests"],
      ["go.mod", "go.sum"],
      {
        editable: ["core", "db", "model", "persistence", "scanner", "server", "utils"],
        assets: ["resources/i18n", "ui/src"],
        tags: ["netgo"],
        controlDir: "core",
      }
    ),
  ],
  [
    "vuls",
    toolchain(["config", "gost", "models", "oval", "scanner"], ["go.mod", "go.sum"], {
      controlDir: "scanner",
    }),
  ],
  // A reference that also edits Teleport's changelog or design documents stays an edit
  // restriction: they are top-level trees, which asset roots never are.
  ["teleport", toolchain(["lib", "tool"], ["go.mod", "go.sum"], { controlDir: "lib" })],
]);

/**
 * Only `_test.go` files are public tests. Grading patches also change fixtures, test helpers and
 * integration harnesses, which are synced and are no runnable test files.
 */
export const PUBLIC_TEST = new Map(Array.from(TOOLCHAINS.keys(), (repo) => [repo, TEST_FILE]));

/** Memory of the development container (MiB) per repository. */
export const DEV_MEMORY_MB: ReadonlyMap<string, bigint> = new Map([
  ["flipt", 4096n],
  ["navidrome", 4096n],
  ["vuls", 4096n],
  ["teleport", 6144n],
]);
