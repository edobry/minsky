/**
 * mt#6381: an option the parser does not know is printed by name only, on every
 * command of a tree, whatever the value joined to it holds.
 */
import { describe, test, expect } from "bun:test";
import { Command } from "commander";
import { redactParserError, redactParserErrors } from "./parser-error-redaction";

/** A newline, a quote and an equals sign, as a pasted key file would have. */
const VALUE = "made-up-first-line\nmade-up-second='line'=end";

/** What the parser prints for `argv` on a root, a group and a leaf. */
async function printedFor(argv: string[]): Promise<string> {
  let printed = "";
  const prepare = (command: Command): void => {
    command.exitOverride().configureOutput({ writeErr: (text) => void (printed += text) });
    command.commands.forEach(prepare);
  };
  const root = new Command("minsky");
  const group = new Command("credentials");
  const leaf = new Command("add").option("--json").action(() => {});
  group.addCommand(leaf);
  root.addCommand(group);
  prepare(root);
  redactParserErrors(root);

  await root.parseAsync(argv, { from: "user" }).catch(() => {});
  return printed;
}

describe("redactParserErrors", () => {
  test.each([
    ["the root", [`--token=${VALUE}`, "credentials", "add"]],
    ["a group", ["credentials", `--token=${VALUE}`, "add"]],
    ["a leaf", ["credentials", "add", `--token=${VALUE}`]],
  ])("on %s only the option's name is printed", async (_where, argv) => {
    const printed = await printedFor(argv);

    expect(printed).toContain("unknown option '--token'");
    expect(printed).not.toContain("made-up");
    expect(printed).not.toContain("line");
  });

  test("a value attached to a short option is dropped", async () => {
    const printed = await printedFor(["credentials", "add", `-t${VALUE}`]);

    expect(printed).toContain("unknown option '-t'");
    expect(printed).not.toContain("made-up");
  });

  // The parser compares the whole argument, so it rarely suggests after a long
  // value; a line that follows the quoted argument must still survive.
  test("a suggestion after the name is kept", () => {
    const text = `error: unknown option '--jsno=${VALUE}'\n(Did you mean --json?)\n`;

    expect(redactParserError(text)).toBe(
      "error: unknown option '--jsno'\n(Did you mean --json?)\n"
    );
  });
});
