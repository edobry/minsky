import { createHash } from "node:crypto";
import { z } from "zod";
import { planMigrations, type MigrationFile } from "./guarded-migrate";
import {
  describeMigrationFile,
  judgeMigration,
  KINDS_APPLIED_WITHOUT_APPROVAL,
  readTreeFacts,
  type StatementKind,
} from "./migration-rule";

/** The adapter supplies only the journal and root SQL files of one pinned tree. */
export interface MigrationSource {
  readonly journal: string;
  readonly sql: ReadonlyMap<string, string>;
}

const version = z.literal("7");
const journalSchema = z
  .object({
    version,
    dialect: z.literal("postgresql"),
    entries: z
      .array(
        z
          .object({
            idx: z.number().int().nonnegative(),
            version,
            when: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            tag: z.string().regex(/^\d{4}_[a-zA-Z0-9_-]+$/),
            breakpoints: z.boolean(),
          })
          .strict()
      )
      .min(1),
  })
  .strict();

function parseJournal(raw: string) {
  const error = "Invalid migration journal";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(error);
  }
  const journal = journalSchema.safeParse(parsed);
  // All supported keys and string values are whitespace-free identifiers. Check the
  // original object before Zod reorders keys, so duplicate JSON members cannot disappear.
  if (!journal.success || raw.replace(/\s/g, "") !== JSON.stringify(parsed)) {
    throw new Error(error);
  }
  return journal.data.entries;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function decodeTree({ journal, sql }: MigrationSource) {
  const entries = parseJournal(journal);
  if (sql.size !== entries.length) throw new Error("Migration file count differs from journal");
  const files = entries.map(({ tag, idx, when }, index): MigrationFile => {
    if (
      idx !== index ||
      !tag.startsWith(`${String(index).padStart(4, "0")}_`) ||
      when <= (entries[index - 1]?.when ?? 0)
    ) {
      throw new Error("Invalid migration order");
    }
    const text = sql.get(`${tag}.sql`);
    if (!text?.trim() || text.includes("\0")) throw new Error("Invalid or missing migration file");
    return {
      tag,
      hash: digest(text),
      folderMillis: when,
      statements: text.split("--> statement-breakpoint"),
      text,
    };
  });
  return { entries, files };
}

function identity(file: MigrationFile) {
  return { tag: file.tag, when: file.folderMillis, hash: file.hash };
}

type MigrationAddition = ReturnType<typeof identity> & {
  kinds: StatementKind[];
  needsApprovalByPolicy: boolean;
};

/** Compare two sources, never a database. A timestamp alone would miss an edited prefix. */
export async function compareMigrationSources(base: MigrationSource, candidate: MigrationSource) {
  const before = decodeTree(base);
  const after = decodeTree(candidate);
  for (const [index, file] of before.files.entries()) {
    if (
      after.files[index]?.hash !== file.hash ||
      JSON.stringify(after.entries[index]) !== JSON.stringify(before.entries[index])
    ) {
      throw new Error("Migration history differs from the verified base");
    }
  }

  const reference = before.files.map(({ hash, folderMillis }) => ({
    hash,
    created_at: folderMillis,
  }));
  const { pending, skipped, edited, newerInLedger } = planMigrations(after.files, reference);
  if (
    skipped.length ||
    edited.length ||
    newerInLedger ||
    pending.length !== after.files.length - before.files.length
  ) {
    throw new Error("Migration plan differs from the source delta");
  }

  // Judge in the same context as the guarded runner. Its public judgment deliberately
  // discards permitted statements, but this report needs their kinds as well.
  const tree = await readTreeFacts(after.files.map((file) => file.text));
  const additions: MigrationAddition[] = [];
  for (const file of pending) {
    const facts = await describeMigrationFile(file.text, tree);
    if (facts.length === 0) throw new Error("Migration has no classifiable statements");
    const { needsApproval } = judgeMigration(facts);
    additions.push({
      ...identity(file),
      kinds: facts.map(({ kind }) => kind),
      needsApprovalByPolicy: needsApproval,
    });
  }

  const approvalFreeKinds = [...KINDS_APPLIED_WITHOUT_APPROVAL];
  return {
    tree: "minsky" as const,
    sourceOnly: true as const,
    targetChecked: false as const,
    targetPreviewRequired: true as const,
    policy: { approvalFreeKinds, revision: digest(JSON.stringify(approvalFreeKinds)) },
    prefix: before.files.map(identity),
    additions,
  };
}
