/**
 * A process keeps every module it has imported. The Minsky server compiles for hours in one
 * process, so without this its second compile would write what the definitions said at its first,
 * over files that a merge has just updated (mt#6002).
 */
import { createRequire } from "node:module";

/** In Bun this also lists what `import` has loaded. */
const loaded = createRequire(import.meta.url).cache;

const DEFINITION_FILE = /[\\/]\.minsky[\\/](agents|skills|rules)[\\/]/;

/**
 * Forget the definitions loaded so far, and the files they import from their own folders, so that
 * the next `import` reads them from disk.
 */
export function forgetLoadedDefinitions(): void {
  for (const path of Object.keys(loaded)) {
    if (DEFINITION_FILE.test(path)) delete loaded[path];
  }
}
