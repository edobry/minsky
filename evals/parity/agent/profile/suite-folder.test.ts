// `SUITE` of agent/profile.py for a value of `MINSKY_EVALS_SUITE`, against `suiteFolder`: `~`, `..`,
// relative and absolute paths, links, and places that are not there.
import * as fc from "fast-check";
import * as profile from "../../../agent/profile";
import { args } from "../../harness/arbitraries";
import { parity } from "../../harness/suite";
import { withTree } from "../../harness/tree";
import type { PyValue } from "../../py/values";
import { ADAPTER, ADAPTER_MODULE } from "./adapter";
import { treeOf } from "./inputs";

/** What stands for the temporary folder. Its real name differs by machine and is in no recording. */
const FOLDER = "<folder>";
/**
 * Where the made-up places lie and where both sides stand. It is deeper than any path below has
 * `..`, so that none of them leads out of the temporary folder.
 */
const DEEP = "a/b/c/d/e";
const HERE = `${FOLDER}/${DEEP}`;
const PLACES_TREE = treeOf(
  [`${DEEP}/home/suite/v2/tasks/a`, null],
  [`${DEEP}/suite/v2`, null],
  [`${DEEP}/link`, ["home/suite"]],
  [`${DEEP}/home/up`, ["../suite"]],
  [`${DEEP}/file`, "x"]
);

function suiteFolderIn([tree, named, home, cwd]: PyValue[]): PyValue {
  return withTree(tree ?? null, (folder) => {
    const at = (value: PyValue | undefined) => String(value).replaceAll(FOLDER, folder);
    return profile
      .suiteFolder(at(named), { home: at(home), cwd: at(cwd) })
      .replaceAll(folder, FOLDER)
      .replaceAll(profile.ROOT, "<evals>");
  });
}

const NAMED = [
  ...["", `${HERE}/suite`, `${HERE}/suite/`, `${HERE}/link`, `${HERE}/link/..`, "suite"],
  ...["~", "~/suite", "~//suite/.", "~/up/../x", "./~", "suite/~", "missing/../suite", "../x"],
  ...[`${HERE}/file/..`, `${HERE}/home/up/v2`, "link/v2/../../suite", "/", ".", "a b/é"],
  ...["..", "../../..", "link/../../x"],
];

parity({
  name: "profile.suite_folder",
  target: { module: ADAPTER_MODULE, fn: "suite_folder" },
  source: ADAPTER,
  port: suiteFolderIn,
  inputs: args(
    fc.constant(PLACES_TREE),
    fc.oneof(
      fc.constantFrom(...NAMED),
      fc
        .array(
          fc.constantFrom("~", "..", ".", "link", "home", "up", "suite", "missing", "", "file"),
          {
            minLength: 1,
            maxLength: 5,
          }
        )
        .map((parts) => parts.join("/"))
        .filter((path) => !path.startsWith("/"))
    ),
    fc.constantFrom(`${HERE}/home`, `${HERE}/home//`),
    fc.constant(HERE)
  ),
  recorded: 60,
  unreached: {
    144: "refuses a tree that leads out of its folder, and this check has one good tree",
  },
  examples: [
    ...NAMED.map((named): PyValue[] => [PLACES_TREE, named, `${HERE}/home`, HERE]),
    [PLACES_TREE, "~/suite", `${HERE}/home/`, HERE],
    [PLACES_TREE, "~/suite", "", HERE],
  ],
  mutants: {
    "does not follow links": (args) => {
      const [, named] = args;
      return String(named).includes("link") ? `${String(named)}/v2/tasks` : suiteFolderIn(args);
    },
    "takes ~ for a name": ([tree, named, ...places]) =>
      suiteFolderIn([tree ?? null, String(named).replace(/^~/, "=~"), ...places]),
  },
});
