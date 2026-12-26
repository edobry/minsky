/**
 * Exact local success reuse for the two full typecheck callers. Edit/stop proofs use
 * a different input policy and are neither read nor updated here.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { takeMachineSlot } from "./machine-slots";
import { ancestorInputs, createInputReader } from "./typecheck-inputs";
import { TSGO_BIN_RELATIVE } from "./tsgo-binary";

export interface TypecheckRequest {
  root: string;
  checker: string;
  args: string[];
  waitUntil: number;
}

interface Output {
  stdout: string;
  stderr: string;
}

export type RecordPass = (output: Output) => void;

export interface ProofStore {
  lock(key: string, waitUntil: number): Promise<(() => void) | undefined>;
  read(key: string): string;
  write(key: string, proof: string): void;
  now(): number;
  ancestors?: () => string;
  fingerprint(
    input: TypecheckRequest,
    files: string[],
    started: number,
    publishing: boolean
  ): string | undefined;
}

export const LIST_INPUTS = ["--listFiles", "--diagnostics"];

/** An exit code alone cannot tell us that the last file made it through the pipe. */
export function splitTypecheckOutput(stdout: string): { diagnostics: string; files?: string[] } {
  const lines = stdout.split("\n");
  const last = lines.at(-2);
  if (!last || !/^Total time:\s+[\d.]+s$/.test(last) || lines.at(-1) !== "") {
    return { diagnostics: stdout };
  }
  const index = lines.findLastIndex((line) => /^Files:\s+\d+$/.test(line));
  const count = Number(lines[index]?.slice("Files:".length));
  if (!count || count > index) return { diagnostics: stdout };
  const files = lines.slice(index - count, index);
  if (!files.every((path) => path.startsWith("/") && !path.includes(": error "))) {
    return { diagnostics: stdout };
  }
  const prefix = lines.slice(0, index - count);
  return { diagnostics: prefix.length ? `${prefix.join("\n")}\n` : "", files };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Keep branch files, including a symlinked cache and another user's cache, out of the trust path. */
export function localTypecheckStore(
  root: string,
  checker: string,
  env: Record<string, string | undefined> = process.env,
  account: () => Pick<ReturnType<typeof userInfo>, "homedir" | "uid"> = userInfo
): ProofStore | undefined {
  if (env.CI === "true" || env.CI === "1" || checker !== join(root, TSGO_BIN_RELATIVE)) {
    return undefined;
  }
  try {
    const { homedir, uid } = account();
    const base = join(homedir, ".local", "state", "minsky", "typecheck-results");
    if (!homedir || base.startsWith(`${root}/`) || base === root || realpathSync(root) !== root) {
      return undefined;
    }
    function privateFolder(dir: string) {
      mkdirSync(dir, { mode: 0o700, recursive: true });
      const stat = lstatSync(dir);
      if (realpathSync(dir) !== dir || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
        throw new Error("Typecheck results require a private folder");
      }
    }
    privateFolder(base);
    const file = (key: string) => join(base, key, "pass.json");
    return {
      now: Date.now,
      async lock(key, waitUntil) {
        const dir = join(base, key);
        privateFolder(dir);
        // SQLite releases the single place even on SIGKILL. Do not use a machine
        // place while waiting for another check of the same target.
        const hold = await takeMachineSlot({ dir, defaultLimit: 1, waitUntil });
        return hold.held ? hold.release : undefined;
      },
      read(key) {
        const path = file(key);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat) return "";
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.mode & 0o077) {
          throw new Error("Untrusted typecheck result");
        }
        return readFileSync(path, "utf8");
      },
      write(key, value) {
        const temp = join(base, key, randomUUID());
        writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
        renameSync(temp, file(key));
      },
      ancestors: () => ancestorInputs(root),
      fingerprint: createInputReader(),
    };
  } catch {
    // intentional-swallow: local reuse is optional, the caller runs the full checker.
    return undefined;
  }
}

function isList(value: unknown, root: string): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (line) => typeof line === "string" && line.startsWith(`${root}/`) && !line.includes("\r")
    )
  );
}

function matches(store: ProofStore, key: string, request: TypecheckRequest): boolean {
  const raw = store.read(key);
  if (!raw) return false;
  const proof: unknown = JSON.parse(raw);
  if (!proof || typeof proof !== "object" || !("files" in proof) || !("hash" in proof)) {
    return false;
  }
  const { files, hash } = proof;
  if (!isList(files, request.root) || typeof hash !== "string") return false;
  const value = store.fingerprint(request, files, store.now(), false);
  return value !== undefined && digest([key, files, value]) === hash;
}

/**
 * The caller reports output only for a clean exit. Lock wait and machine admission
 * share one absolute deadline. Keep the checker outside every recovery catch: a
 * failure or timeout must reach its caller exactly once.
 */
export async function runWithProof(
  store: ProofStore | undefined,
  request: TypecheckRequest,
  run: (record?: RecordPass) => Promise<void>
): Promise<void> {
  if (!store) return run();
  const { root, checker, args, waitUntil } = request;
  const key = digest([2, root, checker, args, LIST_INPUTS]);
  let release: (() => void) | undefined;
  try {
    release = await store.lock(key, waitUntil);
  } catch {
    // intentional-swallow: storage failure disables reuse.
  }
  if (!release) return run();

  try {
    try {
      if (matches(store, key, request)) return;
    } catch {
      // intentional-swallow: a damaged or unavailable proof cannot establish a pass.
    }
    const started = store.now();
    let ancestors: string | undefined;
    try {
      ancestors = store.ancestors?.();
    } catch {
      return await run();
    }
    let output: Output | undefined;
    await run((pass) => {
      output = pass;
    });
    if (!output || output.stderr) return;
    const { files, diagnostics } = splitTypecheckOutput(output.stdout);
    if (diagnostics || !isList(files, root)) return;
    try {
      if (store.ancestors?.() !== ancestors) return;
      const value = store.fingerprint(request, files, started, true);
      if (value !== undefined) {
        store.write(key, JSON.stringify({ files, hash: digest([key, files, value]) }));
      }
    } catch {
      // intentional-swallow: a failed save cannot change the real checker result.
    }
  } finally {
    release();
  }
}
