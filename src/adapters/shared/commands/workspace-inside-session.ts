/**
 * A `workspace` given beside a session names a folder inside that session.
 *
 * `validate.typecheck`, `validate.lint` and `compile` take `workspace` together with `task` /
 * `sessionId`. The path used to be taken as given, so a relative one was resolved against the
 * server's own folder: the caller named a session and got a result for the main checkout. Here
 * the path is resolved against the session folder, and one that ends up outside it is refused.
 */

import { realpathSync } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { ValidationError } from "@minsky/domain/errors/index";

/** The error codes of a path that is not there, or has a part that is not a folder. */
const NOT_THERE_CODES = new Set(["ENOENT", "ENOTDIR"]);

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * The real path of `path`, links followed, also when its last parts do not exist yet.
 *
 * `realpath` fails on a path that is not there. A workspace the caller mistyped must still be
 * compared with the session folder, so the longest part that exists is resolved and the rest is
 * put back unchanged. A link that points at nothing counts as not there: its own name is kept,
 * and the check that runs afterwards fails on the missing folder.
 *
 * Any other failure (no permission, a loop of links) is passed on: where the path leads is then
 * unknown, and an unknown place must not count as inside the session.
 *
 * @param realpath Injected so the walk can be tested without a real tree.
 */
export function realpathOfExistingPrefix(
  path: string,
  realpath: (path: string) => string = (existing) => realpathSync(existing)
): string {
  const absolute = resolve(path);
  const notThere: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpath(current), ...notThere);
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === undefined || !NOT_THERE_CODES.has(code)) {
        throw new Error(`Cannot follow the links of ${current} to see where it leads`, {
          cause: error,
        });
      }
      const parent = dirname(current);
      // `dirname("/") === "/"`: nothing of the path exists, so it has no links to follow.
      if (parent === current) return absolute;
      notThere.unshift(basename(current));
      current = parent;
    }
  }
}

/** How the caller named the session, for a message: `task='mt#1'`, `sessionId='abc'`, or both. */
function sessionAsNamed(session: { task?: string; sessionId?: string }): string {
  const parts: string[] = [];
  if (session.task !== undefined) parts.push(`task='${session.task}'`);
  if (session.sessionId !== undefined) parts.push(`sessionId='${session.sessionId}'`);
  return parts.length > 0 ? parts.join(" and ") : "task/sessionId";
}

/**
 * The folder `workspace` names inside the session folder `sessionDir`.
 *
 * A relative `workspace` is taken from the session folder. An absolute one is accepted when it
 * lies inside the session folder. Both are compared AFTER `..` is worked out and links are
 * followed, and by path segments, not as text: `<session>-copy` starts with `<session>` and is
 * still another folder, and `/tmp/x` and `/private/tmp/x` are the same one on macOS.
 *
 * @returns The folder, spelled from `sessionDir` as the caller of this function gave it.
 * @throws {ValidationError} When the path ends up outside the session folder.
 */
export function resolveWorkspaceInsideSession(
  sessionDir: string,
  workspace: string,
  session: { task?: string; sessionId?: string },
  realpath: (path: string) => string = realpathOfExistingPrefix
): string {
  const realSessionDir = realpath(resolve(sessionDir));
  const realWorkspace = realpath(resolve(sessionDir, workspace));
  const fromSession = relative(realSessionDir, realWorkspace);

  // `relative` gives an absolute path when the two share no root (another drive on Windows).
  const outside =
    fromSession === ".." || fromSession.startsWith(`..${sep}`) || isAbsolute(fromSession);
  if (outside) {
    throw new ValidationError(
      `workspace '${workspace}' is outside the session named by ${sessionAsNamed(session)}: ` +
        `it leads to ${realWorkspace}, and the session folder is ${realSessionDir}. ` +
        `Beside 'task' or 'sessionId', 'workspace' names a folder inside that session: pass a ` +
        `path relative to the session folder (for example 'packages/domain'), or an absolute ` +
        `path inside it. To check a folder outside every session, pass 'workspace' alone.`
    );
  }
  return fromSession === "" ? sessionDir : join(sessionDir, fromSession);
}
