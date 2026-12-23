#!/usr/bin/env bun
/**
 * Writes the names of Minsky's MCP tools into `.minsky/hooks/types.ts`.
 *
 * The hooks need the list to recognize a Minsky tool under any server name. `types.ts` is also
 * installed into other projects, where it can import nothing but Node modules and its neighbours
 * (`.minsky/hooks/SPEC.md`, "Import policy"), so the list is copied into it. The source is
 * `packages/shared/src/tool-effect.ts`; its coverage test compares that with the command registry
 * and the MCP-only tools. `.minsky/hooks/types.test.ts` fails when the copy is out of date.
 *
 * Usage: bun scripts/generate-hook-tool-names.ts, then compile the hooks.
 */

import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { KNOWN_UNCLASSIFIED, MCP_COMMAND_EFFECTS } from "@minsky/shared/tool-effect";

const TARGET = join(import.meta.dir, "..", ".minsky", "hooks", "types.ts");
const LIST = /(const MINSKY_TOOL_NAME_LIST = `\n)[^`]*(`;)/;
const LINE_WIDTH = 100;

/** Every Minsky MCP tool as clients see it, with underscores for the dots of its id. */
export function minskyToolNames(): string[] {
  return [...Object.keys(MCP_COMMAND_EFFECTS), ...KNOWN_UNCLASSIFIED]
    .map((id) => id.replace(/\./g, "_"))
    .sort();
}

/** One group per first word of the name, so that a new tool changes only its own group. */
function renderList(names: string[]): string {
  const groups = Map.groupBy(names, (name) => name.split("_")[0]);
  const lines: string[] = [];
  for (const group of groups.values()) {
    let line = "";
    for (const name of group) {
      if (line !== "" && line.length + 1 + name.length > LINE_WIDTH) {
        lines.push(line);
        line = "";
      }
      line = line === "" ? name : `${line} ${name}`;
    }
    lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}

/** `source` with an up-to-date list. */
export function withToolNameList(source: string): string {
  if (!LIST.test(source)) throw new Error("MINSKY_TOOL_NAME_LIST not found in the hooks' types.ts");
  return source.replace(LIST, (_match, start, end) => {
    return `${start}${renderList(minskyToolNames())}${end}`;
  });
}

if (import.meta.main) {
  const source = readFileSync(TARGET, "utf8") as string;
  const updated = withToolNameList(source);
  if (updated === source) {
    console.log(`${TARGET} is up to date.`);
  } else {
    writeFileSync(TARGET, updated);
    console.log(`Updated ${TARGET}. Now compile the hooks.`);
  }
}
