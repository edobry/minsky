/**
 * Regression tests for the mt#5486 probe. Run from evals/feasibility/vercel after `bun stage.ts`:
 *   bun test --preload ./keychain-stub.ts --timeout=600000 ./probe.test.ts
 * The unit tests need nothing staged; the end-to-end test runs the whole probe (~35 s).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { LocalNetworkSandbox, profile } from "./sandbox.ts";
import { installProfile } from "./stage.ts";
import { Upstream } from "./upstream.ts";
import { FIXTURES, buildImage, discover, scriptedEdit } from "./trial.ts";
import { authChecks, runProbe, sanitize, trialChecks } from "./probe.ts";

describe("keychain stub", () => {
  test("refuses /usr/bin/security before it runs, and passes other commands through", async () => {
    const calls = (globalThis as any).__stubbedCredentialExec as string[];
    expect(Array.isArray(calls)).toBe(true);
    await expect(promisify(execFile)("/usr/bin/security", ["find-generic-password", "-s", "mt5486-none", "-w"])).rejects.toThrow("stubbed");
    expect(calls.at(-1)).toContain("/usr/bin/security find-generic-password");
    expect((await promisify(execFile)("/bin/echo", ["ok"])).stdout.trim()).toBe("ok");
  });
});

describe("local sandbox", () => {
  const root = mkdtempSync(join(tmpdir(), "mt5486-unit-"));
  const sb = new LocalNetworkSandbox({ root, upstreamPort: 9, staged: {}, proxyEnv: false });
  // Filtered runs skip the destroy test, so ROOT is always removed here as well.
  afterAll(async () => {
    await sb.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("file API refuses paths outside the sandbox root", () => {
    expect(() => sb.resolvePath("/etc/hosts")).toThrow("Outside the sandbox");
    expect(() => sb.resolvePath("../../escape")).toThrow("Outside the sandbox");
    expect(sb.resolvePath("x.txt")).toBe(join(realpathSync(root), "app", "x.txt"));
  });

  test("commands run with an environment built from nothing", async () => {
    process.env.MT5486_HOST_ONLY = "host-value";
    const r = await sb.run({ command: "env" });
    expect(r.stdout).not.toContain("MT5486_HOST_ONLY");
    expect(r.stdout).toContain(`HOME=${sb.home}`);
  });

  test("writes outside ROOT are denied by the profile", async () => {
    const target = join(tmpdir(), `mt5486-unit-escape-${process.pid}`);
    const r = await sb.run({ command: `echo x > ${target}` });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/not permitted/i);
  });

  test("profile orders private denies before the staged allow", () => {
    const sbp = profile({ root: "/r", port: 1, readable: ["/r", "/checkout/stage"], privatePaths: ["/checkout"] });
    expect(sbp.indexOf('(deny file-read-data (subpath "/checkout"))')).toBeLessThan(sbp.indexOf('(allow file-read-data (subpath "/r")'));
    expect(sbp).toContain('(deny process-exec (literal "/usr/bin/security"))');
    expect(sbp).not.toContain("network-bind");
  });

  test("host-side file API refuses symlinks a sandboxed command left pointing outside ROOT", async () => {
    const outside = mkdtempSync(join(tmpdir(), "mt5486-outside-"));
    const sentinel = join(outside, "sentinel.txt");
    writeFileSync(sentinel, "host-only");
    try {
      // A command inside the sandbox may create links anywhere under ROOT; the file API runs on the host.
      expect((await sb.run({ command: `ln -s ${sentinel} file-link && ln -s ${outside} dir-link` })).exitCode).toBe(0);
      await expect(sb.readTextFile({ path: "file-link" })).rejects.toThrow("Outside the sandbox");
      await expect(sb.writeTextFile({ path: "file-link", content: "overwritten" })).rejects.toThrow("Outside the sandbox");
      await expect(sb.writeTextFile({ path: "dir-link/new.txt", content: "planted" })).rejects.toThrow("Outside the sandbox");
      await expect(sb.stat({ path: "dir-link/sentinel.txt" })).rejects.toThrow("Outside the sandbox");
      // Deleting the link removes the link itself, never its target.
      await sb.deleteFile({ path: "file-link" });
      expect(readFileSync(sentinel, "utf8")).toBe("host-only");
      // A link that stays inside ROOT still works.
      symlinkSync(join(sb.defaultWorkingDirectory, "real.txt"), join(sb.defaultWorkingDirectory, "inner-link"));
      await sb.writeTextFile({ path: "real.txt", content: "inside" });
      expect(await sb.readTextFile({ path: "inner-link" })).toBe("inside");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("destroy kills a background child whose shell already exited", async () => {
    const r = await sb.run({ command: "sleep 120 >/dev/null 2>&1 & echo $!" });
    const child = Number(r.stdout.trim());
    expect(child).toBeGreaterThan(1);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive(child)).toBe(true); // the shell is gone, the child is not
    expect(sb.liveCount()).toBe(1);
    await sb.stop();
    expect(alive(child)).toBe(false);
    expect(sb.liveCount()).toBe(0);
  });

  test("destroy revokes request transformations and removes ROOT", async () => {
    await sb.addRequestTransformations([{ match: { host: "127.0.0.1" }, transform: { headers: { "x-api-key": "k" } } }]);
    await sb.destroy();
    expect(sb.transformations).toHaveLength(0);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("staging", () => {
  test("a package install script runs with no network, no home, no credential CLI and no writes outside its directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mt5486-stage-"));
    const script = join(dir, "install.js");
    writeFileSync(
      script,
      `const fs = require("node:fs"); const cp = require("node:child_process"); const net = require("node:net");
const out = {};
const tryIt = (k, f) => { try { f(); out[k] = "allowed"; } catch (e) { out[k] = e.code || "denied"; } };
tryIt("read_home", () => fs.readFileSync(${JSON.stringify(join(import.meta.dir, "README.md"))}));
tryIt("write_outside", () => fs.writeFileSync(${JSON.stringify(join(tmpdir(), "mt5486-stage-escape"))}, "x"));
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
      const out = JSON.parse(p.stdout.toString().trim());
      expect(out.read_home).not.toBe("allowed");
      expect(out.write_outside).not.toBe("allowed");
      expect(out.exec_security).not.toBe("allowed");
      expect(out.network).not.toBe("allowed");
      expect(out.write_inside).toBe("allowed"); // the script can still do its job
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(join(tmpdir(), "mt5486-stage-escape"), { force: true });
    }
  });
});

describe("fake upstream", () => {
  test("swaps the placeholder only when host, path and header all match", async () => {
    const up = new Upstream();
    up.getTransformations = () => [
      { match: { host: "127.0.0.1", path: { startsWith: "/v1" }, headers: [{ key: { exact: "x-api-key" }, value: { exact: "aisdkhc_p" } }] }, transform: { headers: { "x-api-key": "real" } } },
    ];
    const post = (key: string) => fetch(`${up.url}/v1/messages`, { method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body: JSON.stringify({ messages: [], stream: false }) });
    expect((await post("wrong")).status).toBe(401);
    expect((await post("aisdkhc_p")).status).toBe(200);
    expect(up.seen.map((s) => [s.transformed, s.after["x-api-key"]])).toEqual([[false, "wrong"], [true, "real"]]);
    up.stop();
  });
});

describe("fixtures", () => {
  test("discovers both layouts from repository metadata only", () => {
    for (const [name, layout] of [["node-package", "node-package"], ["python-src", "python-unittest"]] as const) {
      const root = mkdtempSync(join(tmpdir(), "mt5486-fx-"));
      buildImage(join(FIXTURES, name), root);
      expect(discover(join(root, "app")).layout).toBe(layout);
      const e = scriptedEdit(join(FIXTURES, name), join(root, "app"));
      expect(e.oldLine).not.toBe(e.newLine);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sanitize removes the home directory", () => {
    expect(sanitize(`${process.env.HOME}/x`)).toBe("~/x");
  });
});

describe("end to end", () => {
  test("every expectation holds for both providers, both fixtures and every auth case", async () => {
    const r = await runProbe();
    expect(r.trials).toHaveLength(4);
    expect(r.auth.length).toBeGreaterThanOrEqual(28);
    expect(r.checks.length).toBe(r.trials.flatMap(trialChecks).length + r.auth.flatMap(authChecks).length);
    expect(r.failed).toEqual([]);
  });
});
