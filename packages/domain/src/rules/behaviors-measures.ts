/**
 * The two pointers from a behavior file to a benchmark: `scenarios`, the names
 * of the benchmark behaviors it is tested by, and `measured`, results written
 * down from runs. A scenario name is resolved against the benchmark's list; a
 * result is a record and is never checked against anything.
 *
 * The list is read as data. A project without it gets "not found", not a failure.
 */

/** The benchmark's behaviors, by path under the project root. */
export const SCENARIO_LIST = "evals/agent/comparison/behaviours.json";

export interface MeasuredResult {
  date: string;
  client: string;
  model: string;
  /** The name of the guide text the sessions had. */
  guide: string;
  passed: number;
  total: number;
  /** What was counted, in one line. */
  counted: string;
}

const MEASURED_FIELDS = ["date", "client", "model", "guide", "passed", "total", "counted"];

type Mapping = Record<string, unknown>;

/** The loader's readers, which refuse by naming the file. */
export interface FieldReaders {
  fail: (problem: string) => never;
  text: (value: unknown, where: string) => string;
  list: (value: unknown, where: string) => unknown[];
}

const isMapping = (value: unknown): value is Mapping =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function readScenarios(value: unknown, read: FieldReaders): string[] {
  if (value === undefined) return [];
  return read.list(value, "scenarios").map((name, i) => read.text(name, `scenarios[${i}]`));
}

/** A calendar day: `2026-02-30` has the shape and is none. */
function isDay(text: string): boolean {
  const time = new Date(`${text}T00:00:00Z`).getTime();
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
}

export function readMeasured(value: unknown, read: FieldReaders): MeasuredResult[] {
  if (value === undefined) return [];
  return read.list(value, "measured").map((result, i): MeasuredResult => {
    const where = `measured[${i}]`;
    if (!isMapping(result)) return read.fail(`${where} must be a mapping`);
    const stray = Object.keys(result).find((field) => !MEASURED_FIELDS.includes(field));
    if (stray !== undefined) {
      read.fail(`${where} has the unknown field "${stray}" (known: ${MEASURED_FIELDS.join(", ")})`);
    }
    const text = (field: string): string => read.text(result[field], `${where}.${field}`);
    const count = (field: string, least: number): number => {
      const number = result[field];
      return typeof number === "number" && Number.isInteger(number) && number >= least
        ? number
        : read.fail(`${where}.${field} must be a whole number of at least ${least}`);
    };
    const date = text("date");
    if (!isDay(date)) read.fail(`${where}.date must be a day that reads YYYY-MM-DD`);
    const counted = text("counted");
    if (counted.includes("\n")) read.fail(`${where}.counted must be one line of text`);
    const passed = count("passed", 0);
    const total = count("total", 1);
    if (passed > total) read.fail(`${where} has passed ${passed} above total ${total}`);
    return {
      date,
      client: text("client"),
      model: text("model"),
      guide: text("guide"),
      passed,
      total,
      counted,
    };
  });
}

export interface ScenarioStatus {
  label: string;
  file: string;
  found: boolean;
  detail: string;
}

interface Entry {
  name: string;
  quotes: string[];
}

/** The entries of the benchmark's list; null when the text is not such a list. */
function entriesOf(text: string): Entry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // intentional-swallow: a file that is not JSON is reported as "not a list"
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed.filter(isMapping).map((entry) => ({
    name: String(entry["name"]),
    quotes: (Array.isArray(entry["quotes"]) ? entry["quotes"] : [])
      .filter(isMapping)
      .map((quote) => String(quote["quote"])),
  }));
}

// The same sentence is quoted with and without its full stop, and a rule file may
// hold it with bold marks.
const sentence = (text: string): string =>
  text.replace(/\*\*/g, "").replace(/\s+/g, " ").trim().replace(/\.$/, "");

const quoted = (sentences: readonly string[]): string =>
  sentences.map((text) => `"${text}"`).join(", ") || "none";

/**
 * Found: the list has the name, and one of the file's rule sentences is one of
 * the sentences that entry quotes.
 */
export function resolveScenarios(
  scenarios: readonly string[],
  ruleSentences: readonly string[],
  listText: string | null
): ScenarioStatus[] {
  const entries = listText === null ? null : entriesOf(listText);
  return scenarios.map((name): ScenarioStatus => {
    const part = { label: `scenario ${name}`, file: SCENARIO_LIST };
    const missing = (detail: string): ScenarioStatus => ({ ...part, found: false, detail });
    if (listText === null) return missing(`${SCENARIO_LIST} is not there.`);
    if (entries === null) return missing(`${SCENARIO_LIST} is not a JSON list of behaviors.`);
    const entry = entries.find((candidate) => candidate.name === name);
    if (!entry) return missing(`${SCENARIO_LIST} has no behavior named "${name}".`);
    const wanted = entry.quotes.map(sentence);
    return ruleSentences.some((text) => wanted.includes(sentence(text)))
      ? { ...part, found: true, detail: "Quotes a rule sentence of this file." }
      : missing(
          `The sentences differ. This file quotes ${quoted(ruleSentences)}; ` +
            `the entry "${name}" quotes ${quoted(entry.quotes)}.`
        );
  });
}
