/**
 * mt#6390: the benchmark script takes a key supplied through `apiKeyFile`. The key
 * is a made-up value in a temporary file.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the reader under test reads a real key file */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configApiKeyOf } from "./martian-bench-generate";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "minsky-bench-key-"));
  writeFileSync(join(dir, "key.txt"), "made-up-marker-rye-loaf\n");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("configApiKeyOf", () => {
  test.each(["openai", "google", "anthropic"] as const)("reads a %s key from its file", (id) => {
    const config = { ai: { providers: { [id]: { apiKeyFile: join(dir, "key.txt") } } } };

    expect(configApiKeyOf(config as never, id)).toBe("made-up-marker-rye-loaf");
  });
});
