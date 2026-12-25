/**
 * Two lists a check can be on without being a command of its own in a client's
 * settings: the table of a guard dispatcher, and the steps of the pre-commit
 * pipeline.
 *
 * Both are read from the text of the file that holds the list, each time. No
 * copy of either list is kept here, so a guard added to or taken out of a table
 * is seen without a change to this module. The text is read as written by the
 * formatter: one property per line, a closing brace on its own line. Nothing here
 * reads a disk or runs the files; callers pass a reader.
 */

import { posix } from "path";

/** The text of a project file by project-relative path, or null when there is none. */
export type ReadProjectFile = (path: string) => string | null;

/** The file beside a dispatcher's script that holds its table. */
export const DISPATCHER_TABLE_FILE = "registry.ts";
/** The name of the table in that file. */
export const DISPATCHER_TABLE_NAME = "GUARD_REGISTRY";

/** One guard as a dispatcher's table registers it. */
export interface TableEntry {
  name: string;
  /** The event whose dispatcher loads the guard, e.g. "PreToolUse". */
  event: string;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The text between the brackets of `const <name> ... = [ ... ]` at the top level of a file. */
function listBody(text: string, name: string): string | null {
  const start = new RegExp(`^(?:export )?const ${name}\\b[^=\\n]*=\\s*\\[`, "m").exec(text);
  if (!start) return null;
  const rest = text.slice(start.index + start[0].length);
  const end = /^\]/m.exec(rest);
  return end ? rest.slice(0, end.index) : rest;
}

/**
 * The registrations written in a list body: every object literal that has both a
 * `name` and an `event` among its own properties, in either order.
 */
function entriesIn(body: string): TableEntry[] {
  const lines = body.split(/\r?\n/);
  const entries: TableEntry[] = [];
  lines.forEach((line, at) => {
    const named = /^([ \t]+)name:\s*"([^"]+)",?\s*$/.exec(line);
    if (!named) return;
    const indent = named[1] ?? "";
    const outside = (other: string): boolean =>
      other.trim() !== "" && indentOf(other) < indent.length;
    // The object's own properties: the lines at this indentation, back to the
    // line that opens the object and on to the line that closes it.
    let first = at;
    while (first > 0 && !outside(lines[first - 1] ?? "")) first -= 1;
    let last = at;
    while (last < lines.length - 1 && !outside(lines[last + 1] ?? "")) last += 1;
    for (const own of lines.slice(first, last + 1)) {
      const event = /^([ \t]+)event:\s*"([^"]+)",?\s*$/.exec(own);
      if (event && event[1] === indent) {
        entries.push({ name: named[2] ?? "", event: event[2] ?? "" });
        return;
      }
    }
  });
  return entries;
}

/** The file a name is imported from in a module, for an import from a relative path. */
function importedFrom(text: string, name: string, dir: string): string | null {
  const found = new RegExp(
    `import\\s*(?:type\\s*)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*"(\\.[^"]+)"`
  ).exec(text);
  if (!found?.[1]) return null;
  const file = posix.join(dir, found[1]);
  return /\.[cm]?[jt]s$/.test(file) ? file : `${file}.ts`;
}

/**
 * The guards a dispatcher's table registers, read from the table file in the
 * folder of the dispatcher's script: the registrations written in the table and
 * those of every list the table spreads in. A list that is written down but not
 * spread into the table is not part of it.
 *
 * Null when the table cannot be read whole: the folder has no table file, or a
 * list the table spreads in is imported from a file that is not there or does
 * not hold that list (`unreadTableFiles` names which). A table read in part
 * would answer "does not name this guard" for every guard of the missing list.
 * Not compared: which tools a guard's matcher names, and whether the settings
 * send those tools to the dispatcher.
 */
export function dispatcherTable(read: ReadProjectFile, hooksDir: string): TableEntry[] | null {
  const table = readDispatcherTable(read, hooksDir);
  return table.unread.length > 0 ? null : table.entries;
}

/**
 * The files of a dispatcher's table that could not be read, by project-relative
 * path: the table file when it is not there, else each file a spread list is
 * imported from that is not there or does not hold the list. Empty when the
 * table was read whole.
 */
export function unreadTableFiles(read: ReadProjectFile, hooksDir: string): string[] {
  return readDispatcherTable(read, hooksDir).unread;
}

/**
 * What of a dispatcher's table could be read, and which of its files could not
 * (`unreadTableFiles`). A guard among `entries` is registered whatever is
 * unread; a guard that is not among them is known to be left out only when
 * `unread` is empty.
 */
export function readDispatcherTable(
  read: ReadProjectFile,
  hooksDir: string
): { entries: TableEntry[]; unread: string[] } {
  const tableFile = posix.join(hooksDir, DISPATCHER_TABLE_FILE);
  const text = read(tableFile);
  if (text === null) return { entries: [], unread: [tableFile] };
  const body = listBody(text, DISPATCHER_TABLE_NAME);
  if (body === null) return { entries: [], unread: [] };
  const spread = [...body.matchAll(/^[ \t]*\.\.\.(\w+),?[ \t]*$/gm)].map((match) => match[1] ?? "");
  const unread: string[] = [];
  const families = spread.flatMap((name) => {
    const file = importedFrom(text, name, hooksDir);
    // A list that is not imported from a relative path has no file to miss.
    if (file === null) return [];
    const family = read(file);
    const list = family === null ? null : listBody(family, name);
    if (list === null) unread.push(file);
    return entriesIn(list ?? "");
  });
  return { entries: [...families, ...entriesIn(body)], unread: [...new Set(unread)] };
}

/**
 * The names the pre-commit pipeline gives its steps, in the order they are
 * written, read from the calls that run a step under a name. Null when the
 * pipeline file is not there. Not checked: that git is set up to run the pipeline.
 */
export function pipelineSteps(read: ReadProjectFile, pipelineFile: string): string[] | null {
  const text = read(pipelineFile);
  if (text === null) return null;
  return [...text.matchAll(/\binstrumented\(\s*"([^"]+)"/g)].map((match) => match[1] ?? "");
}
