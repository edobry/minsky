import { createCli } from "../../src/cli";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import { answerOf, type CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import { verifyNativeClaudeAccount } from "@minsky/domain/capacity/subscriptions";
import { cliFactory } from "../../src/adapters/cli/cli-command-factory";
import { sharedCommandRegistry } from "../../src/adapters/shared/command-registry";
import {
  CAPACITY_RECOMMEND_COMMAND_ID,
  registerCapacityRecommendCommand,
} from "../../src/adapters/shared/commands/capacity-recommend";

const now = Date.UTC(2026, 11, 21, 12);
const accountUuid = "aabbccdd-0000-4444-8333-000000000001";
const provider = "anthropic";
const readings: CachedReading[] = [300, 10080].map((durationMinutes) => ({
  provider,
  accountRef: accountUuid,
  limitId: "claude",
  scope: "all",
  durationMinutes,
  source: CLAUDE_USAGE_SOURCE,
  usedPercent: 20,
  observedAt: now - 10000,
  resetAt: now + durationMinutes * 30000,
  receivedAt: now,
  share: null,
  epoch: 0,
}));

class DeniedContainer extends TsyringeContainer {
  override async initialize(): Promise<void> {
    throw new Error("EPERM during eager initialization");
  }
}

let attempts = 0;
const cli = await createCli(new DeniedContainer());
// Keep the production command tree and startup hooks. Rebuild just its leaf from
// the same definition with isolated dependencies, before parsing any arguments.
const category = cli.commands.find((cmd) => cmd.name() === "observability");
const group = category?.commands.find((cmd) => cmd.name() === "capacity");
const live = group?.commands.find((cmd) => cmd.name() === "recommend");
if (!group || !live) throw new Error("Missing capacity recommendation command");
live.name("unused-live-recommend");
sharedCommandRegistry.unregisterCommand(CAPACITY_RECOMMEND_COMMAND_ID);
registerCapacityRecommendCommand(undefined, () => ({
  now: () => now,
  env: () => ({}),
  transports: () => new Set(),
  claudeVersion: async () => "2.1.353",
  codexModels: async () => null,
  collect: async () => ({
    kind: "collected",
    provider,
    accountRef: accountUuid,
    readings,
    accountState: { latestAnswer: answerOf(readings), boundaries: {} },
  }),
  verify: async () => verifyNativeClaudeAccount({ accountUuid, usageCache: { accountUuid } }),
  recent: async (source, id) => {
    if (source === provider && id === accountUuid) attempts++;
    throw Object.assign(new Error("connect EPERM"), { code: "EPERM" });
  },
}));
const fixture = cliFactory.createCommand(CAPACITY_RECOMMEND_COMMAND_ID);
if (!fixture) throw new Error("Could not build the fixture command");
group.addCommand(fixture);
await cli.parseAsync(process.argv);
if (attempts !== 1) throw new Error("Expected one denied history read for the verified account");
