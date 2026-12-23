/**
 * The random test order of a sharded run (mt#3575): one seed for all of its `bun test` processes,
 * the command that repeats it, and the check that bun really shuffled.
 *
 * `bunfig.toml` sets `[test] randomize = true`, so each process would pick a seed of its own and
 * print it somewhere in its output. A red run would then need one seed per process and the file
 * list of each to be repeated. With one seed and a fixed split, one command names the whole run.
 *
 * Measured on Bun 1.5.0, which this rests on:
 *
 * - The order of a process follows from the seed and the list of files in the order given. Two
 *   runs with the same seed and list are equal; the same seed over the list reversed gives the
 *   same permutation of the reversed list.
 * - bun prints ` --seed=<N>` to stderr, above the pass/fail counts, only when it shuffles. With
 *   `randomize = false` in bunfig.toml, `--seed=<N>` changes nothing and the line is missing.
 */

const SEED = "--seed";
const ONLY_SHARD = "--only-shard";

/** bun's seed is an unsigned 32-bit integer. */
export function pickSeed(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] ?? 1;
}

function takeNumber(
  args: readonly string[],
  flag: string,
  isValid: (value: number) => boolean,
  example: string
): { value?: number; rest: string[] } {
  const given = args.filter((arg) => arg === flag || arg.startsWith(`${flag}=`));
  const rest = args.filter((arg) => !given.includes(arg));
  if (given.length === 0) return { rest };
  const [, digits] = /^--[a-z-]+=(\d+)$/.exec(given.join(" ")) ?? [];
  const value = Number(digits);
  if (digits === undefined || !isValid(value)) {
    throw new Error(`${flag} takes one number, such as ${example}, not "${given.join(" ")}"`);
  }
  return { value, rest };
}

/**
 * The seed of this run: the one in `args`, or a new one. `args` come back with `--seed=<seed>`
 * in them either way, so that every process gets the same one.
 */
export function resolveSeed(
  args: readonly string[],
  pick: () => number = pickSeed
): { seed: number; given: boolean; testArgs: string[] } {
  const { value, rest } = takeNumber(
    args,
    SEED,
    (n) => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff,
    `${SEED}=12345`
  );
  const seed = value ?? pick();
  return { seed, given: value !== undefined, testArgs: [...rest, `${SEED}=${seed}`] };
}

/** Takes `--only-shard=<n>` out of the arguments: run only the process labelled `shard-<n>`. */
export function takeOnlyShard(args: readonly string[]): { only?: number; rest: string[] } {
  const { value, rest } = takeNumber(args, ONLY_SHARD, Number.isInteger, `${ONLY_SHARD}=0`);
  return { only: value, rest };
}

/**
 * Whether bun said that it shuffled with `seed`. `output` is a process's stderr without colour
 * codes. A process that was asked for a random order and did not print this line ran in the order
 * given, so its result must not count as one of a random order.
 */
export function reportsSeed(output: string, seed: number): boolean {
  return output.split("\n").some((line) => line.trim() === `${SEED}=${seed}`);
}

const quote = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** How a suite is started again with the same split of its files. */
export interface RepeatRecipe {
  /** Environment that fixes the split, such as `TEST_SHARD_COUNT`. */
  env?: Record<string, string>;
  /** The script and those of its arguments that fix the split or choose the tests. */
  command: readonly string[];
  /** False when the split follows something that the next run will not find unchanged. */
  exactSplit: boolean;
}

/**
 * The command that runs the suite again in the order of `seed`: all of it, or with `onlyShard`
 * the one process of that number. `TZ` is carried over because the same tests run under a forced
 * time zone in CI, and a test that passes in another zone would not show the failure.
 */
export function repeatCommand(
  recipe: RepeatRecipe,
  seed: number,
  onlyShard?: number,
  tz: string | null = process.env.TZ ?? null
): string {
  const env = { ...(tz ? { TZ: tz } : {}), ...recipe.env };
  const kept = recipe.command.filter(
    (arg) => !arg.startsWith(`${SEED}=`) && !arg.startsWith(`${ONLY_SHARD}=`)
  );
  return [
    ...Object.entries(env).map(([name, value]) => `${name}=${quote(value)}`),
    ...kept.map(quote),
    `${SEED}=${seed}`,
    ...(onlyShard === undefined ? [] : [`${ONLY_SHARD}=${onlyShard}`]),
  ].join(" ");
}

/** What a red process should be followed by, so that its reader can tell the order from chance. */
export const HOW_TO_READ_A_REPEAT =
  "If the repeat passes, the failure was random (load or timing). If it fails the same way, run " +
  "it with another --seed: passing then means the test depends on the order of the tests.";
