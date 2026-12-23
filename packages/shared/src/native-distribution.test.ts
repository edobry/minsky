import { describe, expect, test } from "bun:test";
import { join } from "path";
import {
  NATIVE_ASSET_DIRECTORY,
  embeddedAssetRoot,
  getNativeAssetRoot,
  resolveNativeAssetDir,
} from "./native-distribution";

const relative = "storage/migrations/pg";
const required = "meta/_journal.json";

describe("native distribution assets", () => {
  test("embedded root is the compiled virtual filesystem, not a sibling of any executable", () => {
    expect(embeddedAssetRoot("linux")).toBe(`/$bunfs/root/${NATIVE_ASSET_DIRECTORY}`);
    expect(embeddedAssetRoot("darwin")).toBe(`/$bunfs/root/${NATIVE_ASSET_DIRECTORY}`);
    expect(embeddedAssetRoot("win32")).toContain(NATIVE_ASSET_DIRECTORY);
    expect(embeddedAssetRoot("win32")).toContain("~BUN");
  });

  test("a JS process (no native activation) has no asset root", () => {
    expect(getNativeAssetRoot()).toBeUndefined();
  });

  test("resolves a directory under the supplied root when its sentinel exists", () => {
    const root = embeddedAssetRoot("linux");
    const directory = join(root, relative);
    expect(
      resolveNativeAssetDir(relative, required, root, (p) => p === join(directory, required))
    ).toBe(directory);
  });

  test("missing native asset names the expected location and does not fall back", () => {
    const root = embeddedAssetRoot("linux");
    const attempt = () => resolveNativeAssetDir(relative, required, root, () => false);
    expect(attempt).toThrow(join(root, relative, required));
    expect(attempt).toThrow(/rebuild with bun run build:aot/);
  });

  test("ordinary JS invocation leaves native resolution inactive", () => {
    expect(resolveNativeAssetDir(relative, required, undefined, () => false)).toBeUndefined();
  });
});
