import { describe, expect, test } from "bun:test";
import {
  formatPrArtifactId,
  prArtifactIdFromUrl,
  requireScopedPrArtifactId,
} from "./pr-artifact-id";

describe("repository-scoped pull request identity", () => {
  const key = "github.com/org/example#42";
  test("reviewer coordinates and the created pull URL agree", () => {
    expect(formatPrArtifactId("Org", "Example", 42)).toBe(key);
    expect(prArtifactIdFromUrl("https://GitHub.com/ORG/Example/pull/42", 42)).toBe(key);
    expect(requireScopedPrArtifactId(key)).toBe(key);
  });

  test("accepts a canonical string number from the backend without coercing branch names", () => {
    const url = "https://github.com/org/example/pull/42";
    expect(prArtifactIdFromUrl(url, "42")).toBe(key);
    expect(() => prArtifactIdFromUrl(url, "042")).toThrow();
    expect(() => prArtifactIdFromUrl(url, "branch")).toThrow();
  });

  test("a second host or repository cannot match the first key", () => {
    expect(prArtifactIdFromUrl("https://forge.test/Org/Example/pull/42", 42)).toBe(
      "forge.test/org/example#42"
    );
    expect(formatPrArtifactId("Other", "Example", 42)).not.toBe(key);
  });

  test("keeps managed-user and dotted repository names intact", () => {
    expect(formatPrArtifactId("Org_User", "Docs.Site", 42)).toBe(
      "github.com/org_user/docs.site#42"
    );
  });

  test.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])("refuses unsafe PR number %s", (number) => {
    expect(() => formatPrArtifactId("org", "repo", number)).toThrow();
  });

  test.each([
    undefined,
    "42",
    "https://github.com/org/example/pull/41",
    "https://github.com/org/example/issues/42",
    "https://user@github.com/org/example/pull/42",
    "https://github.com/extra/../org/example/pull/42",
    "https://github.com/org/ex%2Fample/pull/42",
  ])("rejects missing or inconsistent base pull URLs (%s)", (url) => {
    expect(() => prArtifactIdFromUrl(url, 42)).toThrow();
  });

  test.each([
    "42",
    "Org/Example#42",
    "github.com/org/example#0",
    "github.com/org/example#04",
    "github.com/ORG/Example#42",
    "github.com/org/..#42",
  ])("refuses unscoped or ambiguous stored IDs (%s)", (id) => {
    expect(() => requireScopedPrArtifactId(id)).toThrow();
  });
});
