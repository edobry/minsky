import { describe, test, expect } from "bun:test";
import { join } from "path";
import { PREFERENCE_OVERRIDE_MAX_MULTIPLE as HOOKS_COPY } from "./types";
import { PREFERENCE_OVERRIDE_MAX_MULTIPLE as DOMAIN_COPY } from "../../packages/domain/src/guard-events/fire-log-vocabulary";
import { requireGenerated } from "../../scripts/lib/ensure-generated";

// `types.ts` is in the self-containment closure and cannot import the domain constant, so it keeps
// its own copy. This test is what stops the copies drifting apart (mt#3586). The generated
// `.claude/hooks/types.ts` is checked too: it is the file hook provisioning copies into projects.
// It is loaded at run time, so that the type check of the hook sources needs no compile.
describe("PREFERENCE_OVERRIDE_MAX_MULTIPLE agreement", () => {
  test("hooks-tree copy equals the shared domain constant", () => {
    expect(HOOKS_COPY).toBe(DOMAIN_COPY);
  });

  test("generated .claude/hooks copy equals the shared domain constant", async () => {
    const root = join(import.meta.dir, "..", "..");
    const copy = ".claude/hooks/types.ts";
    requireGenerated(root, [copy]);
    const generated: typeof import("./types") = await import(join(root, copy));
    expect(generated.PREFERENCE_OVERRIDE_MAX_MULTIPLE).toBe(DOMAIN_COPY);
  });
});
