// Every public constant of agent/golang.py, agent/js_profiles.py and agent/profile.py against the
// port: the toolchains with every byte of their commands, the patterns with their flags, the
// folders and the memory limits. Preflight records hold the commands and are compared with them,
// so one changed byte makes a record stale. The Go commands hold one backslash before the `n` of
// `printf "./%s\\n"`, which the Python source spells with two.
import * as fc from "fast-check";
import { pyCompileRoots } from "../../../agent/toolchains";
import { parity } from "../../harness/suite";
import { PyDict, type PyValue } from "../../py/values";
import { moduleValues } from "./values";

type Module = keyof typeof moduleValues;
const MODULES = Object.keys(moduleValues) as Module[];

function port([module]: PyValue[]): PyDict {
  const name = MODULES.find((it) => it === module);
  if (!name) throw new Error(`no such module: ${String(module)}`);
  return moduleValues[name]();
}

/** The constants of the port with one of them changed. */
function changed(module: Module, name: string, change: (value: PyValue) => PyValue) {
  return (values: PyValue[]): PyValue => {
    const all = port(values);
    if (values[0] === module) all.set(name, change(all.get(name)));
    return all;
  };
}

/** Every str in a value, changed. */
function eachText(value: PyValue, change: (text: string) => string): PyValue {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => eachText(item, change));
  if (!(value instanceof PyDict)) return value;
  return new PyDict(value.entries().map(([key, item]) => [key, eachText(item, change)]));
}

parity({
  name: "profile.constants",
  target: { module: "parity.profile_adapter", fn: "constants" },
  source: "parity/profile_adapter.py",
  port,
  inputs: fc.constantFrom(...MODULES).map((module): PyValue[] => [module]),
  examples: MODULES.map((module) => [module]),
  recorded: 1,
  live: 20,
  mutants: {
    "doubles the backslash in the Go commands": changed("golang", "TOOLCHAINS", (all) =>
      eachText(all, (text) => text.replace("%s\\n", "%s\\\\n"))
    ),
    "gives Teleport the memory of the others": changed("golang", "DEV_MEMORY_MB", (all) => {
      const limits = all instanceof PyDict ? all : new PyDict();
      return new PyDict(limits.keys().map((repo) => [repo, 4096n]));
    }),
    "reads the backslashes of a script": changed("js_profiles", "TUTANOTA_TEST", (text) =>
      String(text).replaceAll("\\n", "\n")
    ),
    "loses one character of a script": changed("js_profiles", "WEBCLIENTS_TEST", (text) =>
      String(text).replace("$f", "f")
    ),
    "compiles Ansible's modules with the loop of the others": changed("profile", "PY_COMPILE", () =>
      pyCompileRoots("lib")
    ),
    "forgets Bun's mounts of the later repositories": changed("profile", "TOOLCHAINS", (all) => {
      const webclients = all instanceof PyDict ? all.get("webclients") : null;
      if (webclients instanceof PyDict) webclients.set("mounts", []);
      return all;
    }),
  },
});
