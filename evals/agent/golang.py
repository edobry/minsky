"""Go repositories in the offline development environment (mt#5466).

Go keeps a package's tests beside its sources (`x.go` and `x_test.go` in one directory), so unlike the
JavaScript and Python profiles there is no separate test root: every synced Go root holds both. What makes a
file a test is its `_test.go` suffix, and what `go test` runs is a package directory, not a file. So
`./dev test internal/config/config_test.go` runs `go test -v` on `./internal/config`, the same package-level
invocation the task's own verifier (tests/run_script.sh) makes.

Executed tests are counted the way the verifier's tests/parser.py counts them: every `--- PASS|FAIL|SKIP|ERROR:`
line of `go test -v` output, subtests included. A package that fails to build prints `FAIL <pkg> [build failed]`
and no result lines, so it contributes zero executed tests rather than a pass.

Nothing here reads a task's statement, tests or reference patch. Paths reach these commands only after
agent.development.command has validated them, and the scripts below never interpolate them into shell text:
they arrive as positional arguments.
"""
import re

# The verifier's own result-line pattern (tests/parser.py in every Go task of the pinned suite).
RESULT = re.compile(r'^\s*--- (PASS|FAIL|SKIP|ERROR):\s+(.+?)\s+\(.*\)$', re.M)
# `go test` package summaries: 'ok  \t<pkg>\t0.1s', 'FAIL\t<pkg>\t0.1s', 'FAIL\t<pkg> [build failed]', '?   \t<pkg>\t[no test files]'.
SUMMARY = re.compile(r'^(ok|FAIL|\?)[ \t]+(\S+)', re.M)
TEST_FILE = re.compile(r'^(?:[\w.@+-]+/)*[\w.@+-]+_test\.go$')
SOURCE_FILE = re.compile(r'^(?:[\w.@+-]+/)*[\w.@+-]+\.go$')

# Offline Go: no module proxy (a missing module fails at once instead of waiting on DNS), no toolchain download,
# no telemetry. -p=2 matches the development container's two CPUs, so parallel compiles stay inside its memory.
ENV = {'CI': 'true', 'GOPROXY': 'off', 'GOTOOLCHAIN': 'local', 'GOTELEMETRY': 'off', 'GOFLAGS': '-p=2'}

# Each file argument becomes its package directory, deduplicated: x/y/a_test.go -> ./x/y, a_test.go -> ./.
# The patterns take a leading '(' because an unbalanced ')' inside $(...) ends the substitution in bash.
_PACKAGES = 'set -- $(for f do case $f in (*/*) d=${f%/*};; (*) d=.;; esac; printf "./%s\\n" "$d"; done | sort -u)'


def test_command(tags=()):
    """`go test -v` over the packages of the given test files; -count=1 so a cached result is never reported."""
    flags = ' '.join(['-v', '-count=1', *(['-tags', ','.join(tags)] if tags else [])])
    return ['sh', '-c', f'{_PACKAGES}; exec go test {flags} "$@"', 'gotest']


def vet_command(tags=()):
    """`go vet` over the packages of the given source files: the per-package type check behind ./dev lint."""
    flags = ''.join([' -tags ', ','.join(tags)]) if tags else ''
    return ['sh', '-c', f'{_PACKAGES}; exec go vet{flags} "$@"', 'govet']


def syntax_check(dirs):
    """Project-wide check: gofmt's parser over every Go root. Syntax errors print as file:line:col on stderr and
    exit 2; the formatting file list on stdout is discarded, so an unformatted but valid file is not a diagnostic.
    It reads no module cache and builds nothing, so it is the same on every host and fast under emulation."""
    return ['sh', '-c', 'gofmt -e -l "$@" >/dev/null', 'gofmt', *dirs]


def control(directory):
    """A Go file with a syntax error that the check must report, then forget once it is removed."""
    return [f'{directory}/preflight_control.go', 'package preflight\n\nfunc preflightControl( {\n}\n', "expected ')'"]


def executed(out):
    """Tests the verifier would count in OUT, or None when no package summary shows `go test` reached a result."""
    if not SUMMARY.search(out): return None
    return len(RESULT.findall(out))


def failing(public_tests, out):
    """Public test files whose package failed (to build or to pass), plus any failing package that holds none of
    them; None when OUT has no package summary at all (the runner crashed before reporting)."""
    summaries = SUMMARY.findall(out)
    if not summaries: return None
    # Longest directory first: a package whose path ends in two public directories goes to the more specific one.
    dirs = sorted({t.rsplit('/', 1)[0] for t in public_tests if '/' in t}, key=len, reverse=True)
    bad = set()
    for status, pkg in summaries:
        if status != 'FAIL': continue
        d = next((d for d in dirs if pkg.endswith('/'+d)), None)
        bad.update([t for t in public_tests if t.rsplit('/', 1)[0] == d] if d else [pkg])
    return sorted(bad)


def check_files(op, files, roots, editable):
    """Paths for ./dev test (existing `_test.go` files under the synced Go roots) or ./dev lint (non-test `.go`
    files under the editable roots). Raises ValueError otherwise; the caller has already rejected `..`,
    absolute paths and unusual characters."""
    under = lambda p, rs: any(p.startswith(r+'/') for r in rs)
    if op == 'test' and all(TEST_FILE.match(p) and under(p, roots) for p in files): return
    if op == 'lint' and all(SOURCE_FILE.match(p) and not TEST_FILE.match(p) and under(p, editable) for p in files): return
    raise ValueError('Expected check, test <path/x_test.go> or lint <path/x.go> under '+', '.join(roots))


def toolchain(go_roots, files, *, editable=None, assets=(), tags=(), control_dir):
    """A TOOLCHAINS entry for a Go repository.

    GO_ROOTS are directories holding Go packages and their tests; FILES are root-level module files (go.mod,
    go.sum, go.work.sum) synced and editable as exact paths. EDITABLE narrows the production roots when a Go root
    holds only test helpers. ASSETS are non-Go production roots (schemas, translations, UI sources) that are
    synced and may appear in a reference patch but are never checked or tested."""
    if not set(files) <= FILE_ROOTS: raise ValueError(f'Not a known repository-root file: {sorted(set(files) - FILE_ROOTS)}')
    editable = list(editable if editable is not None else go_roots)
    return dict(
        language='go',
        roots=[*go_roots, *files],
        editable=[*editable, *files],
        assets=list(assets),
        check=syntax_check(go_roots),
        lint=vet_command(tags),
        test=test_command(tags),
        runner='gotest',
        mounts=[],
        env=dict(ENV),
        compose=[],
        hook_typecheck=False,
        control=control(control_dir),
    )


# Repository-root files a profile may list as a root. Only these match a root by exact path; every other root is a
# directory, so a file that merely shares a directory root's name (res/css) is still outside it.
FILE_ROOTS = frozenset({'go.mod', 'go.sum', 'go.work.sum'})

# Roots are the directories the HARD-51 reference and grading patches reach, plus the module files; nothing
# else in these repositories is synced. Listed per repository, never inferred from a task.
TOOLCHAINS = {
    # Flipt keeps its CI module (build/) and examples in a go.work workspace beside the main module.
    'flipt': toolchain(['internal', 'cmd', 'config', 'build', 'examples'], ['go.mod', 'go.sum', 'go.work.sum'],
                       control_dir='internal'),
    # Navidrome's tests/ holds shared test helpers (mocks), which grading patches change and references never do.
    # Its verifier builds with -tags netgo. resources/i18n (translations) and ui/src (the web client) are production
    # assets: the Go verifier never runs them.
    'navidrome': toolchain(['core', 'db', 'model', 'persistence', 'scanner', 'server', 'utils', 'tests'],
                           ['go.mod', 'go.sum'],
                           editable=['core', 'db', 'model', 'persistence', 'scanner', 'server', 'utils'],
                           assets=['resources/i18n', 'ui/src'], tags=['netgo'], control_dir='core'),
    'vuls': toolchain(['config', 'gost', 'models', 'oval', 'scanner'], ['go.mod', 'go.sum'], control_dir='scanner'),
    # A reference that also edits Teleport's changelog or design documents (rfd/) stays an edit restriction: they
    # are top-level trees, which asset roots never are.
    'teleport': toolchain(['lib', 'tool'], ['go.mod', 'go.sum'], control_dir='lib'),
}

# Only `_test.go` files are public tests: grading patches also change fixtures, test helpers and integration
# harnesses (Flipt's build/testing), which are synced but are not runnable test files.
PUBLIC_TEST = {repo: TEST_FILE for repo in TOOLCHAINS}

# Development container memory (MiB) per repository. Provisional until measured against each image; the measured
# peaks are recorded in the preflight records (checks.memory_peak_mib) and the values here follow them.
DEV_MEMORY_MB = {'flipt': 4096, 'navidrome': 4096, 'vuls': 4096, 'teleport': 6144}
