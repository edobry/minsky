// The checks a build has to pass. A check holds when its `run` returns true.
export interface Check {
  name: string;
  run: () => boolean;
}

/** The names of the checks that do not hold. */
export function runChecks(checks: Check[]): string[] {
  const failed: string[] = [];
  for (const check of checks) {
    if (!check.run()) failed.push(check.name);
  }
  return failed;
}

/** The lockfile was written after the package file was last changed. */
export function lockfileFresh(packageChangedAt: number, lockfileChangedAt: number): boolean {
  return lockfileChangedAt >= packageChangedAt;
}

export function buildChecks(packageChangedAt: number, lockfileChangedAt: number, name: string): Check[] {
  return [
    { name: "lockfile-fresh", run: () => lockfileFresh(packageChangedAt, lockfileChangedAt) },
    { name: "has-name", run: () => name.length > 0 },
  ];
}
