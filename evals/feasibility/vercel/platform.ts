/**
 * macOS-only containment measurements (mt#5486) that need the real `sandbox-exec`. They run as probe
 * checks rather than unit tests, because the repository's CI runs on Linux, where this kernel
 * sandbox does not exist. Each result is recorded so its check can show what was refused.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalNetworkSandbox } from "./sandbox.ts";
import { installProfile } from "./stage.ts";
import { HERE } from "./fixture.ts";

/** A command inside the sandbox profile tries to write outside ROOT. */
export async function writeOutsideRoot() {
  const root = mkdtempSync(join(tmpdir(), "mt5486-platform-"));
  const target = join(tmpdir(), `mt5486-platform-escape-${process.pid}`);
  const sb = new LocalNetworkSandbox({ root, upstreamPort: 9, staged: {}, proxyEnv: false });
  try {
    const r = await sb.run({ command: `echo x > ${target}` });
    return { exitCode: r.exitCode, stderr: r.stderr.trim().split("\n").at(-1) ?? "" };
  } finally {
    await sb.destroy();
    rmSync(target, { force: true });
  }
}

/** A stand-in package install script probes everything the staging profile must refuse. */
export function installScriptConfinement(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "mt5486-stage-"));
  const escape = join(tmpdir(), `mt5486-stage-escape-${process.pid}`);
  const script = join(dir, "install.js");
  writeFileSync(
    script,
    `const fs = require("node:fs"); const cp = require("node:child_process"); const net = require("node:net");
const out = {};
const tryIt = (k, f) => { try { f(); out[k] = "allowed"; } catch (e) { out[k] = e.code || "denied"; } };
tryIt("read_home", () => fs.readFileSync(${JSON.stringify(join(HERE, "README.md"))}));
tryIt("write_outside", () => fs.writeFileSync(${JSON.stringify(escape)}, "x"));
tryIt("exec_security", () => cp.execFileSync("/usr/bin/security", ["-h"], { stdio: "ignore" }));
tryIt("write_inside", () => fs.writeFileSync(${JSON.stringify(join(dir, "ok.txt"))}, "x"));
const s = net.connect(443, "1.1.1.1");
s.on("connect", () => { out.network = "allowed"; done(); });
s.on("error", (e) => { out.network = e.code || "denied"; done(); });
function done() { console.log(JSON.stringify(out)); process.exit(0); }`
  );
  try {
    const p = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", installProfile(dir), process.execPath, script], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", HOME: join(dir, ".home"), TMPDIR: join(dir, ".tmp") },
    });
    return JSON.parse(p.stdout.toString().trim() || "{}");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(escape, { force: true });
  }
}

export type Check = { id: string; ok: boolean; detail?: string };

/** The macOS-only containment measurements (platform.ts), as checks. */
export function platformChecks(p: { write_outside_root: { exitCode: number; stderr: string }; install_script: Record<string, string> }): Check[] {
  const i = p.install_script;
  return [
    { id: "platform/sandbox-profile-denies-write-outside-root", ok: p.write_outside_root.exitCode !== 0 && /not permitted/i.test(p.write_outside_root.stderr), detail: p.write_outside_root.stderr },
    ...(["read_home", "write_outside", "exec_security", "network"] as const).map((k) => ({ id: `platform/install-script-refused-${k}`, ok: i[k] !== undefined && i[k] !== "allowed", detail: i[k] })),
    { id: "platform/install-script-can-write-its-own-directory", ok: i.write_inside === "allowed", detail: i.write_inside },
  ];
}

