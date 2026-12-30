/** Isolated comparison storage. Only the injecting host can attest the current
 * appointment. A historical read never conveys permission to issue work. */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { PACE_CHECKPOINT_SCHEMA } from "./service-pace-journal";
import {
  type AdmissionJournal,
  type JournalCommit,
  type JournalIdentity,
  type JournalRecord,
  validIdentity,
} from "./work-admission-journal";

export interface CoordinationAppointment {
  readonly holder: string;
  readonly identity: JournalIdentity;
}

interface Host<S> {
  readonly expected: CoordinationAppointment;
  /** Count page reads without disclosing keys or contents. */
  readonly metrics?: { pageReads: number };
  /** Read the authoritative row through this transaction, never a cached appointment. */
  current(tx: Database): CoordinationAppointment | null;
  readonly initial: S;
  decode(value: unknown): S;
}

const name = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && value.isWellFormed());
const authority = z.strictObject({
  holder: name,
  identity: z.strictObject({ issuer: name, tenure: name, generation: name }),
});
const saved = z.strictObject({
  owner: authority,
  operationId: name,
  revision: z.int().positive(),
  encoded: z.unknown(),
});
const latest = "coordination:latest";
const operation = (id: string) => `coordination:operation:${JSON.stringify(id)}`;
type Row = { value: string };

// A comparison contains append-only references as well as reservations whose
// earlier entries may change. Share immutable pages across revisions. A write
// to one item replaces its leaf and ancestors, never the unchanged prefix.
const width = 8;
const pageId = z.string().regex(/^[a-f0-9]{64}$/);
const page = z.union([
  z.strictObject({ items: z.array(z.unknown()).min(1).max(width) }),
  z.strictObject({ children: z.array(pageId).min(1).max(width) }),
]);
const address = (value: string) => createHash("sha256").update(value).digest("hex");
const pageKey = (hash: string) => `coordination:page:${hash}`;

function mapFields(value: unknown, visit: (item: unknown) => unknown) {
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
}

function chunks<T>(items: T[], store: (group: T[]) => string) {
  const result: string[] = [];
  for (let i = 0; i < items.length; i += width) {
    result.push(store(items.slice(i, i + width)));
  }
  return result;
}

function pack(state: unknown) {
  const pages = new Map<string, string>();
  function save(data: z.infer<typeof page>) {
    const body = JSON.stringify(data);
    const hash = address(body);
    pages.set(hash, body);
    return hash;
  }
  function encode(value: unknown): unknown {
    if (!Array.isArray(value)) return mapFields(value, encode);
    // In an encoded object every array is either empty or one root page id.
    let roots = chunks(value.map(encode), (items) => save({ items }));
    while (roots.length > 1) roots = chunks(roots, (children) => save({ children }));
    return roots;
  }
  return { encoded: encode(state), pages };
}

function unpack(encoded: unknown, find: (hash: string) => string | undefined) {
  function expand(hash: string): unknown[] {
    const value = find(hash);
    if (!value || address(value) !== hash) throw new Error("Invalid comparison page");
    const node = page.parse(JSON.parse(value));
    return "items" in node ? node.items.map(decode) : node.children.flatMap(expand);
  }
  function decode(value: unknown): unknown {
    if (!Array.isArray(value)) return mapFields(value, decode);
    if (!value.length) return [];
    const [root] = z.tuple([pageId]).parse(value);
    return expand(root);
  }
  return decode(encoded);
}

export function coordinationJournal<S>(db: Database, host: Host<S>): AdmissionJournal<S> {
  const expected = authority.parse(host.expected);
  const initial = structuredClone(host.initial);
  db.run(PACE_CHECKPOINT_SCHEMA);
  const find = db.query<Row, [string]>("SELECT value FROM kept WHERE name=?");
  const insert = db.query("INSERT INTO kept(name,value) VALUES(?,?)");
  const point = db.query(
    "INSERT INTO kept(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value"
  );

  // Keep only the last locally committed tree. total_changes covers writes on
  // this handle, data_version covers other handles. Check inside the same
  // transaction as the lookup, and never publish a rolled-back tree.
  type Pages = ReadonlyMap<string, string>;
  const generation = db.query<{ local: number; external: number }, []>(
    "SELECT total_changes() AS local, data_version AS external FROM pragma_data_version"
  );
  type Memo = { version: ReturnType<typeof generation.get>; pages: Pages };
  let committed: Memo | undefined;
  function reusable() {
    if (committed && (!committed.version || !equal(generation.get(), committed.version)))
      committed = undefined;
    return committed?.pages;
  }
  function read<T>(callback: (pages?: Pages) => T) {
    if (db.inTransaction) return callback();
    return db.transaction(() => callback(reusable())).deferred() ?? null;
  }

  function readPage(hash: string) {
    if (host.metrics) host.metrics.pageReads++;
    return find.get(pageKey(hash))?.value;
  }

  function stored(id: string, pages?: Pages) {
    const row = find.get(operation(id));
    if (!row) return null;
    const item = saved.parse(JSON.parse(row.value));
    if (item.operationId !== id) throw new Error("Mismatched comparison operation");
    const decoded = unpack(item.encoded, (hash) => pages?.get(hash) ?? readPage(hash));
    const state = host.decode(decoded);
    if (state == null || !equal(decoded, state)) throw new Error("Invalid comparison state");
    const record: JournalRecord<S> = {
      revision: item.revision,
      command: {
        operationId: id,
        expectedRevision: item.revision - 1,
        identity: item.owner.identity,
        state,
      },
    };
    return { owner: item.owner, record };
  }

  function current(pages?: Pages) {
    const tip = find.get(latest);
    if (!tip) {
      const orphan = db
        .query("SELECT 1 FROM kept WHERE name GLOB 'coordination:operation:*' LIMIT 1")
        .get();
      return orphan ? null : { revision: 0, state: structuredClone(initial) };
    }
    const key = name.parse(JSON.parse(tip.value));
    const item = stored(key, pages);
    return item ? { revision: item.record.revision, state: item.record.command.state } : null;
  }

  type Result = ReturnType<AdmissionJournal<S>["append"]>;
  const conflict = { kind: "conflict" } as const;
  function write(command: JournalCommit<S>, retain: (memo: Memo) => void): Result {
    const { identity, operationId, expectedRevision, state } = command;
    if (
      !validIdentity(identity) ||
      !equal(expected.identity, identity) ||
      !name.safeParse(operationId).success ||
      !Number.isSafeInteger(expectedRevision + 1) ||
      !equal(host.current(db), expected)
    )
      return conflict;
    const prior = reusable();
    const existing = stored(operationId, prior);
    if (existing) {
      if (!equal(existing.owner, expected) || !equal(existing.record.command, command))
        return conflict;
      return { kind: "existing", record: existing.record };
    }
    if (current(prior)?.revision !== expectedRevision) return conflict;
    const revision = expectedRevision + 1;
    const { encoded, pages } = pack(state);
    const value = JSON.stringify({ owner: expected, operationId, revision, encoded });
    const decoded = unpack(saved.parse(JSON.parse(value)).encoded, (hash) => pages.get(hash));
    if (state == null || !equal(decoded, state) || !equal(host.decode(decoded), state))
      return conflict;
    for (const [hash, body] of pages) {
      const key = pageKey(hash);
      const previous = prior?.get(hash) ?? readPage(hash);
      if (previous === undefined) insert.run(key, body);
      else if (previous !== body) throw new Error("Conflicting comparison page");
    }
    insert.run(operation(operationId), value);
    point.run(latest, JSON.stringify(operationId));
    retain({ version: generation.get(), pages });
    return { kind: "inserted", record: { revision, command } };
  }

  return {
    current: () => read(current),
    lookup: (id) => read((pages) => stored(id, pages)?.record ?? null),
    append(command) {
      // A savepoint in an outer transaction could report success before durability.
      if (db.inTransaction) return conflict;
      let result: Result | undefined;
      let next: Memo | undefined;
      db.transaction(() => {
        result = write(command, (memo) => {
          next = memo;
        });
      }).immediate();
      if (next) committed = next;
      if (!result) throw new Error("Missing comparison receipt");
      return result;
    },
  };
}
