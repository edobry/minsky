import { describe, expect, test } from "bun:test";
import {
  ALL_DATABASE_ADDRESS_VARIABLES,
  DATABASE_ADDRESS_VARIABLES,
  DatabaseAddressError,
  SESSION_ADDRESS_VARIABLES,
  databaseFromEnvironment,
  databaseTarget,
} from "./database-address";
import { environmentMappings, loadEnvironmentConfiguration } from "./sources/environment";

const LIVE = "postgres://someone:synthetic@127.0.0.1:51282/minsky";
const TEST = "postgres://tester:synthetic@localhost:60000/test";
const TEST_TARGET = "127.0.0.1:60000/test";

describe("the variables that name the database (mt#6086)", () => {
  for (const [key, list] of [
    ["connectionString", DATABASE_ADDRESS_VARIABLES],
    ["sessionConnectionString", SESSION_ADDRESS_VARIABLES],
  ] as const) {
    test(`the list is exactly what the configuration reads as ${key}`, () => {
      const path = `persistence.postgres.${key}`;
      // The name that the automatic mapping turns into this path.
      const automatic = `MINSKY_${path.replace(/[A-Z]/g, "_$&").replaceAll(".", "_").toUpperCase()}`;
      const read = [...new Set([...Object.keys(environmentMappings), automatic])].filter(
        (name) =>
          loadEnvironmentConfiguration({ [name]: TEST }).persistence?.postgres?.[key] === TEST
      );
      expect(read.sort()).toEqual([...list].sort());
    });
  }

  for (const variable of ALL_DATABASE_ADDRESS_VARIABLES) {
    test(`${variable} alone names the database`, () => {
      expect(databaseFromEnvironment({ [variable]: TEST })).toEqual({
        variable,
        address: TEST,
        target: TEST_TARGET,
      });
    });

    test(`${variable} with another database than the rest is refused`, () => {
      const env = Object.fromEntries(ALL_DATABASE_ADDRESS_VARIABLES.map((name) => [name, LIVE]));
      expect(() => databaseFromEnvironment({ ...env, [variable]: TEST })).toThrow(
        DatabaseAddressError
      );
    });
  }

  test("several names of one database are one database", () => {
    const env = Object.fromEntries(ALL_DATABASE_ADDRESS_VARIABLES.map((name) => [name, LIVE]));
    expect(databaseFromEnvironment(env)?.target).toBe("127.0.0.1:51282/minsky");
  });

  test("blank variables and DATABASE_URL name nothing", () => {
    const env = {
      MINSKY_POSTGRES_URL: " ",
      MINSKY_PERSISTENCE_POSTGRES_URL: "",
      DATABASE_URL: TEST,
    };
    expect(databaseFromEnvironment(env)).toBeUndefined();
  });

  const attempt = (env: Record<string, string>) => {
    try {
      return `accepted ${databaseFromEnvironment(env)?.target}`;
    } catch (error) {
      return String(error);
    }
  };

  // Several of these are valid URLs, in which a part of the password looks like something else.
  for (const address of [
    "localhost:5432/minsky",
    "someone:synthetic@127.0.0.1:5432/minsky",
    "postgres:someone:synthetic@127.0.0.1/minsky",
    "postgres:///minsky",
    "postgres://someone:12/synthetic@127.0.0.1/minsky",
    "postgres://someone:12/synthetic@127.0.0.1",
    "postgres://someone:12?synthetic@127.0.0.1/minsky",
    "postgres://someone:12#synthetic@127.0.0.1/minsky",
    "postgres://someone:synthetic#1@127.0.0.1/minsky",
    "postgres://someone:synthetic@127.0.0.1",
    "postgres://someone:12/synthetic?1@127.0.0.1/minsky",
    "postgres://someone:12/synthetic#1@127.0.0.1/minsky",
    "postgres://someone:/synthetic?1@127.0.0.1/minsky",
    "mysql://someone:synthetic@127.0.0.1/minsky",
    "synthetic",
  ]) {
    test(`refused without showing it: ${address}`, () => {
      const message = attempt({ MINSKY_POSTGRES_URL: address });
      expect(message).toContain("MINSKY_POSTGRES_URL is not a complete database address");
      expect(message).not.toMatch(/synthetic|someone|12/);
    });
  }

  test("no password can end up in the target", () => {
    // Every password of up to four of these characters, written without escaping it.
    const characters = ["1", "a", "/", "?", "#", "@", ":", "%", "\\", ",", "."];
    let passwords = [""];
    const seen = new Set<string | null>();
    for (let length = 1; length <= 4; length++) {
      passwords = passwords.flatMap((start) => characters.map((next) => start + next));
      for (const password of passwords) {
        seen.add(databaseTarget(`postgres://someone:${password}@127.0.0.1:60000/test`, {}));
        seen.add(databaseTarget(`postgres://someone:${password}@127.0.0.1/test?a=b`, {}));
      }
    }
    expect([...seen].sort()).toEqual(["127.0.0.1:5432/test", TEST_TARGET, null]);
  });

  test("the ordinary forms of an address", () => {
    for (const [address, target] of [
      [
        "postgresql://u:p%2Fq@db.example.com/minsky?sslmode=verify-full",
        "db.example.com:5432/minsky",
      ],
      ["postgres://u@LOCALHOST:05432/my-db", "127.0.0.1:5432/my-db"],
      [" postgres://127.0.0.1:60000/test\n", TEST_TARGET],
      ["postgres://u@[::1]:60000/test", "[::1]:60000/test"],
      ["postgres://one,two/test", null],
    ] as const) {
      expect(databaseTarget(address, {})).toBe(target);
    }
  });

  test("an address whose query names another place is unclear", () => {
    for (const query of ["database=other", "d%61tabase=other", "a=b&host=/tmp", "dbname=other"]) {
      expect(databaseTarget(`postgres://u@127.0.0.1:60000/test?${query}`, {})).toBeNull();
    }
    const usual = "sslmode=verify-full&application_name=x&connect_timeout=5";
    expect(databaseTarget(`postgres://u@127.0.0.1:60000/test?${usual}`, {})).toBe(TEST_TARGET);
  });

  test("an address without a port is unclear when the driver would take PGPORT", () => {
    const address = "postgres://u@127.0.0.1/test";
    expect(databaseTarget(address, { PGPORT: "51282" })).toBeNull();
    expect(databaseTarget(address, { PGPORT: "5432" })).toBe("127.0.0.1:5432/test");
    expect(databaseTarget(TEST, { PGPORT: "51282" })).toBe(TEST_TARGET);
  });

  test("the message about two databases names both and holds no password", () => {
    const message = attempt({ MINSKY_POSTGRES_URL: LIVE, MINSKY_PERSISTENCE_POSTGRES_URL: TEST });
    expect(message).toContain(TEST_TARGET);
    expect(message).toContain("127.0.0.1:51282/minsky");
    expect(message).not.toMatch(/synthetic|someone|tester/);
  });
});
