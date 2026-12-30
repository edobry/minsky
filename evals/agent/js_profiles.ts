/**
 * Development profiles for the JavaScript and TypeScript repositories of the benchmark. The port of
 * `agent/js_profiles.py`; its behaviour is specified in `docs/architecture/evals/js-profiles.md`.
 *
 * Proton Mail WebClients (`webclients`) is a Yarn 3 monorepo whose Jest tests sit beside the code
 * they test, so a public test file lies inside an editable root. Each workspace has its own Jest
 * config, so the test command runs Jest from the workspace that holds the file. The
 * `@proton/shared` specs run under Karma in a headless Chromium and the task's verifier does not
 * grade them, so they are no public tests.
 *
 * Tutanota runs every unit test in one process: `test/test.js` builds the packages, type-checks the
 * project, bundles the suite with esbuild and runs it under the in-repo `otest` runner. The test
 * command does the same build without the type check, which is what `./dev check` is for.
 */
import { pySorted } from "../parity/py/order";
import { pyInt } from "../parity/py/int";
import { type PyPattern, pyRegex } from "../parity/py/regex";
import { pyStrip } from "../parity/py/text";
import { PyError } from "../parity/py/values";
import type { Toolchain } from "./toolchain";

export const ANSI = pyRegex(String.raw`\x1b\[[0-9;]*[A-Za-z]`);

// The two scripts below are stored in preflight records and compared with them, so every byte
// counts. `${"$"}{` is how a TypeScript template spells the shell's own dollar and brace.

/**
 * Jest from the workspace that holds the test file. One workspace per call: Jest writes one
 * summary per process, and the caller counts executed tests from the one summary it finds.
 */
export const WEBCLIENTS_TEST = String.raw`
set -u
ws=''
for f in "$@"; do
  case "$f" in
    packages/components/*) w=packages/components ;;
    *) echo "No Jest workspace for $f" >&2; exit 2 ;;
  esac
  if [ -n "$ws" ] && [ "$ws" != "$w" ]; then echo "Run test files from one workspace at a time" >&2; exit 2; fi
  ws=$w
done
[ -n "$ws" ] || { echo "Specify a test file" >&2; exit 2; }
rel=''
for f in "$@"; do rel="$rel ${"$"}{f#$ws/}"; done
cd "/app/$ws" && exec /app/node_modules/.bin/jest --runInBand --ci --silent --coverage=false --reporters=default --runTestsByPath $rel
`;

/**
 * The node build of test/TestBuilder.js, run on the requested suites only: rebuild the packages
 * (the grading patch can change packages/otest), bundle test/tests/testInNode.ts with TestBuilder's
 * esbuild settings and one plugin that drops the import of every other suite from Suite.ts in
 * memory, and run it under otest. The full suite takes minutes under amd64 emulation and holds
 * tests that depend on the clock, so a run of it cannot show whether the requested suites pass.
 *
 * It needs two offline inputs, mounted read-only (`TUTANOTA_MOUNTS`, evals/hard51/README.md):
 * better-sqlite3 and keytar compiled once in the pinned image, and a linux-arm64 esbuild of the
 * image's version, because its amd64 binary crashes under emulation.
 */
export const TUTANOTA_TEST = String.raw`
cd /app/test || exit 2
[ $# -gt 0 ] || { echo "Specify a test file" >&2; exit 2; }
mkdir -p native-cache/node && cp -n /opt/minsky-native/*.node native-cache/node/ || exit 2
exec node --enable-source-maps --input-type=module -e '
import fs from "fs-extra"
import path from "node:path"
import { build as esbuild } from "esbuild"
import { aliasPath } from "esbuild-plugin-alias-path"
import watPlugin from "esbuild-plugin-wat"
import * as env from "../buildSrc/env.js"
import { getTutanotaAppVersion } from "../buildSrc/buildUtils.js"
import { keytarNativePlugin, libDeps, preludeEnvPlugin, sqliteNativePlugin } from "../buildSrc/esbuildUtils.js"
import { buildPackages } from "../buildSrc/packageBuilderFunctions.js"

const SUITE_IMPORT = /^\s*(?:await )?import\s*\(?"(\.\/[^"]+Test\.js)"\)?\s*$/
const wanted = new Set(process.argv.slice(1).map((f) => "./" + path.relative("test/tests", f).replace(/\.ts$/, ".js")))
const suite = await fs.readFile("tests/Suite.ts", "utf8")
const listed = new Set(suite.split("\n").map((l) => l.match(SUITE_IMPORT)?.[1]).filter(Boolean))
const unlisted = [...wanted].filter((w) => !listed.has(w))
if (unlisted.length) { console.error("Not a suite in test/tests/Suite.ts: " + unlisted.join(", ")); process.exit(2) }
const onlyRequested = {
	name: "minsky-only-requested",
	setup(build) {
		build.onLoad({ filter: /[\\/]test[\\/]tests[\\/]Suite\.ts$/ }, async (args) => ({
			loader: "ts",
			contents: (await fs.readFile(args.path, "utf8")).split("\n")
				.map((l) => { const m = l.match(SUITE_IMPORT); return m && !wanted.has(m[1]) ? "" : l }).join("\n"),
		}))
	},
}

await buildPackages("..")
const localEnv = env.create({ staticUrl: "http://localhost:9000", version: getTutanotaAppVersion(), mode: "Test", dist: false })
await fs.mkdir("build", { recursive: true })
await fs.copyFile("../package.json", "build/package.json")
await fs.copyFile("../packages/tutanota-crypto/lib/hashes/Argon2id/argon2.wasm", "build/argon2.wasm")
await esbuild({
	entryPoints: ["tests/testInNode.ts"], outdir: "./build", bundle: true, splitting: true, format: "esm",
	sourcemap: "linked", target: "esnext", define: { NO_THREAD_ASSERTIONS: "true" },
	external: ["electron", "xhr2", "better-sqlite3", "express", "server-destroy", "body-parser", "jsdom"],
	platform: "node",
	plugins: [
		onlyRequested,
		preludeEnvPlugin(localEnv),
		libDeps(".."),
		aliasPath({ alias: { testdouble: path.resolve("../node_modules/testdouble/dist/testdouble.js") } }),
		sqliteNativePlugin({ environment: "node", dstPath: "../node_modules/better-sqlite3/build/Release/better_sqlite3.node",
			platform: process.platform, nativeBindingPath: "../build/Release/better_sqlite3.node" }),
		keytarNativePlugin({ environment: "node", dstPath: "./build/keytar.node", platform: process.platform }),
		watPlugin({ loader: "file" }),
	],
})
const { run } = await import("./build/testInNode.js")
const result = await run({})
process.exit(result.failingTests.length ? 1 : 0)
' "$@"
`;

/** Read-only offline inputs of Tutanota's test command, under pilot/dev/ and not committed. */
export const TUTANOTA_MOUNTS: readonly (readonly string[])[] = [
  ["pilot/dev/tutanota-native", "/opt/minsky-native"],
  ["pilot/dev/esbuild-arm64", "/opt/esbuild"],
];

const BUN = "/opt/bun";
const LINT = [BUN, "node_modules/eslint/bin/eslint.js"];
const CONTROL_TEXT = "export const preflightValue: number = 'wrong';\n";
const CONTROL_ERROR = "TS2322";

/** The TypeScript compiler over one project, or over the one in the working folder. */
function typeCheck(...project: string[]): string[] {
  const output = ["--noEmit", "--pretty", "false"];
  const incremental = ["--incremental", "--tsBuildInfoFile", "/tmp/dev.tsbuildinfo"];
  return [BUN, "node_modules/typescript/lib/tsc.js", ...project, ...output, ...incremental];
}

/** `agent/profile.ts` adds the mounts of Bun to both. */
export const TOOLCHAINS: ReadonlyMap<string, Toolchain> = new Map<string, Toolchain>([
  [
    "webclients",
    {
      language: "typescript",
      // The check covers packages/components and the @proton/shared sources it imports, and Jest
      // runs from the components workspace. The mail and drive applications are separate
      // projects with their own Jest configs, so they stay out.
      roots: ["packages/components", "packages/shared"],
      editable: ["packages/components", "packages/shared/lib"],
      check: typeCheck("-p", "packages/components"),
      lint: [...LINT],
      test: ["sh", "-c", WEBCLIENTS_TEST, "jest"],
      runner: "jest",
      mounts: [],
      env: { CI: "true", NODE_ENV: "test" },
      compose: [],
      hook_typecheck: true,
      control: ["packages/components/preflight-control.ts", CONTROL_TEXT, CONTROL_ERROR],
    },
  ],
  [
    "tutanota",
    {
      language: "typescript",
      // packages/otest is the in-repo test runner. Grading patches can change it, so it is synced
      // like a test.
      roots: ["src", "test", "packages/otest"],
      editable: ["src"],
      // Developer documentation that comes with some fixes.
      assets: ["doc"],
      check: typeCheck(),
      lint: [...LINT],
      test: ["sh", "-c", TUTANOTA_TEST, "otest"],
      runner: "otest",
      mounts: TUTANOTA_MOUNTS.map((mount) => [...mount]),
      env: { CI: "true", TZ: "UTC", NODE_ENV: "test", ESBUILD_BINARY_PATH: "/opt/esbuild" },
      compose: [],
      hook_typecheck: true,
      control: ["src/preflight-control.ts", CONTROL_TEXT, CONTROL_ERROR],
    },
  ],
]);

/**
 * The changed grading files that count as public tests: for WebClients the Jest files in the
 * workspaces the test command runs, for Tutanota the suites under test/tests.
 */
export const PUBLIC_TEST: ReadonlyMap<string, PyPattern> = new Map([
  ["webclients", pyRegex(String.raw`^packages/components/(?:[^/]+/)*[^/]+\.test\.tsx?$`)],
  ["tutanota", pyRegex(String.raw`^test/tests/(?:[^/]+/)*[^/]+Test\.ts$`)],
]);

/** Memory of the development container (MiB), measured in the pinned images. */
export const DEV_MEMORY_MB: ReadonlyMap<string, bigint> = new Map([
  ["webclients", 4096n],
  ["tutanota", 5120n],
]);

const OTEST = "otest";
/** The runners `executedTests` and `failingFiles` know. */
export const RUNNERS: ReadonlySet<string> = new Set([OTEST]);

export interface OtestCounts {
  passing: bigint;
  failing: bigint;
  skipped: bigint;
}

const OTEST_SUMMARY = pyRegex(String.raw`passing: (\d+) failing: (\d+) skipped: (\d+)`);
const OTEST_FAILURE = pyRegex("^FAIL (.+)$", { multiline: true });

/** The counts of the last report in otest's output, or null when it printed none. */
export function otestCounts(out: string): OtestCounts | null {
  const last = OTEST_SUMMARY.findallGroups(ANSI.sub("", out)).at(-1);
  if (last === undefined) return null;
  const [passing = "", failing = "", skipped = ""] = last;
  return { passing: pyInt(passing), failing: pyInt(failing), skipped: pyInt(skipped) };
}

function unknownRunner(runner: string): PyError {
  return new PyError("ValueError", runner);
}

/** The tests the runner executed, skipped ones left out, or null without a summary. */
export function executedTests(runner: string, out: string): bigint | null {
  if (runner !== OTEST) throw unknownRunner(runner);
  const counts = otestCounts(out);
  return counts === null ? null : counts.passing + counts.failing;
}

/**
 * The ids of the failing tests, or null without a summary. otest reports the path of a spec and
 * no file, so an id is `spec > path | test name`.
 */
export function failingFiles(runner: string, out: string): string[] | null {
  if (runner !== OTEST) throw unknownRunner(runner);
  if (otestCounts(out) === null) return null;
  return pySorted(new Set(OTEST_FAILURE.findallTexts(ANSI.sub("", out)).map(pyStrip)));
}

/** Whether a path is a public test file of a repository under one of the roots. */
export function testFile(repository: string, path: string, roots: readonly string[]): boolean {
  const pattern = PUBLIC_TEST.get(repository);
  if (!pattern || pattern.match(path) === null) return false;
  return roots.some((root) => path.startsWith(`${root}/`));
}
