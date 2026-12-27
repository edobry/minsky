/**
 * Compare the skills an `init` installed with the skills that should be there.
 *
 * Kept apart from `native-distribution-smoke.ts` so that the comparison has a
 * test of its own: the smoke runs once per release build, and a check that
 * could not fail would pass there unnoticed.
 */
import type { CorpusSkill } from "../../packages/domain/src/skills/corpus";

/**
 * One line per difference; empty when the install is complete and identical.
 *
 * `readInstalled` returns the content of a skill's file in the project, or
 * `undefined` when the file is not there. `shippedNames`, when given, must all
 * have expected files, so a skill added to the shipped list and missing from
 * the reference corpus is a difference too.
 */
export function skillInstallMismatches(
  expected: readonly CorpusSkill[],
  readInstalled: (skill: string, file: string) => string | undefined,
  shippedNames: readonly string[] = expected.map((skill) => skill.name)
): string[] {
  const mismatches: string[] = [];
  for (const skill of expected) {
    for (const file of skill.files) {
      const installed = readInstalled(skill.name, file.path);
      if (installed === undefined) mismatches.push(`${skill.name}/${file.path} is missing`);
      else if (installed !== file.content) {
        mismatches.push(`${skill.name}/${file.path} has other content`);
      }
    }
  }
  for (const name of shippedNames) {
    if (!expected.some((skill) => skill.name === name && skill.files.length > 0)) {
      mismatches.push(`${name} is shipped but has no expected files`);
    }
  }
  return mismatches;
}
