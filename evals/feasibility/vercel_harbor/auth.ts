/**
 * Runs each authentication case (mt#5496, `auth-case.ts`) in its own contained host process:
 * - `sandbox-exec`: the operator's credential stores (~/.claude, ~/.claude.json, ~/.codex,
 *   ~/Library/Keychains) unreadable, /usr/bin/security not executable, outbound network limited to loopback
 *   and the docker socket (the container itself has none);
 * - HOME is a disposable directory, removed afterwards; `keychain-stub.ts` is preloaded;
 * - the docker endpoint is passed explicitly, since the disposable HOME has no ~/.docker.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dockerCliEnv } from "./docker-sandbox.ts";
import type { ProviderId } from "./providers.ts";
import type { Variant } from "./stage.ts";

export const AUTH_CASES = [
  "direct-no-gateway",
  "login-env-base-url-override",
  "login-env-vendor-host",
  "login-host-store-refresh",
  "login-refresh-revoked",
  "login-no-request-transformations",
] as const;

const HERE = realpathSync(import.meta.dir);

export function profile(home: string): string {
  const q = (s: string) => JSON.stringify(s);
  const priv = [".claude", ".codex", "Library/Keychains"].map((d) => join(home, d));
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read* ${priv.map((d) => `(subpath ${q(d)})`).join(" ")} (literal ${q(join(home, ".claude.json"))}))`,
    '(deny process-exec (literal "/usr/bin/security"))',
    '(deny network-outbound (remote ip "*:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
  ].join("\n");
}

export async function authCase(provider: ProviderId, name: string, variant: Variant, taskDir: string): Promise<Record<string, any>> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `mt5496-auth-${provider}-`)));
  const fakeHome = join(root, "home");
  mkdirSync(join(root, "tmp"), { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  const bun = realpathSync(Bun.which("bun")!);
  const docker = dockerCliEnv();
  const t0 = performance.now();
  const child = Bun.spawn(["/usr/bin/sandbox-exec", "-p", profile(realpathSync(homedir())), bun, "--preload", "./keychain-stub.ts", "auth-case.ts", provider, name, variant], {
    cwd: HERE,
    env: {
      HOME: fakeHome,
      PATH: [dirname(bun), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      TMPDIR: join(root, "tmp"),
      MT5496_TASK_DIR: taskDir,
      MT5496_DOCKER_HOST: docker.DOCKER_HOST!,
      MT5496_DOCKER_CONFIG: docker.DOCKER_CONFIG!,
      ...Object.fromEntries(["MT5496_RESERVATION", "MT5496_RESERVATION_LABEL", "MT5496_MEMORY_MB"].filter((k) => process.env[k]).map((k) => [k, process.env[k]!])),
      // Synthetic: lets the in-memory workflow store encrypt its records instead of warning.
      WORKFLOW_ENCRYPTION_SECRET: Buffer.alloc(32, 7).toString("base64"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), 300_000);
  const [stdout, stderr, rc] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(killer);
  const line = stdout.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  rmSync(root, { recursive: true, force: true });
  await Bun.sleep(1000);
  const base = { child_rc: rc, wall_ms: Math.round(performance.now() - t0), host_root_removed: !existsSync(root) };
  return line ? { ...JSON.parse(line), ...base } : { provider, case: name, variant, ...base, outcome: "child-failed", stderr_tail: stderr.slice(-1200) };
}
