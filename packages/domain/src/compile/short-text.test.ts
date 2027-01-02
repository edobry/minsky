/**
 * The short always-loaded text: the setting, the assembly per platform, and the two targets that
 * will write it. Everything runs on an in-memory fs.
 */
import { describe, expect, test } from "bun:test";
import { compileConfigSchema } from "../configuration/schemas/compile";
import { MONOLITHIC_GENERATED_BANNER } from "../rules/compile/banner-constants";
import {
  assembleShortText,
  loadAntigravityShortText,
  readShortTextSetting,
  SHORT_TEXT_SOURCE,
} from "./short-text";
import { makeAgentsMdTarget } from "./targets/agents-md";
import { makeClaudeMdTarget } from "./targets/claude-md";
import type { MinskyCompileFsDeps } from "./types";

const WORKSPACE = "/workspace";
const CONFIG = `${WORKSPACE}/.minsky/config.yaml`;
const SOURCE = `${WORKSPACE}/${SHORT_TEXT_SOURCE}`;
const RULE = `${WORKSPACE}/.minsky/rules/made-up.mdc`;

const SHORT = [
  "<!-- BASE START -->",
  "Common line.",
  "",
  "<!-- BASE END -->",
  "",
  "<!-- CLAUDE START -->",
  "Claude line.",
  "<!-- CLAUDE END -->",
  "",
  "<!-- CODEX START -->",
  "Codex line.",
  "<!-- CODEX END -->",
  "",
].join("\n");

const CLAUDE_START = "<!-- CLAUDE START -->";
const CLAUDE_END = "<!-- CLAUDE END -->";

const RULE_SOURCE = "---\ndescription: A made-up rule\nalwaysApply: true\n---\n\nRule body.\n";

function setting(value: string): string {
  return `compile:\n  shortText: ${value}\n`;
}

function makeFs(files: Record<string, string>): {
  fs: MinskyCompileFsDeps;
  written: Map<string, string>;
} {
  const written = new Map<string, string>();
  const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const fs: MinskyCompileFsDeps = {
    async readFile(path) {
      const content = files[path];
      if (content === undefined) throw missing(path);
      return content;
    },
    async writeFile(path, data) {
      written.set(path, data);
    },
    async mkdir() {
      return undefined;
    },
    async readdir(path) {
      const prefix = `${path}/`;
      const names = Object.keys(files)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length).split("/")[0] as string);
      return [...new Set(names)];
    },
    async access(path) {
      if (files[path] === undefined) throw missing(path);
    },
    async chmod() {},
  };
  return { fs, written };
}

const PLATFORMS = [
  {
    platform: "claude" as const,
    make: makeClaudeMdTarget,
    output: `${WORKSPACE}/CLAUDE.md`,
    own: "Claude line.",
    other: "Codex line.",
  },
  {
    platform: "codex" as const,
    make: makeAgentsMdTarget,
    output: `${WORKSPACE}/AGENTS.md`,
    own: "Codex line.",
    other: "Claude line.",
  },
];

const on = async () => true;
const quiet = () => {};

describe("compile.shortText", () => {
  test.each([
    ["no config file", undefined],
    ["a config without the key", "compile:\n  targets:\n    - claude.md\n"],
    ["a config without the block", "workspace:\n  harness: claude-code\n"],
    ["false", setting("false")],
    ["a config that cannot be parsed", "compile: [\n"],
  ])("is off with %s", async (_name, config) => {
    const { fs } = makeFs(config === undefined ? {} : { [CONFIG]: config });

    expect(await readShortTextSetting(WORKSPACE, fs)).toBe(false);
    expect(await readShortTextSetting(WORKSPACE, fs, "claude")).toBe(false);
    expect(await readShortTextSetting(WORKSPACE, fs, "codex")).toBe(false);
  });

  test("is off when the config cannot be read", async () => {
    const fs = {
      readFile: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    };

    expect(await readShortTextSetting(WORKSPACE, fs)).toBe(false);
  });

  // Old expectation: `true` was refused while the file scopes were missing. They are built
  // (`short-text-scopes.ts`), so the setting is now accepted.
  test("true is on", async () => {
    const { fs } = makeFs({ [CONFIG]: setting("true") });

    expect(await readShortTextSetting(WORKSPACE, fs)).toBe(true);
    expect(await readShortTextSetting(WORKSPACE, fs, "claude")).toBe(true);
    expect(await readShortTextSetting(WORKSPACE, fs, "codex")).toBe(true);
  });

  test("codex selects AGENTS.md only, leaving unqualified reads on Claude", async () => {
    const { fs } = makeFs({ [CONFIG]: setting("codex") });

    expect(await readShortTextSetting(WORKSPACE, fs, "codex")).toBe(true);
    expect(await readShortTextSetting(WORKSPACE, fs, "claude")).toBe(false);
    expect(await readShortTextSetting(WORKSPACE, fs)).toBe(false);
  });

  test.each(['"true"', '"off"', "1", "", "[]", "claude", "Codex"])(
    "rejects the unsupported setting %p for both platforms",
    async (value) => {
      const { fs } = makeFs({ [CONFIG]: setting(value) });
      const expected = /compile\.shortText.*must be true or false.*"codex"/;

      await expect(readShortTextSetting(WORKSPACE, fs)).rejects.toThrow(expected);
      await expect(readShortTextSetting(WORKSPACE, fs, "codex")).rejects.toThrow(expected);
    }
  );

  test("the configuration schema accepts booleans and the exact codex selector", () => {
    expect(compileConfigSchema.safeParse({ shortText: false }).success).toBe(true);
    expect(compileConfigSchema.safeParse({ shortText: true }).success).toBe(true);
    expect(compileConfigSchema.parse({ shortText: "codex" })).toEqual({ shortText: "codex" });
    expect(compileConfigSchema.safeParse({ shortText: "false" }).success).toBe(false);
    expect(compileConfigSchema.safeParse({ shortText: "Codex" }).success).toBe(false);
    expect(compileConfigSchema.safeParse({ shortText: "claude" }).success).toBe(false);
  });
});

describe("assembleShortText", () => {
  test("is the banner, a blank line, the common part and the platform's section", () => {
    expect(assembleShortText(SHORT, "claude")).toBe(
      `${MONOLITHIC_GENERATED_BANNER}\n\nCommon line.\n\nClaude line.\n`
    );
    expect(assembleShortText(SHORT, "codex")).toBe(
      `${MONOLITHIC_GENERATED_BANNER}\n\nCommon line.\n\nCodex line.\n`
    );
  });

  test.each([
    ["missing", SHORT.replace("<!-- CODEX END -->\n", ""), /CODEX END.*is missing/],
    ["repeated", `${SHORT}<!-- BASE START -->\n`, /BASE START.*appears 2 times/],
    [
      "misordered",
      SHORT.replace(CLAUDE_START, "<!-- TEMP -->")
        .replace(CLAUDE_END, CLAUDE_START)
        .replace("<!-- TEMP -->", CLAUDE_END),
      /out of order/,
    ],
    ["followed by loose text", `${SHORT}Loose line.\n`, /outside the marked parts/],
  ])("a source with a marker %s is refused by name", (_name, source, expected) => {
    // Both platforms, so a fault in one platform's section cannot reach only the other.
    expect(() => assembleShortText(source, "claude")).toThrow(expected);
    expect(() => assembleShortText(source, "codex")).toThrow(expected);
  });
});

describe.each(PLATFORMS)("the $platform target", ({ platform, make, output, own, other }) => {
  const files: Record<string, string> = { [RULE]: RULE_SOURCE, [SOURCE]: SHORT };

  test("writes the short text when the setting is on", async () => {
    const { fs, written } = makeFs(files);

    await make(undefined, quiet, on).compile({}, WORKSPACE, fs);

    expect(written.get(output)).toBe(assembleShortText(SHORT, platform));
    expect(written.get(output)).toContain(own);
    expect(written.get(output)).not.toContain(other);
    expect(written.get(output)).not.toContain("Rule body.");
  });

  test("writes nothing and names the fault for a broken marker", async () => {
    const { fs, written } = makeFs({
      ...files,
      [SOURCE]: SHORT.replace("<!-- BASE END -->", ""),
    });

    await expect(make(undefined, quiet, on).compile({}, WORKSPACE, fs)).rejects.toThrow(
      /BASE END.*is missing/
    );
    expect(written.size).toBe(0);
  });

  test("writes nothing and names the file when the source is missing", async () => {
    const { fs, written } = makeFs({ [RULE]: RULE_SOURCE });

    await expect(make(undefined, quiet, on).compile({}, WORKSPACE, fs)).rejects.toThrow(
      SHORT_TEXT_SOURCE
    );
    expect(written.size).toBe(0);
  });

  // Old expectation: this config was refused and nothing was written. `true` is accepted now.
  test("writes the short text for a config that turns it on", async () => {
    const { fs, written } = makeFs({ ...files, [CONFIG]: setting("true") });

    await make().compile({}, WORKSPACE, fs);

    expect(written.get(output)).toBe(assembleShortText(SHORT, platform));
  });

  test("selects only the Codex output and restores the rules when switched back", async () => {
    const original = makeFs(files);
    await make().compile({}, WORKSPACE, original.fs);
    const longGuide = original.written.get(output);
    if (longGuide === undefined) throw new Error(`Missing original ${output}`);
    expect(longGuide).toContain("Rule body.");

    const selected = makeFs({ ...files, [CONFIG]: setting("codex") });
    await make().compile({}, WORKSPACE, selected.fs);
    expect(selected.written.get(output)).toBe(
      platform === "codex" ? assembleShortText(SHORT, platform) : longGuide
    );

    const restored = makeFs({
      ...files,
      [output]: selected.written.get(output) as string,
      [CONFIG]: setting("false"),
    });
    await make().compile({}, WORKSPACE, restored.fs);
    expect(restored.written.get(output)).toBe(longGuide);
  });

  test("writes the same rules text with the key absent and false", async () => {
    const outputs: (string | undefined)[] = [];
    const absentThenFalse: Record<string, string>[] = [{}, { [CONFIG]: setting("false") }];
    for (const extra of absentThenFalse) {
      const { fs, written } = makeFs({ ...files, ...extra });
      await make().compile({}, WORKSPACE, fs);
      outputs.push(written.get(output));
    }

    expect(outputs[0]).toContain("Rule body.");
    expect(outputs[1]).toBe(outputs[0] as string);
  });

  test.each([
    ["missing", undefined],
    ["broken", "<!-- BASE START -->\n"],
  ])("compiles the rules when off and the short source is %s", async (_name, source) => {
    const { fs, written } = makeFs({
      [RULE]: RULE_SOURCE,
      ...(source === undefined ? {} : { [SOURCE]: source }),
    });

    await make().compile({}, WORKSPACE, fs);

    expect(written.get(output)).toContain("Rule body.");
  });
});

describe("the part for Antigravity", () => {
  const PART = "\n<!-- ANTIGRAVITY START -->\nAntigravity line.\n<!-- ANTIGRAVITY END -->\n";
  const load = (source: string) =>
    loadAntigravityShortText(WORKSPACE, makeFs({ [SOURCE]: source }).fs);

  test("follows the common part, without the parts for the other apps", async () => {
    expect(await load(`${SHORT}${PART}`)).toBe("Common line.\n\nAntigravity line.\n");
  });

  test("is in no other app's text", () => {
    for (const { platform } of PLATFORMS) {
      expect(assembleShortText(`${SHORT}${PART}`, platform)).toBe(
        assembleShortText(SHORT, platform)
      );
    }
  });

  test("may be missing, but not half of it", async () => {
    expect(await load(SHORT)).toBe("Common line.\n\n");
    for (const marker of ["START", "END"]) {
      const half = `${SHORT}${PART.replace(`<!-- ANTIGRAVITY ${marker} -->\n`, "")}`;
      await expect(load(half)).rejects.toThrow(`ANTIGRAVITY ${marker} -->" is missing`);
      expect(() => assembleShortText(half, "claude")).toThrow("is missing");
    }
  });
});

describe("the per-rule ceiling with the setting on", () => {
  test("still checks the always-loaded rules", async () => {
    const { fs } = makeFs({
      [RULE]: `${RULE_SOURCE}${"x".repeat(16_000)}\n`,
      [SOURCE]: SHORT,
    });

    const result = await makeClaudeMdTarget(undefined, quiet, on).compile({}, WORKSPACE, fs);

    expect(result).toMatchObject({ perRuleViolations: [{ id: "made-up" }] });
    expect(result.definitionsIncluded).toEqual([]);
  });
});
