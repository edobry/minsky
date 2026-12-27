/**
 * The pack names, and how each pack turns on.
 *
 * PROVISIONAL. The word "pack" and every name below are working names. They
 * are written in this file and nowhere else: the table of shipped items
 * (`./shipped-items.ts`), the doctor's check and the tests take them from
 * here, so a rename is an edit to the strings in {@link PACK}.
 *
 * A pack says one thing about an item Minsky ships: whether it is relevant to
 * a project. How strict the item is (`tier`), how much of Minsky the project
 * has taken up (`minimumRung`) and which client can carry it are separate
 * questions with their own fields.
 *
 * Nothing evaluates `activation` or `signals` yet. No project is given
 * anything different because of a pack.
 */

/** The names. The keys are for code; the values are what a project writes. */
export const PACK = {
  core: "core",
  typescript: "typescript",
  bun: "bun",
  data: "data",
  writing: "writing",
} as const;

export type PackName = (typeof PACK)[keyof typeof PACK];

/**
 * How a pack turns on.
 *
 *   - `always`: every project has it.
 *   - `detected`: on when setup finds one of the pack's signals in the project.
 *   - `offered`: off until the project lists it; a signal only makes setup
 *     mention it.
 */
export type PackActivation = "always" | "detected" | "offered";

/** One thing setup would look at in a project. */
export interface PackSignal {
  /** A path or pattern below the project root. */
  readonly file: string;
  /** What the file must hold, when its presence alone is not the signal. */
  readonly holds?: string;
}

export interface PackDefinition {
  readonly name: PackName;
  readonly activation: PackActivation;
  /** What makes an item belong to the pack. */
  readonly belongsWhen: string;
  readonly signals: readonly PackSignal[];
}

const PACKAGE_JSON = "package.json";

export const PACK_DEFINITIONS: readonly PackDefinition[] = [
  {
    name: PACK.core,
    activation: "always",
    belongsWhen:
      "A project in any language that uses Minsky for tasks and workspaces would want it, " +
      "and it works there with git, GitHub and Minsky's own tools",
    signals: [],
  },
  {
    name: PACK.typescript,
    activation: "detected",
    belongsWhen:
      "Its text needs TypeScript to make sense; a TypeScript file pattern or example is not enough",
    signals: [
      { file: "tsconfig.json" },
      { file: "tsconfig.*.json" },
      { file: PACKAGE_JSON, holds: "`typescript` among the dependencies" },
    ],
  },
  {
    name: PACK.bun,
    activation: "detected",
    belongsWhen: "It names Bun commands or Bun's test runner",
    signals: [
      { file: "bun.lock" },
      { file: "bun.lockb" },
      { file: PACKAGE_JSON, holds: "`packageManager` starting with `bun`" },
    ],
  },
  {
    name: PACK.data,
    activation: "offered",
    belongsWhen: "It is about code that reads or writes a database, or about a data pipeline",
    signals: [
      { file: PACKAGE_JSON, holds: "a dependency such as `drizzle-orm`, `prisma` or `pg`" },
      { file: "pyproject.toml", holds: "a dependency such as `sqlalchemy`, `pandas` or `polars`" },
      { file: "migrations/" },
      { file: "dbt_project.yml" },
    ],
  },
  {
    name: PACK.writing,
    activation: "offered",
    belongsWhen:
      "It produces a kind of document: a proposal, a decision record, an incident report",
    signals: [{ file: "docs/adr/" }, { file: "docs/rfcs/" }, { file: "docs/**/adr-*.md" }],
  },
];

/** Every pack name, in the order of {@link PACK_DEFINITIONS}. */
export const PACK_NAMES: readonly PackName[] = PACK_DEFINITIONS.map((pack) => pack.name);

export function isPackName(name: string): name is PackName {
  return (PACK_NAMES as readonly string[]).includes(name);
}
