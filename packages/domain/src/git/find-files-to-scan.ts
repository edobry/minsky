import { safeShellQuote, execAsync as defaultExecAsync } from "@minsky/shared/exec";
import { log as defaultLog } from "@minsky/shared/logger";
import { isTextFile } from "./is-text-file";

export interface FindFilesToScanDeps {
  execAsync: typeof defaultExecAsync;
  log: {
    debug: (message: string, context?: Record<string, unknown>) => void;
    error: (message: string, context?: Record<string, unknown>) => void;
  };
}

const defaultDeps: FindFilesToScanDeps = {
  execAsync: defaultExecAsync,
  log: defaultLog,
};

/**
 * Find files to scan based on pattern or default git files
 */
export async function findFilesToScan(
  repoPath: string,
  pattern?: string,
  deps: FindFilesToScanDeps = defaultDeps
): Promise<string[]> {
  try {
    let command: string;

    if (pattern) {
      // Use find with pattern
      command = `find . -name ${safeShellQuote(pattern)} -type f`;
    } else {
      // Use git ls-files to get tracked files
      command = "git ls-files";
    }

    const { stdout } = await deps.execAsync(command, { cwd: repoPath });
    const files = stdout
      .toString()
      .trim()
      .split("\n")
      .filter((file) => file.length > 0)
      .filter((file) => !file.startsWith(".git/"))
      .filter((file) => isTextFile(file));

    deps.log.debug("Found files to scan", { count: files.length, pattern });
    return files;
  } catch (error) {
    deps.log.error("Error finding files to scan", { error, repoPath, pattern });
    return [];
  }
}
