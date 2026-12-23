/**
 * A boolean sent as text to an MCP tool (mt#5783, mt#6139).
 *
 * A client holding a tool definition that predates a parameter does not know
 * its type and sends a boolean as a string. Handlers that do not parse their
 * arguments read the string `"false"` as true. `CommandMapper.addCommand`
 * runs this for every tool, so the conversion happens once per call.
 */
import type { z } from "zod";
import { log } from "@minsky/shared/logger";
import { unwrappedZodType } from "../adapters/shared/bridges/parameter-mapper";
import { readBooleanText } from "./presence-claim-policy";

export type BooleanTextLog = (message: string, meta: { event: string; parameter: string }) => void;

const logConversion: BooleanTextLog = (message, meta) => log.info(message, meta);

/**
 * The parameters of an object shape that are declared as a plain boolean,
 * possibly optional, nullable or defaulted. A union is not one. A schema that
 * cannot be read is left out rather than thrown on.
 */
export function findBooleanParams(
  shape: Record<string, unknown> | undefined
): ReadonlyMap<string, z.ZodType> {
  const found = new Map<string, z.ZodType>();
  for (const [key, field] of Object.entries(shape ?? {})) {
    const schema = field as z.ZodType | undefined;
    if (typeof schema?.safeParse !== "function") continue;
    try {
      if (unwrappedZodType(schema) === "boolean") found.set(key, schema);
    } catch {
      // intentional-swallow: an unreadable schema means this parameter is not converted
    }
  }
  return found;
}

/**
 * Returns the arguments with `"true"` / `"false"` replaced by the boolean for
 * the given parameters. A schema that accepts the string (`z.coerce.boolean()`)
 * keeps it. With `refuseOtherText`, any other string that the schema rejects
 * throws, naming the tool and the parameter and never the value. Values that
 * are not strings are never touched.
 */
export function convertBooleanText(
  toolName: string,
  args: Record<string, unknown>,
  booleanParams: ReadonlyMap<string, z.ZodType>,
  options: { refuseOtherText: boolean; onConverted?: BooleanTextLog }
): Record<string, unknown> {
  let converted = args;
  for (const [key, schema] of booleanParams) {
    const value = args[key];
    if (typeof value !== "string") continue;

    const bool = readBooleanText(value);
    let convertible: boolean;
    try {
      if (schema.safeParse(value).success) continue;
      convertible = typeof bool === "boolean" && schema.safeParse(bool).success;
    } catch {
      // intentional-swallow: a schema that cannot validate synchronously is left alone
      continue;
    }

    if (convertible) {
      converted = { ...converted, [key]: bool };
      (options.onConverted ?? logConversion)("mcp.boolean_text_converted", {
        event: "mcp.boolean_text_converted",
        parameter: key,
      });
    } else if (options.refuseOtherText) {
      throw new Error(
        `Invalid value for parameter "${key}" of "${toolName}": expected a boolean ` +
          `(true or false, or exactly the text "true" or "false").`
      );
    }
  }
  return converted;
}
