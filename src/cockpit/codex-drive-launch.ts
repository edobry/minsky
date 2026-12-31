import { z } from "zod";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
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

const SERVICE_MODULE_DIR = import.meta.dir;
const ADAPTER = "@agentclientprotocol/codex-acp";
const VERSION = "1.8.0";
const PREPARATION_FAILED =
  "Cannot prepare the pinned Codex adapter. Check the Cockpit service's Bun installation and package registry access, then retry.";
export const API_PROVIDER = "minsky-openai";

const CLI = "@openai/codex";
const CLI_RANGE = "^0.152.0";
/** Fixed text for the operator. No path, package content or subprocess output goes in. */
class AdapterRefusal extends Error {}
const REINSTALL = `Reinstall ${ADAPTER}@${VERSION}, or remove it so that Cockpit prepares its own copy.`;
const REFUSED = {
  foreign:
    "The installed codex-acp does not belong to Minsky's own dependencies or to the service account's Bun global installation. Check which codex-acp is first on the Cockpit service PATH.",
  adapterVersion: `The installed Codex adapter is not the supported version. Install ${ADAPTER}@${VERSION}, or remove it so that Cockpit prepares its own copy.`,
  cliVersion: `The Codex CLI beside the installed adapter has a version that the adapter does not support. It needs ${CLI} ${CLI_RANGE}. ${REINSTALL}`,
  cliOutside: `The Codex CLI of the installed adapter lies outside its installation. ${REINSTALL}`,
  owner: `The installed Codex adapter files belong to another account. ${REINSTALL} Use the account that runs Cockpit.`,
  writable:
    "Other accounts can write to the installed Codex adapter files or their folders. Remove that access with chmod go-w, then retry.",
  incomplete: `The installed Codex adapter is incomplete or damaged. ${REINSTALL}`,
  temporary:
    "Cockpit cannot prepare its private Codex adapter in its temporary directory. Set the Cockpit service TMPDIR to a private directory outside the drive's own, then retry.",
};
type Installation = { entry: string; cli: string };

function serviceRoots(native: boolean): string[] {
  // Only a running source module (src/cockpit) or bundle (dist/minsky.js) identifies the
  // Minsky dependency tree. A compiled binary's virtual module path never does.
  const roots = [join(realpathSync(homedir()), ".bun", "install", "global")];
  if (!native) {
    const here = SERVICE_MODULE_DIR;
    if (here.endsWith("/src/cockpit")) roots.unshift(dirname(dirname(here)));
    else if (here.endsWith("/dist")) roots.unshift(dirname(here));
  }
  return roots;
}

/** `file` is canonical and lies under `root`. */
function trustedFile(root: string, file: string, uid: number | undefined) {
  // Nobody else can reach into a private root, so write bits below it give no access. Packages
  // installed under a permissive umask have them.
  const enclosed = (lstatSync(root).mode & 0o077) === 0;
  for (let current = file; ; current = dirname(current)) {
    const info = lstatSync(current);
    if (current === file ? !info.isFile() : !info.isDirectory())
      throw new AdapterRefusal(REFUSED.incomplete);
    if (info.uid !== uid && info.uid !== 0) throw new AdapterRefusal(REFUSED.owner);
    if (!enclosed && (info.mode & 0o022) !== 0) throw new AdapterRefusal(REFUSED.writable);
    if (current === root) break;
  }
  if (realpathSync(file) !== file) throw new AdapterRefusal(REFUSED.incomplete);
  return file;
}

const packageIdentity = z.object({
  name: z.string(),
  version: z.string(),
  bin: z.record(z.string(), z.string()),
  dependencies: z.record(z.string(), z.string()).optional(),
});

/** The native programs that bin/codex.js can start: from the platform's own package, or beside it. */
function nativePrograms(cli: string): string[] {
  let vendor: string;
  try {
    const platform = `${CLI}-${process.platform}-${process.arch}/package.json`;
    vendor = join(dirname(realpathSync(Bun.resolveSync(platform, dirname(cli)))), "vendor");
  } catch {
    // intentional-swallow: codex.js falls back the same way when that package is absent.
    vendor = join(dirname(dirname(cli)), "vendor");
  }
  return readdirSync(vendor).map((target) => join(vendor, target, "bin", "codex"));
}

function verifyInstallation(
  candidate: string,
  roots: readonly string[],
  uid = process.getuid?.()
): Installation {
  if (!isAbsolute(candidate)) throw new AdapterRefusal(REFUSED.foreign);
  const canonical = realpathSync(candidate);
  const root = roots.find(
    (r) => canonical === join(r, "node_modules", ADAPTER, "dist", "index.js")
  );
  if (!root) throw new AdapterRefusal(REFUSED.foreign);
  const entry = trustedFile(root, canonical, uid);
  const pkg = dirname(dirname(entry));
  const manifest = (dir: string) => {
    return packageIdentity.parse(
      JSON.parse(readFileSync(trustedFile(root, join(dir, "package.json"), uid), "utf8"))
    );
  };
  const adapter = manifest(pkg);
  if (adapter.name !== ADAPTER) throw new AdapterRefusal(REFUSED.incomplete);
  if (adapter.version !== VERSION || adapter.dependencies?.[CLI] !== CLI_RANGE)
    throw new AdapterRefusal(REFUSED.adapterVersion);
  if (adapter.bin["codex-acp"] !== "dist/index.js") throw new AdapterRefusal(REFUSED.incomplete);
  const cli = resolveCli(entry);
  if (![root, pkg].some((r) => cli === join(r, "node_modules", CLI, "bin", "codex.js")))
    throw new AdapterRefusal(REFUSED.cliOutside);
  trustedFile(root, cli, uid);
  const client = manifest(dirname(dirname(cli)));
  if (client.name !== CLI || client.bin.codex !== "bin/codex.js")
    throw new AdapterRefusal(REFUSED.incomplete);
  if (!Bun.semver.satisfies(client.version, CLI_RANGE))
    throw new AdapterRefusal(REFUSED.cliVersion);
  // The CLI script only starts this program, which then gets the key or the sign-in.
  const programs = nativePrograms(cli);
  if (programs.length === 0) throw new AdapterRefusal(REFUSED.incomplete);
  for (const program of programs) {
    if (!program.startsWith(root + sep)) throw new AdapterRefusal(REFUSED.cliOutside);
    trustedFile(root, program, uid);
  }
  return { entry, cli };
}

export function resolveInstalledAdapter(
  native: boolean = Boolean(getNativeExecutablePath()),
  resolveLocal: () => string | null = () => {
    try {
      return Bun.resolveSync(ADAPTER, SERVICE_MODULE_DIR);
    } catch {
      // intentional-swallow: production installations can omit development dependencies.
      return null;
    }
  },
  resolveInstalled: () => string | null = () => Bun.which("codex-acp"),
  roots: readonly string[] = serviceRoots(native),
  uid?: number
): Installation | null {
  try {
    const candidate = (native ? null : resolveLocal()) ?? resolveInstalled();
    return candidate ? verifyInstallation(candidate, roots, uid) : null;
  } catch (error) {
    // Anything else is a file that is missing or not what it should be. Its text can name a path.
    throw error instanceof AdapterRefusal ? error : new AdapterRefusal(REFUSED.incomplete);
  }
}

export const MISSING_CODEX_RUNTIME =
  "Codex drives require Bun on the Cockpit service PATH. Check the service environment and retry.";
export function codexRuntime(find: () => string | null = () => Bun.which("bun")): string {
  const runtime = find();
  if (!runtime || !isAbsolute(runtime)) throw new AdapterRefusal(MISSING_CODEX_RUNTIME);
  return runtime;
}

export function codexAdapterArgs(
  resolve: () => string | null = () => resolveInstalledAdapter()?.entry ?? null
): string[] {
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
      cli: string;
      retain?: () => () => void;
    };

function resolveCli(entry: string): string {
  return realpathSync(Bun.resolveSync("@openai/codex/bin/codex.js", dirname(entry)));
}

// Like the Clove seed, install with a private HOME/cache and no lifecycle scripts.
// Never resolve a package relative to the drive or give the installer a drive environment.
async function acquireAdapter(runtime: string, cwd: string, install: Install) {
  // Before the folder exists: this throws when the drive's own folder does not.
  const drive = realpathSync(cwd) + sep;
  let root: string;
  try {
    root = mkdtempSync(join(realpathSync(tmpdir()), "minsky-codex-"));
  } catch {
    throw new AdapterRefusal(REFUSED.temporary);
  }
  const close = () => rmSync(root, { recursive: true, force: true });
  let usable = false;
  try {
    usable = !root.startsWith(drive) && (statSync(root).mode & 0o777) === 0o700;
    if (!usable) throw new Error(REFUSED.temporary);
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

    const selected = verifyInstallation(join(root, "node_modules", ADAPTER, "dist", "index.js"), [
      root,
    ]);
    let retained = false;
    return {
      adapter: {
        runtime,
        ...selected,
        retain: () => {
          retained = true;
          return close;
        },
      },
      release: () => {
        if (!retained) close();
      },
    };
  } catch {
    close();
    // A private installation failure calls for checking Bun and the registry.
    throw new AdapterRefusal(usable ? PREPARATION_FAILED : REFUSED.temporary);
  }
}

function driveRoute(options: StartDrivenSessionOptions | ResumeDrivenSessionOptions) {
  return "previous" in options ? options.previous : options;
}

interface PrepareDeps {
  resolve: () => string | null;
  install: Install;
  roots?: string[];
  native?: boolean;
}
/** Call `release` after the launch. A child that uses the adapter keeps it until it exits. */
export interface PreparedDrive {
  adapter?: PreparedCodexAdapter;
  release: () => void;
}

/** The host spawn is synchronous. Prepare at its two asynchronous Codex entry points
 * before the transport constructs the child environment, including on persisted resume.
 * This can install a package, so do it before taking a lock. */
export async function prepareCodexDrive(
  options: StartDrivenSessionOptions | ResumeDrivenSessionOptions,
  deps?: PrepareDeps
): Promise<PreparedDrive> {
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
    return { release: () => {} };
  }
  let adapter: PreparedCodexAdapter;
  let release = () => {};
  try {
    const runtime = codexRuntime();
    const installed = deps
      ? resolveInstalledAdapter(deps.native ?? false, deps.resolve, deps.resolve, deps.roots)
      : resolveInstalledAdapter();
    if (installed) adapter = { runtime, ...installed };
    else {
      const acquired = await acquireAdapter(runtime, route.cwd, deps?.install ?? installAdapter);
      adapter = acquired.adapter;
      release = acquired.release;
    }
  } catch (error) {
    // Do not propagate subprocess output, manifest contents or environment values.
    adapter = { reason: error instanceof AdapterRefusal ? error.message : PREPARATION_FAILED };
  }
  return { adapter, release };
}

export async function launchPreparedDrive<
  T extends StartDrivenSessionOptions | ResumeDrivenSessionOptions,
>(
  launch: (options: T) => StartDrivenSessionResult,
  options: NoInfer<T>,
  deps?: PrepareDeps
): Promise<StartDrivenSessionResult> {
  const { adapter, release } = await prepareCodexDrive(options, deps);
  try {
    return launch(adapter ? { ...options, codexAdapter: adapter } : options);
  } finally {
    release();
  }
}

export class CodexLauncherError extends Error {
  constructor() {
    super(
      "Cannot prepare the private Codex launcher. Set the Cockpit service TMPDIR to a writable directory without spaces and retry."
    );
  }
}

/** codex-acp accepts only an executable in CODEX_PATH. Give its own app server a
 * process-scoped provider before it reads the account. No login or saved config changes.
 * The provider and its URL are fixed. Never embed request data or credentials. */
export function createCodexLauncher(
  runtime: string,
  args: readonly string[],
  cli: string,
  api: boolean
) {
  const entry = args[2];
  if (
    args[0] !== "--no-install" ||
    args[1] !== "--no-env-file" ||
    !entry ||
    !isAbsolute(entry) ||
    !isAbsolute(cli) ||
    !isAbsolute(runtime)
  )
    throw new Error(PREPARATION_FAILED);
  try {
    return writeLauncher(runtime, cli, api);
  } catch {
    // Filesystem diagnostics may contain private paths.
    throw new CodexLauncherError();
  }
}

function writeLauncher(runtime: string, cli: string, api: boolean) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "minsky-drive-"));
  const path = join(directory, "codex");
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    rmSync(directory, { recursive: true, force: true });
  }

  try {
    const providerArgs = api
      ? [
          "-c",
          `model_provider="${API_PROVIDER}"`,
          "-c",
          `model_providers.${API_PROVIDER}={name="OpenAI",base_url="https://api.openai.com/v1",env_key="OPENAI_API_KEY",wire_api="responses"}`,
        ]
      : [];
    // The kernel takes one interpreter path, without quoting. Bind even long or spaced
    // service paths through an owner-only link, never through the drive's PATH.
    const interpreter = join(directory, "bun");
    if (/\s/.test(interpreter)) throw new Error(PREPARATION_FAILED);
    symlinkSync(runtime, interpreter);
    const program = `#!${interpreter}
const runtime = ${JSON.stringify(runtime)};
const cli = ${JSON.stringify(cli)};
// The adapter and launcher use Bun options. The CLI receives those flags directly.
delete process.env.BUN_OPTIONS;
process.execve(runtime, [
  runtime, "--no-install", "--no-env-file", cli, "app-server",
  ...${JSON.stringify(providerArgs)},
], process.env);
`;
    writeFileSync(path, program, { mode: 0o700, flag: "wx" });
    return { path, close, env: { CODEX_PATH: path, BUN_OPTIONS: "--no-env-file --no-install" } };
  } catch (error) {
    close();
    throw error;
  }
}
