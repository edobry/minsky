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
    applications/mail/*) w=applications/mail ;;
    applications/drive/*) w=applications/drive ;;
    *) echo "No Jest workspace for $f" >&2; exit 2 ;;
  esac
  if [ -n "$ws" ] && [ "$ws" != "$w" ]; then echo "Run test files from one workspace at a time" >&2; exit 2; fi
  ws=$w
done
[ -n "$ws" ] || { echo "Specify a test file" >&2; exit 2; }
rel=''
for f in "$@"; do rel="$rel ${f#$ws/}"; done
cd "/app/$ws" && exec /app/node_modules/.bin/jest --runInBand --ci --silent --coverage=false --runTestsByPath $rel
'''

# test/test.js without its `tsc` step (`./dev check` owns the type check): rebuild the packages, which the grading
# patch can modify, bundle the suite and run it in node. Prints otest's report and exits 1 on any failing test.
TUTANOTA_TEST = r'''
cd /app/test || exit 2
exec node --enable-source-maps --input-type=module -e '
import { buildPackages } from "../buildSrc/packageBuilderFunctions.js"
import { runTestBuild } from "./TestBuilder.js"
await buildPackages("..")
await runTestBuild({ fast: true })
const { run } = await import("./build/testInNode.js")
const result = await run({})
process.exit(result.failingTests.length ? 1 : 0)
'
'''

TOOLCHAINS = {
    'webclients': dict(
        language='typescript',
        # Only the workspaces HARD-51 tasks touch, and only the source half of the two applications.
        roots=['packages/components','packages/shared','packages/testing','applications/mail/src','applications/drive/src'],
        editable=['packages/components','packages/shared/lib','packages/testing','applications/mail/src','applications/drive/src'],
        check=['/opt/bun','node_modules/typescript/lib/tsc.js','-p','packages/components','--noEmit','--pretty','false','--incremental','--tsBuildInfoFile','/tmp/dev.tsbuildinfo'],
        lint=['/opt/bun','node_modules/eslint/bin/eslint.js'],
        test=['sh','-c',WEBCLIENTS_TEST,'jest'],
        runner='jest',
        mounts=None,   # set by agent.profile: BUN_MOUNTS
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
        mounts=None,
        env={'CI':'true','TZ':'UTC','NODE_ENV':'test'},
        compose=[],
        hook_typecheck=True,
        control=['src/preflight-control.ts',"export const preflightValue: number = 'wrong';\n",'TS2322'],
    ),
}

# Modified grading files that count as public tests. WebClients: co-located Jest files in the workspaces the
# test command runs (not the Karma specs). Tutanota: the otest suites under test/tests (not the runner package).
PUBLIC_TEST = {
    'webclients': re.compile(r'^(?:packages/components|applications/(?:mail|drive)/src)/(?:[^/]+/)*[^/]+\.test\.tsx?$'),
    'tutanota': re.compile(r'^test/tests/(?:[^/]+/)*[^/]+Test\.ts$'),
}

# Development container memory (MiB). Placeholders until measured in the pinned images; see evals/hard51/README.md.
DEV_MEMORY_MB = {'webclients': 5120, 'tutanota': 5120}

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
