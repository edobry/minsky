/**
 * What files say about their dependencies, kept between checks by the content of each file.
 *
 * Reading and parsing the 5,700 code files of this repository takes about 17 of the 18 seconds that
 * the dependency map needs on a busy machine. A push changes a few of them. git already names every
 * content (the blob id), so a file whose content was seen before is neither read nor parsed again.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FactsOf, FileFacts } from "../merge-combination/dependencies";

interface Entry {
  facts?: FileFacts;
  flags?: Record<string, boolean>;
  /** The number of the last check that asked for it. */
  used: number;
}

interface Stored {
  /** Of the code that reads the facts: other code may read other facts from the same text. */
  reader: string;
  checks: number;
  byContent: Record<string, Entry>;
}

/** An entry that this many checks did not ask for is of a branch that is gone. */
const KEPT_FOR_CHECKS = 200;

/** The files whose code decides what the facts of a text are. */
const READERS = [
  "../merge-combination/dependencies.ts",
  "../merge-combination/selection.ts",
  "../find-related-tests.ts",
  "./facts.ts",
];

export function readerVersion(read: (path: string) => string = readOwnFile): string {
  const hash = createHash("sha256");
  for (const path of READERS) hash.update(read(path));
  return hash.digest("hex").slice(0, 16);
}

function readOwnFile(path: string): string {
  return String(readFileSync(new URL(path, import.meta.url)));
}

export class FactsCache {
  private readonly stored: Stored;
  /** How many files had to be read in this check. */
  misses = 0;

  /**
   * @param contentOf The name that git gives the content of a file. A file without one, such as
   *   one that has changes which are not committed, is read every time.
   */
  constructor(
    private readonly path: string | undefined,
    private readonly contentOf: (file: string) => string | undefined,
    reader: string = readerVersion()
  ) {
    const fresh: Stored = { reader, checks: 0, byContent: {} };
    let stored = fresh;
    if (path !== undefined && existsSync(path)) {
      try {
        const found: Stored = JSON.parse(String(readFileSync(path)));
        if (found.reader === reader) stored = found;
      } catch {
        // intentional-swallow: a file that cannot be read is an empty cache; it is written anew.
      }
    }
    this.stored = { ...stored, checks: stored.checks + 1 };
  }

  private entry(file: string): Entry | undefined {
    const content = this.contentOf(file);
    if (content === undefined) return undefined;
    // With the path: whether a file is a test, which parser reads it and whether it runs always
    // depend on where it lies. The same text in another place is another file.
    const entry = (this.stored.byContent[`${content} ${file}`] ??= { used: 0 });
    entry.used = this.stored.checks;
    return entry;
  }

  readonly factsOf: FactsOf = (file, work) => {
    const entry = this.entry(file);
    if (entry?.facts !== undefined) return entry.facts;
    this.misses += 1;
    const facts = work();
    if (entry !== undefined) entry.facts = facts;
    return facts;
  };

  /** A yes or no about the text of a file, such as "this test looks at whole folders". */
  flag(file: string, name: string, work: () => boolean): boolean {
    const entry = this.entry(file);
    const known = entry?.flags?.[name];
    if (known !== undefined) return known;
    const value = work();
    if (entry !== undefined) entry.flags = { ...entry.flags, [name]: value };
    return value;
  }

  save(): void {
    if (this.path === undefined) return;
    const { checks } = this.stored;
    const kept = Object.entries(this.stored.byContent).filter(
      ([, entry]) => checks - entry.used < KEPT_FOR_CHECKS
    );
    mkdirSync(dirname(this.path), { recursive: true });
    // Written beside it and moved: a check that is stopped half-way leaves the old file whole.
    const unfinished = `${this.path}.${process.pid}`;
    writeFileSync(
      unfinished,
      JSON.stringify({ ...this.stored, byContent: Object.fromEntries(kept) })
    );
    renameSync(unfinished, this.path);
  }
}
