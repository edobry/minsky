/**
 * Runs the real CLI tree for the local promotion commands with a container whose eager
 * initialization fails (mt#5692). Both leaves are rebuilt from their production definitions with
 * an in-memory promotion store seeded with one record, so nothing touches a real state directory.
 * Prints `{"stored": <event count>}` to stderr after the command so the caller can check that a
 * preview wrote nothing.
 */
import { createCli } from "../../src/cli";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import type { PromotionStore } from "@minsky/domain/capacity/promotion-store";
import { promotionChangeSchema, type PromotionEvent } from "@minsky/domain/capacity/promotions";
import { cliFactory } from "../../src/adapters/cli/cli-command-factory";
import { sharedCommandRegistry } from "../../src/adapters/shared/command-registry";
import {
  CAPACITY_PROMOTION_COMMAND_ID,
  CAPACITY_PROMOTIONS_COMMAND_ID,
  registerCapacityPromotionCommands,
} from "../../src/adapters/shared/commands/capacity-promotions";

const FIXTURE_BINDING = "0123456789abcdef";
const FIXTURE_PROMOTION_ID = "ultra-reset-2026-12";
const seen = Date.parse("2026-12-21T18:29:00-05:00");

const events: PromotionEvent[] = [
  {
    seq: 1,
    appliedAt: seen + 60_000,
    change: promotionChangeSchema.parse({
      action: "record",
      record: {
        id: FIXTURE_PROMOTION_ID,
        provider: "anthropic",
        plan: "ultra",
        source: "operator-observed",
        observedAt: seen,
        timezone: "America/New_York",
        start: { exact: null, notBefore: null, notAfter: seen },
        endsAt: Date.parse("2026-12-25T02:59:00-05:00"),
        terms: { kind: "reset-grant", count: 1, resetScope: null, models: null, surfaces: null },
      },
    }),
  },
];
const store: PromotionStore = {
  async events(binding) {
    return binding === FIXTURE_BINDING ? [...events] : [];
  },
  async everything() {
    return { events: new Map([[FIXTURE_BINDING, [...events]]]), marks: [] };
  },
  async apply(binding, now, decide) {
    const { value, change } = decide(binding === FIXTURE_BINDING ? [...events] : []);
    if (change !== null) events.push({ seq: events.length + 1, appliedAt: now, change });
    return value;
  },
  async mark() {
    return 0;
  },
};

class DeniedContainer extends TsyringeContainer {
  override async initialize(): Promise<void> {
    throw new Error("EPERM during eager initialization");
  }
}

if (import.meta.main) {
  const cli = await createCli(new DeniedContainer());
  const category = cli.commands.find((cmd) => cmd.name() === "observability");
  const group = category?.commands.find((cmd) => cmd.name() === "capacity");
  if (!group) throw new Error("Missing capacity command group");
  // Keep the production tree and startup hooks; swap only the two leaves' dependencies.
  for (const name of ["promotion", "promotions"]) {
    const live = group.commands.find((cmd) => cmd.name() === name);
    if (!live) throw new Error(`Missing capacity ${name} command`);
    live.name(`unused-live-${name}`);
  }
  sharedCommandRegistry.unregisterCommand(CAPACITY_PROMOTION_COMMAND_ID);
  sharedCommandRegistry.unregisterCommand(CAPACITY_PROMOTIONS_COMMAND_ID);
  registerCapacityPromotionCommands(undefined, () => ({
    env: () => ({}),
    transports: () => new Set(),
    now: () => seen + 120_000,
    store: () => store,
  }));
  for (const id of [CAPACITY_PROMOTION_COMMAND_ID, CAPACITY_PROMOTIONS_COMMAND_ID]) {
    const leaf = cliFactory.createCommand(id);
    if (!leaf) throw new Error(`Could not build ${id}`);
    group.addCommand(leaf);
  }
  await cli.parseAsync(process.argv);
  process.stderr.write(`${JSON.stringify({ stored: events.length })}\n`);
}
