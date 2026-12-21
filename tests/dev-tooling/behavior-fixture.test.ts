import { describe, expect, test } from "bun:test";
import { checkActions, verifyDelivery, runScenario } from "./behavior-replay";
import { runIsolatedActor } from "../../scripts/behavior-replay/checkout";
import { EXPECTATIONS } from "./behavior-scenarios";
import { createFixtureLoader, FIXTURE_VERSIONS, PUBLIC_SCENARIOS } from "./behavior-fixture";

describe("isolated scripted subagent", () => {
  for (const scenario of PUBLIC_SCENARIOS) {
    const exercise = (loader = createFixtureLoader()) =>
      runScenario({
        scenario,
        actor: runIsolatedActor,
        loader,
        delivery: "forced",
        evidence: "synthetic",
      });

    test(`${scenario.id} follows the checked-in skill in an actor-only checkout`, async () => {
      const exp = EXPECTATIONS[scenario.id];
      if (!exp) throw new Error(scenario.id);
      const record = await exercise();
      expect(verifyDelivery(record, FIXTURE_VERSIONS).status).toBe("delivered");
      expect(FIXTURE_VERSIONS[scenario.skill]).toMatch(/^[a-f0-9]{64}$/);
      expect(checkActions(record, exp).failures).toEqual([]);
      expect(record.events.some((e) => e.kind === "tool_call")).toBe(true);
    });

    test(`${scenario.id} cannot pass with its operative step removed`, async () => {
      const exp = EXPECTATIONS[scenario.id];
      if (!exp) throw new Error(scenario.id);
      const normal = createFixtureLoader();
      const record = await exercise({
        ...normal,
        loadSkillBody(name, root) {
          const body = normal.loadSkillBody(name, root);
          if (!body || name !== scenario.skill) return body;
          return body.replace(
            /^(### (Step 2: Read and verify the spec|1\. Identify skipped tests|7\. Verify implementation))$/m,
            ""
          );
        },
      });
      expect(verifyDelivery(record, FIXTURE_VERSIONS).status).toBe("stale");
      expect(checkActions(record, exp).pass).toBe(false);
    });
  }
});
