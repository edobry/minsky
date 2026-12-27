/**
 * No tracked script or doc may start a native PostgreSQL server on macOS (mt#5819).
 *
 * Local servers run in disposable Docker containers
 * (`scripts/lib/throwaway-postgres.ts`). This reads every tracked text file and
 * fails on a server-tool name or a service start outside the exemptions below.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is the tracked tree itself */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");

/** Server tools and service starts. A hyphenated or dotted neighbour (`x-initdb.d`) is not one. */
const NATIVE_SERVER_START =
  /(?<![\w-])(?:initdb|pg_ctl|pg_ctlcluster|pg_createcluster)(?![\w-]|\.\w)|\bbrew\s+services\s+(?:start|restart|run)\s+postgres|(?<![\w-])postgres\s+-D\s/;

const SCANNED = /\.(?:sh|bash|zsh|ts|tsx|js|mjs|cjs|py|md|mdc|json|ya?ml|toml)$|(?:^|\/)[^./]+$/;

/** Whole files or directories that may name the tools, each with its reason. */
const EXEMPT: Record<string, string> = {
  "deploy/minikube/": "its database files and runbooks describe servers that run in containers",
  "evals/agent/paired_client_postgres.py":
    "runs only inside the benchmark's disposable Linux container; it refuses any other platform",
  "scripts/lib/ci-native-postgres.ts": "the Linux CI runner path; it throws on any other platform",
  "scripts/lib/ci-native-postgres.test.ts": "asserts the Linux-only refusal of that path",
  "tests/architecture/no-native-postgres-start.test.ts": "this check",
};

export function findNativeStarts(path: string, text: string): string[] {
  if (Object.keys(EXEMPT).some((e) => (e.endsWith("/") ? path.startsWith(e) : path === e))) {
    return [];
  }
  return text
    .split("\n")
    .flatMap((line, i) =>
      NATIVE_SERVER_START.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []
    );
}

function trackedFiles(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (!listed.success) throw new Error(`git ls-files failed: ${listed.stderr?.toString()}`);
  return listed.stdout
    .toString()
    .split("\0")
    .filter((path) => SCANNED.test(path));
}

describe("native PostgreSQL server starts", () => {
  test("no tracked script or doc starts one", () => {
    const files = trackedFiles();
    expect(files.length).toBeGreaterThan(500);
    const found = files.flatMap((path) => {
      const full = join(REPO, path);
      // Tracked but deleted in the working tree, or a directory-shaped entry.
      if (!existsSync(full) || !Bun.file(full).size) return [];
      return findNativeStarts(path, readFileSync(full, "utf8") as string);
    });
    expect(found).toEqual([]);
  });

  test.each([
    ["scripts/x.sh", "initdb -D db -A trust -U smoke >/dev/null"],
    ["scripts/x.sh", "pg_ctl -D db start"],
    ["scripts/x.ts", 'run("pg_ctl", "-D", data);'],
    ["docs/x.md", "Run `brew services start postgresql@17`."],
    ["docs/x.md", "postgres -D /usr/local/var/postgres"],
  ])("flags a start in %s: %s", (path, line) => {
    expect(findNativeStarts(path, line)).toHaveLength(1);
  });

  // CI does not run the Python tests under evals/, so the condition for that exemption is checked here too.
  test("the exempt benchmark database checks its platform before it starts anything", () => {
    const source = readFileSync(join(REPO, "evals/agent/paired_client_postgres.py"), "utf8");
    const check = source.search(/^ {4}require\(sys\.platform == "linux", /m);
    expect(check).toBeGreaterThan(-1);
    expect(source.search(NATIVE_SERVER_START)).toBeGreaterThan(check);
  });

  test("allows lookalikes and the exempt paths", () => {
    expect(findNativeStarts("x.ts", "/docker-entrypoint-initdb.d")).toEqual([]);
    expect(findNativeStarts("deploy/minikube/backup.ts", "pg_ctl stop")).toEqual([]);
  });
});
