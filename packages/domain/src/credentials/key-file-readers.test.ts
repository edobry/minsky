/**
 * mt#6390: a key supplied only through `apiKeyFile` reaches the readers that took
 * the `apiKey` setting alone. The key is a made-up value in a temporary file.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the reader under test reads a real key file */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isEmbeddingProviderConfigured } from "../detectors/embedding-nomination-factory";
import { readConfiguredAnthropicApiKey } from "./anthropic-api-key";
import { readConfiguredOpenAiApiKey } from "./openai-api-key";

const MARKER = "made-up-marker-rye-loaf";

let dir: string;
let keyFile: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "minsky-key-file-"));
  keyFile = join(dir, "key.txt");
  writeFileSync(keyFile, `${MARKER}\n`);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const config = () => {
  const settings = { apiKeyFile: keyFile };
  return { ai: { providers: { openai: settings, google: settings, anthropic: settings } } };
};

describe("a key supplied by file", () => {
  // The merge operations' authorship judging reads this.
  test("is the Anthropic key", () => {
    expect(readConfiguredAnthropicApiKey(config)).toBe(MARKER);
  });

  test("is the OpenAI key", () => {
    expect(readConfiguredOpenAiApiKey(config)).toBe(MARKER);
  });

  test.each(["openai", "gemini"])("configures the %s embedding provider", (provider) => {
    expect(isEmbeddingProviderConfigured(provider, config())).toBe(true);
  });
});
