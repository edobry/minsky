/**
 * Tests for reading the Codex client's local model list (mt#5587).
 *
 * The file system is injected: nothing here reads a real client file.
 */
import { describe, expect, test } from "bun:test";
import {
  CATALOG_MAX_BYTES,
  CATALOG_MAX_MODELS,
  codexCatalogPath,
  modelsFromCatalog,
  readCodexModels,
  type CatalogFs,
} from "./codex-catalog";

const entry = (slug: unknown, extra: Record<string, unknown> = {}) => ({
  slug,
  visibility: "list",
  supported_in_api: true,
  ...extra,
});
const catalog = (models: unknown[]) => JSON.stringify({ models });

describe("modelsFromCatalog", () => {
  test("keeps visible, available slugs in file order and drops everything else", () => {
    const text = catalog([
      entry("gpt-6.3-astra"),
      entry("gpt-reserve", { visibility: "hide" }),
      entry("gpt-6.2-sol"),
      entry("gpt-6-luna", { supported_in_api: false }),
      entry("gpt-6-sol", { supported_in_api: undefined }),
      entry("gpt-6.3-astra"),
    ]);
    expect(modelsFromCatalog(text)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
  });

  test("emits slugs only, never other catalog fields", () => {
    const out = modelsFromCatalog(
      catalog([entry("gpt-6.2-sol", { description: "SECRET-TEXT", model_messages: { a: 1 } })])
    );
    expect(JSON.stringify(out)).not.toContain("SECRET-TEXT");
    expect(out).toEqual(["gpt-6.2-sol"]);
  });

  test("a slug outside the model-name shape makes the whole catalog unknown", () => {
    for (const bad of ["GPT-6", "../etc", "a b", "x".repeat(33), "", 7, null]) {
      expect(modelsFromCatalog(catalog([entry("gpt-6.2-sol"), entry(bad)]))).toBeNull();
    }
  });

  test("malformed or oversized shapes are unknown", () => {
    expect(modelsFromCatalog("not json")).toBeNull();
    expect(modelsFromCatalog(JSON.stringify({}))).toBeNull();
    expect(modelsFromCatalog(JSON.stringify({ models: "x" }))).toBeNull();
    expect(modelsFromCatalog(catalog(["gpt-6"]))).toBeNull();
    expect(
      modelsFromCatalog(
        catalog(Array.from({ length: CATALOG_MAX_MODELS + 1 }, (_, i) => entry(`m${i}`)))
      )
    ).toBeNull();
  });

  test("a catalog with no visible available model is unknown, not an empty list", () => {
    expect(modelsFromCatalog(catalog([entry("gpt-reserve", { visibility: "hide" })]))).toBeNull();
  });
});

describe("readCodexModels", () => {
  const home = "/home/x/.codex";
  const fsOf = (over: Partial<CatalogFs> = {}): CatalogFs => ({
    stat: async () => ({ isFile: true, isSymlink: false, size: 100 }),
    read: async () => catalog([entry("gpt-6.2-sol")]),
    ...over,
  });

  test("reads models_cache.json under the client home", async () => {
    const seen: string[] = [];
    const out = await readCodexModels(
      { CODEX_HOME: home },
      "/h",
      fsOf({
        stat: async (p) => (seen.push(p), { isFile: true, isSymlink: false, size: 100 }),
      })
    );
    expect(out).toEqual(["gpt-6.2-sol"]);
    expect(seen).toEqual([`${home}/models_cache.json`]);
    expect(codexCatalogPath({}, "/h")).toBe("/h/.codex/models_cache.json");
  });

  test("a missing file, symlink, non-file or oversized file is unknown and never read", async () => {
    let reads = 0;
    const read = async () => (reads++, catalog([entry("gpt-6.2-sol")]));
    const cases = [
      async () => {
        throw new Error("ENOENT /secret/path");
      },
      async () => ({ isFile: true, isSymlink: true, size: 10 }),
      async () => ({ isFile: false, isSymlink: false, size: 10 }),
      async () => ({ isFile: true, isSymlink: false, size: CATALOG_MAX_BYTES + 1 }),
    ];
    for (const stat of cases) {
      expect(await readCodexModels({ CODEX_HOME: home }, "/h", { stat, read })).toBeNull();
    }
    expect(reads).toBe(0);
  });

  test("a file of exactly the size cap is read", async () => {
    const out = await readCodexModels(
      { CODEX_HOME: home },
      "/h",
      fsOf({
        stat: async () => ({ isFile: true, isSymlink: false, size: CATALOG_MAX_BYTES }),
      })
    );
    expect(out).toEqual(["gpt-6.2-sol"]);
  });

  test("a read error is unknown", async () => {
    const out = await readCodexModels(
      { CODEX_HOME: home },
      "/h",
      fsOf({
        read: async () => {
          throw new Error("EACCES");
        },
      })
    );
    expect(out).toBeNull();
  });
});
