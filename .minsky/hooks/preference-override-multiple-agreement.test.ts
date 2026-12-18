import { describe, test, expect } from "bun:test";
import { PREFERENCE_OVERRIDE_MAX_MULTIPLE as HOOKS_COPY } from "./types";
import { PREFERENCE_OVERRIDE_MAX_MULTIPLE as DOMAIN_COPY } from "../../packages/domain/src/guard-events/fire-log-vocabulary";

// `types.ts` is in the self-containment closure and cannot import the domain constant, so it keeps
// its own copy. This test is what stops the two drifting apart (mt#3586).
describe("PREFERENCE_OVERRIDE_MAX_MULTIPLE agreement", () => {
  test("hooks-tree copy equals the shared domain constant", () => {
    expect(HOOKS_COPY).toBe(DOMAIN_COPY);
  });
});
