import {
  type BigIntStats,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { readRegister, registerPath, type Area } from "@minsky/domain/watch/supervisor-register";
import { textDigest } from "@minsky/domain/session/worker-receipt";
import { liveAccountDeps } from "@minsky/domain/capacity/live-account";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import { verifyNativeClaudeAccount } from "@minsky/domain/capacity/subscriptions";
import type { ClaudeConfigSubset } from "@minsky/domain/capacity/collector";
import type { LocalReceiver } from "./claude-agent-supervisor";

export function commandMode(args: string[]) {
  if (args.length === 0) return "preview";
  if (args.length === 1 && args[0] === "--execute") return "execute";
  if (args.length === 1 && args[0] === "--help") return "help";
  return "invalid";
}

export function activeHolder(
  register: Record<string, Area>,
  owner: string | undefined,
  now: number
) {
  if (!owner || !z.string().uuid().safeParse(owner).success) return;
  const rows = Object.values(register).filter(
    (row) => row.holder === owner || row.next?.id === owner
  );
  const [row] = rows;
  if (
    rows.length !== 1 ||
    !row ||
    row.phase !== "active" ||
    row.holder !== owner ||
    row.app !== "codex" ||
    row.next ||
    !(Date.parse(row.since) <= now)
  )
    return;
  return { owner, appointment: row.since };
}

/** A candidate alone cannot authorize a launch. A direct owner also needs live task evidence. */
export function originCandidate(
  register: Record<string, Area>,
  owner: string | undefined,
  now: number
) {
  if (!owner || !z.string().uuid().safeParse(owner).success) return;
  const registered = activeHolder(register, owner, now);
  if (registered) return registered;
  const id = owner.toLowerCase();
  // An enrollment records two people. Its author did not acquire the appointed area.
  const known = Object.entries(register).some(
    ([area, row]) =>
      row.holder?.toLowerCase() === id ||
      row.next?.id.toLowerCase() === id ||
      row.log.some((entry) => {
        const line = entry.toLowerCase();
        if (!line.includes(id)) return false;
        const appointment =
          /^\S+ first appointment of ([a-f0-9-]{36}) \((?:codex|claude|antigravity)\) for ([a-z0-9-]+) by ([a-f0-9-]{36}) under (?:ask|mt|mem)#[1-9]\d*$/.exec(
            line
          );
        return (
          !appointment || appointment[1] === id || appointment[2] !== area || appointment[3] !== id
        );
      })
  );
  if (!known) return { owner, appointment: "direct" };
}

export function nativeBinding(config: ClaudeConfigSubset) {
  try {
    const verified = verifyNativeClaudeAccount(config);
    const id = typeof config.accountUuid === "string" ? config.accountUuid.toLowerCase() : "";
    if (verified.matches(id)) return accountBindingFor("anthropic", id);
  } catch {
    // intentional-swallow: account evidence is private. Uncertain identity denies delivery.
    return;
  }
}

const included = z.object({
  loggedIn: z.literal(true),
  authMethod: z.literal("claude.ai"),
  apiProvider: z.literal("firstParty"),
  apiKeySource: z.literal("none").nullish(),
  subscriptionType: z.enum(["pro", "max", "team", "enterprise"]),
  email: z.string().trim().min(1),
  orgId: z.string().trim().min(1),
});

export function includedAccount(raw: unknown) {
  const result = included.safeParse(raw);
  if (result.success) return textDigest(JSON.stringify(result.data));
}

interface InstallationChecks {
  platform: string;
  uid: number | undefined;
  resolve(path: string): string;
  metadata(
    path: string
  ): Pick<
    BigIntStats,
    "dev" | "ino" | "mode" | "uid" | "size" | "mtimeNs" | "ctimeNs" | "isFile" | "isDirectory"
  >;
  verify(args: string[]): boolean;
  probe(binary: string): string | undefined;
}

// Claude Desktop shares the team ID. Require the CLI identifier and Developer ID chain too.
const requirement = [
  "anchor apple generic",
  'identifier "com.anthropic.claude-code"',
  'certificate leaf[subject.OU] = "Q6L2SF6YDW"',
  "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
  "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
].join(" and ");

function installedFile(home: string, checks: InstallationChecks) {
  const { uid } = checks;
  if (uid === undefined || !isAbsolute(home) || checks.resolve(home) !== home) return;
  const owner = BigInt(uid);
  const executable = join(home, ".local/bin/claude");
  const versions = join(home, ".local/share/claude/versions");
  const binary = checks.resolve(executable);
  if (dirname(binary) !== versions) return;
  for (const directory of [
    home,
    join(home, ".local"),
    dirname(executable),
    join(home, ".local/share"),
    dirname(versions),
    versions,
  ]) {
    const entry = checks.metadata(directory);
    if (!entry.isDirectory() || entry.uid !== owner || (entry.mode & 0o022n) !== 0n) return;
  }
  const file = checks.metadata(binary);
  if (!file.isFile() || file.uid !== owner) return;
  if ((file.mode & 0o100n) === 0n || (file.mode & 0o022n) !== 0n) return;
  const stamp = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
  return { binary, stamp };
}

export function signedClaude(home: string, checks: InstallationChecks) {
  if (checks.platform !== "darwin") return;
  const read = () => {
    try {
      return installedFile(home, checks);
    } catch {
      // intentional-swallow: no installation evidence after a missing or unreadable path.
      return;
    }
  };
  const first = read();
  if (!first) return;
  const { binary, stamp } = first;
  const current = () => {
    const candidate = read();
    return candidate?.binary === binary && candidate.stamp === stamp;
  };
  if (
    !checks.verify([
      "/usr/bin/codesign",
      "--verify",
      "--strict",
      "--all-architectures",
      `-R=${requirement}`,
      binary,
    ]) ||
    !current()
  )
    return;
  return {
    binary,
    current,
    probe() {
      if (!current()) return;
      const answer = checks.probe(binary);
      return current() ? answer : undefined;
    },
  };
}

function verifySignature(args: string[]) {
  const result = Bun.spawnSync(args, {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 15000,
  });
  return result.success && result.exitCode === 0;
}

function login(binary: string) {
  if (Object.keys(process.env).some((name) => /^(ANTHROPIC_|CLAUDE_|CLAUDECODE$)/.test(name)))
    return;
  const result = Bun.spawnSync([binary, "auth", "status", "--json"], {
    cwd: homedir(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15000,
  });
  if (!result.success || result.exitCode !== 0 || result.stderr.length) return;
  return includedAccount(JSON.parse(result.stdout.toString()));
}

async function nativeAccount() {
  const deps = liveAccountDeps();
  return nativeBinding(await deps.readClaudeConfig(AbortSignal.timeout(deps.deadlineMs)));
}

function writePrivate(path: string, value: string) {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function privateDirectory(path: string) {
  const info = lstatSync(path);
  return (
    info.isDirectory() &&
    realpathSync(path) === path &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o077) === 0
  );
}

/** Persistent claim before dispatch. Never unlock on denial, exception or an interrupted transfer. */
export function reserveOnce(parent: string, preparation: string, attempt: string) {
  if (
    !/^[0-9a-f]{64}$/.test(preparation) ||
    !z.string().uuid().safeParse(attempt).success ||
    realpathSync(parent) !== parent
  )
    return;
  const root = join(parent, "claude-agent");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!privateDirectory(root)) return;
  const directory = join(root, preparation);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return;
    throw error;
  }
  if (!privateDirectory(directory)) return;
  const path = join(directory, "attempt");
  writePrivate(path, attempt);
  const current = () =>
    privateDirectory(root) &&
    privateDirectory(directory) &&
    lstatSync(path).isFile() &&
    readFileSync(path, "utf8") === attempt;
  return {
    current,
    save(answer: string) {
      if (!current()) throw new Error("Lost the active reservation.");
      writePrivate(join(directory, "answer"), answer);
    },
  };
}

export async function localReceiver(
  workspace: string,
  terminal: Pick<LocalReceiver, "report"> & {
    confirm(phase: "approve" | "publish" | "verify"): Promise<unknown>;
  }
): Promise<LocalReceiver | undefined> {
  const home = homedir();
  const base = join(home, ".local", "state", "minsky");
  const cwd = join(base, "sessions", workspace);
  if (process.cwd() !== cwd || realpathSync(cwd) !== cwd) return;
  const installation = signedClaude(home, {
    platform: process.platform,
    uid: process.getuid?.(),
    resolve: (path) => realpathSync(path),
    metadata: (path) => lstatSync(path, { bigint: true }),
    verify: verifySignature,
    probe: login,
  });
  if (!installation) {
    terminal.report({
      state: "unavailable",
      reason: "Verify the signed macOS Claude Code native installation and its permissions.",
    });
    return;
  }
  const { binary } = installation;
  const holder = () =>
    originCandidate(
      readRegister(readFileSync(registerPath(home), "utf8")),
      process.env.CODEX_THREAD_ID,
      Date.now()
    );
  const origin = holder();
  if (!origin) return;
  const account = await nativeAccount();
  if (!account) return;
  const before = installation.probe();
  if (!before) return;
  const attempt = crypto.randomUUID();
  let reservation: ReturnType<typeof reserveOnce>;
  return {
    attempt,
    session: crypto.randomUUID(),
    now: Date.now,
    inspect() {
      const active = holder();
      if (
        !active ||
        active.owner !== origin.owner ||
        active.appointment !== origin.appointment ||
        process.cwd() !== cwd ||
        realpathSync(cwd) !== cwd ||
        !installation.current() ||
        (reservation && !reservation.current())
      )
        return;
      return { ...active, account, binary, cwd };
    },
    eligible: () => installation.probe() === before,
    reserve(preparation) {
      if (reservation) return false;
      reservation = reserveOnce(base, preparation, attempt);
      return !!reservation;
    },
    saveAnswer(answer) {
      if (!reservation) throw new Error("Missing reservation.");
      reservation.save(answer);
    },
    report: terminal.report,
    async verifyPublication(request) {
      terminal.report({ publication: request });
      const reply = await terminal.confirm("publish");
      if ((await nativeAccount()) !== account) return;
      return reply;
    },
    async confirm(phase) {
      const reply = await terminal.confirm(phase);
      if ((await nativeAccount()) !== account) return;
      return reply;
    },
  };
}
