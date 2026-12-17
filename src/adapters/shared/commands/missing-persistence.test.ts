/**
 * Every command that resolves its database through `requireSqlDatabase` must reject with
 * the helper's missing-persistence error when the DI container has no `persistence` entry
 * (mt#5291). `authorship.get` and `provenance.get` pin the same behaviour in their own
 * test files; this file covers the commands that have no other command-level test.
 */
import { describe, test, expect } from "bun:test";
import { createSharedCommandRegistry } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { registerAuthorshipCommands } from "./authorship";
import { registerGuardEventsCommands } from "./guard-events";
import { registerReviewerCostCommands } from "./reviewer-cost";
import { registerReviewerEventsCommands } from "./reviewer-events";

const MISSING_PERSISTENCE = "DI container missing 'persistence'";

const emptyContainer = {
  has: () => false,
  get: () => {
    throw new Error("not found");
  },
} as unknown as AppContainerInterface;

const CASES: Array<{
  id: string;
  register: (container: undefined, registry: SharedCommandRegistry) => void;
}> = [
  { id: "authorship.recompute", register: registerAuthorshipCommands },
  { id: "guard-events.ingest", register: registerGuardEventsCommands },
  { id: "observability.reviewer-cost", register: registerReviewerCostCommands },
  { id: "observability.reviewer-events", register: registerReviewerEventsCommands },
];

describe("commands resolving the database via requireSqlDatabase", () => {
  for (const { id, register } of CASES) {
    test(`${id} rejects when the container lacks 'persistence'`, async () => {
      const registry = createSharedCommandRegistry();
      register(undefined, registry);
      const cmd = registry.getCommand(id);
      if (!cmd) throw new Error(`Command ${id} not registered`);

      await expect(cmd.execute({}, { container: emptyContainer })).rejects.toThrow(
        MISSING_PERSISTENCE
      );
    });
  }
});
