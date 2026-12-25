/**
 * Read what a Postgres database is made of, and compare two readings (mt#3509).
 *
 * Every fact comes from the server's own catalogs, so nothing here names a
 * table: an object that one database has and the other lacks is reported
 * whether or not anybody thought of it. Column order is not compared.
 */

/** The one client method this needs, so a test can hand in rows directly. */
export interface CatalogClient {
  unsafe(query: string): PromiseLike<unknown>;
}

export interface CatalogFact {
  /** What the object is, and its full name. */
  key: string;
  /** Its definition as the server renders it. */
  value: string;
}

const OWN_SCHEMAS = `n.nspname NOT IN ('pg_catalog', 'information_schema', 'drizzle')
  AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'`;

/** Excludes what an extension brought with it, such as pgvector's functions. */
const notFromExtension = (catalog: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass
     AND d.objid = ${oid} AND d.deptype = 'e')`;

const CATALOG_QUERIES: readonly string[] = [
  `SELECT 'extension ' || extname AS key, '' AS value FROM pg_extension`,
  `SELECT CASE c.relkind WHEN 'v' THEN 'view ' WHEN 'm' THEN 'view ' WHEN 'S' THEN 'sequence '
            ELSE 'table ' END || n.nspname || '.' || c.relname AS key,
          concat_ws(' ',
            CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END,
            CASE WHEN c.relrowsecurity THEN 'row level security' END) AS value
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OWN_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND ${notFromExtension("pg_class", "c.oid")}`,
  `SELECT 'column ' || n.nspname || '.' || c.relname || '.' || a.attname AS key,
          concat_ws(' ', format_type(a.atttypid, a.atttypmod),
            CASE WHEN a.attnotnull THEN 'not null' END,
            'default ' || pg_get_expr(ad.adbin, ad.adrelid),
            CASE WHEN a.attidentity <> '' THEN 'identity ' || a.attidentity::text END,
            CASE WHEN a.attgenerated <> '' THEN 'generated' END) AS value
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE ${OWN_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm') AND a.attnum > 0
      AND NOT a.attisdropped AND ${notFromExtension("pg_class", "c.oid")}`,
  `SELECT 'constraint ' || n.nspname || '.' || c.relname || '.' || con.conname AS key,
          pg_get_constraintdef(con.oid) AS value
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OWN_SCHEMAS} AND con.contype <> 'n'`,
  `SELECT 'index ' || n.nspname || '.' || c.relname AS key, pg_get_indexdef(c.oid) AS value
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OWN_SCHEMAS} AND c.relkind IN ('i', 'I')`,
  `SELECT 'enum ' || n.nspname || '.' || t.typname AS key,
          string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) AS value
     FROM pg_enum e
     JOIN pg_type t ON t.oid = e.enumtypid
     JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${OWN_SCHEMAS}
    GROUP BY n.nspname, t.typname`,
  `SELECT 'function ' || n.nspname || '.' || p.proname || '(' ||
            pg_get_function_identity_arguments(p.oid) || ')' AS key,
          pg_get_functiondef(p.oid) AS value
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${OWN_SCHEMAS} AND p.prokind IN ('f', 'p') AND ${notFromExtension("pg_proc", "p.oid")}`,
  `SELECT 'trigger ' || n.nspname || '.' || c.relname || '.' || t.tgname AS key,
          pg_get_triggerdef(t.oid) AS value
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OWN_SCHEMAS} AND NOT t.tgisinternal`,
];

/** Read the whole catalog. A fixed number of queries, whatever the schema's size. */
export async function readCatalog(sql: CatalogClient): Promise<CatalogFact[]> {
  const facts: CatalogFact[] = [];
  for (const query of CATALOG_QUERIES) {
    facts.push(...((await sql.unsafe(query)) as CatalogFact[]));
  }
  return facts;
}

/** Rows per table. A new database must not differ in the data migrations seed, either. */
export async function readRowCounts(sql: CatalogClient): Promise<CatalogFact[]> {
  const rows = (await sql.unsafe(
    `SELECT 'rows ' || n.nspname || '.' || c.relname AS key,
            (xpath('/row/n/text()', query_to_xml(
              format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname),
              false, true, '')))[1]::text AS value
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${OWN_SCHEMAS} AND c.relkind IN ('r', 'p')`
  )) as CatalogFact[];
  return rows.filter((row) => row.value !== "0");
}

export interface SchemaDifference {
  key: string;
  /** Null where that database has no such object. */
  chain: string | null;
  bootstrap: string | null;
}

/** Every object that is not the same in both readings, sorted by name. */
export function diffCatalogs(
  chain: readonly CatalogFact[],
  bootstrap: readonly CatalogFact[]
): SchemaDifference[] {
  const left = new Map(chain.map((f) => [f.key, f.value]));
  const right = new Map(bootstrap.map((f) => [f.key, f.value]));
  return [...new Set([...left.keys(), ...right.keys()])]
    .sort()
    .map((key) => ({ key, chain: left.get(key) ?? null, bootstrap: right.get(key) ?? null }))
    .filter((d) => d.chain !== d.bootstrap);
}

export function formatDifference(d: SchemaDifference): string {
  const side = (value: string | null) => (value === null ? "(absent)" : value || "(present)");
  return `${d.key}\n      chain:     ${side(d.chain)}\n      bootstrap: ${side(d.bootstrap)}`;
}

export interface ExpectedDifference {
  reason: string;
  matches: (difference: SchemaDifference) => boolean;
}

/** Split differences into the explained and the rest, and name explanations that explain nothing. */
export function sortDifferences(
  differences: readonly SchemaDifference[],
  expected: readonly ExpectedDifference[]
): {
  unexpected: SchemaDifference[];
  unused: string[];
  explained: Array<{ reason: string; count: number }>;
} {
  const explained = expected.map((e) => ({
    reason: e.reason,
    count: differences.filter((d) => e.matches(d)).length,
  }));
  return {
    unexpected: differences.filter((d) => !expected.some((e) => e.matches(d))),
    unused: explained.filter((e) => e.count === 0).map((e) => e.reason),
    explained: explained.filter((e) => e.count > 0),
  };
}
