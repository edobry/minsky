import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { getNativeExecutablePath } from "@minsky/shared/native-distribution";
import {
  HARNESS_KIND_CODEX,
  TRANSPORT_ID_ACP,
  DEFAULT_TRANSPORT_ID,
  DEFAULT_AUTH_MODE,
} from "@minsky/domain/storage/schemas/driven-session-defaults";
import { driveSelectionError } from "./drive-auth";
import type {
  StartDrivenSessionOptions,
  ResumeDrivenSessionOptions,
  StartDrivenSessionResult,
} from "./driven-session-host";

const ADAPTER = "@agentclientprotocol/codex-acp";
const VERSION = "1.8.0";
const PREPARATION_FAILED =
  "Cannot prepare the pinned Codex adapter. Check the Cockpit service's Bun installation and package registry access, then retry.";
export const API_PROVIDER = "minsky-openai";

export function resolveInstalledAdapter(
  native: boolean,
  resolveLocal: () => string | null,
  resolveInstalled: () => string | null
): string | null {
  const local = native ? null : resolveLocal();
  if (local) return local;
  const installed = resolveInstalled();
  return installed?.endsWith(`/node_modules/${ADAPTER}/dist/index.js`) ? installed : null;
}

function installedAdapter(cwd?: string): string | null {
  return resolveInstalledAdapter(
    Boolean(getNativeExecutablePath()),
    () => {
      try {
        return Bun.resolveSync(ADAPTER, import.meta.dir);
      } catch {
        // intentional-swallow: production installations omit the development dependency.
        return null;
      }
    },
    () => {
      const executable = Bun.which("codex-acp");
      if (!executable) return null;
      const entry = realpathSync(executable);
      return cwd && entry.startsWith(realpathSync(cwd) + sep) ? null : entry;
    }
  );
}

export const MISSING_CODEX_RUNTIME =
  "Codex drives require Bun on the Cockpit service PATH. Check the service environment and retry.";
export function codexRuntime(find: () => string | null = () => Bun.which("bun")): string {
  const runtime = find();
  if (!runtime) throw new Error(MISSING_CODEX_RUNTIME);
  return runtime;
}

export function codexAdapterArgs(resolve: () => string | null = installedAdapter): string[] {
  const installed = resolve();
  if (!installed || !isAbsolute(installed)) throw new Error(PREPARATION_FAILED);
  return ["--no-install", "--no-env-file", installed];
}

type Install = (
  runtime: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> }
) => Promise<number>;
const installAdapter: Install = async (runtime, args, { cwd, env }) => {
  const child = Bun.spawn([runtime, ...args], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 30_000,
  });
  return child.exited;
};

export type PreparedCodexAdapter =
  | { reason: string }
  | {
      runtime: string;
      entry: string;
      retain?: () => () => void;
    };

function resolveCli(entry: string): string {
  return realpathSync(Bun.resolveSync("@openai/codex/bin/codex.js", dirname(entry)));
}

// Like the Clove seed, install with a private HOME/cache and no lifecycle scripts.
// Never resolve a package relative to the drive or give the installer a drive environment.
async function acquireAdapter(runtime: string, cwd: string, install: Install) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "minsky-codex-"));
  const close = () => rmSync(root, { recursive: true, force: true });
  try {
    if (root.startsWith(realpathSync(cwd) + sep) || (statSync(root).mode & 0o777) !== 0o700)
      throw new Error(PREPARATION_FAILED);
    const manifest = { private: true, dependencies: { [ADAPTER]: VERSION } };
    writeFileSync(join(root, "package.json"), JSON.stringify(manifest), {
      mode: 0o600,
      flag: "wx",
    });
    const status = await install(
      runtime,
      ["install", "--no-env-file", "--ignore-scripts", "--backend=copyfile"],
      {
        cwd: root,
        env: {
          HOME: root,
          TMPDIR: root,
          PATH: "/usr/bin:/bin",
          XDG_CONFIG_HOME: join(root, "config"),
          BUN_INSTALL_CACHE_DIR: join(root, "cache"),
        },
      }
    );
    if (status !== 0) throw new Error(PREPARATION_FAILED);

    function checkedFile(file: string) {
      const actual = realpathSync(file);
      if (!actual.startsWith(root + sep) || !statSync(actual).isFile())
        throw new Error(PREPARATION_FAILED);
      return actual;
    }
    const pkg = join(root, "node_modules", ADAPTER);
    const entry = checkedFile(join(pkg, "dist", "index.js"));
    const metadata = checkedFile(join(pkg, "package.json"));
    const parsed: unknown = JSON.parse(readFileSync(metadata, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("name" in parsed) ||
      parsed.name !== ADAPTER ||
      !("version" in parsed) ||
      parsed.version !== VERSION ||
      dirname(dirname(entry)) !== dirname(metadata)
    )
      throw new Error(PREPARATION_FAILED);
    checkedFile(resolveCli(entry));
    let retained = false;
    return {
      adapter: {
        runtime,
        entry,
        retain: () => {
          retained = true;
          return close;
        },
      },
      release: () => {
        if (!retained) close();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

function driveRoute(options: StartDrivenSessionOptions | ResumeDrivenSessionOptions) {
  return "previous" in options ? options.previous : options;
}

/** The host spawn is synchronous. Prepare at its two asynchronous Codex entry points
 * before the transport constructs the child environment, including on persisted resume. */
export async function launchPreparedDrive<
  T extends StartDrivenSessionOptions | ResumeDrivenSessionOptions,
>(
  launch: (options: T) => StartDrivenSessionResult,
  options: NoInfer<T>,
  deps?: { resolve: (cwd: string) => string | null; install: Install }
): Promise<StartDrivenSessionResult> {
  const route = driveRoute(options);
  if (
    route.harnessKind !== HARNESS_KIND_CODEX ||
    (options.spawnFn && !deps) ||
    driveSelectionError(
      route.harnessKind,
      route.transportId ?? ("previous" in options ? DEFAULT_TRANSPORT_ID : TRANSPORT_ID_ACP),
      route.authMode ?? DEFAULT_AUTH_MODE,
      route.model
    )
  ) {
    return launch(options);
  }
  let adapter: PreparedCodexAdapter;
  let release: (() => void) | undefined;
  try {
    const runtime = codexRuntime();
    const installed = (deps?.resolve ?? installedAdapter)(route.cwd);
    if (installed) adapter = { runtime, entry: installed };
    else {
      const acquired = await acquireAdapter(runtime, route.cwd, deps?.install ?? installAdapter);
      adapter = acquired.adapter;
      release = acquired.release;
    }
  } catch (error) {
    // Do not propagate subprocess output, manifest contents or environment values.
    adapter = {
      reason:
        error instanceof Error && error.message === MISSING_CODEX_RUNTIME
          ? MISSING_CODEX_RUNTIME
          : PREPARATION_FAILED,
    };
  }
  try {
    return launch({ ...options, codexAdapter: adapter });
  } finally {
    release?.();
  }
}

/** codex-acp accepts only an executable in CODEX_PATH. Give its own app server a
 * process-scoped provider before it reads the account. No login or saved config changes.
 * The provider and its URL are fixed. Never embed request data or credentials. */
export function createApiLauncher(args: readonly string[]) {
  const entry = args[2];
  if (args[0] !== "--no-install" || args[1] !== "--no-env-file" || !entry || !isAbsolute(entry))
    throw new Error(PREPARATION_FAILED);
  const cli = resolveCli(entry);
  const directory = mkdtempSync(join(tmpdir(), "minsky-drive-"));
  const path = join(directory, "codex");
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    rmSync(directory, { recursive: true, force: true });
  }

  try {
    const program = `#!/usr/bin/env bun
const cli = ${JSON.stringify(cli)};
// The adapter and launcher use Bun options. The CLI receives those flags directly.
delete process.env.BUN_OPTIONS;
process.execve(process.execPath, [
  process.execPath, "--no-install", "--no-env-file", cli, "app-server",
  "-c", 'model_provider="${API_PROVIDER}"',
  "-c", 'model_providers.${API_PROVIDER}={name="OpenAI",base_url="https://api.openai.com/v1",env_key="OPENAI_API_KEY",wire_api="responses"}',
], process.env);
`;
    writeFileSync(path, program, { mode: 0o700, flag: "wx" });
    return { path, close, env: { CODEX_PATH: path, BUN_OPTIONS: "--no-env-file --no-install" } };
  } catch (error) {
    close();
    throw error;
  }
}
