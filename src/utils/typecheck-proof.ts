/**
 * Exact local success reuse for the two full typecheck callers. Edit/stop proofs use
 * a different input policy and are neither read nor updated here.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { takeMachineSlot } from "./machine-slots";
import {
  ancestorInputs,
  createInputReader,
  interpreterSearchPath,
  localLookups,
} from "./typecheck-inputs";
import {
  ALWAYS_CHECKED,
  CONDITIONAL_PROOF_PROJECTS,
  OWN_FOLDERS,
  isTypecheckInput,
} from "./typecheck-projects";
import {
  TSGO_BIN_RELATIVE,
  TSGO_COMPILER,
  TSGO_EXECUTABLE,
  TSGO_PACKAGE,
  TSGO_PLATFORM,
} from "./tsgo-binary";

export interface TypecheckRequest {
  root: string;
  checker: string;
  args: string[];
  waitUntil: number;
  caller: "validation" | "commit";
  onWait?: (waitedMs: number) => void;
}

interface Output {
  stdout: string;
  stderr: string;
}

export interface RecordPass {
  interpreter?: string;
  eligible(args: string[]): boolean;
  save(output: Output): void;
}

export interface ProofStore {
  collectFor?: (config: string) => boolean;
  interpreter?: string;
  lock(
    key: string,
    waitUntil: number,
    reportWait: (ms: number) => void
  ): Promise<(() => void) | undefined>;
  read(key: string): string;
  write(key: string, proof: string): void;
  now(): number;
  ancestors?: () => ReturnType<typeof ancestorInputs>;
  fingerprint(input: TypecheckRequest, files: string[], started: number): string | undefined;
}

export const LIST_INPUTS = ["--listFiles", "--diagnostics", "--traceResolution"];
const START_OF_TRACE = "======== Resolving ";

/** An exit code alone cannot tell us that the last file made it through the pipe. */
export function splitTypecheckOutput(stdout: string): {
  diagnostics: string;
  files?: string[];
  trace?: string;
} {
  // Resolution runs first. Detach just its complete prefix before splitting
  // into lines to avoid allocating hundreds of thousands of strings.
  const start = stdout.indexOf(START_OF_TRACE);
  const lastMarker = stdout.lastIndexOf("\n======== ");
  const end = start >= 0 && lastMarker > start ? stdout.indexOf("\n", lastMarker + 1) : -1;
  const trace = end >= 0 ? stdout.slice(start, end + 1) : "";
  const rest = stdout.slice(end + 1);
  let before = trace ? stdout.slice(0, start) : "";
  if (/(?:error|warning) TS\d+:/.test(trace)) {
    // A compiler diagnostic in an unexpected position must still reach the caller.
    before += trace;
  }
  const lines = rest.split("\n");
  const last = lines.at(-2);
  if (!last || !/^Total time:\s+[\d.]+s$/.test(last) || lines.at(-1) !== "") {
    return { diagnostics: before + rest };
  }
  const index = lines.findLastIndex((line) => /^Files:\s+\d+$/.test(line));
  const count = Number(lines[index]?.slice("Files:".length));
  if (!count || count > index) return { diagnostics: before + rest };
  const files = lines.slice(index - count, index);
  if (!files.every((path) => path.startsWith("/") && !path.includes(": error "))) {
    return { diagnostics: before + rest };
  }
  const prefix = lines.slice(0, index - count);
  return {
    diagnostics: before + (prefix.length ? `${prefix.join("\n")}\n` : ""),
    files,
    ...(trace ? { trace } : {}),
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Reuse requires the official launcher, the JS it imports and the matching resolver.
// A new or unrecognized installation still runs its own normal, fresh check.
const LAUNCHER_FILES = {
  "bin/tsc": "2219f428a7e55aaf1f7ad85b9b0f0cf5078aeb76ccc9a7c6036c92d48f492ffd",
  "lib/tsc.js": "9c6ad88c8d3d040610d30368ee6bfcdca9499701e00361622206b99df7048cd3",
  "lib/getExePath.js": "083bf332df9da3e16e19ad65c458255f14467aaa8f607e4adaa19b461a495bfa",
};

function verifiedLauncher(root: string, checker: string) {
  const compiler = join(root, TSGO_COMPILER);
  const manifest = join(compiler, "package.json");
  const executable = join(root, TSGO_EXECUTABLE);
  const platformManifest = join(root, TSGO_PLATFORM, "package.json");
  const env = "/usr/bin/env";
  if (
    process.env.CI === "true" ||
    process.env.CI === "1" ||
    realpathSync(executable) !== executable ||
    realpathSync(platformManifest) !== platformManifest ||
    realpathSync(manifest) !== manifest ||
    JSON.parse(readFileSync(manifest, "utf8")).name !== TSGO_PACKAGE
  ) {
    throw new Error("Unsupported typecheck launcher");
  }
  // The resolver walks up from the CLI directory. A nearer manifest would
  // select a different executable from the one the proof fingerprints.
  for (let dir = compiler; dir !== root; dir = dirname(dir)) {
    if (
      dir === dirname(dir) ||
      lstatSync(join(dir, TSGO_PLATFORM, "package.json"), { throwIfNoEntry: false })
    ) {
      throw new Error("Unsupported typecheck platform layout");
    }
  }
  const scripts = Object.entries(LAUNCHER_FILES).map(([file, expected]) => {
    const path = join(compiler, file);
    if (
      realpathSync(path) !== path ||
      createHash("sha256").update(readFileSync(path)).digest("hex") !== expected
    ) {
      throw new Error("Unsupported typecheck launcher");
    }
    return path;
  });
  const { interpreter, identity } = ancestorInputs(root);
  const files = [...scripts, manifest, platformManifest, executable, env].map((path) => {
    const stat = lstatSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mode}`;
  });
  // Absolute interpreter invocation bypasses the kernel's check on the
  // wrapper. Check those permissions last, immediately before launch.
  accessSync(env, constants.X_OK);
  accessSync(executable, constants.X_OK);
  accessSync(checker, constants.X_OK);
  return { interpreter, identity: JSON.stringify([identity, process.env.PATH, files]) };
}

// Match the standalone hook's Git deadline. Bound both the status output and each saved
// input list independently. A larger project can still be checked normally.
const GIT_TIMEOUT_MS = 3_000;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;

/** A hint for whether to collect a new result. Git never establishes a match. */
export function collectionHint(readStatus: () => string): (config: string) => boolean {
  let paths: string[] | undefined;
  return (config) => {
    if (!paths) {
      paths = [];
      try {
        const status = readStatus();
        // Porcelain v1 with -z and --no-renames has one XY-prefixed record per path.
        if (status.endsWith("\0")) {
          paths = status
            .split("\0")
            .map((entry) => entry.slice(3))
            .filter(isTypecheckInput);
        }
      } catch {
        // intentional-swallow: the ordinary check runs without recording a result.
      }
    }
    const own = OWN_FOLDERS[config] ?? [];
    return paths.some((path) => path === config || own.some((prefix) => path.startsWith(prefix)));
  };
}

function changedInputs(root: string): string {
  const inputs = CONDITIONAL_PROOF_PROJECTS.flatMap((config) => [
    config,
    ...(OWN_FOLDERS[config] ?? []),
  ]);
  const result = Bun.spawnSync(
    [
      "git",
      "--no-optional-locks",
      "-c",
      "core.preloadIndex=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--",
      ...inputs,
    ],
    {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_RESULT_BYTES,
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  if (result.exitCode !== 0 || result.signalCode || result.stderr.length) return "";
  return result.stdout.toString();
}

/** Keep branch files, including a symlinked cache and another user's cache, out of the trust path. */
export function localTypecheckStore(
  root: string,
  checker: string,
  env: Record<string, string | undefined> = process.env,
  account: () => Pick<ReturnType<typeof userInfo>, "homedir" | "uid"> = userInfo
): ProofStore | undefined {
  if (
    env.CI === "true" ||
    env.CI === "1" ||
    checker !== join(root, TSGO_BIN_RELATIVE) ||
    !interpreterSearchPath(env) ||
    env.PATH !== process.env.PATH
  ) {
    return undefined;
  }
  try {
    const { interpreter } = verifiedLauncher(root, checker);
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
      interpreter,
      now: Date.now,
      collectFor: collectionHint(() => changedInputs(root)),
      async lock(key, waitUntil, reportWait) {
        const dir = join(base, key);
        privateFolder(dir);
        // SQLite releases the single place even on SIGKILL. Do not use a machine
        // place while waiting for another check of the same target.
        const hold = await takeMachineSlot({ dir, defaultLimit: 1, waitUntil });
        reportWait(hold.waitedMs);
        return hold.held ? hold.release : undefined;
      },
      read(key) {
        const path = file(key);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat || stat.size > MAX_RESULT_BYTES) return "";
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.mode & 0o077) {
          throw new Error("Untrusted typecheck result");
        }
        return readFileSync(path, "utf8");
      },
      write(key, value) {
        if (Buffer.byteLength(value) > MAX_RESULT_BYTES) return;
        const temp = join(base, key, randomUUID());
        writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
        renameSync(temp, file(key));
      },
      ancestors: () => verifiedLauncher(root, checker),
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
  if (!raw || Buffer.byteLength(raw) > MAX_RESULT_BYTES) return false;
  const proof: unknown = JSON.parse(raw);
  if (
    !proof ||
    typeof proof !== "object" ||
    !("files" in proof) ||
    !("hash" in proof) ||
    !("started" in proof)
  ) {
    return false;
  }
  const { files, hash, started } = proof;
  if (
    !isList(files, request.root) ||
    typeof hash !== "string" ||
    typeof started !== "number" ||
    !Number.isSafeInteger(started) ||
    started > store.now()
  )
    return false;
  // Reject an edited input at its first stamp, before reading the rest of the tree.
  const value = store.fingerprint(request, files, started);
  return value !== undefined && digest([key, started, files, value]) === hash;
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
  // A commit has already selected its projects. It can read an existing result
  // without paying for Git or collecting the compiler’s resolution trace.
  const project = args.indexOf("-p");
  const config = project < 0 ? undefined : args[project + 1];
  if (!ALWAYS_CHECKED.some(({ tsconfig }) => tsconfig === config)) {
    if (!config || !CONDITIONAL_PROOF_PROJECTS.includes(config)) return run();
    if (request.caller === "validation" && !store.collectFor?.(config)) return run();
  }
  // Distinct runtime selections must not share a pass. Inert PATH entries
  // can differ between the CLI and hook when both select the same binary.
  const key = digest([11, root, checker, store.interpreter, args, LIST_INPUTS]);
  let release: (() => void) | undefined;
  let ancestors: ReturnType<typeof ancestorInputs> | undefined;
  try {
    ancestors = store.ancestors?.();
    if (!store.interpreter || store.interpreter === ancestors?.interpreter) {
      release = await store.lock(key, waitUntil, (ms) => request.onWait?.(ms));
    }
  } catch {
    // intentional-swallow: launcher or storage failure disables reuse.
  }
  if (!release) return run();

  try {
    const unchanged = () => {
      try {
        const current = store.ancestors?.();
        return (
          current?.identity === ancestors?.identity &&
          current?.interpreter === ancestors?.interpreter
        );
      } catch {
        // intentional-swallow: lost permissions or an unresolved launcher require a normal check.
        return false;
      }
    };
    if (!unchanged()) return run();
    try {
      if (matches(store, key, request) && unchanged()) return;
    } catch {
      // intentional-swallow: a damaged or unavailable proof cannot establish a pass.
    }
    // A commit can consume an in-flight validation but never collects its own
    // inventory. Return without awaiting so finally releases the lock before
    // the ordinary check completes.
    if (request.caller === "commit") return run();
    const started = store.now();
    let output: Output | undefined;
    await run({
      interpreter: ancestors?.interpreter,
      eligible: (actual) =>
        actual.length === args.length && actual.every((arg, i) => arg === args[i]) && unchanged(),
      save(pass) {
        output = pass;
      },
    });
    if (!output || output.stderr) return;
    const { files, diagnostics, trace } = splitTypecheckOutput(output.stdout);
    if (diagnostics || !isList(files, root) || !trace || !localLookups(root, trace)) return;
    try {
      if (!unchanged()) return;
      const value = store.fingerprint(request, files, started);
      if (value !== undefined && unchanged()) {
        store.write(
          key,
          JSON.stringify({ started, files, hash: digest([key, started, files, value]) })
        );
      }
    } catch {
      // intentional-swallow: a failed save cannot change the real checker result.
    }
  } finally {
    release();
  }
}
