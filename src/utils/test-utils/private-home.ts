/**
 * The environment of a child process that gets a home folder of its own.
 *
 * Bun keeps the sources it transpiled in a cache under the home folder (`Library/Caches/bun` on
 * macOS): about 10 MB once a child loads the CLI. In a home made for one case nothing reads that
 * cache again, so filling it costs time and disk for nothing. And a process that outlives the case
 * writes it after the test removed the folder, which makes the folder again and leaves it in the
 * temp folder for good. So every environment built here switches the cache off.
 *
 * Off, not one shared folder: a merge check started as its own process took 57 ms with the cache
 * off and 49 ms with a warm shared folder (median of 15), and a shared folder is one more thing
 * that grows and that a run can leave behind.
 *
 * `minskyEnvironment` in `isolated-services.ts` is built on this, and `tests/setup.ts` gives the
 * same setting to every child of a test process.
 */

/** Bun's variable for the folder of its transpiler cache. */
export const TRANSPILER_CACHE_VARIABLE = "BUN_RUNTIME_TRANSPILER_CACHE_PATH";

/** The value of that variable that switches the cache off. */
export const TRANSPILER_CACHE_OFF = "0";

type Variables = Record<string, string | undefined>;

/**
 * Variables for a child whose home folder is `home`: `own`, the home, and the cache setting.
 *
 * The child gets nothing else, so `own` names what it needs, `PATH` included. A variable that
 * `own` sets to `undefined` is left out. `own` cannot move the home, and it can point the cache
 * at another folder but cannot take the setting away.
 */
export function privateHomeEnvironment(home: string, own: Variables = {}): Record<string, string> {
  const env: Variables = {
    ...own,
    HOME: home,
    [TRANSPILER_CACHE_VARIABLE]: own[TRANSPILER_CACHE_VARIABLE] ?? TRANSPILER_CACHE_OFF,
  };
  const isSet = (entry: [string, string | undefined]): entry is [string, string] =>
    entry[1] !== undefined;
  return Object.fromEntries(Object.entries(env).filter(isSet));
}
