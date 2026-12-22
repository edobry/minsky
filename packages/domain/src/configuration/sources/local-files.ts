/**
 * Untracked files that hold one machine's own settings: `.minsky/config.local.yaml` and `.env`.
 *
 * Both are found through the working folder, so a test that runs in a checkout would use them, for
 * example the database they name (mt#5865). A test run therefore names its folders in
 * `MINSKY_TEST_IGNORE_LOCAL_FILES_IN`. It is an environment variable because the processes that a
 * test starts must not read the files either, and it names folders because a test may write such a
 * file into a folder of its own and expect it to be read.
 *
 * Only `tests/setup.ts` sets it. If it ever stays set for the running product, the product loses
 * settings, and must not do so quietly: outside a test process every file that is left out is
 * reported as an error, at any log level. The file still stays unread then, because a test may
 * start a process without `NODE_ENV=test`.
 */
import { existsSync, realpathSync } from "fs";
import { delimiter, join } from "path";
import { log } from "@minsky/shared/logger";

export type LocalFile = ".minsky/config.local.yaml" | ".env";

export interface LocalFileDeps {
  env: Record<string, string | undefined>;
  existsSync: (path: string) => boolean;
  /** Throws for a path that does not exist, like the one from `fs`. */
  realpathSync: (path: string) => string;
  reportError: (message: string) => void;
}

const defaultDeps: LocalFileDeps = {
  // Read at each call: tests replace the whole object.
  get env() {
    return process.env;
  },
  existsSync,
  realpathSync,
  reportError: (message) => log.error(message),
};

/** Whether the local file `name` exists in `folder` but is left out, because a test run says so. */
export function isLocalFileIgnored(
  folder: string,
  name: LocalFile,
  deps: LocalFileDeps = defaultDeps
): boolean {
  const path = join(folder, name);
  if (!deps.existsSync(path)) return false;

  const ignoredIn = (deps.env.MINSKY_TEST_IGNORE_LOCAL_FILES_IN ?? "")
    .split(delimiter)
    .filter((ignored) => ignored && deps.existsSync(ignored));
  const isFolder = (ignored: string) => deps.realpathSync(ignored) === deps.realpathSync(folder);
  if (!ignoredIn.some(isFolder)) return false;

  if (deps.env.NODE_ENV !== "test") {
    deps.reportError(
      `${path} is NOT used, because MINSKY_TEST_IGNORE_LOCAL_FILES_IN names its folder. ` +
        `Only a test run may set that variable: remove it from this environment.`
    );
  }
  return true;
}

/** The path of the local file `name` in `folder`, or `null` if there is none to read. */
export function findLocalFile(
  folder: string,
  name: LocalFile,
  deps: LocalFileDeps = defaultDeps
): string | null {
  const path = join(folder, name);
  return deps.existsSync(path) && !isLocalFileIgnored(folder, name, deps) ? path : null;
}
