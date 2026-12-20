/**
 * Platform-independent checks for the mt#5496 probe: no Docker, no network, no CLI binaries. The Docker-backed
 * behaviour is measured by probe.ts and recorded in summary.json; these tests pin the pieces that decide what
 * the probe can report (relay framing, the offline npm shim, the Harbor-exec refusal, the containment profile,
 * the recipe versions) and check the committed report against the committed summary.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFrame, FrameDecoder } from "./relay.ts";
import { harborExecOnly, REFUSAL } from "./harbor-exec.ts";
import { profile, AUTH_CASES } from "./auth.ts";
import { recipe, PORTABLE, VARIANT_HARNESS } from "./stage.ts";
import { EDIT_MARKER, PROVIDERS, taskScript } from "./providers.ts";
import { matrix, reportMatches, setup } from "./report.ts";

const HERE = import.meta.dir;

describe("relay framing", () => {
  test("frames round-trip across arbitrary chunk boundaries", () => {
    const frames = [encodeFrame("O", 1), encodeFrame("D", 1, new TextEncoder().encode("hello")), encodeFrame("C", 7)];
    const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let o = 0;
    for (const f of frames) {
      all.set(f, o);
      o += f.length;
    }
    const dec = new FrameDecoder();
    const got = [] as ReturnType<FrameDecoder["push"]>;
    for (let i = 0; i < all.length; i += 3) got.push(...dec.push(all.slice(i, i + 3)));
    expect(got.map((f) => [f.kind, f.id, new TextDecoder().decode(f.payload)])).toEqual([["O", 1, ""], ["D", 1, "hello"], ["C", 7, ""]]);
  });
  test("a partial frame yields nothing until complete", () => {
    const dec = new FrameDecoder();
    const f = encodeFrame("D", 2, new Uint8Array(10));
    expect(dec.push(f.slice(0, 12))).toEqual([]);
    expect(dec.push(f.slice(12)).length).toBe(1);
  });
});

describe("offline npm shim", () => {
  const run = (cwd: string, args: string[], stageRoot: string) => {
    const script = readFileSync(join(HERE, "incontainer/npm"), "utf8").split("/opt/mt5496/stage").join(stageRoot);
    const f = join(cwd, "npm-under-test");
    writeFileSync(f, script, { mode: 0o755 });
    return Bun.spawnSync(["/bin/sh", f, ...args], { cwd, stderr: "pipe" });
  };
  test("links exactly the staged name@version and refuses anything else", () => {
    const root = mkdtempSync(join(tmpdir(), "mt5496-shim-"));
    try {
      const stageRoot = join(root, "stage");
      mkdirSync(join(stageRoot, "codex", "node_modules"), { recursive: true });
      writeFileSync(join(stageRoot, "codex", "package.json"), JSON.stringify({ private: true, dependencies: { "@openai/codex": "0.172.0" } }));
      const ok = join(root, "ok");
      mkdirSync(ok);
      writeFileSync(join(ok, "package.json"), JSON.stringify({ dependencies: { "@openai/codex": "0.172.0" } }));
      expect(run(ok, ["install", "--no-audit"], stageRoot).exitCode).toBe(0);
      // The success control checks the link itself: it must resolve to the staged payload.
      expect(realpathSync(join(ok, "node_modules"))).toBe(realpathSync(join(stageRoot, "codex", "node_modules")));
      // Negative control: a staged manifest with no payload is refused, not linked.
      mkdirSync(join(stageRoot, "empty"));
      writeFileSync(join(stageRoot, "empty", "package.json"), JSON.stringify({ private: true, dependencies: { "@openai/codex": "0.173.0" } }));
      const hollow = join(root, "hollow");
      mkdirSync(hollow);
      writeFileSync(join(hollow, "package.json"), JSON.stringify({ dependencies: { "@openai/codex": "0.173.0" } }));
      const h = run(hollow, ["install"], stageRoot);
      expect(h.exitCode).toBe(1);
      expect(h.stderr.toString()).toContain("without node_modules");
      expect(existsSync(join(hollow, "node_modules"))).toBe(false);
      const bad = join(root, "bad");
      mkdirSync(bad);
      writeFileSync(join(bad, "package.json"), JSON.stringify({ dependencies: { "@openai/codex": "0.999.0" } }));
      const r = run(bad, ["install"], stageRoot);
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("not staged");
      expect(run(ok, ["view", "x"], stageRoot).exitCode).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Harbor exec-only contract", () => {
  const inner: any = { id: "x", defaultWorkingDirectory: "/app", description: "d", run: async (o: any) => ({ exitCode: 3, stdout: `ran ${o.command}`, stderr: "" }) };
  test("refuses a stdin spawn with the documented reason and records it", async () => {
    const sb: any = harborExecOnly(inner);
    await expect(sb.spawn({ command: "claude --input-format stream-json", stdin: true })).rejects.toThrow(REFUSAL);
    expect(sb.refusals).toEqual(["claude --input-format stream-json"]);
  });
  test("a non-stdin spawn completes first, then returns its whole output", async () => {
    const sb: any = harborExecOnly(inner);
    const p = await sb.spawn({ command: "echo hi" });
    expect(await new Response(p.stdout).text()).toBe("ran echo hi");
    expect(await p.wait()).toEqual({ exitCode: 3 });
  });
});

describe("containment profile for auth cases", () => {
  test("denies the operator's credential stores and the keychain CLI, allows loopback only", () => {
    const pr = profile("/Users/someone");
    for (const d of [".claude", ".codex", "Library/Keychains"]) expect(pr).toContain(`(subpath "/Users/someone/${d}")`);
    expect(pr).toContain('(literal "/Users/someone/.claude.json")');
    expect(pr).toContain('(deny process-exec (literal "/usr/bin/security"))');
    expect(pr).toContain('(deny network-outbound (remote ip "*:*"))');
    expect(AUTH_CASES).toContain("login-env-vendor-host");
  });
});

describe("recipes and variants", () => {
  test("versions come from the installed adapters", () => {
    // On CI this directory has no adapter install; the recipe must then fail to read it rather than
    // fall back to a hard-coded version.
    if (!existsSync(join(HERE, "node_modules", "@ai-sdk", "harness-claude-code"))) {
      expect(() => recipe("claude-code")).toThrow(/ENOENT/);
      expect(() => recipe("codex")).toThrow(/ENOENT/);
      return;
    }
    expect(recipe("claude-code")).toMatchObject({ pkg: "@anthropic-ai/claude-code", version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
    expect(recipe("codex")).toMatchObject({ pkg: "@openai/codex", version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
  });
  test("exactly one variant is host-specific", () => {
    expect(Object.entries(PORTABLE).filter(([, v]) => !v).map(([k]) => k)).toEqual(["claude-code-arm64"]);
    expect(new Set(Object.values(VARIANT_HARNESS))).toEqual(new Set(["claude-code", "codex"]));
  });
  test("the scripted turn never reads the task and marks its edit", () => {
    for (const p of Object.values(PROVIDERS)) {
      const steps = taskScript(p, { workdir: "/app", absPath: "/app/README.md", relPath: "README.md", oldLine: "# X", newLine: `# X ${EDIT_MARKER}` });
      const text = JSON.stringify(steps);
      expect(text).not.toMatch(/\/tests\b|\/solution|gold_patch|test_patch/);
      expect(text).toContain("mt5496 scripted native edit");
    }
  });
});

describe("committed report", () => {
  const summary = () => JSON.parse(readFileSync(join(HERE, "summary.json"), "utf8"));
  const readme = () => readFileSync(join(HERE, "README.md"), "utf8");
  test("summary.json carries no host paths, secrets or raw task content", () => {
    const raw = JSON.stringify(summary());
    expect(raw).not.toMatch(/\/Users\/|\/private\/var|sk-synthetic|BEGIN [A-Z ]*PRIVATE KEY|diff --git/);
    expect(summary().assertions.failed).toEqual([]);
  });
  test("the README matrix and setup table are the ones computed from summary.json", () => {
    expect(reportMatches(readme(), [...matrix(summary()), ...setup(summary())])).toEqual({ ok: true, missing: [] });
  });
});
