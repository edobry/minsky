"""Development profiles for the HARD-51 JavaScript and TypeScript repositories (mt#5468).

agent.profile merges these into TOOLCHAINS, PUBLIC_TEST and DEV_MEMORY_MB; agent.development and
agent.task_preflight call the runner parsers here for runners they do not know. Nothing here names a task.

Proton Mail WebClients (`webclients`) is a Yarn 3 monorepo (node-modules linker) whose Jest tests sit beside the
code they test, so a public test file lies inside an editable root. Each workspace has its own Jest config, so the
test command runs Jest from the workspace that holds the file. The `@proton/shared` specs run under Karma in a
headless Chromium and are not graded by the task verifier, so they are not public tests.

Tutanota runs every unit test in one process: `test/test.js` builds the packages, type-checks the project, bundles
the suite with esbuild and runs it under the in-repo `otest` runner. The test command does the same build without
the type check (that is `./dev check`) and runs the whole node suite; file arguments only name what the agent is
looking at.
"""
import re

ANSI = re.compile(r'\x1b\[[0-9;]*[A-Za-z]')

# Jest from the workspace that holds the test file. One workspace per call: Jest's summary line is per process,
# and agent.development counts executed tests from the one summary it finds.
WEBCLIENTS_TEST = r'''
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
for f in "$@"; do rel="$rel ${f#$ws/}"; done
cd "/app/$ws" && exec /app/node_modules/.bin/jest --runInBand --ci --silent --coverage=false --reporters=default --runTestsByPath $rel
'''

# test/TestBuilder.js's node build, run on the requested suites only: rebuild the packages (the grading patch can
# modify packages/otest), bundle test/tests/testInNode.ts with TestBuilder's esbuild settings plus one plugin that
# drops every other test suite's import from Suite.ts in memory (the checkout is not edited), and run it under otest.
# The full suite takes minutes under amd64 emulation and carries clock- and timing-dependent tests unrelated to any
# one task, so a whole-suite run cannot show whether the requested suites pass. TestBuilder's tsc step is
# `./dev check`'s job. Offline inputs, mounted read-only (agent/js_profiles.py MOUNTS, evals/hard51/README.md):
# better-sqlite3 and keytar compiled once in the pinned image (seeded into the gitignored test/native-cache, where
# TestBuilder's native plugins look first; without them they compile and need Node headers from the network), and
# a linux-arm64 esbuild of the image's version (its amd64 binary crashes in the Go runtime under emulation).
TUTANOTA_TEST = r'''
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
'''


# Read-only offline inputs for tutanota's test command, under pilot/dev/ (not committed; README says how to make them).
TUTANOTA_MOUNTS = [['pilot/dev/tutanota-native','/opt/minsky-native'],['pilot/dev/esbuild-arm64','/opt/esbuild']]

TOOLCHAINS = {
    'webclients': dict(
        language='typescript',
        # What the check and the test command cover: tsc -p packages/components type-checks that project and the
        # @proton/shared sources it imports (983 files, measured), and Jest runs from the components workspace.
        # The mail and drive applications are separate projects with their own Jest configs, so they stay out.
        roots=['packages/components','packages/shared'],
        editable=['packages/components','packages/shared/lib'],
        check=['/opt/bun','node_modules/typescript/lib/tsc.js','-p','packages/components','--noEmit','--pretty','false','--incremental','--tsBuildInfoFile','/tmp/dev.tsbuildinfo'],
        lint=['/opt/bun','node_modules/eslint/bin/eslint.js'],
        test=['sh','-c',WEBCLIENTS_TEST,'jest'],
        runner='jest',
        mounts=[],   # agent.profile adds BUN_MOUNTS
        env={'CI':'true','NODE_ENV':'test'},
        compose=[],
        hook_typecheck=True,
        control=['packages/components/preflight-control.ts',"export const preflightValue: number = 'wrong';\n",'TS2322'],
    ),
    'tutanota': dict(
        language='typescript',
        # packages/otest is the in-repo test runner; grading patches can change it, so it is synced like a test.
        roots=['src','test','packages/otest'],
        editable=['src'],
        # Developer documentation that accompanies some fixes; synced and accepted, never checked or tested.
        assets=['doc'],
        check=['/opt/bun','node_modules/typescript/lib/tsc.js','--noEmit','--pretty','false','--incremental','--tsBuildInfoFile','/tmp/dev.tsbuildinfo'],
        lint=['/opt/bun','node_modules/eslint/bin/eslint.js'],
        test=['sh','-c',TUTANOTA_TEST,'otest'],
        runner='otest',
        mounts=TUTANOTA_MOUNTS,   # agent.profile adds BUN_MOUNTS
        env={'CI':'true','TZ':'UTC','NODE_ENV':'test','ESBUILD_BINARY_PATH':'/opt/esbuild'},
        compose=[],
        hook_typecheck=True,
        control=['src/preflight-control.ts',"export const preflightValue: number = 'wrong';\n",'TS2322'],
    ),
}

# Modified grading files that count as public tests. WebClients: co-located Jest files in the workspaces the
# test command runs (not the Karma specs). Tutanota: the otest suites under test/tests (not the runner package).
PUBLIC_TEST = {
    'webclients': re.compile(r'^packages/components/(?:[^/]+/)*[^/]+\.test\.tsx?$'),
    'tutanota': re.compile(r'^test/tests/(?:[^/]+/)*[^/]+Test\.ts$'),
}

# Development container memory (MiB), measured in the pinned images with --cpus 2 (evals/hard51/README.md):
# WebClients peaked at 2.4 GB over a cold Jest run, a warm one and two type checks; tutanota's six public suites
# and its type check passed their preflight under 5120.
DEV_MEMORY_MB = {'webclients': 4096, 'tutanota': 5120}

RUNNERS = {'otest'}

def otest_counts(out):
    """{'passing': n, 'failing': n, 'skipped': n} from otest's report, or {} if it printed none."""
    text = ANSI.sub('', out)
    m = re.findall(r'passing: (\d+) failing: (\d+) skipped: (\d+)', text)
    if not m: return {}
    p, f, s = (int(x) for x in m[-1])
    return dict(passing=p, failing=f, skipped=s)

def executed_tests(runner, out):
    """Tests the runner executed (skips excluded), or None without a summary."""
    if runner == 'otest':
        c = otest_counts(out)
        return c['passing'] + c['failing'] if c else None
    raise ValueError(runner)

def failing_files(runner, out):
    """Failing test ids, or None without a summary. otest reports spec paths, not files, so the ids are
    'spec > path | test name'."""
    if runner == 'otest':
        if not otest_counts(out): return None
        return sorted(set(m.strip() for m in re.findall(r'^FAIL (.+)$', ANSI.sub('', out), re.M)))
    raise ValueError(runner)

def test_file(repository, path, roots):
    """True when PATH is a public test file of REPOSITORY under one of ROOTS, even inside an editable root."""
    pattern = PUBLIC_TEST.get(repository)
    return bool(pattern and pattern.match(path) and any(path.startswith(r+'/') for r in roots))
