/**
 * mt#6379: the documented `config credentials <verb>` forms reach their command.
 *
 * The CLI builds the command path from `id` and appends `name` when its last
 * word differs, so a dotted `name` added a level: only
 * `config credentials add credentials.add <provider>` parsed.
 */
import { describe, test, expect } from "bun:test";
import { Command } from "commander";
import {
  CategoryCommandHandler,
  type CategoryCommandHandlerDependencies,
} from "../../bridges/cli/category-command-handler";
import type { SharedCommand } from "../../command-registry";
import {
  configCredentialsAddRegistration,
  configCredentialsListRegistration,
  configCredentialsRecheckRegistration,
  configCredentialsRemoveRegistration,
} from "./credentials-commands";
import {
  createCredentialRequestRegistration,
  createCredentialRequestStatusRegistration,
} from "./credential-request-command";

const registrations = [
  configCredentialsAddRegistration,
  configCredentialsListRegistration,
  configCredentialsRemoveRegistration,
  configCredentialsRecheckRegistration,
  createCredentialRequestRegistration(),
  createCredentialRequestStatusRegistration(),
] as unknown as SharedCommand[];

/** The `config` tree the real handler builds, each leaf recording what reached it. */
function buildConfigTree() {
  const reached: Array<{ id: string; argument: string | undefined }> = [];
  const handler = new CategoryCommandHandler({
    customizationManager: {
      getCategoryOptions: () => ({}),
      registerCommandCustomization: () => undefined,
    },
    commandGenerator: {
      generateCommand: (id: string) =>
        new Command("leaf").argument("[provider]").action((argument?: string) => {
          reached.push({ id, argument });
        }),
    },
  } as unknown as CategoryCommandHandlerDependencies);
  const config = new Command("config");
  const groups = new Map<string, Command>();
  const wiring = handler as unknown as {
    addCommandWithNesting: (
      parent: Command,
      command: SharedCommand,
      groups: Map<string, Command>
    ) => void;
  };
  for (const command of registrations) wiring.addCommandWithNesting(config, command, groups);
  throwInsteadOfExiting(config);
  return { config, reached };
}

/** A parse error must fail the test, not end the process: the setting is per command. */
function throwInsteadOfExiting(command: Command): void {
  command.exitOverride().configureOutput({ writeErr: () => {} });
  command.commands.forEach(throwInsteadOfExiting);
}

describe("config credentials command paths", () => {
  test("the documented add form parses with the provider as its argument", async () => {
    const { config, reached } = buildConfigTree();

    await config.parseAsync(["credentials", "add", "morph"], { from: "user" });

    expect(reached).toEqual([{ id: "config.credentials.add", argument: "morph" }]);
  });

  test("every credentials verb is a leaf one level under `credentials`", () => {
    const { config } = buildConfigTree();
    const credentials = config.commands.find((c) => c.name() === "credentials");

    const verbs = credentials?.commands.map((c) => [c.name(), c.commands.length]);

    expect(verbs).toEqual([
      ["add", 0],
      ["list", 0],
      ["remove", 0],
      ["recheck", 0],
      ["request", 0],
      ["request-status", 0],
    ]);
  });
});

describe("credentials.request", () => {
  const request = createCredentialRequestRegistration();
  const file = (provider: string) =>
    request.execute({ provider, reason: "made-up reason" } as never, {} as never);

  test("accepts morph as a provider it can ask for", async () => {
    // With no container it stops at the ask store, which is past the provider check.
    await expect(file("morph")).rejects.toThrow("AskRepository unavailable");
  });

  test("still refuses a provider nothing can take", async () => {
    await expect(file("openai")).rejects.toThrow("no credential provider is registered");
  });
});
