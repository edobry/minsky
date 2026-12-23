/** Which untracked local files are read, and when leaving one out is reported (mt#5865). */
import { describe, expect, test } from "bun:test";
import { delimiter } from "path";
import { findLocalFile, type LocalFileDeps } from "./local-files";

const CHECKOUT = "/work/checkout";
const NAME = ".env";
const FILE = `${CHECKOUT}/${NAME}`;

/** A machine where `/link` is another name for the checkout. */
function machine(ignoredIn: string | undefined, nodeEnv?: string) {
  const existing = [FILE, CHECKOUT, "/link", `/link/${NAME}`, "/work/elsewhere"];
  const errors: string[] = [];
  const deps: LocalFileDeps = {
    env: { MINSKY_TEST_IGNORE_LOCAL_FILES_IN: ignoredIn, NODE_ENV: nodeEnv },
    existsSync: (path) => existing.includes(path),
    realpathSync: (path) => {
      if (!existing.includes(path)) throw new Error(`ENOENT: ${path}`);
      return path.replace(/^\/link/, CHECKOUT);
    },
    reportError: (message) => errors.push(message),
  };
  return { deps, errors };
}

describe("findLocalFile", () => {
  test.each([undefined, "", "/work/elsewhere", "/work/gone", "/work"])(
    "finds the file when the ignored folders are %p",
    (ignoredIn) => {
      const { deps, errors } = machine(ignoredIn);
      expect(findLocalFile(CHECKOUT, NAME, deps)).toBe(FILE);
      expect(errors).toEqual([]);
    }
  );

  test("finds nothing where there is no file, and reports nothing", () => {
    const { deps, errors } = machine("/work/elsewhere");
    expect(findLocalFile("/work/elsewhere", NAME, deps)).toBeNull();
    expect(errors).toEqual([]);
  });

  test.each([
    ["itself", CHECKOUT, CHECKOUT],
    ["one of several", `/work/gone${delimiter}${CHECKOUT}`, CHECKOUT],
    ["by a link to it", "/link", CHECKOUT],
    ["while the caller uses a link", CHECKOUT, "/link"],
  ])("leaves the file out when its folder is named: %s", (_how, ignoredIn, folder) => {
    const { deps, errors } = machine(ignoredIn, "test");
    expect(findLocalFile(folder, NAME, deps)).toBeNull();
    expect(errors).toEqual([]);
  });

  test.each([undefined, "production", "development"])(
    "reports each file it leaves out when NODE_ENV is %p",
    (nodeEnv) => {
      const { deps, errors } = machine(CHECKOUT, nodeEnv);
      expect(findLocalFile(CHECKOUT, NAME, deps)).toBeNull();
      expect(findLocalFile(CHECKOUT, NAME, deps)).toBeNull();
      expect(errors).toHaveLength(2);
    }
  );
});
