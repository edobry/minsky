/** The constants of the ported profile modules as the values `parity/profile_adapter.py` gives. */
import { relative } from "node:path";
import * as golang from "../../../agent/golang";
import * as jsProfiles from "../../../agent/js_profiles";
import * as profile from "../../../agent/profile";
import type { Toolchain } from "../../../agent/toolchain";
import * as toolchains from "../../../agent/toolchains";
import type { PyPattern } from "../../py/regex";
import { PyDict, PySet, type PyValue } from "../../py/values";

/** A list of str from the wire. The checks hand the ports nothing else. */
export function texts(value: PyValue): string[] {
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  throw new Error("the checks of this module pass lists of str");
}

function pairs(value: readonly (readonly string[])[]): PyValue {
  return value.map((pair) => [...pair]);
}

export function toolchainValue(tool: Toolchain): PyDict {
  return new PyDict(
    Object.entries(tool).map(([name, value]): [PyValue, PyValue] => [
      name,
      name === "env" ? new PyDict(Object.entries(tool.env)) : value,
    ])
  );
}

function patternValue({ pattern, flags }: PyPattern): PyValue {
  return [pattern, flags.multiline ?? false, flags.ignoreCase ?? false];
}

function dictOf<T>(entries: ReadonlyMap<string, T>, value: (held: T) => PyValue): PyDict {
  return new PyDict(Array.from(entries, ([key, held]): [PyValue, PyValue] => [key, value(held)]));
}

function same(value: bigint): PyValue {
  return value;
}

/** A path from the folder that holds `evals/`. */
function place(path: string): string {
  return relative(`${profile.ROOT}/..`, path);
}

/** Every public constant of each module, in the order the Python defines them. */
export const moduleValues = {
  golang: () =>
    new PyDict([
      ["RESULT", patternValue(golang.RESULT)],
      ["SUMMARY", patternValue(golang.SUMMARY)],
      ["TEST_FILE", patternValue(golang.TEST_FILE)],
      ["SOURCE_FILE", patternValue(golang.SOURCE_FILE)],
      ["ENV", new PyDict(Object.entries(golang.ENV))],
      ["FILE_ROOTS", new PySet([...golang.FILE_ROOTS], true)],
      ["TOOLCHAINS", dictOf(golang.TOOLCHAINS, toolchainValue)],
      ["PUBLIC_TEST", dictOf(golang.PUBLIC_TEST, patternValue)],
      ["DEV_MEMORY_MB", dictOf(golang.DEV_MEMORY_MB, same)],
    ]),
  js_profiles: () =>
    new PyDict([
      ["ANSI", patternValue(jsProfiles.ANSI)],
      ["WEBCLIENTS_TEST", jsProfiles.WEBCLIENTS_TEST],
      ["TUTANOTA_TEST", jsProfiles.TUTANOTA_TEST],
      ["TUTANOTA_MOUNTS", pairs(jsProfiles.TUTANOTA_MOUNTS)],
      ["TOOLCHAINS", dictOf(jsProfiles.TOOLCHAINS, toolchainValue)],
      ["PUBLIC_TEST", dictOf(jsProfiles.PUBLIC_TEST, patternValue)],
      ["DEV_MEMORY_MB", dictOf(jsProfiles.DEV_MEMORY_MB, same)],
      ["RUNNERS", new PySet([...jsProfiles.RUNNERS])],
    ]),
  profile: () =>
    new PyDict([
      ["ROOT", place(profile.ROOT)],
      ["SUITE", place(profile.SUITE)],
      ["RECORDS", place(profile.RECORDS)],
      ["DEV", place(profile.DEV)],
      ["BUN_MOUNTS", pairs(toolchains.BUN_MOUNTS)],
      ["PY_COMPILE", toolchains.PY_COMPILE],
      ["PYTEST", [...toolchains.PYTEST]],
      ["TOOLCHAINS", dictOf(toolchains.TOOLCHAINS, toolchainValue)],
      ["DEV_MEMORY_MB", dictOf(toolchains.DEV_MEMORY_MB, same)],
      ["PUBLIC_TEST", dictOf(toolchains.PUBLIC_TEST, patternValue)],
      ["SUBMISSION_EXCLUDED", patternValue(profile.SUBMISSION_EXCLUDED)],
    ]),
};
