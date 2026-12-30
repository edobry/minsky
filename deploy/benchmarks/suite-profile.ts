/**
 * What differs between suites, and nothing else. The field list is closed: a new need is a change
 * to this type, never a branch on a task id, repository, language or image name.
 */
export interface SuiteProfile {
  projectDirectory: string;
  /** "task" takes the task's own setting. */
  graderNetwork: "offline" | "task";
  testEvidence: "pytest-summary" | "swe-bench-pro-output-json";
}

export const SUITE_PROFILES = {
  featurebench: {
    projectDirectory: "/testbed",
    graderNetwork: "offline",
    testEvidence: "pytest-summary",
  },
  "swe-bench-pro": {
    projectDirectory: "/app",
    graderNetwork: "task",
    testEvidence: "swe-bench-pro-output-json",
  },
} as const satisfies Record<string, SuiteProfile>;

export type SuiteName = keyof typeof SUITE_PROFILES;

export function suiteProfile(name: string): SuiteProfile {
  if (name !== "featurebench" && name !== "swe-bench-pro") {
    throw new Error(`unknown suite ${name}; expected featurebench or swe-bench-pro`);
  }
  return SUITE_PROFILES[name];
}
