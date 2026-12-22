import { describe, expect, test } from "bun:test";
import {
  ALL_DATABASE_ADDRESS_VARIABLES,
  DATABASE_ADDRESS_VARIABLES,
  DatabaseAddressError,
  databaseFromEnvironment,
} from "./database-address";
import { environmentMappings, loadEnvironmentConfiguration } from "./sources/environment";

const LIVE = "postgres://someone:synthetic@127.0.0.1:51282/minsky";
const TEST = "postgres://tester:synthetic@localhost:60000/test";

describe("the variables that name the database (mt#6086)", () => {
  test("the list is exactly what the configuration reads as the address", () => {
    const path = "persistence.postgres.connectionString";
    // The name that the automatic mapping turns into this path.
    const automatic = `MINSKY_${path.replace(/[A-Z]/g, "_$&").replaceAll(".", "_").toUpperCase()}`;
    const read = [...new Set([...Object.keys(environmentMappings), automatic])].filter(
      (name) =>
        loadEnvironmentConfiguration({ [name]: TEST }).persistence?.postgres?.connectionString ===
        TEST
    );
    expect(read.sort()).toEqual([...DATABASE_ADDRESS_VARIABLES].sort());
  });

  for (const variable of ALL_DATABASE_ADDRESS_VARIABLES) {
    test(`${variable} alone names the database`, () => {
      expect(databaseFromEnvironment({ [variable]: TEST })).toEqual({
        variable,
        address: TEST,
        target: "127.0.0.1:60000/test",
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

  test("an address that cannot be read is refused, and no message holds a password", () => {
    const attempt = (env: Record<string, string>) => {
      try {
        databaseFromEnvironment(env);
        return "";
      } catch (error) {
        return String(error);
      }
    };
    const unreadable = attempt({ MINSKY_POSTGRES_URL: "postgres://u:synthetic#1@127.0.0.1/x" });
    const conflict = attempt({ MINSKY_POSTGRES_URL: LIVE, MINSKY_PERSISTENCE_POSTGRES_URL: TEST });
    expect(unreadable).toContain("MINSKY_POSTGRES_URL is not a database address");
    expect(conflict).toContain("127.0.0.1:60000/test");
    expect(unreadable + conflict).not.toContain("synthetic");
  });
});
