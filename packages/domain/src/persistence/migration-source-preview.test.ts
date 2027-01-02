import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { judgeMigrationFiles, type MigrationFile } from "./guarded-migrate";
import { KINDS_APPLIED_WITHOUT_APPROVAL } from "./migration-rule";
import { compareMigrationSources } from "./migration-source-preview";

const initial = "CREATE TABLE public.fixtures (id int);\n";
const addition = "CREATE INDEX fixtures_idx ON public.fixtures (id);\n";
const mixed = "CREATE TABLE samples (id int);\n--> statement-breakpoint\nVACUUM samples;";
const baseTag = "0000_sample-table";
const nextTag = "0001_sample_index";
const first = { idx: 0, version: "7", when: 100, tag: baseTag, breakpoints: true };
const second = { ...first, idx: 1, when: 200, tag: nextTag };
const basePath = `${baseTag}.sql`;
const nextPath = `${nextTag}.sql`;

function source(entries = [first], sql = new Map([[basePath, initial]])) {
  return { journal: JSON.stringify({ version: "7", dialect: "postgresql", entries }), sql };
}

function candidate(extra = addition) {
  return source(
    [first, second],
    new Map([
      [basePath, initial],
      [nextPath, extra],
    ])
  );
}

function migration(entry: typeof first, text: string): MigrationFile {
  return {
    tag: entry.tag,
    hash: createHash("sha256").update(text).digest("hex"),
    folderMillis: entry.when,
    text,
    statements: text.split("--> statement-breakpoint"),
  };
}

describe("committed migration source comparison", () => {
  test("empty delta never reports a target check", async () => {
    const result = await compareMigrationSources(source(), source());
    expect(result).toMatchObject({
      tree: "minsky",
      sourceOnly: true,
      targetChecked: false,
      targetPreviewRequired: true,
      additions: [],
      prefix: [{ tag: baseTag, when: first.when, hash: migration(first, initial).hash }],
    });
  });

  for (const [label, text] of [
    ["ordinary index", addition],
    ["unrecognized action", "VACUUM fixtures;"],
    ["mixed changes", mixed],
    ["parse failure", "synthetic invalid SQL"],
  ] as const) {
    test(`matches the shared judgment for ${label} without exposing SQL`, async () => {
      const file = migration(second, text);
      const [shared] = await judgeMigrationFiles([migration(first, initial), file], [file]);
      expect(shared).toBeDefined();
      const result = await compareMigrationSources(source(), candidate(text));
      expect(result.additions).toHaveLength(1);
      expect(result.additions[0]).toMatchObject({
        tag: nextTag,
        hash: file.hash,
        when: second.when,
        needsApprovalByPolicy: shared?.judgment.needsApproval,
      });
      expect(result.policy.approvalFreeKinds).toEqual([...KINDS_APPLIED_WITHOUT_APPROVAL]);
      expect(result.policy.revision).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(result)).not.toContain("fixtures");
      if (text === mixed) expect(result.additions[0]?.kinds).toEqual(["adds", "unknown"]);
    });
  }

  test("accepts several strictly ordered additions and preserves exact SQL bytes", async () => {
    const third = { ...first, idx: 2, when: 300, tag: "0002_more" };
    const tree = candidate();
    tree.sql.set("0002_more.sql", mixed);
    const next = source([first, second, third], tree.sql);
    const result = await compareMigrationSources(source(), next);
    expect(result.additions.map((row) => row.hash)).toEqual([
      migration(second, addition).hash,
      migration(third, mixed).hash,
    ]);
  });

  for (const [label, entries] of [
    ["duplicate number", [first, { ...second, idx: 0 }]],
    ["reused tag", [first, { ...second, tag: baseTag }]],
    ["wrong prefix", [first, { ...second, tag: "0003_new" }]],
    ["late older entry", [first, { ...second, when: 50 }]],
    ["time collision", [first, { ...second, when: first.when }]],
    ["fractional date", [first, { ...second, when: 150.5 }]],
    ["changed prior time", [{ ...first, when: 110 }, second]],
    ["changed breakpoints", [{ ...first, breakpoints: false }, second]],
    ["moved entries", [second, first]],
    ["unsafe name", [first, { ...second, tag: "0001_../outside" }]],
  ] as const) {
    test(`rejects ${label}`, async () => {
      await expect(
        compareMigrationSources(source(), source([...entries], candidate().sql))
      ).rejects.toThrow();
    });
  }

  test("rejects an edited prefix even if the only difference is a newline", async () => {
    const tree = candidate();
    tree.sql.set(basePath, initial.trimEnd());
    await expect(compareMigrationSources(source(), tree)).rejects.toThrow(/history/);
  });

  test("looks up an index in the prefix even when the new file only drops it", async () => {
    const drop = { ...first, idx: 2, when: 300, tag: "0002_remove_index" };
    const tree = candidate();
    // The drop must refer to the same schema as the table, independent of search_path.
    tree.sql.set("0002_remove_index.sql", "DROP INDEX public.fixtures_idx;");
    const after = source([first, second, drop], tree.sql);
    const result = await compareMigrationSources(candidate(), after);
    expect(result.additions.map(({ kinds }) => kinds)).toEqual([["weakens-protection"]]);
  });

  test("rejects removing an earlier entry", async () => {
    await expect(compareMigrationSources(candidate(), source())).rejects.toThrow(/history/);
  });

  test("refuses unregistered or missing SQL on either side", async () => {
    const extra = candidate();
    extra.sql.set("0002_stray.sql", addition);
    const missing = candidate();
    missing.sql.delete(nextPath);
    for (const invalid of [extra, missing]) {
      await expect(compareMigrationSources(source(), invalid)).rejects.toThrow();
      await expect(compareMigrationSources(invalid, candidate())).rejects.toThrow();
    }
  });

  test("refuses unusable file contents", async () => {
    for (const sql of ["  ", "-- comment only", "SELECT 1;\0"]) {
      await expect(compareMigrationSources(source(), candidate(sql))).rejects.toThrow();
    }
  });

  test("rejects malformed journals without leaking input", async () => {
    const valid = source().journal;
    for (const journal of [
      "private text",
      "{}",
      '{"entries":[]}',
      valid.replace("postgresql", "other"),
      valid.replace('"idx":0', '"idx":3,"idx":0'),
      valid.replace('"version":"7"', '"version":"8"'),
      valid.replace('"idx":0', '"idx":0,"extra":true'),
    ]) {
      await expect(compareMigrationSources(source(), { ...source(), journal })).rejects.toThrow(
        /^Invalid migration journal$/
      );
    }
  });
});
