import { expect, test } from "bun:test";
import { parseInputs } from "./inputs";

const PREFIX = "docker.io/library/";
const LAB = "minsky-lab";
const REVIEWER = "lab-reviewer:mt5558";
const OPS = "lab-ops:mt5558";
const DB = "lab-pg:mt5558";
const reviewerOption = "--reviewer-image";
const valid = {
  "--profile": LAB,
  "--namespace": LAB,
  "--mode": "staging",
  "--loop": "package-lifecycle",
  [reviewerOption]: PREFIX + REVIEWER,
  "--ops-image": PREFIX + OPS,
  "--db-image": PREFIX + DB,
};
const pairs = Object.entries(valid);
const args = pairs.flat();

function changed(overrides: Partial<typeof valid>) {
  return Object.entries({ ...valid, ...overrides }).flat();
}

test("accepts all required pairs in any order and preserves aliases", () => {
  expect(parseInputs([...pairs].reverse().flat())).toEqual({
    profile: LAB,
    namespace: LAB,
    images: { reviewer: PREFIX + REVIEWER, ops: PREFIX + OPS, db: PREFIX + DB },
  });
});

test("accepts distinct DNS labels up to 63 characters and plain tagged names", () => {
  const profile = `minsky-${"a".repeat(56)}`;
  const namespace = "minsky-1-dev";
  const db = `pg.local_1:${"v".repeat(128)}`;
  expect(
    parseInputs(
      changed({
        "--profile": profile,
        "--namespace": namespace,
        [reviewerOption]: REVIEWER,
        "--ops-image": OPS,
        "--db-image": db,
      })
    )
  ).toEqual({ profile, namespace, images: { reviewer: REVIEWER, ops: OPS, db } });
});

test("requires each option exactly once with a separate value", () => {
  expect(() => parseInputs([])).toThrow();
  for (const [key, value] of pairs) {
    const rest = pairs.filter(([name]) => name !== key).flat();
    for (const tail of [[], [key], [key, ""], [`${key}=${value}`], ["--other", value]]) {
      expect(() => parseInputs([...rest, ...tail])).toThrow();
    }
    expect(() => parseInputs([...args, key, value])).toThrow();
    expect(() => parseInputs([...rest, ...rest.slice(0, 2)])).toThrow();
  }
  for (const extra of [["extra"], ["--"], ["--unknown", LAB]]) {
    expect(() => parseInputs([...args, ...extra])).toThrow();
  }
});

test("only accepts the staging package lifecycle", () => {
  for (const mode of ["production", "Staging", "staging\n"]) {
    expect(() => parseInputs(changed({ "--mode": mode }))).toThrow();
  }
  for (const loop of ["deploy", "package-lifecycle ", "PACKAGE-LIFECYCLE"]) {
    expect(() => parseInputs(changed({ "--loop": loop }))).toThrow();
  }
});

test("restricts both targets to prefixed DNS labels", () => {
  for (const value of [
    "lab",
    "minsky",
    "minsky-",
    "minsky-x-",
    "minsky-X",
    "minsky-a.b",
    "minsky-a_b",
    "minsky-x\n",
    `minsky-${"a".repeat(57)}`,
  ]) {
    expect(() => parseInputs(changed({ "--profile": value }))).toThrow();
    expect(() => parseInputs(changed({ "--namespace": value }))).toThrow();
  }
});

test("rejects nonlocal references, malformed names and unsafe or implicit tags", () => {
  for (const image of [
    `other.io/library/${DB}`,
    `docker.io/${DB}`,
    `library/${DB}`,
    `Docker.io/library/${DB}`,
    `${PREFIX}sub/${DB}`,
    `user:pass@${DB}`,
    "pg",
    "pg:",
    ":v1",
    "pg:latest",
    "pg:LATEST",
    "PG:v1",
    "pg:V1",
    "pg:.bad",
    "pg:-bad",
    "pg:a:b",
    `pg:${"a".repeat(129)}`,
    `pg@sha256:${"a".repeat(64)}`,
    `${DB}@sha256:abc`,
    "-pg:v1",
    "pg.:v1",
    "pg..x:v1",
    "pg:$TAG",
    "pg:$(id)",
    "pg:v;id",
    `${DB}\n`,
    `${DB}\0`,
    ` ${DB}`,
  ]) {
    for (const key of [reviewerOption, "--ops-image", "--db-image"]) {
      expect(() => parseInputs(changed({ [key]: image }))).toThrow();
    }
  }
});

test("detects duplicate images across all roles and spellings", () => {
  for (const overrides of [
    { "--ops-image": PREFIX + REVIEWER },
    { "--db-image": REVIEWER },
    { "--ops-image": DB },
    { [reviewerOption]: OPS },
  ]) {
    expect(() => parseInputs(changed(overrides))).toThrow();
  }
});

test("never includes supplied secrets in errors", () => {
  const secret = "private-token";
  for (const input of [
    [...args, `--${secret}`, LAB],
    changed({ "--mode": secret }),
    changed({ "--db-image": `${secret}@docker.io/library/${DB}` }),
  ]) {
    let error: unknown;
    try {
      parseInputs(input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(secret);
  }
});
