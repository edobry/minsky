import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedSmokeEnv } from "../build-aot";
import { reserveNativeProbePort, verifyNativeShim } from "./native-distribution-smoke";
import type { MacRelease } from "./mac-release";

const PROBE_MS = 30_000;
const LOOPBACK = "127.0.0.1";
const roles = ["mcp", "cockpit", "ops"] as const;
type Role = (typeof roles)[number];

interface ProbeHealth {
  service: string;
  pid: number;
  status: string;
  commit: string;
  webBundle?: { commit: string };
  loops?: { enabled: boolean; scheduled: boolean }[];
}

export function checkMacService(
  name: Role,
  pid: number,
  release: Pick<MacRelease, "commit" | "webCommit">,
  body: ProbeHealth
): void {
  if (
    body.service !== `minsky-${name}` ||
    body.pid !== pid ||
    body.status !== "ok" ||
    body.commit !== release.commit
  ) {
    throw new Error(`${name} returned a different service, process, status or revision`);
  }
  if (name === "cockpit" && body.webBundle?.commit !== release.webCommit) {
    throw new Error("Cockpit served a different page revision");
  }
  if (
    name === "ops" &&
    (!body.loops?.length || body.loops.some((l) => l.enabled !== false || l.scheduled !== false))
  ) {
    throw new Error("Expected disabled Ops loops");
  }
}

/** The SPA fallback can return 200 for a missing script. Compare the served bytes. */
export async function verifyWebEntry(
  html: string,
  files: MacRelease["files"],
  digest: (path: string) => Promise<string>
) {
  const paths = new Set<string>();
  let script = false;
  const collect = (attr: string) => (element: { getAttribute(name: string): string | null }) => {
    const path = element.getAttribute(attr);
    if (!path || !/^\/(?:assets\/[\w.-]+\.(?:js|css)|favicon\.svg)$/.test(path)) {
      throw new Error("Unexpected Cockpit asset reference");
    }
    if (attr === "src" && path.endsWith(".js")) script = true;
    paths.add(path);
  };
  new HTMLRewriter()
    .on("script[src]", { element: collect("src") })
    .on("link[href]", { element: collect("href") })
    .transform(html);
  if (!script) throw new Error("Missing Cockpit entry script");
  const expected = new Map(files.map((file) => [file.path, file.sha256]));
  for (const path of paths) {
    const hash = expected.get(`dist/cockpit-web${path}`);
    if (!hash || (await digest(path)) !== hash)
      throw new Error(`Missing or different Cockpit asset: ${path}`);
  }
}

async function ready(url: string, child: { exitCode: number | null }): Promise<ProbeHealth> {
  const deadline = performance.now() + PROBE_MS;
  while (child.exitCode === null && performance.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: "error" });
      if (response.ok) return (await response.json()) as ProbeHealth;
    } catch {
      // intentional-swallow: the isolated process is still opening its listening socket.
    }
    await Bun.sleep(100);
  }
  throw new Error(`No health response at ${url}, child exit ${child.exitCode}`);
}

/** Invoke one release in a new home. Never inherit a service login, project or job enrollment. */
export async function smokeMacRelease(root: string, home: string, release: MacRelease) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {
    ...isolatedSmokeEnv(home, { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }),
    MINSKY_STATE_DIR: join(home, "state"),
    MINSKY_AUTO_MIGRATE: "false",
    ADOPTION_SWEEPER_ENABLED: "false",
    TOIL_MINER_ENABLED: "false",
    REMAINDER_EXPIRY_ENABLED: "false",
    PACKAGE_LIFECYCLE_ENABLED: "false",
    TABLE_WRITES_ENABLED: "false",
    TRANSCRIPT_CHECK_ENABLED: "false",
  };
  const entry = join(root, "scripts", "cli-entry.ts");
  const bun = [process.execPath, "--no-env-file", "--no-install"];
  // The calibration argument is rejected by calibrationRange before looking up any database.
  const probe = Bun.spawnSync(
    [...bun, join(root, "dist/ops/calibrate-capacity.js"), "--evaluate", "invalid"],
    { cwd: home, env, timeout: PROBE_MS, stdout: "ignore", stderr: "ignore" }
  );
  if (probe.exitCode !== 4) throw new Error(`Calibration validation exit ${probe.exitCode}`);

  for (const role of roles) {
    const port = reserveNativeProbePort();
    const base = `http://${LOOPBACK}:${port}`;
    const args = {
      mcp: ["--http", "--host", LOOPBACK],
      cockpit: ["--host", LOOPBACK, "--no-dev-chromium"],
      ops: ["--local-daemon", "--state-file", join(home, "jobs.json")],
    };
    const child = Bun.spawn([...bun, entry, role, "start", "--port", String(port), ...args[role]], {
      env,
      cwd: home,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 2 * PROBE_MS,
    });
    try {
      const health = await ready(base + (role === "cockpit" ? "/api/health" : "/health"), child);
      checkMacService(role, child.pid, release, health);
      if (role === "mcp") await verifyNativeShim([...bun, entry], home, env, port);
      if (role === "cockpit") {
        const page = await fetch(base, {
          signal: AbortSignal.timeout(PROBE_MS),
          redirect: "error",
        });
        const index = readFileSync(join(root, "dist/cockpit-web/index.html"), "utf8");
        if (!page.ok || !(await page.text()).includes(index.trim())) {
          throw new Error("Served Cockpit index differs from packaged page");
        }
        await verifyWebEntry(index, release.files, async (path) => {
          const asset = await fetch(`${base}${path}`, {
            signal: AbortSignal.timeout(PROBE_MS),
            redirect: "error",
          });
          if (!asset.ok) throw new Error("Unreachable Cockpit asset");
          return new Bun.CryptoHasher("sha256").update(await asset.arrayBuffer()).digest("hex");
        });
      }
      console.log(`${role} verified for ${release.commit}`);
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  }
}
