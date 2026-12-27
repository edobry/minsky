/**
 * The two steps of the quick check.
 *
 * Step 1 gives a first verdict within seconds: the tests that load a changed file whenever they
 * run, in the first zone, beside the type checks, lint and format. Step 2 runs every other test of
 * the selection, and all of them in the second zone.
 * Both together are exactly the tests that the check ran when it had one step, in every zone:
 * nothing is dropped, the work is only put in order.
 */
import type { PushSelection } from "./selection";

/** What step 1 takes beside the tests that load a changed file in the first zone. */
export interface FirstStep {
  /** The tests that run always, because they look at whole folders. */
  folderTests: boolean;
  /** The second time zone too, for the tests of step 1 that CI runs there. */
  secondZone: boolean;
}

/**
 * Decided by what was measured on 15 merged commits and on the tests that failed in CI in 14
 * days (docs/push-check.md, "The first verdict").
 *
 * The second zone stays in step 2. It would cost no time in the middle case, but step 1 then runs
 * the same test files in the same order in both zones at the same moment, and a test that uses a
 * fixed path outside its own folder fails beside its twin: one did, in every run of the commit
 * that reaches it. The first verdict is not repeated alone, so that is a wrong "fail".
 *
 * The tests of whole folders stay in step 2 as well: they do not load what changed, and with them
 * the first verdict of the middle commit came after 22 seconds and not after 9. That is a trade,
 * and it is open: with them step 1 would have run more of the tests that failed in CI. The same
 * section has the counts.
 */
export const FIRST_STEP: FirstStep = { folderTests: false, secondZone: false };

export interface Steps {
  /** The test files of step 1 by zone. In each, the nearest to the change first. */
  first: Record<string, string[]>;
  /** Those of step 2 by zone. */
  second: Record<string, string[]>;
}

type Selected = Pick<PushSelection, "tests" | "first" | "folderTests">;

/**
 * Splits the selected tests into the two steps.
 *
 * When every test runs, step 1 is no shortcut and is still the same: the tests that the map says
 * load a changed file. All the others are in step 2, so the first verdict then says little, and
 * the check says so beside it.
 *
 * @param zones The first one is the zone of the first verdict.
 * @param testsIn The tests that run in a zone, of those given.
 */
export function splitSteps(
  selection: Selected,
  zones: readonly string[],
  testsIn: (zone: string, tests: readonly string[]) => string[],
  take: FirstStep = FIRST_STEP
): Steps {
  const quick = [...selection.first, ...(take.folderTests ? selection.folderTests : [])];
  const steps: Steps = { first: {}, second: {} };
  for (const [index, zone] of zones.entries()) {
    const all = testsIn(zone, selection.tests);
    const here = new Set(all);
    const inStepOne = index === 0 || take.secondZone;
    const first = inStepOne ? quick.filter((test) => here.has(test)) : [];
    const taken = new Set(first);
    steps.first[zone] = first;
    steps.second[zone] = all.filter((test) => !taken.has(test));
  }
  return steps;
}

/**
 * The programs of step 1 for test files that are in the order they shall start in. Each group (the
 * files that one kind of program can run) is dealt out like cards, so the first file of every
 * program is among the nearest, and `bun test` runs the files of a program in the order given.
 *
 * @param groups The files by the kind of program that runs them.
 * @param mostParts The most programs for one group.
 * @param filesForEach A group gets another program for every so many files.
 */
export function dealNearestFirst(
  ordered: readonly string[],
  groups: readonly string[][],
  mostParts: number,
  filesForEach = 12
): string[][] {
  const place = new Map(ordered.map((test, index) => [test, index]));
  const at = (test: string | undefined): number => place.get(test ?? "") ?? ordered.length;
  const programs = groups.flatMap((group) => {
    const parts = Math.max(1, Math.min(mostParts, Math.ceil(group.length / filesForEach)));
    const dealt = Array.from({ length: parts }, (): string[] => []);
    group
      .toSorted((a, b) => at(a) - at(b))
      .forEach((test, index) => dealt[index % parts]?.push(test));
    return dealt.filter((part) => part.length > 0);
  });
  return programs.toSorted((a, b) => at(a[0]) - at(b[0]));
}

const HEADER = /^(\S.*\.test\.(?:ts|tsx|js)):$/;
const FAILED = /^\(fail\) (.*?)(?: \[[^\]]*\])?$/;
/** `bun test` can end with a list of what failed, without the files: "2 tests failed:". */
const LIST_AT_THE_END = /^\s*\d+ tests? failed:$/;
const PROGRAM_ENDED = /^Ran \d+ tests? across \d+ files?\./;

/** Where in the output a failing test's line stood. */
export interface Place {
  /** The test file that was named before the one the line stands under. */
  before?: string;
  /**
   * A program had ended between the name of the file and the line. A test can start `bun test`
   * itself and show what it wrote: then the file is that program's, and the failing test is one
   * of the file named before.
   */
  afterEnd: boolean;
}

/**
 * Reads what `bun test` writes while it runs and tells of every failing test at the moment its
 * line arrives, long before the program ends.
 *
 * @param files The test files of the program, as the repository names them. `bun test` names them
 *   from the folder it runs in.
 * @returns Takes the next piece of the output, cut anywhere.
 */
export function failuresAsTheyHappen(
  files: readonly string[],
  tell: (file: string, test: string, place: Place) => void
): (text: string) => void {
  let cut = "";
  let current: string | undefined;
  let before: string | undefined;
  let afterEnd = false;
  // In the list that a program writes at its end: said already, and under no file's name.
  let inList = false;
  // The same test of the same file twice, such as in a list at the end, is told once.
  const told = new Set<string>();
  return (text) => {
    const lines = (cut + text).split("\n");
    cut = lines.pop() ?? "";
    for (const line of lines) {
      const [, header] = HEADER.exec(line) ?? [];
      if (header !== undefined) {
        const exact = files.find((file) => file === header);
        const named = exact ?? files.find((file) => file.endsWith(`/${header}`)) ?? header;
        // After the end of a program, the file named last was that program's: the one named
        // before it stays the one before.
        if (!afterEnd && named !== current) before = current ?? before;
        current = named;
        afterEnd = false;
        inList = false;
        continue;
      }
      if (LIST_AT_THE_END.test(line)) inList = true;
      // The list ends with its program. That can be one that a test started: the lines after it
      // are of the test that started it again.
      if (PROGRAM_ENDED.test(line)) {
        afterEnd = true;
        inList = false;
      }
      const [, name] = FAILED.exec(line) ?? [];
      const key = `${current}\n${name}`;
      if (name === undefined || current === undefined || inList || told.has(key)) continue;
      told.add(key);
      tell(current, name, { before, afterEnd });
    }
  };
}

/** The verdict from step 1, the type checks, lint and format alone. */
export interface FirstVerdict {
  /**
   * `fail`: something failed by then. A failing test has not run again alone yet, and nothing was
   * compared with the base, so the final verdict can still be `pass`.
   */
  verdict: "pass" | "fail" | "no-result";
  /** From the start of the check, in milliseconds. */
  ms: number;
  /** How many test files step 1 ran, all zones together. */
  testFiles: number;
  failed: { check: string; file: string; details: string[] }[];
  problem?: string;
}
