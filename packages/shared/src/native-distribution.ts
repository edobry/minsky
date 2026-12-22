import { existsSync } from "fs";
import { join } from "path";

let nativeExecutable: string | undefined;

/** Called only by the native entry point, before loading command modules. */
export function activateNativeRuntime(executable: string): void {
  nativeExecutable = executable;
}

export function getNativeExecutablePath(): string | undefined {
  return nativeExecutable;
}

/** Fail before a loader can skip a project module and publish partial output. */
export function assertProjectModuleSupported(path: string): void {
  if (getNativeExecutablePath()) {
    throw new Error(
      `Native Minsky cannot load project code from ${path}. Run this command with the JS CLI under Bun in a trusted project.`
    );
  }
}

/**
 * Default name of the embedded asset directory. The native build replaces it with
 * its unique staging directory name (a repo-root child, so its path relative to
 * the build root equals its basename in both --compile and --compile --aot).
 */
export const NATIVE_ASSET_DIRECTORY = "minsky-assets";

declare const MINSKY_NATIVE_ASSET_DIR: string | undefined;

function compiledAssetDirectory(): string {
  return typeof MINSKY_NATIVE_ASSET_DIR === "string" && MINSKY_NATIVE_ASSET_DIR
    ? MINSKY_NATIVE_ASSET_DIR
    : NATIVE_ASSET_DIRECTORY;
}

/**
 * Root of Bun's compiled virtual filesystem. Embedded assets keep their path
 * relative to the build root there, in both --compile and --compile --aot
 * (verified with Bun 1.5; import.meta.dir differs between the modes, this root
 * does not).
 */
export function embeddedAssetRoot(
  platform: string = process.platform,
  directory: string = compiledAssetDirectory()
): string {
  return platform === "win32" ? `B:\\~BUN\\root\\${directory}` : `/$bunfs/root/${directory}`;
}

export function getNativeAssetRoot(): string | undefined {
  return nativeExecutable ? embeddedAssetRoot() : undefined;
}

/**
 * Native installs read only the assets embedded in the executable. An
 * explicitly missing native asset must not trigger any source-checkout or cwd
 * fallback.
 */
export function resolveNativeAssetDir(
  relativePath: string,
  requiredFile: string,
  assetRoot = getNativeAssetRoot(),
  exists: (path: string) => boolean = existsSync
): string | undefined {
  if (!assetRoot) return undefined;
  const directory = join(assetRoot, relativePath);
  const expected = join(directory, requiredFile);
  if (!exists(expected)) {
    throw new Error(
      `Native Minsky runtime asset missing: ${expected}. This executable was built without its embedded runtime assets; rebuild with bun run build:aot.`
    );
  }
  return directory;
}
