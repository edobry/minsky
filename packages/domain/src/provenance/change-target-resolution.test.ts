import { describe, expect, test } from "bun:test";
import { resolveChangeTarget } from "./change-target-resolution";
import {
  FULL_SHA_MINSKY,
  PR_42_SCOPED_MINSKY,
  PROJECT_ALPHA,
  REPO_MINSKY,
  pr42AmbiguousLookup,
  pr42ScopedMinskyLookup,
  shortShaAmbiguousLookup,
  shortShaResolutionContext,
} from "./__fixtures__/change-attribution/synthetic-cases";

describe("scoped change target resolution", () => {
  test("accepts a fully scoped PR key without legacy bare-number fallback", () => {
    const result = resolveChangeTarget(pr42ScopedMinskyLookup, { projectId: PROJECT_ALPHA });
    expect(result.status).toBe("resolved");
    expect(result.target?.revision).toBe(PR_42_SCOPED_MINSKY);
    expect(result.target?.repository).toBe(REPO_MINSKY);
  });

  // Expectation unchanged: two repos with PR 42 must stay ambiguous, never first-match.
  test("two repositories with PR 42 require disambiguation, not first-match", () => {
    const result = resolveChangeTarget(pr42AmbiguousLookup, { projectId: PROJECT_ALPHA });
    expect(result.status).toBe("ambiguous");
    expect(result.target).toBeNull();
    expect(result.candidates.length).toBe(2);
  });

  test("refuses a bare legacy PR number even when a single candidate exists", () => {
    const result = resolveChangeTarget(
      {
        projectId: PROJECT_ALPHA,
        kind: "pr",
        identifier: "42",
        provider: "github.com",
        repositoryCandidates: [REPO_MINSKY],
      },
      { projectId: PROJECT_ALPHA }
    );
    expect(result.status).toBe("unresolved");
    expect(result.target).toBeNull();
  });

  test("resolves a full commit SHA when repository context is unique", () => {
    const result = resolveChangeTarget(
      {
        projectId: PROJECT_ALPHA,
        kind: "commit",
        identifier: FULL_SHA_MINSKY,
        provider: "github.com",
        repository: REPO_MINSKY,
      },
      { projectId: PROJECT_ALPHA }
    );
    expect(result.status).toBe("resolved");
    expect(result.target?.revision).toBe(FULL_SHA_MINSKY.toLowerCase());
  });

  // Expectation unchanged: shared short SHA prefix across repos stays ambiguous.
  test("two repositories sharing a short SHA prefix stay ambiguous", () => {
    const result = resolveChangeTarget(shortShaAmbiguousLookup, shortShaResolutionContext);
    expect(result.status).toBe("ambiguous");
    expect(result.candidates.length).toBe(2);
  });
});
