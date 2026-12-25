/**
 * The one way this repository reads and writes front matter (mt#6372). YAML only.
 *
 * `gray-matter` picks its parser by the name after the opening `---`, and ships one that evaluates
 * the block as JavaScript. A file that is read for its metadata must not be able to run, so this
 * module refuses every name that is not YAML before the package parses anything, and also replaces
 * the package's other engines with one that throws.
 *
 * `eslint-rules/no-direct-front-matter-import.js` refuses an import of the package anywhere else.
 */

import matter from "gray-matter";
import { safeTruncate } from "@minsky/shared/safe-truncate";

const OPENING = "---";
const YAML_NAMES: ReadonlySet<string> = new Set(["yaml", "yml"]);
/** How much of a refused name an error message repeats: it is the rest of the file's first line. */
const NAME_SHOWN_CHARS = 40;

/** A file whose front matter is not YAML. Readers that leave a broken file out must not leave this out. */
export class FrontMatterRefusedError extends Error {
  constructor(
    readonly source: string,
    readonly language: string
  ) {
    super(
      `Only YAML front matter is read, and ${source} names the language ` +
        `"${safeTruncate(language, NAME_SHOWN_CHARS, "head")}". ` +
        `Open its front matter with "---" alone.`
    );
    this.name = "FrontMatterRefusedError";
  }
}

function refuseEngine(): never {
  throw new Error("Only YAML front matter is read: an engine that is not YAML was asked for");
}

const REFUSED_ENGINE = { parse: refuseEngine, stringify: refuseEngine };

/**
 * The options of every call into the package. They replace the engines it ships beside YAML (it
 * resolves `js` to `javascript`), and passing any options also turns off its cache by content,
 * which returns an unparsed result on the second read of malformed YAML.
 */
export const FRONT_MATTER_OPTIONS = {
  engines: { javascript: REFUSED_ENGINE, json: REFUSED_ENGINE },
};

/** The name after the opening delimiter, found the way the package finds it. */
function namedLanguage(text: string): string {
  const read = text.startsWith("\uFEFF") ? text.slice(1) : text;
  // A fourth dash makes the line a horizontal rule, not an opening delimiter.
  if (!read.startsWith(OPENING) || read.charAt(OPENING.length) === "-") return "";
  return matter.language(read.slice(OPENING.length), FRONT_MATTER_OPTIONS).name;
}

/**
 * Split `text` into its YAML front matter and its content.
 *
 * `source` names what is being read, a path where there is one. Throws `FrontMatterRefusedError`
 * for any other language, and the YAML parser's own error for YAML that does not parse.
 */
export function parseFrontMatter(text: string, source: string): matter.GrayMatterFile<string> {
  const language = namedLanguage(text);
  if (language !== "" && !YAML_NAMES.has(language.toLowerCase())) {
    throw new FrontMatterRefusedError(source, language);
  }
  return matter(text, FRONT_MATTER_OPTIONS);
}

/**
 * Put `data` in front of `body` as YAML front matter. The package would parse a string body with
 * its own defaults first, so the body is parsed here and handed over already read.
 */
export function stringifyFrontMatter(body: string, data: object, source: string): string {
  return matter.stringify(parseFrontMatter(body, source), data, FRONT_MATTER_OPTIONS);
}
