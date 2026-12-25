/**
 * The parser quotes an argument it does not know whole, and the value joined to
 * it can be a secret, so only the option's name is printed.
 */
import type { Command } from "commander";

/** From the first quote to the last: a value can hold quotes and newlines. */
const UNKNOWN_OPTION = /unknown option '([\s\S]*)'/;

/** `--name=value` keeps `--name`; `-nvalue` keeps `-n`. */
function optionName(argument: string): string {
  return argument.startsWith("--") ? (argument.split(/[=\s]/, 1)[0] ?? "") : argument.slice(0, 2);
}

export function redactParserError(text: string): string {
  return text.replace(
    UNKNOWN_OPTION,
    (_quoted, argument: string) => `unknown option '${optionName(argument)}'`
  );
}

/**
 * Apply the redaction to a command and everything under it. A command attached
 * with `addCommand` takes no output settings from its parent, so each needs it.
 */
export function redactParserErrors(command: Command): void {
  command.configureOutput({ outputError: (text, write) => write(redactParserError(text)) });
  command.commands.forEach(redactParserErrors);
}
