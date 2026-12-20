/**
 * Test-only preload for CI (mt#5496). This directory's adapter packages live in its own
 * node_modules, which the repo-wide install never populates. The unit tests read the provider
 * table but never build a harness, so the two adapter factories are replaced with throwing stubs.
 * A `.mjs` file on purpose: probe.ts fingerprints `*.ts` runtime files, and this is not one.
 */
import { mock } from "bun:test";

const unavailable = (name) => () => {
  throw new Error(`${name} is stubbed for unit tests (mt#5496); run the probe with this directory's own install`);
};
mock.module("@ai-sdk/harness-claude-code", () => ({ createClaudeCode: unavailable("createClaudeCode") }));
mock.module("@ai-sdk/harness-codex", () => ({ createCodex: unavailable("createCodex") }));
