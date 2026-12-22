/* eslint-disable custom/no-real-fs-in-tests -- what matters is which file is on the volume
 * afterwards, with which mode, also after a download that broke off. A fake file system would
 * only repeat what this test assumes. Everything happens in one temporary folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_PROGRAM, installClaude } from "./claude-program";

const PROGRAM = "#!/bin/sh\necho new\n";
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const release = { version: "9.9.9", sha256: { arm64: sha256(PROGRAM), x64: sha256("other") } };

const INSTALLED = "claude_program.installed";
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "claude-program-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function install(answer: () => Response | Promise<Response>, arch = "arm64") {
  const asked: string[] = [];
  const fetchProgram = async (url: string) => {
    asked.push(url);
    return answer();
  };
  return installClaude(folder, { release, arch, fetch: fetchProgram }).then((outcome) => ({
    ...outcome,
    asked,
  }));
}
const program = () => readFileSync(join(folder, "claude"), "utf8");

describe("the claude program on the pod's volume", () => {
  test("is downloaded once per version, from Anthropic, and can be run", async () => {
    const first = await install(() => new Response(PROGRAM));
    expect(first.event).toBe(INSTALLED);
    expect(first.asked).toEqual([
      "https://downloads.claude.ai/claude-code-releases/9.9.9/linux-arm64/claude",
    ]);
    expect(program()).toBe(PROGRAM);
    expect(statSync(join(folder, "claude")).mode & 0o777).toBe(0o755);

    const second = await install(() => new Response("not asked"));
    expect(second).toMatchObject({ event: "claude_program.present", asked: [] });
  });

  test("replaces another version", async () => {
    writeFileSync(join(folder, "claude"), "old");
    expect((await install(() => new Response(PROGRAM))).event).toBe(INSTALLED);
    expect(program()).toBe(PROGRAM);
  });

  test("a longer rest of an earlier download does not end up in the program", async () => {
    writeFileSync(join(folder, "claude.part"), `${PROGRAM}and a long rest of something else`);
    expect((await install(() => new Response(PROGRAM))).event).toBe(INSTALLED);
    expect(program()).toBe(PROGRAM);
    expect(readdirSync(folder)).toEqual(["claude"]);
  });

  for (const [what, answer] of Object.entries({
    "a wrong checksum": () => new Response("something else"),
    "an error page": () => new Response("no", { status: 503 }),
    "no network": () => Promise.reject(new Error("refused")),
    "a broken download": () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("half"));
            controller.error(new Error("cut off"));
          },
        })
      ),
  }))
    test(`after ${what} nothing unchecked stays, and the caller is not stopped`, async () => {
      const outcome = await install(answer);
      expect(outcome.event).toBe("claude_program.failed");
      expect(outcome.message).toContain("ChatGPT");
      expect(readdirSync(folder)).toEqual([]);

      // A program from before is better than none, and it was checked when it came.
      writeFileSync(join(folder, "claude"), "old");
      expect((await install(answer)).message).toContain("the one from before stays");
      expect(program()).toBe("old");
    });

  test("an unknown processor is a failure, not a guess", async () => {
    const outcome = await install(() => new Response(PROGRAM), "riscv64");
    expect(outcome).toMatchObject({ event: "claude_program.failed", asked: [] });
  });

  test("the pinned release names a checksum for both processors", () => {
    expect(CLAUDE_PROGRAM.version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const sum of Object.values(CLAUDE_PROGRAM.sha256)) expect(sum).toMatch(/^[0-9a-f]{64}$/);
  });
});
