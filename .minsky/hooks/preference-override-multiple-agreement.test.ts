import { describe, test, expect } from "bun:test";
import { PREFERENCE_OVERRIDE_MAX_MULTIPLE as HOOKS_COPY } from "./types";
import { PREFERENCE_OVERRIDE_MAX_MULTIPLE as GENERATED_COPY } from "../../.claude/hooks/types";
import { PREFERENCE_OVERRIDE_MAX_MULTIPLE as DOMAIN_COPY } from "../../packages/domain/src/guard-events/fire-log-vocabulary";

// `types.ts` is in the self-containment closure and cannot import the domain constant, so it keeps
// its own copy. This test is what stops the copies drifting apart (mt#3586). The generated
// `.claude/hooks/types.ts` is checked too: it is the file hook provisioning copies into projects.
describe("PREFERENCE_OVERRIDE_MAX_MULTIPLE agreement", () => {
  test("hooks-tree copy equals the shared domain constant", () => {
    expect(HOOKS_COPY).toBe(DOMAIN_COPY);
  });

  test("generated .claude/hooks copy equals the shared domain constant", () => {
    expect(GENERATED_COPY).toBe(DOMAIN_COPY);
  });
});
