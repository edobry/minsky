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

export function assetDirectoryForExecutable(executable: string): string {
  return `${executable}.assets`;
}

export function getNativeAssetRoot(): string | undefined {
  return nativeExecutable ? assetDirectoryForExecutable(nativeExecutable) : undefined;
}

/**
 * Native installs use only the companion next to the executable. An explicitly
 * missing native asset must not trigger any source-checkout or cwd fallback.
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
      `Native Minsky runtime asset missing: ${expected}. Keep the executable and its .assets directory together or rebuild with bun run build:aot.`
    );
  }
  return directory;
}
