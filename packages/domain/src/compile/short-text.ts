/**
 * The short always-loaded text: the `compile.shortText` setting that selects it, and the assembly
 * of one platform's text from the marked parts of one committed source. The rules that leave the
 * always-loaded text and get file scopes instead are in `short-text-scopes.ts`.
 */

import path from "path";
import { MONOLITHIC_GENERATED_BANNER } from "../rules/compile/banner-constants";
import { getErrorMessage } from "../errors/index";
import { readProjectConfig } from "./declared-targets";
import type { MinskyCompileFsDeps } from "./types";

export const SHORT_TEXT_SOURCE = ".minsky/rules/always-loaded/short.md";

/** What Codex reads of an `AGENTS.md` by default. Both platforms' texts are held below it. */
export const SHORT_TEXT_MAX_BYTES = 32_768;

/** The parts of the source, in the order they must appear. `BASE` is common to the platforms. */
const PARTS = ["BASE", "CLAUDE", "CODEX", "ANTIGRAVITY"] as const;
type Part = (typeof PARTS)[number];

/** A source may do without this part, so a project that never had it still compiles. */
const OPTIONAL_PART: Part = "ANTIGRAVITY";

const PLATFORM_PART = { claude: "CLAUDE", codex: "CODEX" } as const;

export type ShortTextPlatform = keyof typeof PLATFORM_PART;

type ShortTextMode = boolean | "codex";

function shortTextMode(parsed: unknown): ShortTextMode {
  const value = (parsed as { compile?: { shortText?: unknown } } | null)?.compile?.shortText;
  if (value === undefined) return false;
  if (typeof value === "boolean" || value === "codex") return value;
  throw new Error(
    "compile.shortText in .minsky/config.yaml must be true or false for both guides, " +
      'or "codex" for AGENTS.md only.'
  );
}

function selected(mode: ShortTextMode, platform: ShortTextPlatform = "claude"): boolean {
  return mode === true || mode === platform;
}

/** Whether this platform gets the short guide. Unqualified reads retain Claude's behavior. */
export function shortTextSetting(parsed: unknown, platform?: ShortTextPlatform): boolean {
  return selected(shortTextMode(parsed), platform);
}

export type ReadShortTextSetting = (
  workspacePath: string,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile">,
  platform?: ShortTextPlatform
) => Promise<boolean>;

/**
 * `compile.shortText` from the committed `.minsky/config.yaml`. An absent setting is off.
 *
 * A config that cannot be read or parsed counts as off, so that a project without the key has no
 * new way to fail here. A bare compile and the commit step refuse such a config on their own
 * (`readDeclaredCompileTargets`).
 */
export async function readShortTextMode(
  workspacePath: string,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile">
): Promise<ShortTextMode> {
  let parsed: unknown;
  try {
    parsed = await readProjectConfig(workspacePath, fsDeps);
  } catch {
    // intentional-swallow: see above; off is today's output.
    return false;
  }
  return shortTextMode(parsed);
}

export const readShortTextSetting: ReadShortTextSetting = async (workspacePath, fsDeps, platform) =>
  selected(await readShortTextMode(workspacePath, fsDeps), platform);

/** The lines of each part, without the marker lines. Throws on any fault in the markers. */
function parseShortText(source: string): Record<Part, string> {
  const fault = (what: string): Error => new Error(`${SHORT_TEXT_SOURCE}: ${what}`);
  const lines = source.split("\n");
  const markersOf = (part: Part) => [`<!-- ${part} START -->`, `<!-- ${part} END -->`];
  const expected = PARTS.filter(
    (part) => part !== OPTIONAL_PART || markersOf(part).some((marker) => lines.includes(marker))
  );
  const markers = expected.flatMap(markersOf);

  const positions = markers.map((marker) => {
    const found = lines.flatMap((line, index) => (line === marker ? [index] : []));
    const [position] = found;
    if (position === undefined) throw fault(`the marker line "${marker}" is missing`);
    if (found.length > 1) throw fault(`the marker line "${marker}" appears ${found.length} times`);
    return position;
  });
  positions.forEach((position, index) => {
    if (index > 0 && position < (positions[index - 1] as number)) {
      throw fault(`the marker line "${markers[index]}" is out of order`);
    }
  });

  const parts: Record<Part, string> = { BASE: "", CLAUDE: "", CODEX: "", ANTIGRAVITY: "" };
  const marked = new Set<number>();
  expected.forEach((part, index) => {
    const start = positions[2 * index] as number;
    const end = positions[2 * index + 1] as number;
    for (let line = start; line <= end; line++) marked.add(line);
    parts[part] = lines
      .slice(start + 1, end)
      .map((line) => `${line}\n`)
      .join("");
  });

  // Text outside the parts would be in neither platform's output, with nothing saying so.
  const loose = lines.findIndex((line, index) => !marked.has(index) && line.trim() !== "");
  if (loose >= 0) throw fault(`line ${loose + 1} is outside the marked parts`);

  return parts;
}

/**
 * One platform's text: the generated-file banner, a blank line, the common part, the platform's
 * own. The banner is what lets a later compile overwrite the file (`monolithic-ownership.ts`).
 */
export function assembleShortText(source: string, platform: ShortTextPlatform): string {
  const parts = parseShortText(source);
  return `${MONOLITHIC_GENERATED_BANNER}\n\n${parts.BASE}${parts[PLATFORM_PART[platform]]}`;
}

async function readShortTextSource(
  workspacePath: string,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile">
): Promise<string> {
  try {
    return String(await fsDeps.readFile(path.join(workspacePath, SHORT_TEXT_SOURCE), "utf-8"));
  } catch (error) {
    throw new Error(`${SHORT_TEXT_SOURCE} could not be read: ${getErrorMessage(error)}`, {
      cause: error,
    });
  }
}

/** {@link assembleShortText} over the workspace's source file. */
export async function loadShortText(
  workspacePath: string,
  platform: ShortTextPlatform,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile">
): Promise<string> {
  return assembleShortText(await readShortTextSource(workspacePath, fsDeps), platform);
}

/**
 * The common part and Antigravity's own, without a banner. `compile.shortText` does not decide about
 * it: Antigravity reads no file that could hold the long text.
 */
export async function loadAntigravityShortText(
  workspacePath: string,
  fsDeps: Pick<MinskyCompileFsDeps, "readFile">
): Promise<string> {
  const parts = parseShortText(await readShortTextSource(workspacePath, fsDeps));
  return `${parts.BASE}${parts.ANTIGRAVITY}`;
}
