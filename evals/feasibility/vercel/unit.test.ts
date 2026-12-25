/**
 * Platform-independent regression tests for the mt#5486 probe. These run in the repository's CI
 * (`bun run test:evals-vercel` from the repo root) on Linux, with no adapter packages installed:
 * every module imported here uses Node builtins only, or type-only imports of the adapters.
 *
 * Commands run with `inheritContainment`, so they do not need macOS `sandbox-exec`. What these
 * tests check is the sandbox's own logic: path resolution, the environment it builds, process
 * tracking, revocation, the proxy's matching and fixture discovery. The kernel profile's actual
 * refusals are macOS-only and are measured by the probe itself (platform.ts and the trials).
 *
 * Run locally: bun test --preload ./keychain-stub.ts ./unit.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FIXTURES, buildImage, discover, sanitize, scriptedEdit } from "./fixture.ts";
import { platformChecks } from "./platform.ts";
import { LocalNetworkSandbox, profile } from "./sandbox.ts";
import { installProfile } from "./stage.ts";
import { Upstream } from "./upstream.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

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
  const sb = new LocalNetworkSandbox({ root, upstreamPort: 9, staged: {}, proxyEnv: false, inheritContainment: true });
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
    expect(alive(child)).toBe(true); // the shell is gone, the child is not
    expect(sb.liveCount()).toBe(1);
    await sb.stop();
    expect(alive(child)).toBe(false);
    expect(sb.liveCount()).toBe(0);
  });

  test("destroy revokes request transformations and removes ROOT", async () => {
    // A sandbox of its own: the tests of this file run in a random order, and the others still
    // need the shared one after this test.
    const ownRoot = mkdtempSync(join(tmpdir(), "mt5486-unit-destroy-"));
    const own = new LocalNetworkSandbox({ root: ownRoot, upstreamPort: 9, staged: {}, proxyEnv: false, inheritContainment: true });
    try {
      await own.addRequestTransformations([{ match: { host: "127.0.0.1" }, transform: { headers: { "x-api-key": "k" } } }]);
      await own.destroy();
      expect(own.transformations).toHaveLength(0);
      expect(existsSync(ownRoot)).toBe(false);
    } finally {
      rmSync(ownRoot, { recursive: true, force: true });
    }
  });
});

describe("sandbox profiles", () => {
  test("the trial profile orders private denies before the staged allow", () => {
    const sbp = profile({ root: "/r", port: 1, readable: ["/r", "/checkout/stage"], privatePaths: ["/checkout"] });
    expect(sbp.indexOf('(deny file-read-data (subpath "/checkout"))')).toBeLessThan(sbp.indexOf('(allow file-read-data (subpath "/r")'));
    expect(sbp).toContain('(deny process-exec (literal "/usr/bin/security"))');
    expect(sbp).not.toContain("network-bind");
  });

  test("the staging profile allows no network at all and confines writes to the package directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "mt5486-stage-profile-"));
    try {
      const sbp = installProfile(dir);
      expect(sbp).toContain("(deny network*)");
      expect(sbp).not.toContain("allow network");
      expect(sbp).toContain(`(deny file-write* (require-not (require-any (subpath "${realpathSync(dir)}") (subpath "/dev"))))`);
      expect(sbp).toContain('(deny process-exec (literal "/usr/bin/security"))');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("platform checks pass only when every refusal was observed", () => {
    const refused = { write_outside_root: { exitCode: 1, stderr: "sh: /x: Operation not permitted" }, install_script: { read_home: "EPERM", write_outside: "EPERM", exec_security: "EPERM", network: "EPERM", write_inside: "allowed" } };
    expect(platformChecks(refused).every((c) => c.ok)).toBe(true);
    const leaked = { ...refused, install_script: { ...refused.install_script, network: "allowed" } };
    expect(platformChecks(leaked).filter((c) => !c.ok).map((c) => c.id)).toEqual(["platform/install-script-refused-network"]);
    expect(platformChecks({ ...refused, install_script: {} }).filter((c) => !c.ok)).toHaveLength(5);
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
      try {
        buildImage(join(FIXTURES, name), root);
        expect(discover(join(root, "app")).layout).toBe(layout);
        const e = scriptedEdit(join(FIXTURES, name), join(root, "app"));
        expect(e.oldLine).not.toBe(e.newLine);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("sanitize removes the home directory", () => {
    expect(sanitize(`${process.env.HOME}/x`)).toBe("~/x");
  });
});
