/* eslint-disable custom/no-real-fs-in-tests -- the subject reads real folders and starts a real compile process */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ensureGenerated, missingGenerated, requireGenerated } from "./ensure-generated";

const OUTPUT = ".claude/hooks/sample.ts";
const COMMAND = "bun run src/cli.ts compile";

/** Writes the output, and records that it ran. */
const WRITES = `
  import { mkdirSync, writeFileSync } from "fs";
  mkdirSync(".claude/hooks", { recursive: true });
  writeFileSync("${OUTPUT}", "// made up");
  writeFileSync("ran", "yes");
`;

/** Exits 0 and writes the output, but reports a source it left out. */
const LEAVES_OUT = `${WRITES}
  writeFileSync(
    process.env.COMPILE_REPORT_FILE ?? "",
    JSON.stringify({ skippedSources: [{ kind: "hook", name: "other.ts", reason: "made up" }] })
  );
`;

let root: string;

/** Stands in for the checkout's command line, which the real compile call starts. */
function cli(body: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "cli.ts"), body);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ensure-generated-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("ensureGenerated", () => {
  test("compiles a checkout that lacks the outputs", () => {
    cli(WRITES);
    ensureGenerated(root, [OUTPUT]);
    expect(missingGenerated(root, [OUTPUT, ".claude/hooks"])).toEqual([]);
  });

  test("starts no compile when the outputs are there", () => {
    cli(WRITES);
    mkdirSync(join(root, ".claude/hooks"), { recursive: true });
    writeFileSync(join(root, OUTPUT), "// already there");
    ensureGenerated(root, [OUTPUT]);
    expect(existsSync(join(root, "ran"))).toBe(false);
  });

  test("fails with the folder, the command and the reason when the compile fails", () => {
    cli(`console.error("made-up failure"); process.exit(3);`);
    expect(() => ensureGenerated(root, [".claude/hooks"])).toThrow(
      /\.claude\/hooks.*bun run src\/cli\.ts compile\nThe compile failed: exit code 3\nmade-up failure/
    );
  });

  test("treats exit 0 with a left-out source as a failure", () => {
    cli(LEAVES_OUT);
    expect(() => ensureGenerated(root, [OUTPUT])).toThrow("- hook other.ts: made up");
  });

  test("fails when the compile ends well and wrote nothing", () => {
    cli("");
    expect(() => ensureGenerated(root, [OUTPUT])).toThrow("did not write them");
  });
});

describe("requireGenerated", () => {
  test("counts an empty file and a folder without one as absent", () => {
    mkdirSync(join(root, ".claude/skills/sample"), { recursive: true });
    mkdirSync(join(root, ".claude/hooks"), { recursive: true });
    writeFileSync(join(root, OUTPUT), "");
    expect(missingGenerated(root, [OUTPUT, ".claude/skills"])).toEqual([OUTPUT, ".claude/skills"]);
    expect(() => requireGenerated(root, [OUTPUT])).toThrow(COMMAND);
  });
});
