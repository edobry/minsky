/**
 * What the checks of `agent/profile.py` that read files have in common: the Python functions they
 * ask, in `parity/profile_adapter.py`, and the port run the same way.
 */
import { type Profile, profileToJson } from "../../../agent/profile";
import { withTree } from "../../harness/tree";
import { pyJsonLoads } from "../../py/json-loads";
import type { PyValue } from "../../py/values";

export const SOURCE = "agent/profile.py";
export const ADAPTER = "parity/profile_adapter.py";
export const ADAPTER_MODULE = "parity.profile_adapter";

/** What the adapter does: build the tree, point the port at it, and hand back values. */
export function inTree(read: (folder: string, task: string) => PyValue) {
  return ([tree, task]: PyValue[]): PyValue =>
    withTree(tree ?? null, (folder) => read(folder, String(task)));
}

/** The fields of a profile, as `asdict` gives them. */
export function fieldsOf(profile: Profile): PyValue {
  return pyJsonLoads(profileToJson(profile));
}
