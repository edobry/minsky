/**
 * mt#6381: storing a value through the config writer puts it in no log line.
 *
 * The writer runs in its own process with `LOGLEVEL=debug` and the real logger,
 * so every level and every module's lines are captured from its two streams.
 */
/* eslint-disable custom/no-real-fs-in-tests -- mt#6381: the writer's real file path runs in a child process */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const MARKER = "made-up-marker-rye-loaf";

/** Set, overwrite and unset a credential, a plain setting and a refused value. */
const SCRIPT = `
  import "reflect-metadata";
  import { createConfigWriter } from "./packages/domain/src/configuration/config-writer";
  const writer = createConfigWriter({ configDir: process.argv[1] });
  const marker = process.argv[2];
  for (const key of ["ai.providers.anthropic.apiKey", "github.organization"]) {
    const set = await writer.setConfigValue(key, marker);
    const again = await writer.setConfigValue(key, marker + "-2");
    const unset = await writer.unsetConfigValue(key);
    if (!set.success || !again.success || !unset.success) process.exit(3);
  }
  await writer.setConfigValue("ai.providers.anthropic", { notASetting: marker });
`;

describe("ConfigWriter logging", () => {
  test("at debug level names the setting and never the value", () => {
    const dir = mkdtempSync(join(tmpdir(), "minsky-writer-log-"));
    try {
      const run = Bun.spawnSync([process.execPath, "-e", SCRIPT, dir, MARKER], {
        cwd: join(import.meta.dir, "../../../.."),
        env: { PATH: process.env.PATH ?? "", HOME: dir, LOGLEVEL: "debug" },
        timeout: 12_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const logged = `${run.stdout.toString()}\n${run.stderr.toString()}`;

      expect(run.exitCode).toBe(0);
      // The capture is live: the line for a write is there.
      expect(logged).toContain("Config value set: ai.providers.anthropic.apiKey");
      expect(logged).toContain("Config value set: github.organization");
      expect(logged).not.toContain(MARKER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
