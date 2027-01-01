/** What Python raises when a call leaves out arguments that have no default. */
import { pyRepr } from "./repr";
import { PyError } from "./values";

/** Names as Python lists them in a message: `'a'`, `'a' and 'b'`, `'a', 'b', and 'c'`. */
function listed(names: readonly string[]): string {
  const quoted = names.map(pyRepr);
  const last = quoted.pop() ?? "";
  if (quoted.length === 0) return last;
  return `${quoted.join(", ")}${quoted.length > 1 ? "," : ""} and ${last}`;
}

/** The TypeError for a call of `callable` without the arguments `missing`, one or more. */
export function pyMissingArguments(callable: string, missing: readonly string[]): PyError {
  const argument = missing.length === 1 ? "argument" : "arguments";
  return new PyError(
    "TypeError",
    `${callable}() missing ${missing.length} required positional ${argument}: ${listed(missing)}`
  );
}
