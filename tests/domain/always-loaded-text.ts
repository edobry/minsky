/**
 * Check each guide against its own selection. The short source is checked on both platforms
 * even before either guide switches to it.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the tests that use this read the committed source
   and the generated files an agent loads; an injected fs would only assert something about itself. */

import { readFileSync } from "node:fs";
import realFs from "node:fs/promises";
import { join } from "node:path";
import {
  assembleShortText,
  readShortTextSetting,
  type ShortTextPlatform,
} from "../../packages/domain/src/compile/short-text";

const REPO_ROOT = join(import.meta.dir, "../..");

export const read = (relPath: string): string =>
  String(readFileSync(join(REPO_ROOT, relPath), "utf8"));

/** A rewrap must not fail a test; the wording stays pinned. */
export const flat = (text: string): string => text.replace(/\s+/g, " ");

export const missingFrom = (text: string, sentences: readonly string[]): string[] => {
  const whole = flat(text);
  return sentences.filter((sentence) => !whole.includes(flat(sentence)));
};

/** Only these two guides follow the setting. Cursor's files and the rule sources do not. */
const SHORT_BY_SURFACE = new Map<string, boolean>([
  ["CLAUDE.md", await readShortTextSetting(REPO_ROOT, realFs, "claude")],
  ["AGENTS.md", await readShortTextSetting(REPO_ROOT, realFs, "codex")],
]);

export const isShortText = (surface: string): boolean => SHORT_BY_SURFACE.get(surface) ?? false;

/** What `surface` has to hold: `short` where it is the short text, `long` everywhere else. */
export const expectedOn = (surface: string, long: string[], short: string[]): string[] =>
  isShortText(surface) ? short : long;

/** The short text as each platform would get it, whatever the setting says. */
export const SHORT_TEXTS: Array<[string, string]> = (
  ["claude", "codex"] satisfies ShortTextPlatform[]
).map((platform) => [
  `the short text for ${platform}`,
  assembleShortText(read("./.minsky/rules/always-loaded/short.md"), platform),
]);
