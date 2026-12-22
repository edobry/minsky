/**
 * A config file that cannot be parsed must be reported without quoting it
 * (mt#5928): the file holds credentials and the report reaches logs.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { getLoggableErrorSummary } from "../../errors/index";
import { ConfigWriter } from "../config-writer";
import { createMockFs } from "../../interfaces/mock-fs";
import { mergeProjectConfigYaml } from "../../init/config-merge";
import { loadConfigFile, validateConfigFile, type ConfigFileDeps } from "./config-file-format";

/** Made up. Nothing here is a real credential. */
const TOKEN = "ghp_MADEUP0000000000000000000000000000";

const BROKEN = [
  {
    label: "YAML, token before the broken line",
    file: "config.yaml",
    content: `github:\n  token: ${TOKEN}\n   bad: indent\n`,
    line: 2,
  },
  {
    label: "YAML, token after the broken line",
    file: "config.yaml",
    content: `a: 1\nb: c: d\ntoken: ${TOKEN}\n`,
    line: 2,
  },
  {
    label: "YAML, token on the broken line",
    file: "config.yaml",
    content: `a: 1\ntoken: ${TOKEN}: oops\n`,
    line: 2,
  },
  {
    label: "YAML, unresolved alias",
    file: "config.yaml",
    content: `a: 1\ntoken: *${TOKEN}\n`,
    line: 2,
  },
  {
    label: "JSON, unquoted token",
    file: "config.json",
    content: `{\n  "token": ${TOKEN}\n}\n`,
    line: 2,
  },
  {
    label: "JSON, token before the broken line",
    file: "config.json",
    content: `{\n  "token": "${TOKEN}",\n  oops\n}\n`,
    line: 3,
  },
  {
    label: "JSON, token after the broken line",
    file: "config.json",
    content: `{\n  "a": 1 "b": 2,\n  "token": "${TOKEN}"\n}\n`,
    line: 2,
  },
];

function fakeDeps(content: string): ConfigFileDeps & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    readFileSync: () => content,
    existsSync: () => true,
    warn: (message) => warnings.push(message),
  };
}

/** A fragment long enough to identify the token, short enough to survive truncation. */
const LEAK = TOKEN.slice(0, 10);

function expectSafe(text: string, file: string, line: number): void {
  expect(text).not.toContain(LEAK);
  expect(text).toMatch(new RegExp(`at line ${line}, column \\d+`));
  expect(text).toContain(file);
}

describe("config parse errors do not quote the file", () => {
  for (const { label, file, content, line } of BROKEN) {
    test(`loadConfigFile: ${label}`, () => {
      const deps = fakeDeps(content);
      expect(loadConfigFile(`/cfg/${file}`, deps)).toBeNull();
      expect(deps.warnings).toHaveLength(1);
      expectSafe(deps.warnings.join("\n"), file, line);
    });

    test(`validateConfigFile: ${label}`, () => {
      const result = validateConfigFile(`/cfg/${file}`, fakeDeps(content));
      expect(result.valid).toBe(false);
      expectSafe(`/cfg/${file} ${result.error}`, file, line);
    });

    test(`config writer: ${label}`, async () => {
      const writer = new ConfigWriter(
        { createBackup: false, validate: false, configDir: "/cfg" },
        {
          fs: createMockFs({ [`/cfg/${file}`]: content }),
          getUserConfigDir: () => "/cfg",
          userConfigFiles: [file],
        }
      );
      const result = await writer.setConfigValue("key", "value");
      expect(result.success).toBe(false);
      expectSafe(result.error ?? "", file, line);
    });
  }

  test("the config merge does not carry the parser's text in its cause chain", () => {
    let thrown: unknown;
    try {
      mergeProjectConfigYaml(`a: 1\ntoken: ${TOKEN}: oops\n`, "a: 1\n");
    } catch (error) {
      thrown = error;
    }
    const summary = getLoggableErrorSummary(thrown);
    expectSafe(summary, ".minsky/config.yaml", 2);
  });

  test("a YAML warning does not quote the file either", () => {
    const deps = fakeDeps(`token: !${TOKEN} value\n`);
    // The `yaml` library prints its warnings itself, so there is nothing to inject.
    // eslint-disable-next-line custom/no-spy-patching -- third-party emission, no seam
    const emitted = spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      expect(loadConfigFile("/cfg/config.yaml", deps)).toEqual({ token: "value" });
      const printed = emitted.mock.calls.map(([warning]) => String(warning));
      expect([...printed, ...deps.warnings].join("\n")).not.toContain(LEAK);
    } finally {
      emitted.mockRestore();
    }
  });
});
