import { afterEach, describe, expect, test } from "bun:test";
import { assertTestEnv, assertTestEnvironment } from "./test-only-seam";

const originalNodeEnv = process.env.NODE_ENV;

function setNodeEnv(value: string | undefined): void {
  if (value === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = value;
  }
}

afterEach(() => {
  setNodeEnv(originalNodeEnv);
});

describe("assertTestEnv", () => {
  test("does not throw when NODE_ENV is test", () => {
    setNodeEnv("test");
    expect(() => assertTestEnv("seam")).not.toThrow();
  });

  test("throws naming the current NODE_ENV", () => {
    setNodeEnv("production");
    expect(() => assertTestEnv("seam")).toThrow("seam is test-only (NODE_ENV=production)");
  });

  test("reports unset NODE_ENV", () => {
    setNodeEnv(undefined);
    expect(() => assertTestEnv("seam")).toThrow("seam is test-only (NODE_ENV=unset)");
  });
});

describe("assertTestEnvironment", () => {
  test("does not throw when NODE_ENV is test", () => {
    setNodeEnv("test");
    expect(() => assertTestEnvironment("api")).not.toThrow();
  });

  test("throws with the JSON-quoted NODE_ENV", () => {
    setNodeEnv("production");
    expect(() => assertTestEnvironment("api")).toThrow(
      'api is test-only (NODE_ENV must be "test"; got "production")'
    );
  });

  test("renders unset NODE_ENV as undefined", () => {
    setNodeEnv(undefined);
    expect(() => assertTestEnvironment("api")).toThrow(
      'api is test-only (NODE_ENV must be "test"; got undefined)'
    );
  });
});
