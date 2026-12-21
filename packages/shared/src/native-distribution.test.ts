import { describe, expect, test } from "bun:test";
import { join } from "path";
import { assetDirectoryForExecutable, resolveNativeAssetDir } from "./native-distribution";

const executable = "/moved/minsky-aot";
const assets = assetDirectoryForExecutable(executable);
const relative = "storage/migrations/pg";
const required = "meta/_journal.json";
const directory = join(assets, relative);

describe("native distribution assets", () => {
  test("companion directory tracks the relocated executable", () => {
    expect(assets).toBe("/moved/minsky-aot.assets");
    expect(
      resolveNativeAssetDir(relative, required, assets, (p) => p === join(directory, required))
    ).toBe(directory);
  });

  test("missing native asset throws with its expected location, without source-tree fallback", () => {
    expect(() => resolveNativeAssetDir(relative, required, assets, () => false)).toThrow(
      join(directory, required)
    );
  });

  test("ordinary JS invocation leaves native resolution inactive", () => {
    expect(resolveNativeAssetDir(relative, required, undefined, () => false)).toBeUndefined();
  });
});
