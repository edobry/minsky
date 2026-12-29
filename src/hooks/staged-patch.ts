/**
 * Both staged checks compare the same index lines against each parent. Stream
 * the patch: collecting it through execGitWithTimeout can exceed the command
 * buffer even when every individual file is small.
 */
import { execGitWithTimeout } from "@minsky/domain/utils/git-exec";
import { readFile } from "fs/promises";
import { isAbsolute, join } from "path";

const DIFF_TIMEOUT_MS = 15000;
const DIFF_ARGS = [
  "diff",
  "--cached",
  "-U0",
  "--no-color",
  "--no-renames",
  "--diff-filter=ACMR",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

type Location = { filePath: string; line: number };
type CheckLine<T> = (filePath: string, line: number, text: string) => T[];

function diffPath(header: string): string | null {
  const target = header.slice(4).trim();
  if (target === "/dev/null") return null;
  const unquoted = target.startsWith('"') && target.endsWith('"') ? target.slice(1, -1) : target;
  return unquoted.replace(/^b\//, "");
}

function patchScanner<T>(checkLine: CheckLine<T>) {
  const violations: T[] = [];
  let currentPath: string | null = null;
  let newLine = 0;
  let inHunk = false;

  function accept(raw: string): void {
    if (raw.startsWith("diff --git")) {
      currentPath = null;
      inHunk = false;
      return;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      currentPath = diffPath(raw);
      return;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
    } else if (raw.startsWith("+")) {
      if (currentPath !== null) {
        for (const hit of checkLine(currentPath, newLine, raw.slice(1))) violations.push(hit);
      }
      newLine += 1;
    } else if (inHunk && raw.startsWith(" ")) {
      // diff.interHunkContext can join nearby zero-context hunks.
      newLine += 1;
    }
  }
  return { accept, violations };
}

export function scanPatchText<T>(text: string, checkLine: CheckLine<T>): T[] {
  const scanner = patchScanner(checkLine);
  for (const line of text.split("\n")) scanner.accept(line);
  return scanner.violations;
}

async function drain(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  consume: (chunk: string) => void
) {
  const decoder = new TextDecoder();
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(value) {
        consume(decoder.decode(value, { stream: true }));
      },
      close() {
        consume(decoder.decode());
      },
    }),
    { signal }
  );
}

type DiffProcess = Pick<
  Bun.Subprocess<"ignore", "pipe", "pipe">,
  "stdout" | "stderr" | "exited" | "exitCode" | "signalCode" | "kill"
>;

/** A partial patch is never a successful check. Drain both pipes while waiting for Git. */
export async function readDiffOutput(
  proc: DiffProcess,
  accept: (line: string) => void,
  deadline = AbortSignal.timeout(DIFF_TIMEOUT_MS)
): Promise<void> {
  let pending = "";
  let diagnostic = "";
  const stop = () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  };
  if (deadline.aborted) stop();
  else deadline.addEventListener("abort", stop);
  try {
    const [code] = await Promise.all([
      proc.exited,
      drain(proc.stdout, deadline, (chunk) => {
        // Search only the new chunk. A long unfinished line needn't be rescanned on every read.
        let start = 0;
        for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
          accept(pending + chunk.slice(start, end));
          pending = "";
          start = end + 1;
        }
        pending += chunk.slice(start);
      }),
      drain(proc.stderr, deadline, (chunk) => {
        // Keep the first diagnostic, but don't leave Git blocked on a full pipe.
        diagnostic += chunk.slice(0, 4096 - diagnostic.length);
      }),
    ]);
    deadline.throwIfAborted();
    if (code !== 0) throw new Error(`Git diff failed (exit ${code}): ${diagnostic.trim()}`);
    if (pending) accept(pending);
  } catch (error) {
    if (deadline.aborted) throw new Error(`Git diff timed out after ${DIFF_TIMEOUT_MS}ms`);
    stop();
    throw error;
  } finally {
    deadline.removeEventListener("abort", stop);
  }
}

async function scanAgainst<T>(
  projectRoot: string,
  checkLine: CheckLine<T>,
  paths: readonly string[],
  parent?: string
): Promise<T[]> {
  const args = [...DIFF_ARGS];
  if (parent) args.push(parent);
  args.push("--", ...paths);
  const proc = Bun.spawn(["git", ...args], {
    cwd: projectRoot,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", HUSKY: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const scanner = patchScanner(checkLine);
  await readDiffOutput(proc, scanner.accept);
  return scanner.violations;
}

/**
 * Pure: keep only the violations that are also present in `otherParent` — the
 * same file and the same line of the new (index) version. Both inputs diff the
 * same index, so the new-side line numbers are directly comparable.
 */
export function keepViolationsAddedVsBothParents<T extends Location>(
  vsHead: T[],
  vsMergeHead: readonly Location[]
): T[] {
  const alsoNew = new Set(vsMergeHead.map((v) => `${v.filePath}:${v.line}`));
  return vsHead.filter((v) => alsoNew.has(`${v.filePath}:${v.line}`));
}

/**
 * The commit being merged in, or null when no merge is in progress.
 *
 * Read from the `MERGE_HEAD` FILE in the git directory, never by resolving the
 * name `MERGE_HEAD` as a revision: a branch or tag of that name would resolve
 * too, and an ordinary commit would then be judged as a merge against it.
 */
export async function readMergeHead(projectRoot: string): Promise<string | null> {
  const gitPath = await execGitWithTimeout("rev-parse", "rev-parse --git-path MERGE_HEAD", {
    workdir: projectRoot,
    timeout: DIFF_TIMEOUT_MS,
  });
  const relative = gitPath.stdout.toString().trim();
  const file = isAbsolute(relative) ? relative : join(projectRoot, relative);
  let content: string;
  try {
    content = String(await readFile(file, "utf-8"));
  } catch {
    // intentional-swallow: no MERGE_HEAD file is the ordinary non-merge commit,
    // which keeps the stricter HEAD-only check.
    return null;
  }
  const sha = content.split("\n")[0]?.trim() ?? "";
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? sha : null;
}

export async function scanStagedPatch<T extends Location>(
  projectRoot: string,
  checkLine: CheckLine<T>,
  paths: readonly string[] = []
): Promise<T[]> {
  const violations = await scanAgainst(projectRoot, checkLine, paths);
  if (violations.length === 0) return violations;
  const mergeHead = await readMergeHead(projectRoot);
  if (!mergeHead) return violations;
  const other = await scanAgainst(projectRoot, checkLine, paths, mergeHead);
  return keepViolationsAddedVsBothParents(violations, other);
}
