import { describe, expect, test } from "bun:test";
import {
  macReleaseAction,
  makeMacRelease,
  releaseFile,
  releasePaths,
  verifyMacRelease,
  type ReleaseFile,
} from "./mac-release";

const commit = "71ab30cd".repeat(5);
const digest = "2f".repeat(32);
const version = "0.9.2";
const input = {
  commit,
  webCommit: commit.slice(0, 9),
  buildStamp: commit,
  platform: "darwin-arm64",
  bun: "1.5.0",
  version,
};
const inventory = (): ReleaseFile[] => releasePaths.map((path) => ({ path, sha256: digest }));

describe("Mac service release", () => {
  test("only a clean tree can produce a persistent release", () => {
    expect(macReleaseAction([], false)).toEqual({ mode: "preview" });
    expect(macReleaseAction(["--verify"], false)).toEqual({ mode: "verify" });
    const args: [string, string] = ["--execute", "/tmp/fake.tar.gz"];
    expect(macReleaseAction(args, true)).toEqual({ mode: "package", output: args[1] });
    expect(() => macReleaseAction(args, false)).toThrow("clean");
    expect(() => macReleaseAction(["--execute"], true)).toThrow("usage");
    expect(() => macReleaseAction(["--verify", "--execute"], true)).toThrow("usage");
  });

  test("binds the web page, daemon, shim and six detached jobs to one revision", () => {
    const files = inventory();
    const manifest = makeMacRelease(input, files);
    expect(manifest.commit).toBe(commit);
    expect(manifest.files.map((file) => file.path)).toContain("dist/mcp-shim.js");
    expect(manifest.files.filter((file) => file.path.startsWith("dist/ops/"))).toHaveLength(6);
    expect(makeMacRelease(input, files.toReversed())).toEqual(manifest);
    expect(() => verifyMacRelease(manifest, files)).not.toThrow();
  });

  test("rejects incomplete or mixed provenance", () => {
    for (const patch of [
      { commit: "" },
      { webCommit: "" },
      { webCommit: "71" },
      { webCommit: "b".repeat(9) },
      { buildStamp: "f".repeat(40) },
      { version: "../oops" },
      { platform: "linux-x64" },
      { bun: "" },
    ]) {
      expect(() => makeMacRelease({ ...input, ...patch }, inventory())).toThrow();
    }
  });

  test("a partial tree, extra file or changed file cannot pass verification", () => {
    const files = inventory();
    const manifest = makeMacRelease(input, files);
    expect(() => makeMacRelease(input, files.slice(1))).toThrow();
    const first = files[0];
    if (!first) throw new Error("Expected a required release file");
    expect(() => makeMacRelease(input, [...files, first])).toThrow();
    const extra = { path: "dist/cockpit-web/extra.js", sha256: digest };
    expect(() => verifyMacRelease(manifest, [...files, extra])).toThrow();
    expect(() => verifyMacRelease(manifest, files.slice(1))).toThrow();
    files[0] = { path: first.path, sha256: "aa".repeat(32) };
    expect(() => verifyMacRelease(manifest, files)).toThrow();
  });

  test("admits runtime assets without maps, developer files or path escapes", () => {
    for (const path of [
      "dist/cockpit-web/assets/page.js",
      "dist/storage/migrations/pg/meta/_journal.json",
      "dist/storage/migrations/pg/bootstrap/full-schema.sql",
      "dist/storage/migrations/pg/bootstrap/meta.json",
      "dist/rules/corpus/hello.mdc",
      "node_modules/@pnpm/tabtab/lib/index.js",
    ])
      expect(releaseFile(path)).toBe(true);
    for (const path of [
      "dist/../other",
      "dist/other.js",
      "dist/cockpit-web/../private",
      "dist/cockpit-web/.env",
      "dist/hooks/auth.pem",
      "dist/hooks/secret.key",
      "/dist/minsky.js",
      "dist/minsky.js.map",
      "dist/cockpit-web/one\\two",
      "dist/cockpit-web/.git/config",
      "node_modules/a/.npmrc",
      "dist/ops/unlisted.js",
      "dist/cockpit-web/stray.js",
      "dist/cockpit-web/assets/bad\u0000name.js",
      "node_modules/a/file\u007f.js",
      "dist/cockpit-web/assets/id_rsa",
      "dist/storage/migrations/pg/boot.js",
      "dist/hooks/local-keys.json",
      "dist/skills/corpus/tool.sh",
      "node_modules/typescript/bin/tsc",
      "node_modules/a/private.ini",
      "node_modules/a/bin/backdoor",
    ])
      expect(releaseFile(path)).toBe(false);
  });
});
