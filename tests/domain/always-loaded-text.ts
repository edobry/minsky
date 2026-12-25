/**
 * The always-loaded text, for the tests that look for a sentence in it. `CLAUDE.md` and `AGENTS.md`
 * hold the assembled rules while `compile.shortText` is off and the short text while it is on. The
 * short source is read in both positions, so what a test asks of it holds before the switch.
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

export const SHORT_TEXT_ON = await readShortTextSetting(REPO_ROOT, realFs);

/** The generated files that follow the setting. Cursor's files and the rule sources do not. */
const FOLLOWS_THE_SETTING = ["CLAUDE.md", "AGENTS.md"];

/** Whether `surface` holds the short text rather than the assembled rules. */
export const isShortText = (surface: string): boolean =>
  SHORT_TEXT_ON && FOLLOWS_THE_SETTING.includes(surface);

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
