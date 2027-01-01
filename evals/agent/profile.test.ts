// The tests whose subject is profile.py, with the same assertions, run against the port. They come
// from test_python_repos.py, test_hard51.py and test_development.py.
// docs/architecture/evals/profile.md lists the others and where they move. The tests that run the
// compile check need Python and run only with PARITY_LIVE=1.
import { describe, expect, test } from "bun:test";
import {
  goodTask,
  type MadeUpTask,
  recordFor,
  refusalOf,
  resolveMadeUp,
  taskFolder,
  treeOf,
} from "../parity/agent/profile/inputs";
import { inTree } from "../parity/harness/commands";
import { liveTest } from "../parity/harness/live";
import { preflightRecords } from "../parity/harness/pinned-suite";
import { withTree } from "../parity/harness/tree";
import {
  devMemoryMb,
  FIELD_NAMES,
  host,
  load,
  patchFiles,
  type Profile,
  resolve,
  ROOT,
  suiteFolder,
  synced,
  taskDevMemoryMb,
  taskMemoryMb,
} from "./profile";
import { PY_COMPILE, PYTEST, TOOLCHAINS } from "./toolchains";

const HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OPENLIBRARY = `instance_internetarchive__openlibrary-${HEX}-v2d9a6c849c60ed19fd0858ce9e40b7cc8e097e59`;
const QUTEBROWSER = `instance_qutebrowser__qutebrowser-${HEX}-v2ef375ac784985212b1805e1d0431dc8f1b3c171`;
const ANSIBLE = `instance_ansible__ansible-${HEX}-v0f01c69f1e2528b935359cfe578530722bca2c59`;
const UNPROFILED = "instance_example__unprofiled-51818218c6ae33de00cbea3a4d30daac8c34142e-vc4e4";
const OUTSIDE = /outside the editable roots/;
const NOT_SYNCED = /outside the synced roots/;
const NO_PUBLIC = /No public test file/;
const LIBRARY = "openlibrary/core/a.py";
const LIBRARY_TEST = "openlibrary/tests/core/test_a.py";
const BROWSER = "qutebrowser/misc/a.py";
const BROWSER_TEST = "tests/unit/misc/test_a.py";
const PLAYBOOK = "lib/ansible/a.py";
const PLAYBOOK_TEST = "test/units/test_a.py";
const SOURCE = "src/a.ts";
const STYLES = "res/css";

function library(gold: string[], tests: string[], hidden: string[] = []): Profile {
  return resolveMadeUp({ task: OPENLIBRARY, gold, tests, hidden });
}

function browser(gold: string[], tests: string[]): Profile {
  return resolveMadeUp({ task: QUTEBROWSER, gold, tests });
}

function ansible(gold: string[], tests: string[], hidden: string[] = []): Profile {
  return resolveMadeUp({ task: ANSIBLE, gold, tests, hidden });
}

function element(gold: string[], tests = ["test/a-test.tsx"]): Profile {
  return resolveMadeUp({ ...goodTask("element-web"), gold, tests });
}

describe("OpenLibraryProfileTests", () => {
  test("unit tests beside the code are public and fixtures are not", () => {
    const marc = "openlibrary/catalog/marc";
    const hidden = [
      `${marc}/tests/test_data/bin_input/x.mrc`,
      "openlibrary/tests/core/test_new.py",
    ];
    const profile = library(
      [`${marc}/parse.py`, "scripts/solr_updater.py"],
      [
        `${marc}/tests/test_parse.py`,
        "openlibrary/catalog/add_book/tests/conftest.py",
        `${marc}/tests/test_data/bin_expect/x.json`,
      ],
      hidden
    );
    const { repository, language, runner } = profile;
    expect([repository, language, runner]).toEqual(["openlibrary", "python", "pytest"]);
    expect(profile.public_tests).toEqual([`${marc}/tests/test_parse.py`]);
    expect(profile.hidden_tests).toEqual(hidden);
    expect(synced(profile)).toEqual(["openlibrary", "scripts"]);
    expect(devMemoryMb(profile)).toBe(3072n);
    expect(profile.test).toEqual([...PYTEST]);
  });

  test("other trees stay rejected", () => {
    for (const path of [
      ...["conf/openlibrary.yml", "vendor/infogami/x.py", "infogami/x.py"],
      ...["static/css/a.less", "requirements.txt"],
    ]) {
      expect(refusalOf(() => library([LIBRARY, path], [LIBRARY_TEST]))).toMatch(OUTSIDE);
    }
  });

  test("only new tests means no public test", () => {
    const run = () =>
      library(
        [LIBRARY],
        ["openlibrary/tests/core/conftest.py"],
        ["openlibrary/tests/core/test_new.py"]
      );
    expect(refusalOf(run)).toMatch(NO_PUBLIC);
  });
});

describe("QutebrowserProfileTests", () => {
  test("unit tests resolve and help docs are assets", () => {
    const unit = "tests/unit/misc/test_guiprocess.py";
    const profile = browser(
      ["qutebrowser/misc/guiprocess.py", "doc/help/commands.asciidoc"],
      [unit, "tests/end2end/features/spawn.feature", "tests/helpers/stubs.py"]
    );
    expect(profile.public_tests).toEqual([unit]);
    expect(synced(profile)).toEqual(["qutebrowser", "tests", "doc/help"]);
    expect(profile.env.QT_QPA_PLATFORM).toBe("offscreen");
    expect(profile.test.slice(0, 5)).toEqual(["xvfb-run", "-a", "python", "-m", "pytest"]);
    expect(profile.test.slice(-3)).toEqual(["-p", "no:xvfb", "--benchmark-disable"]);
  });

  test("changelog and other docs stay rejected", () => {
    for (const path of [
      ...["doc/changelog.asciidoc", "doc/faq.asciidoc", "scripts/dev/x.py"],
      "misc/requirements/x.txt",
    ]) {
      expect(refusalOf(() => browser([BROWSER, path], [BROWSER_TEST]))).toMatch(OUTSIDE);
    }
  });

  test("end-to-end grading alone has no public test", () => {
    const run = () => browser([BROWSER], ["tests/end2end/features/spawn.feature"]);
    expect(refusalOf(run)).toMatch(NO_PUBLIC);
  });
});

describe("AnsibleProfileTests", () => {
  test("library and changelog edits resolve", () => {
    const hidden = ["test/units/test_b.py"];
    const profile = ansible([PLAYBOOK, "changelogs/fragments/x.yml"], [PLAYBOOK_TEST], hidden);
    expect([profile.language, profile.runner]).toEqual(["python", "pytest"]);
    expect([profile.public_tests, profile.hidden_tests]).toEqual([[PLAYBOOK_TEST], hidden]);
    expect(synced(profile)).toEqual(["lib", "test", "changelogs/fragments"]);
  });

  test("only unit test modules are public tests", () => {
    const units = ["test/units/galaxy/test_api.py", "test/units/test_top.py"];
    const profile = ansible(
      [PLAYBOOK],
      [
        ...units,
        ...["test/integration/targets/x/tasks/main.yml", "test/sanity/ignore.txt"],
        ...["test/lib/ansible_test/_internal/x.py", "test/units/galaxy/conftest.py"],
      ],
      ["test/units/m/test_new.py"]
    );
    expect(profile.public_tests).toEqual(units);
    expect(profile.hidden_tests).toEqual(["test/units/m/test_new.py"]);
  });

  test("no runnable public test is unsupported", () => {
    const run = () =>
      ansible([PLAYBOOK], ["test/integration/targets/x/tasks/main.yml"], ["test/units/test_n.py"]);
    expect(refusalOf(run)).toMatch(NO_PUBLIC);
  });

  test("other trees stay rejected", () => {
    for (const path of [
      ...["bin/ansible", "hacking/x.py", "changelogs/changelog.yaml", "packaging/x"],
      "requirements.txt",
    ]) {
      expect(refusalOf(() => ansible([PLAYBOOK, path], [PLAYBOOK_TEST]))).toMatch(OUTSIDE);
    }
  });
});

describe("ProfileAssetTests", () => {
  test("stylesheets are accepted in a reference patch", () => {
    const profile = element([SOURCE, "res/css/views/_A.pcss"]);
    expect(profile.assets).toEqual([STYLES]);
    expect(synced(profile)).toEqual(["src", "test", STYLES]);
  });

  test("other resources and root files stay rejected", () => {
    for (const path of [
      "res/img/a.svg",
      "res/themes/a.json",
      "resx/css/a.pcss",
      "package.json",
      STYLES,
    ]) {
      expect(refusalOf(() => element([SOURCE, path]))).toMatch(OUTSIDE);
    }
  });

  test("grading tests may not live in stylesheet roots", () => {
    const run = () => element([SOURCE], ["test/a-test.tsx", "res/css/a.pcss"]);
    expect(refusalOf(run)).toMatch(NOT_SYNCED);
  });

  test("assets are narrow and never code or test roots", () => {
    const assets = Array.from(TOOLCHAINS, ([repo, tool]) => [repo, tool.assets ?? []] as const);
    expect(Object.fromEntries(assets.filter(([, held]) => held.length > 0))).toEqual({
      "element-web": [STYLES],
      ansible: ["changelogs/fragments"],
      qutebrowser: ["doc/help"],
      tutanota: ["doc"],
      navidrome: ["resources/i18n", "ui/src"],
    });
    for (const [repo, held] of assets) {
      for (const asset of held) {
        expect(TOOLCHAINS.get(repo)?.roots).not.toContain(asset);
        expect(asset).not.toContain("..");
        expect(asset.startsWith("/")).toBe(false);
        // Tutanota's doc/ holds developer documents and no code. Any other is a subdirectory.
        if (repo !== "tutanota") expect(asset).toContain("/");
      }
    }
  });
});

describe("LoadCompatibilityTests", () => {
  const ELEMENT = { ...goodTask("element-web"), gold: [SOURCE], tests: ["test/a-test.tsx"] };

  function loaded(made: MadeUpTask, record: string | null): Profile {
    const files = taskFolder(made);
    if (record !== null) files.push([`records/${made.task}.json`, record]);
    return withTree(treeOf(...files), (folder) =>
      load(made.task, { suite: `${folder}/suite`, records: `${folder}/records` })
    );
  }

  test("an old record loads without assets", () => {
    expect(loaded(ELEMENT, recordFor(ELEMENT, [], ["assets"])).assets).toEqual([]);
  });

  test("a new record carries assets", () => {
    expect(loaded(ELEMENT, recordFor(ELEMENT)).assets).toEqual([STYLES]);
  });

  test("a new record with different assets is stale", () => {
    const record = recordFor(ELEMENT, [["assets", ["res"]]]);
    expect(refusalOf(() => loaded(ELEMENT, record))).toMatch(/stale for assets/);
  });

  test("load refuses unapproved or stale records", () => {
    expect(refusalOf(() => loaded(ELEMENT, null))).toMatch(/No preflight record/);
    const rejected = recordFor(ELEMENT, [
      ["status", "unsupported"],
      ["reasons", ["Unexpected baseline"]],
    ]);
    expect(refusalOf(() => loaded(ELEMENT, rejected))).toMatch(/Unexpected baseline/);
    const stale = recordFor(ELEMENT, [["public_tests", ["test/other.js"]]]);
    expect(refusalOf(() => loaded(ELEMENT, stale))).toMatch(/stale for public_tests/);
    expect(loaded(ELEMENT, recordFor(ELEMENT)).revision).toBe("a".repeat(40));
  });
});

describe("ProfileTests and MemoryProfileTests", () => {
  const ELEMENT = resolveMadeUp(goodTask("element-web"));
  const NODEBB = resolveMadeUp(goodTask("NodeBB"));

  test("profiles and records hold no machine paths", () => {
    for (const profile of [ELEMENT, NODEBB]) {
      for (const [source = ""] of profile.mounts) {
        expect(source.startsWith("/")).toBe(false);
        expect(host(source)).toBe(`${ROOT}/${source}`);
      }
      for (const file of profile.compose) expect(file.startsWith("/")).toBe(false);
    }
    for (const { text } of preflightRecords()) {
      expect(text).not.toContain("/Users/");
      expect(text).not.toContain("minsky-harbor");
    }
  });

  test("no constants leak across tasks", () => {
    const [ours, theirs] = [JSON.stringify(ELEMENT), JSON.stringify(NODEBB)];
    for (const marker of ["element-web", "tsc.js", "jest", "TS2322"]) {
      expect(theirs).not.toContain(marker);
    }
    for (const marker of ["NodeBB", "mocha", "redis", "jemalloc", "no-undef"]) {
      expect(ours).not.toContain(marker);
    }
    expect(NODEBB.compose.length > 0 && ELEMENT.compose.length === 0).toBe(true);
  });

  test("unsupported tasks are rejected with reasons", () => {
    const made = goodTask("NodeBB");
    expect(refusalOf(() => resolveMadeUp({ ...made, task: UNPROFILED }))).toMatch(
      /No development toolchain for repository unprofiled/
    );
    const created = { ...made, tests: [], hidden: ["test/new.js"] };
    expect(refusalOf(() => resolveMadeUp(created))).toMatch(NO_PUBLIC);
    expect(refusalOf(() => resolveMadeUp({ ...made, tests: ["build/x.js"] }))).toMatch(NOT_SYNCED);
    const nowhere = () => withTree(treeOf(), (folder) => resolve(made.task, folder));
    expect(refusalOf(nowhere)).toMatch(/No task directory/);
  });

  test("patch files", () => {
    const diff =
      "diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@\ndiff --git a/y b/y\nnew file mode 100644\n--- /dev/null\n+++ b/y\n";
    expect(patchFiles(diff)).toEqual({ modified: ["x"], created: ["y"] });
  });

  test("limits are per repository and no field of a record", () => {
    expect([devMemoryMb(ELEMENT), devMemoryMb(NODEBB)]).toEqual([5120n, 3072n]);
    expect(taskDevMemoryMb(ELEMENT.task)).toBe(5120n);
    expect(taskDevMemoryMb(NODEBB.task)).toBe(3072n);
    const made = goodTask("element-web");
    const limit = withTree(treeOf(...taskFolder(made)), (folder) =>
      taskMemoryMb(made.task, `${folder}/suite`)
    );
    expect(limit).toBe(4096n);
    expect(refusalOf(() => taskDevMemoryMb(UNPROFILED))).toMatch(/No development memory limit/);
    expect(FIELD_NAMES.join(" ")).not.toContain("memory");
  });

  test("MINSKY_EVALS_SUITE moves the task path", () => {
    withTree(treeOf(), (folder) => expect(suiteFolder(folder)).toBe(`${folder}/v2/tasks`));
  });
});

describe("CompileCheckTests", () => {
  test("ansible's check is unchanged", () => {
    expect(TOOLCHAINS.get("ansible")?.check).toEqual(["python", "-c", PY_COMPILE]);
    expect(PY_COMPILE).toContain("pathlib.Path('lib').rglob");
  });

  /** The profile's compile check over these files, before and with its control file. */
  function checked(profile: Profile, files: Record<string, string>) {
    const [path = "", text = "", marker = ""] = profile.control;
    const argv = ["python3", ...profile.check.slice(1)];
    const run = (all: Record<string, string>) =>
      inTree(treeOf(...Object.entries(all)), {}, (command) => ({
        ...command(argv),
        compiled: command(["find", ".", "-name", "__pycache__"]).out,
      }));
    return { sound: run(files), broken: run({ ...files, [path]: text }), marker, path };
  }

  liveTest("every root is checked and the control is reported", async () => {
    const { sound, broken, marker, path } = checked(library([LIBRARY], [LIBRARY_TEST]), {
      [LIBRARY]: "x = 1\n",
      "scripts/s.py": "y = 2\n",
      "vendor/broken.py": "def (:\n",
    });
    // Code outside the roots is not checked, and the check writes no bytecode.
    expect(sound).toEqual({ code: 0, out: "", compiled: "" });
    expect([broken.code, broken.compiled]).toEqual([1, ""]);
    expect(broken.out).toContain(marker);
    expect(broken.out).toContain(`${path}:1:`);
  });

  liveTest("a syntax error in the second root is reported", async () => {
    const { sound } = checked(library([LIBRARY], [LIBRARY_TEST]), {
      "openlibrary/a.py": "x = 1\n",
      "scripts/s.py": "if True\n",
    });
    expect(sound.code).toBe(1);
    expect(sound.out).toContain("scripts/s.py:1: SyntaxError");
  });

  liveTest("qutebrowser's check covers its package only", async () => {
    const { sound, broken, marker } = checked(browser([BROWSER], [BROWSER_TEST]), {
      [BROWSER]: "x = 1\n",
      "tests/unit/broken.py": "def (:\n",
    });
    expect([sound.code, broken.code]).toEqual([0, 1]);
    expect(broken.out).toContain(marker);
  });

  liveTest("ansible's check reports syntax errors with their place", async () => {
    const { sound, broken, marker } = checked(ansible([PLAYBOOK], [PLAYBOOK_TEST]), {
      "lib/ansible/ok.py": "x = 1\n",
    });
    expect(sound).toEqual({ code: 0, out: "", compiled: "" });
    expect([broken.code, broken.compiled]).toEqual([1, ""]);
    expect(broken.out).toContain(marker);
    expect(broken.out).toContain("preflight_control.py:1:");
  });
});
