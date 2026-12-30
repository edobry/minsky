/**
 * The toolchains of the benchmark's repositories, and which of their files are public tests. Part
 * of the port of `agent/profile.py`; its behaviour is specified in
 * `docs/architecture/evals/profile.md`. The Go repositories are in `golang.ts`, WebClients and
 * Tutanota in `js_profiles.ts`.
 */
import { type PyPattern, pyRegex } from "../parity/py/regex";
import { pyRepr } from "../parity/py/repr";
import * as golang from "./golang";
import * as jsProfiles from "./js_profiles";
import type { Toolchain } from "./toolchain";

/**
 * Mount sources and Compose files are stored relative to the `evals` folder, so that a
 * preflight record carries no machine path. `host()` in `profile.ts` resolves them where they are
 * used.
 */
export const BUN_MOUNTS: readonly (readonly string[])[] = [
  ["pilot/dev/bun", "/opt/bun"],
  ["pilot/dev/arm", "/lib/aarch64-linux-gnu"],
  ["pilot/dev/arm/ld-linux-aarch64.so.1", "/lib/ld-linux-aarch64.so.1"],
];

function bunMounts(): string[][] {
  return BUN_MOUNTS.map((mount) => [...mount]);
}

/**
 * A Python program for the task's container that compiles every module the loop names: it reports
 * syntax errors with file and line, writes no bytecode and exits 1 when a module fails. The text
 * is stored in preflight records and compared with them, so every byte counts.
 */
function compileScript(loop: string): string {
  return [
    "import pathlib,sys",
    "bad=0",
    loop,
    "    try: compile(p.read_bytes(),str(p),'exec')",
    `    except (SyntaxError,ValueError) as e: bad=1; print(f'{p}:{getattr(e,"lineno",0)}: {type(e).__name__}: {getattr(e,"msg",e)}')`,
    "sys.exit(bad)",
    "",
  ].join("\n");
}

/** The check of Ansible's `lib`. */
export const PY_COMPILE = compileScript("for p in sorted(pathlib.Path('lib').rglob('*.py')):");

/**
 * The same check over several source roots. Its loop is written another way than the one of
 * `PY_COMPILE`, so that Ansible's command, and with it every Ansible preflight record, stays as
 * it was.
 */
export function pyCompileRoots(...roots: string[]): string {
  const names = roots.map(pyRepr).join(",");
  return compileScript(
    `for p in sorted(q for r in (${names},) for q in pathlib.Path(r).rglob('*.py')):`
  );
}

export const PYTEST: readonly string[] = [
  ...["python", "-m", "pytest", "-p", "no:cacheprovider", "-rfE", "-q", "--tb=short"],
];

const BUN = "/opt/bun";
const ESLINT = [BUN, "node_modules/eslint/bin/eslint.js"];
const PY_LINT = ["python", "-m", "py_compile"];
const PY_CONTROL_TEXT = "def preflight_control(:\n";
const PY_CONTROL_ERROR = "SyntaxError";

/** What the three Python repositories have in common. */
function pythonToolchain(
  tool: Pick<Toolchain, "roots" | "editable" | "test" | "env"> & {
    assets?: string[];
    program: string;
    controlFile: string;
  }
): Toolchain {
  const { program, controlFile, roots, editable, assets, test, env } = tool;
  return {
    language: "python",
    roots,
    editable,
    ...(assets ? { assets } : {}),
    check: ["python", "-c", program],
    lint: [...PY_LINT],
    test,
    runner: "pytest",
    mounts: [],
    env,
    compose: [],
    hook_typecheck: false,
    control: [controlFile, PY_CONTROL_TEXT, PY_CONTROL_ERROR],
  };
}

const MOCHA =
  '(redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes --protected-mode no --appendonly yes >/dev/null) && until redis-cli ping >/dev/null 2>&1; do sleep 1; done; mkdir -p logs && touch logs/output.log && NODE_ENV=test TEST_ENV=development npx mocha --reporter=json --bail=false --timeout=10000 "$@"'; // node-shim-allow: runs in NodeBB's own container and is compared with its records byte for byte

/**
 * The toolchain of each repository. A task is supported only when its repository is listed.
 * `check` is the static check of the whole project, run before and after each change.
 */
export const TOOLCHAINS: ReadonlyMap<string, Toolchain> = new Map<string, Toolchain>([
  [
    "element-web",
    {
      language: "typescript",
      roots: ["src", "test"],
      editable: ["src"],
      // Production stylesheets. Only res/css: the rest of res/ stays out of the synced set.
      assets: ["res/css"],
      check: [
        ...[BUN, "node_modules/typescript/lib/tsc.js", "--noEmit", "--pretty", "false"],
        ...["--incremental", "--tsBuildInfoFile", "/tmp/dev.tsbuildinfo"],
      ],
      lint: [...ESLINT],
      test: ["./node_modules/.bin/jest", "--runInBand", "--silent", "--runTestsByPath"],
      runner: "jest",
      mounts: bunMounts(),
      env: { CI: "true" },
      compose: [],
      hook_typecheck: true,
      control: [
        "src/preflight-control.ts",
        "export const preflightValue: number = 'wrong';\n",
        "TS2322",
      ],
    },
  ],
  [
    "NodeBB",
    {
      language: "javascript",
      roots: ["src", "public", "test"],
      editable: ["src", "public"],
      check: [...ESLINT, "--format", "unix", "src", "public/src"],
      lint: [...ESLINT],
      test: ["sh", "-c", MOCHA, "mocha"],
      runner: "mocha",
      mounts: [
        ...bunMounts(),
        ["pilot/allocator/libjemalloc.so.2", "/opt/minsky-compat/libjemalloc.so.2"],
      ],
      env: { CI: "true", LD_LIBRARY_PATH: "/opt/minsky-compat" },
      compose: ["pilot/allocator/compose.yaml"],
      hook_typecheck: false,
      control: [
        "src/preflight-control.js",
        "'use strict';\n\nmodule.exports = preflightUndefined;\n",
        "no-undef",
      ],
    },
  ],
  [
    "ansible",
    pythonToolchain({
      roots: ["lib", "test"],
      editable: ["lib"],
      // Changelog fragments (YAML release notes) come with most Ansible fixes.
      assets: ["changelogs/fragments"],
      program: PY_COMPILE,
      test: [...PYTEST],
      env: {
        CI: "true",
        PYTHONPATH: "/app/lib:/app/test/lib",
        PYTHONDONTWRITEBYTECODE: "1",
      },
      controlFile: "lib/ansible/preflight_control.py",
    }),
  ],
  ...golang.TOOLCHAINS,
  // Open Library's unit tests live beside the code, so the test roots are the editable roots, and
  // PUBLIC_TEST says which files are tests.
  [
    "openlibrary",
    pythonToolchain({
      roots: ["openlibrary", "scripts"],
      editable: ["openlibrary", "scripts"],
      program: pyCompileRoots("openlibrary", "scripts"),
      test: [...PYTEST],
      env: { CI: "true", PYTHONPATH: "/app", PYTHONDONTWRITEBYTECODE: "1" },
      controlFile: "openlibrary/preflight_control.py",
    }),
  ],
  // qutebrowser's doc/help holds the command reference some fixes regenerate. Some of its unit
  // tests need an X display: xvfb-run supplies it, because the server of the pytest-xvfb plugin
  // dies at exit and turns a passing run into exit 1.
  [
    "qutebrowser",
    pythonToolchain({
      roots: ["qutebrowser", "tests"],
      editable: ["qutebrowser"],
      assets: ["doc/help"],
      program: pyCompileRoots("qutebrowser"),
      test: ["xvfb-run", "-a", ...PYTEST, "-p", "no:xvfb", "--benchmark-disable"],
      env: { CI: "true", QT_QPA_PLATFORM: "offscreen", PYTHONDONTWRITEBYTECODE: "1" },
      controlFile: "qutebrowser/preflight_control.py",
    }),
  ],
  ...Array.from(jsProfiles.TOOLCHAINS, ([repo, tool]): [string, Toolchain] => [
    repo,
    { ...tool, mounts: [...bunMounts(), ...tool.mounts] },
  ]),
]);

/**
 * Memory limit (MiB) of each repository's development container, the same for every arm. It is not
 * part of the preflight record.
 */
export const DEV_MEMORY_MB: ReadonlyMap<string, bigint> = new Map([
  ["element-web", 5120n],
  ["NodeBB", 3072n],
  ["ansible", 3072n],
  ["openlibrary", 3072n],
  ["qutebrowser", 3072n],
  ...golang.DEV_MEMORY_MB,
  ...jsProfiles.DEV_MEMORY_MB,
]);

/**
 * Which changed grading files the runner can execute as a public test. A repository that is not
 * listed runs every changed file under its test roots.
 */
export const PUBLIC_TEST: ReadonlyMap<string, PyPattern> = new Map([
  // Only unit test modules: Ansible's grading patches also change integration YAML, ignore lists
  // and helpers, which pytest cannot run.
  ["ansible", pyRegex(String.raw`^test/units/(?:[^/]+/)*test_[^/]+\.py$`)],
  [
    "openlibrary",
    pyRegex(String.raw`^(?:openlibrary|scripts)/(?:[^/]+/)*tests/(?:[^/]+/)*test_[^/]+\.py$`),
  ],
  ["qutebrowser", pyRegex(String.raw`^tests/unit/(?:[^/]+/)*test_[^/]+\.py$`)],
  ...golang.PUBLIC_TEST,
  ...jsProfiles.PUBLIC_TEST,
]);
