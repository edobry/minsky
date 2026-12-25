/**
 * The files of a project on disk, in the shape the behavior loader reads.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import type { BehaviorFiles } from "@minsky/domain/rules/behaviors";

/** Paths are relative to `root`. A missing folder lists nothing; a missing file reads as null. */
export function projectFiles(root: string): BehaviorFiles {
  return {
    listFolders(dir) {
      const full = join(root, dir);
      if (!existsSync(full) || !statSync(full).isDirectory()) return [];
      return readdirSync(full, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    },
    read(path) {
      const full = join(root, path);
      if (!existsSync(full) || !statSync(full).isFile()) return null;
      return String(readFileSync(full, "utf8"));
    },
  };
}
