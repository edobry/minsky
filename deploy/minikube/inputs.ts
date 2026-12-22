export interface Inputs {
  profile: string;
  namespace: string;
  images: { reviewer: string; ops: string; db: string };
}

export const HANDOFF_TARGET = "minsky-handoff";
/** Images that were loaded by hand, and those that GitHub publishes. */
const PREFIXES = ["docker.io/library/", "ghcr.io/edobry/"];
const TARGET = /^minsky-[a-z0-9-]*[a-z0-9]$/;
const IMAGE = /^[a-z0-9]+(?:(?:[.]|_{1,2}|-+)[a-z0-9]+)*:[a-z0-9_][a-z0-9_.-]{0,127}$/;
const MAX_LABEL_LENGTH = 63;
const MAX_REPOSITORY_LENGTH = 255;
const IMAGE_COUNT = 3;
const PAIR_SIZE = 2;
const rules = new Map<string, (value: string) => boolean>([
  ["--profile", validTarget],
  ["--namespace", validTarget],
  ["--mode", (value) => value === "staging"],
  ["--loop", (value) => value === "package-lifecycle"],
  ["--reviewer-image", validImage],
  ["--ops-image", validImage],
  ["--db-image", validImage],
]);

function validTarget(value: string): boolean {
  return value !== HANDOFF_TARGET && value.length <= MAX_LABEL_LENGTH && TARGET.test(value);
}

export function localName(value: string): string {
  const prefix = PREFIXES.find((known) => value.startsWith(known)) ?? "";
  return value.slice(prefix.length);
}

export function validImage(value: string): boolean {
  const name = localName(value);
  return (
    PREFIXES[0].length + name.indexOf(":") <= MAX_REPOSITORY_LENGTH &&
    IMAGE.test(name) &&
    !name.endsWith(":latest")
  );
}

export function parseInputs(args: readonly string[]): Inputs {
  if (args.length !== rules.size * PAIR_SIZE) {
    throw new Error("Expected all required option pairs");
  }

  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += PAIR_SIZE) {
    const key = args[index];
    const value = args[index + 1];
    const validate = key && rules.get(key);
    if (!key || !validate || values.has(key) || typeof value !== "string" || !validate(value)) {
      throw new Error("Invalid or duplicate option");
    }
    values.set(key, value);
  }

  function required(key: string): string {
    const value = values.get(key);
    if (!value) throw new Error("Missing required option");
    return value;
  }
  const images = {
    reviewer: required("--reviewer-image"),
    ops: required("--ops-image"),
    db: required("--db-image"),
  };
  if (new Set(Object.values(images).map(localName)).size !== IMAGE_COUNT) {
    throw new Error("Expected distinct images");
  }
  return { profile: required("--profile"), namespace: required("--namespace"), images };
}
