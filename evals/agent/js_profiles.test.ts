// The tests of test_js_profiles.py whose subject is js_profiles.py or the profiles of its two
// repositories, with the same fixtures and assertions, run against the port.
// docs/architecture/evals/js-profiles.md lists the others and where they move.
import { describe, expect, test } from "bun:test";
import { refusalOf, resolveMadeUp, treeOf } from "../parity/agent/profile/inputs";
import { inTree } from "../parity/harness/commands";
import {
  executedTests,
  failingFiles,
  otestCounts,
  TUTANOTA_MOUNTS,
  TUTANOTA_TEST,
  WEBCLIENTS_TEST,
} from "./js_profiles";
import { synced } from "./profile";
import { BUN_MOUNTS, DEV_MEMORY_MB, TOOLCHAINS } from "./toolchains";

const ID = "0123456789abcdef0123456789abcdef01234567";
const WC = `instance_protonmail__webclients-${ID}`;
const TUTA = `instance_tutao__tutanota-${ID}-v${ID}`;
const OTEST = "otest";
const NO_PUBLIC = /No public test/;
const COMPONENT = "packages/components/a.tsx";
const COMPONENT_TEST = "packages/components/a.test.tsx";
const SUITE_TEST = "test/tests/ATest.ts";

const ESC = "\x1b";
const OTEST_PASS =
  `${ESC}[42mSPEC${ESC}[0m O > crypto facade\n   ${ESC}[42mTEST${ESC}[0m decrypts\n\n` +
  `${ESC}[1mTEST FINISHED${ESC}[0m\n\n\n${ESC}[42mpassing${ESC}[0m: 812 ${ESC}[41mfailing${ESC}[0m: 0 ${ESC}[43mskipped${ESC}[0m: 3\n`;
const OTEST_FAIL =
  `${ESC}[42mpassing${ESC}[0m: 810 ${ESC}[41mfailing${ESC}[0m: 2 ${ESC}[43mskipped${ESC}[0m: 3\n` +
  `${ESC}[41mFAIL${ESC}[0m O > crypto facade > resolve session key | MailDetailsBlob\nAssertionError: x\n\n` +
  `${ESC}[41mFAIL${ESC}[0m O > MailIndexer | processNewMail\nError: y\n`;

describe("OtestParserTests", () => {
  test("counts executed tests without skips", () => {
    expect(executedTests(OTEST, OTEST_PASS)).toBe(812n);
    expect(executedTests(OTEST, OTEST_FAIL)).toBe(812n);
  });

  test("no summary is unreadable, not zero", () => {
    const crashed = "build finished!\nTypeError: Cannot read properties of undefined\n";
    expect(executedTests(OTEST, crashed)).toBeNull();
    expect(failingFiles(OTEST, crashed)).toBeNull();
  });

  test("zero executed is reported as zero", () => {
    const empty = `${ESC}[42mpassing${ESC}[0m: 0 ${ESC}[41mfailing${ESC}[0m: 0 ${ESC}[43mskipped${ESC}[0m: 812\n`;
    expect(executedTests(OTEST, empty)).toBe(0n);
  });

  test("failing ids", () => {
    expect(failingFiles(OTEST, OTEST_PASS)).toEqual([]);
    expect(failingFiles(OTEST, OTEST_FAIL)).toEqual([
      "O > MailIndexer | processNewMail",
      "O > crypto facade > resolve session key | MailDetailsBlob",
    ]);
  });

  test("last report wins", () => {
    expect(otestCounts(OTEST_FAIL + OTEST_PASS)?.failing).toBe(0n);
  });

  test("unknown runner raises", () => {
    expect(() => executedTests("karma", OTEST_PASS)).toThrow("karma");
  });
});

describe("ResolveTests", () => {
  test("a webclients jest file beside its code is public and a karma spec is not", () => {
    const modal = "packages/components/containers/x/Modal.test.tsx";
    const profile = resolveMadeUp({
      task: WC,
      tests: [modal, "packages/shared/test/keys/a.spec.ts"],
      gold: ["packages/components/containers/x/Modal.tsx", "packages/shared/lib/keys/a.ts"],
    });
    expect(profile.public_tests).toEqual([modal]);
    expect(profile.runner).toBe("jest");
    expect(profile.mounts).toEqual(BUN_MOUNTS.map((mount) => [...mount]));
  });

  test("webclients with only new tests has no public test", () => {
    const made = {
      task: WC,
      tests: [],
      hidden: [COMPONENT_TEST],
      gold: [COMPONENT, "packages/components/b.tsx"],
    };
    expect(refusalOf(() => resolveMadeUp(made))).toMatch(NO_PUBLIC);
  });

  test("a webclients edit outside the editable roots", () => {
    const gold = ["applications/storybook/src/a.mdx", COMPONENT];
    const refusal = refusalOf(() => resolveMadeUp({ task: WC, tests: [COMPONENT_TEST], gold }));
    expect(refusal).toMatch(/outside the editable roots/);
  });

  test("webclients shared tests are synced and the shared test folder is not editable", () => {
    const tool = TOOLCHAINS.get("webclients");
    expect(tool?.roots).toContain("packages/shared");
    expect(tool?.editable).not.toContain("packages/shared");
    expect(tool?.editable).toContain("packages/shared/lib");
  });

  test("tutanota's runner package is synced and doc is an asset", () => {
    const facade = "test/tests/api/CryptoFacadeTest.ts";
    const profile = resolveMadeUp({
      task: TUTA,
      tests: [facade, "packages/otest/lib/otest.ts"],
      gold: ["src/api/a.ts", "src/mail/b.ts", "doc/HACKING.md"],
    });
    expect(profile.public_tests).toEqual([facade]);
    expect(profile.assets).toEqual(["doc"]);
    expect(synced(profile)).toEqual(["src", "test", "packages/otest", "doc"]);
  });

  test("tutanota's offline inputs are mounted", () => {
    const profile = resolveMadeUp({
      task: TUTA,
      tests: [SUITE_TEST],
      gold: ["src/a.ts", "src/b.ts"],
    });
    const mounts = [...BUN_MOUNTS, ...TUTANOTA_MOUNTS].map((mount) => [...mount]);
    expect(profile.mounts).toEqual(mounts);
    expect(profile.env.ESBUILD_BINARY_PATH).toBe("/opt/esbuild");
    // The Python test also reads evals/.gitignore for these folders, and still does.
    for (const [source] of TUTANOTA_MOUNTS) expect(source?.startsWith("pilot/dev/")).toBe(true);
  });

  test("tutanota's test command runs only the requested suites", () => {
    expect(TUTANOTA_TEST).toContain("Not a suite in test/tests/Suite.ts");
    expect(TUTANOTA_TEST).toContain('entryPoints: ["tests/testInNode.ts"]');
    // TestBuilder's full build compiles natives online.
    expect(TUTANOTA_TEST).not.toContain("runTestBuild");
  });

  test("a tutanota test outside the roots", () => {
    const tests = [SUITE_TEST, "packages/tutanota-utils/test/UtilsTest.ts"];
    const refusal = refusalOf(() => resolveMadeUp({ task: TUTA, tests, gold: ["src/a.ts"] }));
    expect(refusal).toMatch(/outside the synced roots/);
  });

  test("memory limits cover every profile", () => {
    for (const repo of TOOLCHAINS.keys()) expect(DEV_MEMORY_MB.has(repo)).toBe(true);
  });
});

describe("WebclientsWrapperTests", () => {
  /** The wrapper checks its arguments before it touches /app, so it runs that far under sh. */
  function wrapper(...files: string[]) {
    const argv = ["sh", "-c", WEBCLIENTS_TEST, "jest", ...files];
    return inTree(treeOf(), {}, (command) => command(argv));
  }

  test("other workspaces are rejected", () => {
    const { code, out } = wrapper(COMPONENT_TEST, "applications/mail/src/b.test.tsx");
    expect(code).toBe(2);
    expect(out).toContain("No Jest workspace");
  });

  test("an unknown workspace is rejected", () => {
    const { code, out } = wrapper("packages/shared/test/a.spec.ts");
    expect(code).toBe(2);
    expect(out).toContain("No Jest workspace");
  });

  test("no file is rejected", () => {
    expect(wrapper().code).toBe(2);
  });
});
