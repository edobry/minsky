/**
 * Tests for the check that a `workspace` given beside a session lies inside that session.
 *
 * The tree is made up: `realpath` is handed in, so no test touches a real folder or link. How
 * `validate.lint`, `validate.typecheck` and `compile` use the check is covered in their own
 * test files.
 */

import { describe, test, expect } from "bun:test";
import { ValidationError } from "@minsky/domain/errors/index";
import {
  realpathOfExistingPrefix,
  resolveWorkspaceInsideSession,
} from "./workspace-inside-session";

/** A folder beside the session folders, under the real path of `/tmp`. */
const REAL_TMP_OTHER = "/private/tmp/other";
/** A path that goes through a file as if it were a folder. */
const THROUGH_A_FILE = "/repo/package.json/src";

/**
 * A `realpath` over a made-up tree.
 *
 * @param exists Real paths that are there.
 * @param links  A path and the real path it leads to.
 * @param fails  A real path whose lookup fails with the given error code.
 */
function fakeRealpath(tree: {
  exists: string[];
  links?: Record<string, string>;
  fails?: Record<string, string>;
}): (path: string) => string {
  return (path) => {
    let real = path;
    for (const [from, to] of Object.entries(tree.links ?? {})) {
      if (real === from || real.startsWith(`${from}/`)) real = `${to}${real.slice(from.length)}`;
    }
    const failure = tree.fails?.[real];
    if (failure !== undefined) {
      throw Object.assign(new Error(`${failure}: realpath '${path}'`), { code: failure });
    }
    if (!tree.exists.includes(real)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${path}'`), {
        code: "ENOENT",
      });
    }
    return real;
  };
}

describe("realpathOfExistingPrefix", () => {
  const TMP_IS_A_LINK = { "/tmp": "/private/tmp" };

  test("a path that exists gives its real path", () => {
    const realpath = fakeRealpath({
      exists: ["/private/tmp/s/packages"],
      links: TMP_IS_A_LINK,
    });
    expect(realpathOfExistingPrefix("/tmp/s/packages", realpath)).toBe("/private/tmp/s/packages");
  });

  test("parts that do not exist are kept behind the real path of the part that does", () => {
    const realpath = fakeRealpath({ exists: ["/private/tmp/s"], links: TMP_IS_A_LINK });
    expect(realpathOfExistingPrefix("/tmp/s/packages/domain", realpath)).toBe(
      "/private/tmp/s/packages/domain"
    );
  });

  test("`..` is worked out before the lookup", () => {
    const realpath = fakeRealpath({ exists: [REAL_TMP_OTHER], links: TMP_IS_A_LINK });
    expect(realpathOfExistingPrefix("/tmp/s/../other", realpath)).toBe(REAL_TMP_OTHER);
  });

  test("a path of which nothing exists comes back unchanged", () => {
    expect(realpathOfExistingPrefix("/nowhere/at/all", fakeRealpath({ exists: [] }))).toBe(
      "/nowhere/at/all"
    );
  });

  test("a part that is a file, not a folder, counts as not there", () => {
    const realpath = fakeRealpath({
      exists: ["/repo"],
      fails: { [THROUGH_A_FILE]: "ENOTDIR" },
    });
    expect(realpathOfExistingPrefix(THROUGH_A_FILE, realpath)).toBe(THROUGH_A_FILE);
  });

  // Where the path leads is then unknown, and unknown must not pass for "inside the session".
  test.each(["EACCES", "ELOOP"])("a lookup that fails with %s is passed on", (code) => {
    const realpath = fakeRealpath({ exists: ["/repo"], fails: { "/repo/locked": code } });
    expect(() => realpathOfExistingPrefix("/repo/locked/src", realpath)).toThrow(
      "Cannot follow the links of /repo/locked"
    );
  });

  test("a failure without an error code is passed on, with the cause kept", () => {
    const cause = new Error("the lookup broke");
    let thrown: unknown;
    try {
      realpathOfExistingPrefix("/repo/src", () => {
        throw cause;
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).cause).toBe(cause);
  });
});

describe("resolveWorkspaceInsideSession", () => {
  const SESSION = "/state/sessions/abc";
  const noSymlinks = (path: string): string => path;

  test("a folder whose own name starts with two dots is inside the session", () => {
    expect(
      resolveWorkspaceInsideSession(SESSION, "..cache/x", { sessionId: "abc" }, noSymlinks)
    ).toBe(`${SESSION}/..cache/x`);
  });

  test("the parent of the session folder is outside it", () => {
    expect(() =>
      resolveWorkspaceInsideSession(SESSION, "..", { sessionId: "abc" }, noSymlinks)
    ).toThrow("outside the session");
  });

  test("the refusal is a ValidationError that names the session both ways when both were given", () => {
    let thrown: unknown;
    try {
      resolveWorkspaceInsideSession(
        SESSION,
        "/work/minsky",
        { task: "mt#1", sessionId: "abc" },
        noSymlinks
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ValidationError);
    expect((thrown as Error).message).toContain("task='mt#1' and sessionId='abc'");
  });

  test("the refusal says what to pass instead", () => {
    expect(() =>
      resolveWorkspaceInsideSession(SESSION, "/work/minsky", { task: "mt#1" }, noSymlinks)
    ).toThrow("pass a path relative to the session folder");
  });

  // The session folder may not exist any more, and its parent may be reached through a link.
  test("a session folder that is not there is compared by the real path of what is", () => {
    const realpath = (path: string): string =>
      realpathOfExistingPrefix(
        path,
        fakeRealpath({ exists: ["/private/tmp"], links: { "/tmp": "/private/tmp" } })
      );
    expect(
      resolveWorkspaceInsideSession(
        "/tmp/gone",
        "/private/tmp/gone/packages/domain",
        { sessionId: "gone" },
        realpath
      )
    ).toBe("/tmp/gone/packages/domain");
    expect(() =>
      resolveWorkspaceInsideSession("/tmp/gone", REAL_TMP_OTHER, { sessionId: "gone" }, realpath)
    ).toThrow("outside the session");
  });
});
