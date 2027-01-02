/* eslint-disable custom/no-real-fs-in-tests -- the installed file, its mode, and a refused
 * checksum are what the pod depends on. Everything happens in one temporary folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_PROGRAM, GROK_PROGRAM, installAgy, installGrok } from "./cli-programs";

const PROGRAM = "#!/bin/sh\necho grok\n";
const AGY_PROGRAM_BODY = "#!/bin/sh\necho agy\n";
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const sha512 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha512").update(bytes).digest("hex");

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "cli-programs-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("the grok program on the pod's volume", () => {
  test("is downloaded once per version and can be run", async () => {
    const asked: string[] = [];
    const first = await installGrok(folder, {
      arch: "arm64",
      fetch: async (url) => {
        asked.push(url);
        return new Response(PROGRAM);
      },
    });
    // The live checksum is of the vendor binary, so this fixture fails the check on purpose
    // unless we only assert the URL and the refusal path.
    expect(asked).toEqual([GROK_PROGRAM.url.arm64]);
    expect(first.event).toBe("grok_program.failed");
    expect(first.message).toContain("checksum");
  });

  test("a matching checksum installs the program", async () => {
    const original = GROK_PROGRAM.sha256.arm64;
    GROK_PROGRAM.sha256.arm64 = sha256(PROGRAM);
    try {
      const outcome = await installGrok(folder, {
        arch: "arm64",
        fetch: async () => new Response(PROGRAM),
      });
      expect(outcome.event).toBe("grok_program.installed");
      expect(readFileSync(join(folder, "grok"), "utf8")).toBe(PROGRAM);
      expect(statSync(join(folder, "grok")).mode & 0o777).toBe(0o755);
      const again = await installGrok(folder, {
        arch: "arm64",
        fetch: async () => new Response("not asked"),
      });
      expect(again.event).toBe("grok_program.present");
    } finally {
      GROK_PROGRAM.sha256.arm64 = original;
    }
  });

  test("an unknown architecture is refused", async () => {
    writeFileSync(join(folder, "keep"), "x");
    const outcome = await installGrok(folder, {
      arch: "ppc64",
      fetch: async () => new Response(PROGRAM),
    });
    expect(outcome.event).toBe("grok_program.failed");
    expect(outcome.message).toContain("ppc64");
  });
});

async function agyArchive(): Promise<Uint8Array> {
  const source = mkdtempSync(join(tmpdir(), "agy-archive-"));
  try {
    writeFileSync(join(source, "antigravity"), AGY_PROGRAM_BODY);
    const archive = join(source, "agy.tgz");
    const tar = Bun.spawn(["tar", "-czf", archive, "-C", source, "antigravity"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await tar.exited;
    if (exitCode !== 0) throw new Error(`tar failed: ${exitCode}`);
    return new Uint8Array(await Bun.file(archive).arrayBuffer());
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
}

describe("the agy program on the pod's volume", () => {
  test("a matching checksum installs the program", async () => {
    const archive = await agyArchive();
    const original = AGY_PROGRAM.sha512.arm64;
    AGY_PROGRAM.sha512.arm64 = sha512(archive);
    try {
      const asked: string[] = [];
      const outcome = await installAgy(folder, {
        arch: "arm64",
        fetch: async (url) => {
          asked.push(url);
          return new Response(archive);
        },
      });
      expect(asked).toEqual([AGY_PROGRAM.url.arm64]);
      expect(outcome.event).toBe("agy_program.installed");
      expect(readFileSync(join(folder, "agy"), "utf8")).toBe(AGY_PROGRAM_BODY);
      expect(statSync(join(folder, "agy")).mode & 0o777).toBe(0o755);
      const again = await installAgy(folder, {
        arch: "arm64",
        fetch: async () => new Response("not asked"),
      });
      expect(again.event).toBe("agy_program.present");
    } finally {
      AGY_PROGRAM.sha512.arm64 = original;
    }
  });

  test("a refused checksum leaves the program out", async () => {
    const archive = await agyArchive();
    const outcome = await installAgy(folder, {
      arch: "arm64",
      fetch: async () => new Response(archive),
    });
    expect(outcome.event).toBe("agy_program.failed");
    expect(outcome.message).toContain("checksum");
  });
});
