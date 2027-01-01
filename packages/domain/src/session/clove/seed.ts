import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { commitId, workspaceId } from "./volume";

export const CLOVE_SHA256 = "8ec7b1c945eddcebda374a3e1c5043048e63d28094774baf2f584936cee1d822";
export const BUN_VERSION = "1.5.0";
export const NAME = "minsky-seed";
export const SEED_FILE = "seed.json";
export const CONFIG_FILE = ".clove.toml";
export const CARRIER = "carrier";
export const GIT = "/usr/bin/git";
const BASE = "main";
const OFF = z.object({ auto: z.literal(false) });
const EMPTY = z.array(z.never()).length(0);

export function checkToolchain(tools: {
  platform: string;
  arch: string;
  version: string;
  digest: string;
  bun: string;
}) {
  if (
    tools.platform !== "darwin" ||
    tools.arch !== "arm64" ||
    tools.version !== "clove 0.1.67" ||
    tools.digest !== CLOVE_SHA256 ||
    tools.bun !== BUN_VERSION
  ) {
    throw new Error("Unsupported Clove toolchain");
  }
}

// No inherited user environment, Git defaults, credential helpers or shell startup files.
export function cleanEnvironment(home: string) {
  return {
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    XDG_CONFIG_HOME: join(home, "config"),
    CLOVE_HOME: join(home, ".clove"),
    CLOVE_NO_SERVICE: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    BUN_INSTALL_CACHE_DIR: join(home, "cache"),
  };
}

export function safePath(path: string) {
  // The supported pilot path alphabet is also safe in Clove's shell-run warm step.
  if (path === "/" || !/^\/[A-Za-z0-9_./-]+$/.test(path) || resolve(path) !== path) {
    throw new Error("Expected a canonical private Clove path");
  }
  return path;
}

export function carrierPlan(repository: string, source: string, bun: string, home: string) {
  for (const path of [repository, bun, home]) safePath(path);
  commitId.parse(source);
  const env = Object.entries(cleanEnvironment(home)).map(([key, value]) => `${key}=${value}`);
  // Start an independent repository. Unlike a local clone, a fetch transfers objects
  // without hard links, alternates, copied Git config or a persistent source remote.
  const commands = [
    `${GIT} init --template= -b main repo`,
    "cd repo",
    `${GIT} fetch --depth=1 --no-tags --no-recurse-submodules --no-write-fetch-head ${repository} ${source}`,
    `${GIT} checkout --detach ${source}`,
    `${bun} install --frozen-lockfile --no-env-file --ignore-scripts --backend=copyfile`,
  ];
  const warm = `/usr/bin/env -i ${env.join(" ")} /bin/sh -ec '${commands.join("\n")}'`;
  const toml = `base = "${BASE}"
spare = false
fetch = false
detect = false
exec = "none"
copy = []
[refresh]
auto = false
[prune]
auto = false
[trash]
keep = "0"
[[step]]
name = "${NAME}"
warm = ${JSON.stringify(warm)}
watch = ["${SEED_FILE}"]
`;
  return { toml, warm };
}

export function checkConfig(value: unknown, warm: string) {
  const step = z.strictObject({
    name: z.literal(NAME),
    warm: z.literal(warm),
    watch: z.tuple([z.literal(SEED_FILE)]),
    tool: z.literal("bun").optional(),
  });
  const config = z.object({
    base: z.literal(BASE),
    fetch: z.literal(false),
    spare: z.literal(false),
    exec: z.literal("none"),
    env: z.strictObject({}),
    copy: EMPTY,
    refresh: OFF,
    prune: OFF,
    trash: z.object({ keep_secs: z.literal(0) }),
    steps: z.tuple([step]),
  });
  if (!config.safeParse(value).success) throw new Error("Unsafe Clove configuration");
}

export function checkGolden(value: unknown, commit: string) {
  const golden = z.object({
    generation: z.literal(1),
    commit: z.literal(commit),
    failed_steps: EMPTY,
    copied: EMPTY,
    steps: z.tuple([z.literal(NAME)]),
    dirty: z.literal(false),
  });
  if (!golden.safeParse(value).success) throw new Error("Clove warm incomplete");
}

const SECRET =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.mcp\.json|.*\.(?:pem|key)|id_rsa|id_ed25519)$/i;

/** Only a completed tree inspection can establish that ordinary checkout is needed. */
export class UnsupportedSeedTreeError extends Error {}

/** Inspect the complete tree before Clove can copy files or start the installer. */
export function checkTree(tree: string) {
  const rows = tree.split("\0");
  if (rows.pop() !== "" || !rows.length)
    throw new UnsupportedSeedTreeError("Missing or unsafe seed tree");
  for (const row of rows) {
    const file = /^(?:100644|100755) blob [a-f0-9]{40}\t(.+)$/s.exec(row)?.[1];
    const name = file?.split("/").at(-1);
    if (
      !file ||
      !name ||
      file.split("/").some((part) => part.toLowerCase() === "node_modules") ||
      file.includes("\uFFFD") ||
      (SECRET.test(name) && !/^\.env(?:\.\w+)*\.example$/.test(name))
    ) {
      throw new UnsupportedSeedTreeError("Missing or unsafe seed entry");
    }
  }
}

export function checkLink(root: string, link: string, raw: string, real: string) {
  const inside = (path: string) => path === root || path.startsWith(`${root}/`);
  if (!raw || isAbsolute(raw) || !inside(resolve(dirname(link), raw)) || !inside(real)) {
    throw new Error("Broken or external dependency link");
  }
}

export function digest(value: string | Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export function generationPaths(root: string, profile: string, generation: string) {
  const namespace = join(
    root,
    z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .parse(profile)
  );
  const dir = join(namespace, workspaceId.parse(generation));
  const carrier = join(dir, CARRIER);
  const home = join(dir, "home");
  // Clove v0.1.67 identifies repos by basename and the first four SHA-256 bytes of
  // the canonical path. Bound the CLI's output to this one known carrier.
  const state = join(home, ".clove", "repos", `${CARRIER}-${digest(carrier).slice(0, 8)}`);
  return { namespace, dir, carrier, home, state };
}

export type GenerationPaths = ReturnType<typeof generationPaths>;

export interface Command {
  executable: string;
  args: string[];
  cwd: string;
  home: string;
  input?: string;
}
export type Run = (command: Command) => string;
const COMMAND_BUDGET = 120_000;
const MAX_OUTPUT = 16 * 1024 * 1024;

/** Service calls never occupy the MCP event loop while an external command runs. */
export async function runChecked({
  executable,
  args,
  cwd,
  home,
  input,
  https,
  quiet,
}: Command & { https?: boolean; quiet?: boolean }): Promise<string> {
  return runBounded(
    { executable, args, cwd, input },
    {
      ...cleanEnvironment(home),
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      ...(https ? { GIT_ALLOW_PROTOCOL: "https" } : {}),
    },
    quiet
  );
}

/** For the authenticated remote and the private installer, never the shared image. */
export async function runBounded(
  { executable, args, cwd, input }: Omit<Command, "home">,
  env: Record<string, string>,
  quiet = false
) {
  const process = Bun.spawn({
    cmd: [executable, ...args],
    cwd,
    env,
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    timeout: COMMAND_BUDGET,
    killSignal: "SIGKILL",
  });
  return collectCommandOutput(process, executable, MAX_OUTPUT, quiet);
}

interface CommandProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal: "SIGKILL"): void;
}

export async function collectCommandOutput(
  process: CommandProcess,
  executable: string,
  limit: number,
  quiet = false
): Promise<string> {
  const refusal = new Error(`Unconfirmed Clove operation (${executable.split("/").at(-1)})`);
  const stdout = process.stdout.getReader();
  const stderr = process.stderr.getReader();
  let remaining = limit;
  let exited = false;
  const completion = process.exited.then((code) => {
    exited = true;
    if (code !== 0) throw refusal;
  });

  // Both pipes spend the same byte budget. Drain diagnostics concurrently
  // without decoding or storing them: Git may include credentials in stderr.
  async function drain(reader: typeof stdout, capture: boolean) {
    const decoder = capture ? new TextDecoder() : undefined;
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return decoder ? text + decoder.decode() : "";
      remaining -= value.byteLength;
      if (remaining < 0 || (quiet && !capture && value.byteLength)) throw refusal;
      if (decoder) text += decoder.decode(value, { stream: true });
    }
  }

  const output = drain(stdout, true);
  const diagnostics = drain(stderr, false);
  try {
    const [result] = await Promise.all([output, diagnostics, completion]);
    return result;
  } catch {
    if (!exited) {
      try {
        process.kill("SIGKILL");
      } catch {
        // intentional-swallow: the child can exit during cancellation. Reap it below.
      }
    }
    // The other reader may still be waiting for its first byte.
    await Promise.allSettled([stdout.cancel(), stderr.cancel(), output, diagnostics, completion]);
    throw refusal;
  } finally {
    stdout.releaseLock();
    stderr.releaseLock();
  }
}

// Bound each subprocess to the workspace command budget, including the initial warm.
// Never forward installer or Git stderr. It may contain credentials.
export const runLocal: Run = ({ executable, args, cwd, home, input }) => {
  // The installed declarations fix sync stdin to "ignore". Bun 1.5.0 also accepts
  // buffered input, exercised by the live cat-file and plutil checks in the fixture.
  const spawn = Bun.spawnSync as (
    options: Bun.SpawnOptions.OptionsObject<"ignore" | Uint8Array, "pipe", "pipe"> & {
      cmd: string[];
    }
  ) => Bun.SyncSubprocess<"pipe", "pipe">;
  const result = spawn({
    cmd: [executable, ...args],
    cwd,
    env: cleanEnvironment(home),
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    timeout: COMMAND_BUDGET,
    killSignal: "SIGKILL",
    maxBuffer: MAX_OUTPUT,
  });
  if (!result.success) throw new Error("Local Clove command failed or exceeded its budget");
  return result.stdout.toString("utf8");
};

export function decode(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    throw new Error("Invalid Clove JSON");
  }
}

export const COMMIT_ARGS = [
  "-c",
  "user.name=Minsky",
  "-c",
  "user.email=minsky@localhost",
  "commit",
  "-m",
  "Record controlled input",
];

export type AsyncRun = (command: Command) => Promise<string>;

export function carrierCommands(paths: GenerationPaths, executable: string, run: AsyncRun) {
  const { carrier: cwd, home } = paths;
  const git = async (...args: string[]) =>
    (await run({ executable: GIT, args, cwd, home })).trimEnd();
  const clove = async (...args: string[]) =>
    decode(await run({ executable, args: [...args, "--json"], cwd, home }));
  return {
    git,
    clove,
    async initialize() {
      await git("init", "--template=", "-b", BASE);
      await git("add", "--", ".gitignore", CONFIG_FILE, SEED_FILE);
      await git(...COMMIT_ARGS);
    },
    async verify(warm: string) {
      if ((await git("status", "--porcelain", "--untracked-files=all")) || (await git("remote"))) {
        throw new Error("Unexpected files or remote in the carrier");
      }
      checkConfig(await clove("config"), warm);
      return commitId.parse(await git("rev-parse", "--verify", "refs/heads/main"));
    },
  };
}
