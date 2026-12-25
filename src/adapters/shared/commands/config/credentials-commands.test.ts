/**
 * mt#6379: the documented `config credentials <verb>` forms reach their command.
 *
 * The tree here is the one the CLI builds: the real registrations, parameter
 * processing and customizations. Only each leaf's action is replaced, so a
 * documented path, argument or option that does not exist fails the parse and
 * nothing runs.
 */
/* eslint-disable custom/no-real-fs-in-tests -- mt#6379: the shipped guide is the input under test */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Command } from "commander";
import { __setCredentialInvalidationPersistenceProviderForTests } from "@minsky/domain/credentials/invalidations";
import { createModularCliBridge } from "../../bridges/cli-bridge-modular";
import { CommandCategory, sharedCommandRegistry } from "../../command-registry";
import { getConfigCustomizations } from "../../../cli/customizations/config-customizations";
import {
  configCredentialsAddRegistration,
  createCredentialsAddRegistration,
  configCredentialsListRegistration,
  configCredentialsRecheckRegistration,
  configCredentialsRemoveRegistration,
} from "./credentials-commands";
import {
  createCredentialRequestRegistration,
  createCredentialRequestStatusRegistration,
} from "./credential-request-command";

const GUIDE = join(import.meta.dir, "../../../../../docs/configuration-guide.md");
const COMMAND_PREFIX = "minsky config credentials ";

const registrations = [
  configCredentialsAddRegistration,
  configCredentialsListRegistration,
  configCredentialsRemoveRegistration,
  configCredentialsRecheckRegistration,
  createCredentialRequestRegistration(),
  createCredentialRequestStatusRegistration(),
] as Array<{ id: string }>;

const added: string[] = [];
beforeAll(() => {
  for (const registration of registrations) {
    if (sharedCommandRegistry.getCommand(registration.id)) continue;
    sharedCommandRegistry.registerCommand(registration as never);
    added.push(registration.id);
  }
});
afterAll(() => {
  for (const id of added) sharedCommandRegistry.unregisterCommand(id);
});

interface Reached {
  verb: string;
  args: string[];
  options: Record<string, unknown>;
}

function buildCli() {
  const reached: Reached[] = [];
  const bridge = createModularCliBridge();
  const customizations = getConfigCustomizations();
  bridge.registerCategoryCustomization(CommandCategory.CONFIG, customizations.options);
  const config = bridge.generateCategoryCommand(CommandCategory.CONFIG, { viaFactory: true });
  if (!config) throw new Error("the config command was not generated");

  /** A parse error must fail the test, not end the process: the settings are per command. */
  const prepare = (command: Command): void => {
    command.exitOverride().configureOutput({ writeErr: () => {} });
    if (command.commands.length === 0) {
      command.action((...received: unknown[]) => {
        const leaf = received[received.length - 1] as Command;
        reached.push({ verb: leaf.name(), args: leaf.args, options: leaf.opts() });
      });
    }
    command.commands.forEach(prepare);
  };
  prepare(config);

  const parse = async (documented: string): Promise<Reached> => {
    await config.parseAsync(tokens(documented).slice(2), { from: "user" });
    return reached[reached.length - 1] as Reached;
  };
  return { config, parse };
}

/** Shell-like words of a documented line: brackets dropped, placeholders filled in. */
function tokens(documented: string): string[] {
  const filled = documented.replace(/<[^>]*>/g, "made-up").replace(/[[\]]/g, " ");
  return (filled.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^"|"$/g, ""));
}

/** Every `minsky config credentials …` example: lines of code blocks and inline code. */
function documentedExamples(markdown: string): string[] {
  const examples: string[] = [];
  const parts = markdown.replace(/\\\n\s*/g, "").split(/^```.*$/m);
  parts.forEach((part, index) => {
    const found =
      index % 2 === 1
        ? part.split("\n").map((line) => line.replace(/\s+#\s.*$/, "").trim())
        : [...part.matchAll(/`([^`]+)`/g)].map((match) => (match[1] ?? "").replace(/\s+/g, " "));
    examples.push(...found.filter((line) => line.startsWith(COMMAND_PREFIX)));
  });
  return examples;
}

describe("config credentials command paths", () => {
  test("every credentials verb is a leaf one level under `credentials`", () => {
    const credentials = buildCli().config.commands.find((c) => c.name() === "credentials");

    const verbs = credentials?.commands.map((c) => [c.name(), c.commands.length]).sort();

    expect(verbs).toEqual([
      ["add", 0],
      ["list", 0],
      ["recheck", 0],
      ["remove", 0],
      ["request", 0],
      ["request-status", 0],
    ]);
  });

  test("the documented add form parses with the provider as its argument", async () => {
    const reached = await buildCli().parse(`${COMMAND_PREFIX}add morph`);

    expect(reached).toEqual({ verb: "add", args: ["morph"], options: expect.anything() });
  });
});

describe("the examples in the configuration guide", () => {
  const examples = documentedExamples(String(readFileSync(GUIDE, "utf8")));

  test("are found, the request forms included", () => {
    const verbs = new Set(examples.map((example) => tokens(example)[3]));

    expect([...verbs].sort()).toEqual(["add", "request", "request-status"]);
  });

  test("each parses against the real command", async () => {
    const failures: string[] = [];
    for (const example of examples) {
      await buildCli()
        .parse(example)
        .catch((error: Error) => failures.push(`${example} -> ${error.message}`));
    }

    expect(failures).toEqual([]);
  });

  test.each([
    `${COMMAND_PREFIX}request --provider <id> --reason "<why>"`,
    `${COMMAND_PREFIX}request-status --request-id <id>`,
    "minsky config credentials add credentials.add <provider>",
  ])("a wrong form is refused: %s", async (wrong) => {
    await expect(buildCli().parse(wrong)).rejects.toThrow(/unknown option|too many arguments/);
  });
});

describe("adding a credential", () => {
  const add = (context: { interface: string }) =>
    configCredentialsAddRegistration.execute({ provider: "morph" } as never, context as never);

  test("no parameter of the command takes the key", () => {
    expect(Object.keys(configCredentialsAddRegistration.parameters ?? {}).sort()).toEqual([
      "json",
      "provider",
    ]);
  });

  test("the key cannot be passed as an option", async () => {
    await expect(
      buildCli().parse(`${COMMAND_PREFIX}add morph --token made-up-value`)
    ).rejects.toThrow("unknown option");
  });

  test("a value joined to the removed option is not printed back", async () => {
    const { config, parse } = buildCli();
    let printed = "";
    const credentials = config.commands.find((c) => c.name() === "credentials");
    credentials?.commands
      .find((c) => c.name() === "add")
      ?.configureOutput({ writeErr: (text) => void (printed += text) });

    await parse(`${COMMAND_PREFIX}add morph --token=made-up-value`).catch(() => {});

    expect(printed).toContain("unknown option '--token'");
    expect(printed).not.toContain("made-up-value");
  });

  test("a prompt that is refused ends the CLI with a non-zero exit code", async () => {
    const before = process.exitCode;
    const terminal = process.stdin.isTTY;
    const write = process.stdout.write;
    let exitCode: unknown;
    let result: unknown;
    try {
      process.stdin.isTTY = false;
      process.stdout.write = () => true;
      process.exitCode = 0;
      result = await add({ interface: "cli" });
      exitCode = process.exitCode;
    } finally {
      process.stdin.isTTY = terminal;
      process.stdout.write = write;
      // Bun ignores an assignment of undefined, so 0 stands for "not set".
      process.exitCode = before ?? 0;
    }

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("TTY") });
    expect(exitCode).toBe(1);
  });

  test("outside the CLI it prompts for nothing and points to credentials.request", async () => {
    const before = process.exitCode;

    const result = await add({ interface: "mcp" });

    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("credentials.request"),
    });
    expect(process.exitCode ?? 0).toBe(before ?? 0);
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
    // mt#6390: was "openai", which has a credential provider now.
    await expect(file("braintrust")).rejects.toThrow("no credential provider is registered");
  });
});

describe("what a change leaves in the backup", () => {
  const MARKER = "made-up-marker-rye-loaf";
  const variables = ["HOME", "XDG_CONFIG_HOME"] as const;
  const before = variables.map((name) => [name, process.env[name]] as const);
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "minsky-cred-remove-"));
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, ".config");
    __setCredentialInvalidationPersistenceProviderForTests(async () => null);
  });

  afterAll(() => {
    __setCredentialInvalidationPersistenceProviderForTests(null);
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  /** Every file under the home that holds the removed value. */
  const holding = () =>
    (readdirSync(home, { recursive: true }) as string[])
      .map((name) => join(home, name))
      .filter((path) => statSync(path).isFile() && String(readFileSync(path)).includes(MARKER));

  test("adding over an existing key names the backups, never either key", async () => {
    const dir = join(home, ".config", "minsky");
    rmSync(dir, { recursive: true, force: true });
    // Joined at run time so no key-shaped literal sits in the file. This provider
    // checks the shape only, so nothing is called.
    const key = (tag: string) => ["sk", "ant", "oat01", tag + "x".repeat(60)].join("-");
    const [first, second] = [key("first"), key("second")];
    const add = (value: string) => {
      const registration = createCredentialsAddRegistration(async () => value);
      return registration.execute(
        { provider: "claude-code-token" } as never,
        { interface: "cli" } as never
      ) as Promise<{ success: boolean; note?: string }>;
    };

    const initial = await add(first);
    const older = join(dir, "config.yaml.backup.2026-05-01T00-00-00-000Z");
    writeFileSync(older, "made-up: true\n");
    const replacing = await add(second);

    expect(initial).toMatchObject({ success: true });
    expect(initial.note).toBeUndefined();
    const backup = join(dir, "config.yaml.backup");
    expect(String(readFileSync(backup))).toContain(first);
    expect(replacing.note).toBe(
      `The previous key is still in ${backup}, the backup of the configuration file. ` +
        `Delete that file if no copy should remain. Older backups can hold it too: ${older}. ` +
        "Delete them as well."
    );
    const printed = JSON.stringify([initial, replacing]);
    expect(printed).not.toContain(first);
    expect(printed).not.toContain(second);

    expect((await add(second)).note).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  test("names every file that still holds the removed value, never the value", async () => {
    const dir = join(home, ".config", "minsky");
    mkdirSync(dir, { recursive: true });
    const config = `ai:\n  providers:\n    google:\n      apiKey: ${MARKER}\n`;
    writeFileSync(join(dir, "config.yaml"), config);
    // What an earlier version of the config writer left behind.
    writeFileSync(join(dir, "config.yaml.backup.2026-05-01T00-00-00-000Z"), config);

    const result = await configCredentialsRemoveRegistration.execute(
      { provider: "google" } as never,
      {} as never
    );

    const left = holding();
    expect(left.length).toBe(2);
    const printed = JSON.stringify(result);
    for (const path of left) expect(printed).toContain(path);
    expect(printed).not.toContain(MARKER);
  });
});
