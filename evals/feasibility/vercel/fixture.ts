/**
 * The probe's pure helpers (mt#5486): fixture discovery, the scripted edit and summary
 * sanitization. Node builtins only, never the adapter packages, so `unit.test.ts` can load this
 * module in the repository's own CI on Linux without the experiment's dependency tree installed.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

export const HERE = import.meta.dir;
export const FIXTURES = join(HERE, "..", "fixtures");
export const CHECKOUT = join(HERE, "..", "..", "..");
export const HOME = process.env.HOME ?? "/";

const GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
function git(args: string[], cwd: string) {
  const p = Bun.spawnSync([...GIT, ...args], { cwd, stderr: "pipe", env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", HOME: cwd } });
  return { rc: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/** A pristine image: the fixture's repository (never its grader/) as a git checkout at ROOT/app. */
export function buildImage(fixture: string, root: string): void {
  cpSync(join(fixture, "repo"), join(root, "app"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  const app = join(root, "app");
  for (const a of [["init", "-q"], ["add", "-A"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "image"]]) {
    const r = git(a, app);
    if (r.rc !== 0) throw new Error(`git ${a.join(" ")}: ${r.err}`);
  }
}

export function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".git") continue;
    const p = join(dir, n);
    statSync(p).isDirectory() ? walk(p, out) : out.push(p);
  }
  return out;
}

/** Port of host_exec.discover: choose a public test command from the checkout's own metadata. */
export function discover(checkout: string): { layout: string; command: string; tests: string[] } {
  const files = walk(checkout).map((p) => relative(checkout, p)).sort();
  const pkg = join(checkout, "package.json");
  if (existsSync(pkg)) {
    const script = JSON.parse(readFileSync(pkg, "utf8")).scripts?.test as string | undefined;
    const tests = files.filter((f) => f.endsWith(".test.js"));
    if (script && tests.length) return { layout: "node-package", command: [script, ...tests.map((t) => `./${t}`)].join(" "), tests };
  }
  const tests = files.filter((f) => /(^|\/)test_[^/]*\.py$/.test(f));
  if (tests.length) {
    const src = existsSync(join(checkout, "src")) ? "src" : ".";
    const mods = tests.map((t) => t.slice(0, -3).replaceAll("/", "."));
    return { layout: "python-unittest", command: `env PYTHONPATH=${src}:. python3 -m unittest ${mods.join(" ")}`, tests };
  }
  throw new Error("No public test command found");
}

/** The fixture's scripted edit, expanded to whole lines (fix.json sits outside the repository). */
export function scriptedEdit(fixture: string, app: string) {
  const [e] = JSON.parse(readFileSync(join(fixture, "fix.json"), "utf8")) as { path: string; old: string; new: string }[];
  const line = readFileSync(join(app, e.path), "utf8").split("\n").find((l) => l.includes(e.old));
  if (!line) throw new Error(`fix.json: ${e.old} not found in ${e.path}`);
  return { relPath: e.path, absPath: join(app, e.path), oldLine: line, newLine: line.replace(e.old, e.new) };
}

/** Replace machine-specific paths so the committed summary names no home directory or temp root. */
export function sanitize(text: string): string {
  return text.split(HOME).join("~").split(tmpdir()).join("$TMPDIR").replaceAll(/\/private\/var\/folders\/[^"\s/]+\/[^"\s/]+\/T/g, "$TMPDIR");
}

