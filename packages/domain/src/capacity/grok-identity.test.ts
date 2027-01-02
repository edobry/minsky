import { describe, expect, test } from "bun:test";
import { grokContinuity, grokOwnerBinding, readGrokIdentity } from "./grok-identity";

const userId = "user-123";
const email = "private@example.com";

describe("Grok owner binding", () => {
  test("hashes the signed-in user id and drops email", () => {
    const identity = readGrokIdentity(
      JSON.stringify({ isAuthenticated: true, userInfo: { userId, email } })
    );
    expect(identity.owner).toBe(grokOwnerBinding(userId));
    expect(identity.owner).toHaveLength(64);
    expect(JSON.stringify(identity)).not.toContain(email);
    expect(JSON.stringify(identity)).not.toContain(userId);
  });

  test("lost authentication is distinct from an unreadable whoami", () => {
    expect(readGrokIdentity(JSON.stringify({ isAuthenticated: false }))).toEqual({
      owner: null,
      authenticated: false,
    });
    expect(readGrokIdentity("not-json")).toEqual({ owner: null, authenticated: null });
    expect(grokContinuity("a".repeat(64), { owner: null, authenticated: false })).toBe(
      "unauthenticated"
    );
    expect(grokContinuity("a".repeat(64), { owner: null, authenticated: null })).toBe("unknown");
  });

  test("a numeric whoami user id still hashes and drops email", () => {
    const identity = readGrokIdentity(
      JSON.stringify({ isAuthenticated: true, userInfo: { userId: 42, email } })
    );
    expect(identity.owner).toBe(grokOwnerBinding("42"));
    expect(JSON.stringify(identity)).not.toContain(email);
  });

  test("a different hashed owner is an account change", () => {
    const previous = grokOwnerBinding("one");
    const next = grokOwnerBinding("two");
    expect(grokContinuity(previous, { owner: next, authenticated: true })).toBe("changed");
    expect(grokContinuity(previous, { owner: previous, authenticated: true })).toBe("same");
  });
});
