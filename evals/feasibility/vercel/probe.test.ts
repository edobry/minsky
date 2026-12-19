/**
 * Regression tests for the mt#5486 probe. Run from evals/feasibility/vercel after `bun stage.ts`:
 *   bun test --preload ./keychain-stub.ts --timeout=600000 ./probe.test.ts
 * The unit tests need nothing staged; the end-to-end test runs the whole probe (~35 s).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { LocalNetworkSandbox, profile } from "./sandbox.ts";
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

  test("destroy revokes request transformations and removes ROOT", async () => {
    await sb.addRequestTransformations([{ match: { host: "127.0.0.1" }, transform: { headers: { "x-api-key": "k" } } }]);
    await sb.destroy();
    expect(sb.transformations).toHaveLength(0);
    rmSync(root, { recursive: true, force: true });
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
