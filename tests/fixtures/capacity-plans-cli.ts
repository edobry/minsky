/**
 * Runs the real CLI tree for `capacity plans` with made-up sign-ins held in memory, a container
 * that cannot reach a database and a `fetch` that only counts (mt#5961). `PLANS_FIXTURE=damaged`
 * cuts every file short. Prints `{"requests": <count>}` to stderr after the command.
 */
import { createCli } from "../../src/cli";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import {
  MOCK_HOME,
  MOCK_STATE,
  signInFiles,
  signInFs,
} from "@minsky/domain/capacity/sign-in-fixtures";
import { readSignIns } from "@minsky/domain/capacity/sign-ins";
import { cliFactory } from "../../src/adapters/cli/cli-command-factory";
import { sharedCommandRegistry } from "../../src/adapters/shared/command-registry";
import {
  CAPACITY_PLANS_COMMAND_ID,
  registerCapacityPlansCommand,
} from "../../src/adapters/shared/commands/capacity-plans";

class DeniedContainer extends TsyringeContainer {
  override async initialize(): Promise<void> {
    throw new Error("EPERM during eager initialization");
  }
}

if (import.meta.main) {
  let requests = 0;
  Object.assign(globalThis, {
    fetch: async () => {
      requests++;
      throw new Error("no network in this fixture");
    },
  });
  const cli = await createCli(new DeniedContainer());
  const category = cli.commands.find((cmd) => cmd.name() === "observability");
  const group = category?.commands.find((cmd) => cmd.name() === "capacity");
  const live = group?.commands.find((cmd) => cmd.name() === "plans");
  if (!group || !live) throw new Error("Missing capacity plans command");
  // Keep the production tree and startup hooks; swap only this leaf's dependencies.
  live.name("unused-live-plans");
  sharedCommandRegistry.unregisterCommand(CAPACITY_PLANS_COMMAND_ID);
  const files = signInFiles();
  if (process.env.PLANS_FIXTURE === "damaged") {
    for (const [path, content] of Object.entries(files)) {
      files[path] = JSON.stringify(content).slice(0, -3);
    }
  }
  registerCapacityPlansCommand(undefined, () => ({
    env: () => ({}),
    transports: () => new Set(),
    now: () => Date.now(),
    agyUsage: async () => ({ exitCode: null, stdout: "" }),
    signIns: () =>
      readSignIns({
        home: MOCK_HOME,
        stateDir: MOCK_STATE,
        fs: signInFs(files),
        isRunning: () => false,
      }),
  }));
  const leaf = cliFactory.createCommand(CAPACITY_PLANS_COMMAND_ID);
  if (!leaf) throw new Error("Could not build capacity plans");
  group.addCommand(leaf);
  await cli.parseAsync(process.argv);
  process.stderr.write(`${JSON.stringify({ requests })}\n`);
}
