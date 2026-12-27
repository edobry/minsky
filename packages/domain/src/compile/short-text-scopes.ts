/**
 * The file scopes of the rules that leave the always-loaded text when the short text is on. The
 * list sits beside the short source and is applied to the loaded rules in memory, so no rule file
 * changes and switching off restores the output as it was.
 */

import path from "path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { getErrorMessage } from "../errors/index";
import { parseGlobsField } from "../rules/glob-matcher";
import type { Rule } from "../rules/types";
import type { MinskyCompileFsDeps } from "./types";

export const SHORT_TEXT_SCOPES = ".minsky/rules/always-loaded/switch.yaml";

/** Rule id to the globs that rule gets. */
export type ShortTextScopes = Record<string, string[]>;

const listSchema = z.strictObject({
  scopes: z.record(z.string(), z.array(z.string().min(1)).min(1)),
});

export function parseShortTextScopes(source: string): ShortTextScopes {
  return listSchema.parse(parseYaml(source)).scopes;
}

/** The committed list. Throws, naming the file, when it is missing or not a list of scopes. */
export async function loadShortTextScopes(
  workspacePath: string,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile">
): Promise<ShortTextScopes> {
  try {
    const file = path.join(workspacePath, SHORT_TEXT_SCOPES);
    return parseShortTextScopes(String(await fsDeps.readFile(file, "utf-8")));
  } catch (error) {
    throw new Error(`${SHORT_TEXT_SCOPES} could not be read: ${getErrorMessage(error)}`, {
      cause: error,
    });
  }
}

/**
 * The rules with each listed one made file-scoped: the globs it has, then the listed ones.
 *
 * Throws on a listed name that is no rule's id: the short text has already replaced that rule, so
 * passing over it would leave it nowhere. `unreadable` names the sources that exist and could not be
 * loaded; those are reported as broken by the target, not here as unknown.
 */
export function applyShortTextScopes(
  rules: Rule[],
  scopes: ShortTextScopes,
  unreadable: readonly string[] = []
): Rule[] {
  const known = new Set([...rules.map((rule) => rule.id), ...unreadable]);
  const unknown = Object.keys(scopes).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    const names = unknown.map((id) => `"${id}"`).join(", ");
    throw new Error(
      `${SHORT_TEXT_SCOPES} lists ${names}, but no rule under .minsky/rules/ has that name. ` +
        `Correct the list, or restore the rule.`
    );
  }
  return rules.map((rule) => {
    const added = Object.hasOwn(scopes, rule.id) ? scopes[rule.id] : undefined;
    if (!added) return rule;
    // A rule's `globs` can be a string at run time, whatever its type says (see rule-loader.ts).
    const globs = [...new Set([...parseGlobsField(rule.globs), ...added])];
    return { ...rule, alwaysApply: false, globs };
  });
}

/**
 * Generated files of listed rules that the compile no longer expects: what switching off leaves
 * until a compile writes again. Only listed rules, and only files with the generated banner.
 *
 * A project without a readable list has no such files to report, so that the check gains no new
 * way to fail there. With the setting on, a broken list has already stopped the compile.
 */
export async function findLeftoverScopedFiles(
  expected: readonly string[],
  output: { dir: string; banner: string },
  workspacePath: string,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile">
): Promise<string[]> {
  let scopes: ShortTextScopes;
  try {
    scopes = await loadShortTextScopes(workspacePath, fsDeps);
  } catch {
    // intentional-swallow: see above.
    return [];
  }
  const found: string[] = [];
  for (const id of Object.keys(scopes)) {
    const file = path.join(output.dir, `${id}.md`);
    if (expected.includes(file)) continue;
    try {
      if (String(await fsDeps.readFile(file, "utf-8")).includes(output.banner)) found.push(file);
    } catch {
      // intentional-swallow: no file, or one the compile's removal would not touch either.
    }
  }
  return found;
}
