/**
 * What the benchmark's `runner` digest reads, for the tests that guard it.
 *
 * `freeze()` in `evals/agent/client.py` hashes the runner's own Python files into every trial's
 * harness fingerprint, and results are only compared when fingerprints match. The port must
 * therefore know exactly which files that hash covers. Test files do not touch the file system
 * themselves; they call the functions here.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const EVALS = resolve(import.meta.dir, "..", "..");

/** The expression that picks the files, as `client.py` and `parity/probe.py` both spell it. */
export const RUNNER_EXPRESSION =
  "acct.tree_digest(F,[p.name for p in F.glob('*.py')]+['local.sb'])";

/** The text of a file under `evals/`. */
export function evalsSource(path: string): string {
  return readFileSync(join(EVALS, path), "utf8");
}

/** The benchmark's own runner directory. */
export function agentDirectory(): string {
  return join(EVALS, "agent");
}

/** A temporary directory with the given files, each path relative to it. */
export function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "parity-fingerprint-"));
  addFiles(root, files);
  return root;
}

export function addFiles(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

export function removeFiles(root: string, paths: string[]): void {
  for (const path of paths) rmSync(join(root, path));
}

export function removeTree(root: string): void {
  rmSync(root, { recursive: true, force: true });
}
