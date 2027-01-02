import { describe, expect, test } from "bun:test";
import { createMacPin, parseMacPin, verifyPinnedRelease } from "./mac-pin";
import {
  macReleaseAction,
  makeMacRelease,
  requiredPageFiles,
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
const js = "dist/cockpit-web/assets/main.js";
const css = "dist/cockpit-web/assets/base.css";
const generated = [
  js,
  css,
  "dist/cockpit-web/assets/lazy.js",
  "dist/hooks/example.ts",
  "dist/skills/corpus/example/SKILL.md",
  "dist/rules/corpus/example.mdc",
];
const inventory = (): ReleaseFile[] =>
  [...releasePaths, ...generated].map((path) => ({ path, sha256: digest }));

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

  test("accepts an optional pin serial only for a persistent release", () => {
    const args: [string, string, string] = ["--execute", "/tmp/package.tar.gz", "--serial"];
    expect(macReleaseAction([...args, "9"], true)).toEqual({
      mode: "package",
      output: args[1],
      serial: 9,
    });
    for (const serial of ["0", "01", "0.5", "19x", "1e3", "9007199254740992"]) {
      expect(() => macReleaseAction([...args, serial], true)).toThrow();
    }
    expect(() => macReleaseAction([...args, "9"], false)).toThrow();
    expect(() => macReleaseAction(["--verify", "--serial", "9"], true)).toThrow();
  });

  test("the extracted release must still agree with the authenticated archive pin", () => {
    const files = inventory();
    const release = makeMacRelease(input, files, generated);
    const pin = parseMacPin(createMacPin(release, 9, Uint8Array.of(1)));
    expect(() => verifyPinnedRelease(pin, release, files)).not.toThrow();
    for (const patch of [
      { version: "1.2.0" },
      { bun: "1.5.1" },
      { platform: "darwin-x64" },
      { commit: "d".repeat(40) },
    ]) {
      expect(() => verifyPinnedRelease({ ...pin, ...patch }, release, files)).toThrow();
    }
    expect(() => verifyPinnedRelease(pin, release, files.slice(1))).toThrow();
  });

  test("binds the web page, daemon, shim and seven detached jobs to one revision", () => {
    const files = inventory();
    const manifest = makeMacRelease(input, files, generated);
    expect(manifest.commit).toBe(commit);
    expect(manifest.files.map((file) => file.path)).toContain("dist/mcp-shim.js");
    // Updating test expectation: idle Grok observation adds observe-grok-usage to macJobs.
    expect(manifest.files.filter((file) => file.path.startsWith("dist/ops/"))).toHaveLength(7);
    expect(makeMacRelease(input, files.toReversed(), generated)).toEqual(manifest);
    expect(() => verifyMacRelease(manifest, files)).not.toThrow();
  });

  test("a missing published asset is caught before the first inventory is signed", () => {
    const files = inventory();
    for (const name of [
      ...generated,
      "node_modules/tiktoken/tiktoken_bg.wasm",
      "dist/cockpit-web/fonts/geist-latin.woff2",
      "node_modules/reflect-metadata/Reflect.js",
    ]) {
      expect(() =>
        makeMacRelease(
          input,
          files.filter((file) => file.path !== name),
          generated
        )
      ).toThrow("Missing");
    }
    expect(() =>
      makeMacRelease(
        input,
        files,
        generated.filter((name) => name !== js)
      )
    ).toThrow();
    expect(() =>
      makeMacRelease(
        input,
        releasePaths.map((path) => ({ path, sha256: digest })),
        []
      )
    ).toThrow();
  });

  test("the Vite result requires lazy chunks and styles even if the index omits them", () => {
    const entry = { file: "assets/main.js", isEntry: true, css: ["assets/base.css"] };
    const lazy = { file: "assets/lazy.js", isDynamicEntry: true };
    expect(requiredPageFiles({ "index.html": entry, one: lazy })).toEqual([
      js,
      css,
      "dist/cockpit-web/assets/lazy.js",
    ]);
    expect(() => requiredPageFiles({ one: lazy })).toThrow();
    expect(() => requiredPageFiles({ "index.html": { ...entry, imports: ["missing"] } })).toThrow();
    expect(() => requiredPageFiles({ "index.html": { ...entry, file: "../leak.js" } })).toThrow();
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
      expect(() => makeMacRelease({ ...input, ...patch }, inventory(), generated)).toThrow();
    }
  });

  test("a partial tree, extra file or changed file cannot pass verification", () => {
    const files = inventory();
    const manifest = makeMacRelease(input, files, generated);
    expect(() => makeMacRelease(input, files.slice(1), generated)).toThrow();
    const first = files[0];
    if (!first) throw new Error("Expected a required release file");
    expect(() => makeMacRelease(input, [...files, first], generated)).toThrow();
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
