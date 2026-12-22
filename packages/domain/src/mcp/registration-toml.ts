/**
 * Registering into Codex's and OpenHands' TOML settings by editing only
 * Minsky's own entry (mt#5163).
 *
 * Every edit is checked: the new text is parsed and compared with the old
 * settings plus the intended change. Any other difference, or any layout this
 * cannot edit, is refused rather than guessed at.
 */

import {
  LEGACY_ENTRY_NAME,
  MINSKY_ENTRY_NAME,
  isOwnEntry,
  isPlainObject,
  planRegistration,
  type RegistrationPlan,
  type ServerEntry,
} from "./registration-entry";
import { UnsafeSettingsError, type SettingsEdit } from "./registration-json";
import {
  appendBlock,
  applyEdits,
  arraySpans,
  scanToml,
  tomlKey,
  tomlValue,
  type TextEdit,
  type TomlStatement,
} from "./toml-text";

type Header = Extract<TomlStatement, { kind: "header" }>;
type KeyValue = Extract<TomlStatement, { kind: "keyval" }>;

/** One `[table]` with the statements under it. */
interface Section {
  header: Header;
  body: KeyValue[];
}

const CODEX_ROOT = "mcp_servers";
const STDIO_KEY = "stdio_servers";
const HTTP_KEY = "shttp_servers";

function parseToml(text: string, what: string): Record<string, unknown> {
  try {
    return Bun.TOML.parse(text) as Record<string, unknown>;
  } catch {
    // intentional-swallow: the parser's message can quote the file, which may
    // hold credentials; the replacement says what is wrong without it.
    throw new UnsafeSettingsError(what);
  }
}

function assertOnlyIntendedChange(text: string, expected: Record<string, unknown>): void {
  const actual = parseToml(text, "the edited settings would not be valid TOML");
  if (!Bun.deepEquals(actual, expected)) {
    throw new UnsafeSettingsError("editing it would have changed more than Minsky's own entry");
  }
}

function sections(statements: TomlStatement[]): Section[] {
  const out: Section[] = [];
  for (const statement of statements) {
    if (statement.kind === "header") out.push({ header: statement, body: [] });
    else out.at(-1)?.body.push(statement);
  }
  return out;
}

/** Index just past the last statement of a section, its newline included. */
function sectionEnd(text: string, section: Section): number {
  const last = section.body.at(-1) ?? section.header;
  return Math.min(last.end + 1, text.length);
}

/** Delete a section and one blank line after it; comments around it stay. */
function removal(text: string, section: Section): TextEdit {
  let end = sectionEnd(text, section);
  const blank = /[ \t]*\r?\n/y;
  blank.lastIndex = end;
  if (blank.test(text)) end = blank.lastIndex;
  return { start: section.header.start, end, text: "" };
}

/** Edits that make one server's sections hold `target` instead of `source`. */
function updateSections(
  text: string,
  own: Section[],
  source: ServerEntry,
  target: ServerEntry
): TextEdit[] {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const root = own.find((s) => s.header.path.length === 2);
  if (!root) throw new UnsafeSettingsError("Minsky's entry has no table of its own to edit");
  const edits: TextEdit[] = [];
  const inserted: string[] = [];

  const replaceStatement = (statement: KeyValue, line: string) => {
    const carriage = text[statement.end - 1] === "\r" ? 1 : 0;
    edits.push({ start: statement.start, end: statement.end - carriage, text: line });
  };

  if (JSON.stringify(source["args"]) !== JSON.stringify(target["args"])) {
    const line = `args = ${tomlValue(target["args"])}`;
    const args = root.body.find((s) => s.path.join(".") === "args");
    if (args) replaceStatement(args, line);
    else inserted.push(line);
  }

  const before = isPlainObject(source["env"]) ? source["env"] : {};
  const after = isPlainObject(target["env"]) ? target["env"] : {};
  const added = Object.entries(after).filter(([key]) => !(key in before));
  if (added.length > 0) {
    const lines = added.map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`);
    const table = own.find((s) => s.header.path.slice(2).join(".") === "env");
    const inline = root.body.find((s) => s.path.join(".") === "env");
    if (table) {
      const at = sectionEnd(text, table);
      const lead = text[at - 1] === "\n" ? "" : eol;
      edits.push({ start: at, end: at, text: `${lead}${lines.join(eol)}${eol}` });
    } else if (inline) {
      replaceStatement(inline, `env = ${tomlValue(after)}`);
    } else if (root.body.some((s) => s.path[0] === "env")) {
      inserted.push(...lines.map((line) => `env.${line}`));
    } else {
      inserted.push(`env = ${tomlValue(after)}`);
    }
  }

  if (inserted.length > 0) {
    const at = Math.min(root.header.end + 1, text.length);
    const lead = text[at - 1] === "\n" ? "" : eol;
    edits.push({ start: at, end: at, text: `${lead}${inserted.join(eol)}${eol}` });
  }
  return edits;
}

/** The same header, naming `minsky` instead of `minsky-server`. */
function renameHeader(text: string, header: Header): TextEdit {
  const line = text.slice(header.start, header.end);
  const indent = /^\s*/.exec(line)?.[0] ?? "";
  const trailing = /\]([ \t]*(?:#.*)?\r?)$/.exec(line)?.[1] ?? "";
  const path = [CODEX_ROOT, MINSKY_ENTRY_NAME, ...header.path.slice(2)].map(tomlKey).join(".");
  return { start: header.start, end: header.end, text: `${indent}[${path}]${trailing}` };
}

export function editCodexSettings(
  existing: string,
  desired: ServerEntry,
  overwrite: boolean
): SettingsEdit {
  const parsed = parseToml(existing, "it is not valid TOML");
  const servers = parsed[CODEX_ROOT] ?? {};
  if (!isPlainObject(servers)) throw new UnsafeSettingsError(`"${CODEX_ROOT}" is not a table`);

  const plan = planRegistration(servers, desired, overwrite);
  if (!plan.entry) return { plan };
  const entry = plan.entry;

  const all = sections(scanToml(existing));
  const sectionsOf = (name: string): Section[] => {
    const found = all.filter(
      (s) => !s.header.array && s.header.path[0] === CODEX_ROOT && s.header.path[1] === name
    );
    if (Object.hasOwn(servers, name) && !found.some((s) => s.header.path.length === 2)) {
      throw new UnsafeSettingsError(
        `the "${name}" entry is not written as a [${CODEX_ROOT}.${name}] table`
      );
    }
    return found;
  };

  const current = sectionsOf(MINSKY_ENTRY_NAME);
  const legacy = plan.removeLegacy ? sectionsOf(LEGACY_ENTRY_NAME) : [];
  const own = servers[MINSKY_ENTRY_NAME];
  const block = `[${CODEX_ROOT}.${MINSKY_ENTRY_NAME}]\n${Object.entries(entry)
    .map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}\n`)
    .join("")}`;

  const edits: TextEdit[] = [];
  let append = false;
  if (isOwnEntry(own)) {
    edits.push(...updateSections(existing, current, own, entry));
    edits.push(...legacy.map((s) => removal(existing, s)));
  } else if (plan.removeLegacy) {
    // Renaming in place keeps the old section's env, comments and settings.
    edits.push(...current.map((s) => removal(existing, s)));
    edits.push(...legacy.map((s) => renameHeader(existing, s.header)));
    edits.push(
      ...updateSections(existing, legacy, servers[LEGACY_ENTRY_NAME] as ServerEntry, entry)
    );
  } else if (current.length > 0) {
    // `--overwrite` of a `minsky` entry that was not Minsky's: put ours there.
    const [first, ...rest] = current.map((s) => removal(existing, s));
    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    if (first) edits.push({ ...first, text: block.replace(/\n/g, eol) + eol }, ...rest);
  } else {
    append = true;
  }

  let text = applyEdits(existing, edits);
  if (append) text = appendBlock(text, block);

  const nextServers: Record<string, unknown> = { ...servers, [MINSKY_ENTRY_NAME]: entry };
  if (plan.removeLegacy) delete nextServers[LEGACY_ENTRY_NAME];
  assertOnlyIntendedChange(text, { ...parsed, [CODEX_ROOT]: nextServers });
  return { plan, text };
}

/** A change to one array: element index to new value, or `undefined` to drop it. */
interface ArrayChange {
  replace: Map<number, unknown>;
  append: unknown[];
}

function changedArray(values: unknown[], change: ArrayChange): unknown[] {
  return [
    ...values.flatMap((value, i) => {
      if (!change.replace.has(i)) return [value];
      const next = change.replace.get(i);
      return next === undefined ? [] : [next];
    }),
    ...change.append,
  ];
}

/** Text edits for one `[mcp]` array, leaving other elements and comments alone. */
function arrayEdits(
  text: string,
  mcp: Section,
  key: string,
  values: unknown[] | undefined,
  change: ArrayChange
): TextEdit[] {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (values === undefined) {
    const at = Math.min(mcp.header.end + 1, text.length);
    const lead = text[at - 1] === "\n" ? "" : eol;
    const items = change.append.map((v) => `  ${tomlValue(v)}`).join(`,${eol}`);
    return [{ start: at, end: at, text: `${lead}${key} = [${eol}${items}${eol}]${eol}` }];
  }

  const statement = mcp.body.find((s) => s.path.join(".") === key);
  const found = statement ? arraySpans(text, statement.valueAt) : undefined;
  if (!found || found.spans.length !== values.length) {
    throw new UnsafeSettingsError(`"${key}" is not written as an array under [mcp]`);
  }

  const edits: TextEdit[] = [];
  for (const [index, next] of change.replace) {
    const span = found.spans[index];
    if (!span) continue;
    if (next !== undefined) {
      edits.push({ ...span, text: tomlValue(next) });
      continue;
    }
    // Drop the element, its comma, and the line if nothing else is left on it.
    let { start, end } = span;
    const comma = /[ \t]*,/y;
    comma.lastIndex = end;
    if (comma.test(text)) end = comma.lastIndex;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const rest = /[ \t]*\r?\n/y;
    rest.lastIndex = end;
    if (text.slice(lineStart, start).trim() === "" && rest.test(text)) {
      start = lineStart;
      end = rest.lastIndex;
    }
    edits.push({ start, end, text: "" });
  }

  if (change.append.length > 0) {
    const last = found.spans.at(-1);
    if (last && !/^(?:\s|#[^\n]*\n)*,/.test(text.slice(last.end, found.close))) {
      edits.push({ start: last.end, end: last.end, text: "," });
    }
    const lineStart = text.lastIndexOf("\n", found.close - 1) + 1;
    const ownLine = text.slice(lineStart, found.close).trim() === "";
    const items = change.append.map((v) => `  ${tomlValue(v)}`).join(`,${eol}`);
    edits.push(
      ownLine
        ? { start: lineStart, end: lineStart, text: `${items}${eol}` }
        : { start: found.close, end: found.close, text: `${eol}${items}${eol}` }
    );
  }
  return edits;
}

/** Apply array changes under `[mcp]`, creating the table when there is none. */
function editMcpTable(
  existing: string,
  parsed: Record<string, unknown>,
  changes: Array<[string, ArrayChange]>
): string {
  const mcp = isPlainObject(parsed["mcp"]) ? parsed["mcp"] : {};
  const header = sections(scanToml(existing)).find(
    (s) => !s.header.array && s.header.path.join(".") === "mcp"
  );

  const nextMcp: Record<string, unknown> = { ...mcp };
  for (const [key, change] of changes) {
    nextMcp[key] = changedArray((mcp[key] ?? []) as unknown[], change);
  }

  let text: string;
  if (header) {
    text = applyEdits(
      existing,
      changes.flatMap(([key, change]) =>
        arrayEdits(existing, header, key, mcp[key] as unknown[] | undefined, change)
      )
    );
  } else {
    const lines = changes
      .filter(([, change]) => change.append.length > 0)
      .map(
        ([key, change]) =>
          `${key} = [\n${change.append.map((v) => `  ${tomlValue(v)}`).join(",\n")}\n]\n`
      );
    text = appendBlock(existing, `[mcp]\n${lines.join("")}`);
  }

  assertOnlyIntendedChange(text, { ...parsed, mcp: nextMcp });
  return text;
}

function readArray(mcp: Record<string, unknown>, key: string): unknown[] {
  const value = mcp[key] ?? [];
  if (!Array.isArray(value)) throw new UnsafeSettingsError(`"mcp.${key}" is not an array`);
  return value;
}

const nameOf = (value: unknown): string | undefined =>
  isPlainObject(value) && typeof value["name"] === "string" ? value["name"] : undefined;

/** Register an HTTP endpoint, which OpenHands lists by URL with no name. */
function editOpenHandsHttp(
  existing: string,
  parsed: Record<string, unknown>,
  url: string,
  stdio: unknown[],
  http: unknown[]
): SettingsEdit {
  const plan = (outcome: RegistrationPlan["outcome"], detail: string): RegistrationPlan => ({
    outcome,
    name: MINSKY_ENTRY_NAME,
    removeLegacy: false,
    detail,
  });
  if (http.some((v) => v === url || (isPlainObject(v) && v["url"] === url))) {
    return { plan: plan("already-registered", `already registered at ${url}; nothing written.`) };
  }

  const own = [...stdio.entries()].filter(([, v]) => {
    const name = nameOf(v);
    return (name === MINSKY_ENTRY_NAME || name === LEGACY_ENTRY_NAME) && isOwnEntry(v);
  });
  const hasEnv = own.some(([, v]) => {
    const env = (v as ServerEntry)["env"];
    return isPlainObject(env) && Object.keys(env).length > 0;
  });
  if (hasEnv) {
    return {
      plan: plan(
        "left-alone",
        `Minsky's stdio entry has "env" settings an HTTP entry cannot carry, so nothing was ` +
          `written. Remove that entry and re-run to register over HTTP.`
      ),
    };
  }

  const changes: Array<[string, ArrayChange]> = [
    [HTTP_KEY, { replace: new Map(), append: [{ url }] }],
  ];
  if (own.length > 0) {
    changes.push([STDIO_KEY, { replace: new Map(own.map(([i]) => [i, undefined])), append: [] }]);
  }
  const text = editMcpTable(existing, parsed, changes);
  return {
    plan:
      own.length > 0
        ? plan("replaced", `replaced Minsky's stdio entry with the HTTP endpoint ${url}.`)
        : plan("added", `added the HTTP endpoint ${url}.`),
    text,
  };
}

export function editOpenHandsSettings(
  existing: string,
  generated: string,
  overwrite: boolean
): SettingsEdit {
  const parsed = parseToml(existing, "it is not valid TOML");
  if (parsed["mcp"] !== undefined && !isPlainObject(parsed["mcp"])) {
    throw new UnsafeSettingsError(`"mcp" is not a table`);
  }
  const mcp = isPlainObject(parsed["mcp"]) ? parsed["mcp"] : {};
  const stdio = readArray(mcp, STDIO_KEY);
  const wanted = (Bun.TOML.parse(generated) as { mcp: Record<string, unknown[]> }).mcp;

  const endpoint = wanted[HTTP_KEY]?.[0];
  if (isPlainObject(endpoint)) {
    return editOpenHandsHttp(
      existing,
      parsed,
      String(endpoint["url"]),
      stdio,
      readArray(mcp, HTTP_KEY)
    );
  }

  const { name: _name, ...desired } = (wanted[STDIO_KEY]?.[0] ?? {}) as ServerEntry;
  const named = Object.fromEntries(
    stdio.map((value, i) => [nameOf(value) ?? `unnamed entry ${i + 1}`, value])
  );
  const plan = planRegistration(named, desired, overwrite);
  if (!plan.entry) return { plan };

  const { name: _previous, ...settings } = plan.entry;
  const element = { name: MINSKY_ENTRY_NAME, ...settings };
  const current = stdio.findIndex((v) => nameOf(v) === MINSKY_ENTRY_NAME);
  const replace = new Map<number, unknown>();
  if (plan.removeLegacy) {
    stdio.forEach((v, i) => {
      if (nameOf(v) === LEGACY_ENTRY_NAME && isOwnEntry(v)) replace.set(i, undefined);
    });
  }
  // The new entry takes the old `minsky` entry's place, else the renamed one's.
  const slot = current >= 0 ? current : [...replace.keys()][0];
  if (slot !== undefined) replace.set(slot, element);

  const text = editMcpTable(existing, parsed, [
    [STDIO_KEY, { replace, append: slot === undefined ? [element] : [] }],
  ]);
  return { plan, text };
}
