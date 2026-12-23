/**
 * Registering into a JSON settings file without changing anything but Minsky's
 * own entry (mt#5163).
 */

import {
  LEGACY_ENTRY_NAME,
  MINSKY_ENTRY_NAME,
  isPlainObject,
  planRegistration,
  type RegistrationPlan,
  type ServerEntry,
} from "./registration-entry";

/** The edit to make: `text` is absent when the file must stay as it is. */
export interface SettingsEdit {
  plan: RegistrationPlan;
  text?: string;
}

/** Why a settings file cannot be edited safely. Carries no file contents. */
export class UnsafeSettingsError extends Error {}

/**
 * Indentation of an existing JSON document, defaulting to 2.
 *
 * Re-serializing an operator-owned file with a different indent rewrites every
 * line of it (PR #3423 R1). Tabs are returned verbatim.
 */
export function detectJsonIndent(raw: string): string | number {
  const match = raw.match(/\n(\s+)"/);
  const indent = match?.[1];
  if (indent === undefined) return 2;
  if (indent.includes("\t")) return indent;
  return indent.length;
}

/** An integer too large for a JSON round trip would be silently rounded. */
function hasUnsafeInteger(raw: string): boolean {
  const tokens = raw.match(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g) ?? [];
  return tokens.some((t) => /^-?\d+$/.test(t) && !Number.isSafeInteger(Number(t)));
}

function parseSettings(body: string): Record<string, unknown> {
  if (body.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // intentional-swallow: the parser's message can quote the file, which may
    // hold credentials; the replacement says what is wrong without it.
    throw new UnsafeSettingsError("it is not plain JSON (comments and trailing commas count)");
  }
  if (!isPlainObject(parsed)) throw new UnsafeSettingsError("its top level is not an object");
  if (hasUnsafeInteger(body)) {
    throw new UnsafeSettingsError("it holds a number too large to rewrite without rounding");
  }
  return parsed;
}

export function editJsonSettings(
  existing: string,
  rootKey: string,
  desired: ServerEntry,
  overwrite: boolean
): SettingsEdit {
  const bom = existing.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = existing.slice(bom.length);
  const settings = parseSettings(body);
  const servers = settings[rootKey] ?? {};
  if (!isPlainObject(servers)) {
    throw new UnsafeSettingsError(`its "${rootKey}" value is not an object`);
  }

  const plan = planRegistration(servers, desired, overwrite);
  if (!plan.entry) return { plan };

  // Rebuild in the same order, so a rename stays where the old entry was.
  const hasCurrent = Object.hasOwn(servers, MINSKY_ENTRY_NAME);
  const next: Array<[string, unknown]> = [];
  for (const [name, value] of Object.entries(servers)) {
    if (name === MINSKY_ENTRY_NAME) {
      next.push([MINSKY_ENTRY_NAME, plan.entry]);
    } else if (name === LEGACY_ENTRY_NAME && plan.removeLegacy) {
      if (!hasCurrent) next.push([MINSKY_ENTRY_NAME, plan.entry]);
    } else {
      next.push([name, value]);
    }
  }
  if (!next.some(([name]) => name === MINSKY_ENTRY_NAME)) {
    next.push([MINSKY_ENTRY_NAME, plan.entry]);
  }
  settings[rootKey] = Object.fromEntries(next);

  let text = JSON.stringify(settings, undefined, detectJsonIndent(body));
  if (body.endsWith("\n")) text += "\n";
  if (body.includes("\r\n")) text = text.replace(/\n/g, "\r\n");
  return { plan, text: bom + text };
}
