/**
 * Runs every authentication / capability case (mt#5486) for both providers, each in its own
 * contained process: `sandbox-exec` with loopback-only network, the operator's home unreadable
 * (credential files, `~/Library/Keychains`), `/usr/bin/security` not executable, writes confined to
 * the case's disposable root, HOME pointing at a disposable directory, and the keychain stub preloaded.
 * The child runs the sandbox's commands unwrapped (macOS cannot nest sandbox-exec), so they inherit
 * this same profile.
 */
import { mkdirSync, realpathSync, rmSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { profile } from "./sandbox.ts";
import { FIXTURES, HOME, scratch } from "./trial.ts";
import type { ProviderId } from "./providers.ts";

export const AUTH_CASES = [
  "direct-explicit",
  "direct-ambient",
  "native-env-flags",
  "gateway-explicit",
  "gateway-ambient",
  "login-env",
  "login-host-store-off",
  "login-host-store-keychain",
  "login-host-store-refresh",
  "login-refresh-revoked",
  "no-request-transformations",
  "trust-harness-settings",
  "stdio-mcp",
  "mcp-http",
  "hooks-workdir",
] as const;

const HERE = realpathSync(import.meta.dir);

export async function authCase(provider: ProviderId, name: string): Promise<Record<string, any>> {
  const root = realpathSync(scratch(`auth-${provider}-${name}`));
  const hostHome = join(root, "host-home");
  mkdirSync(join(root, "tmp"), { recursive: true });
  mkdirSync(hostHome, { recursive: true });
  const bun = realpathSync(Bun.which("bun")!);
  const node = Bun.which("node") ? dirname(realpathSync(Bun.which("node")!)) : undefined;
  const sb = profile({
    root,
    port: "*",
    listenLoopback: true,
    readable: [HERE, root, dirname(dirname(bun)), ...(node ? [dirname(node)] : [])],
    privatePaths: [FIXTURES, join(HOME, ".claude"), join(HOME, ".codex"), join(HOME, "Library/Keychains")].filter(existsSync),
  });
  const t0 = performance.now();
  const p = Bun.spawn(["/usr/bin/sandbox-exec", "-p", sb, bun, "--preload", "./keychain-stub.ts", "auth-case.ts", provider, name], {
    cwd: HERE,
    env: {
      HOME: hostHome,
      PATH: [dirname(bun), ...(node ? [node] : []), "/usr/bin", "/bin"].join(":"),
      TMPDIR: join(root, "tmp"),
      MT5486_CASE_ROOT: root,
      // Synthetic: lets the in-memory World encrypt its records instead of warning.
      WORKFLOW_ENCRYPTION_SECRET: Buffer.alloc(32, 7).toString("base64"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => p.kill("SIGKILL"), 90_000);
  const [stdout, stderr, rc] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(killer);
  const line = stdout.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  rmSync(root, { recursive: true, force: true });
  // Re-check after a pause: a process that outlived the child would recreate files under ROOT.
  await Bun.sleep(1500);
  const lingering = existsSync(root);
  rmSync(root, { recursive: true, force: true });
  const base = { provider, case: name, child_rc: rc, wall_ms: Math.round(performance.now() - t0), root_removed: !lingering };
  return line ? { ...base, ...JSON.parse(line) } : { ...base, outcome: "child-failed", stderr_tail: stderr.slice(-1500) };
}
