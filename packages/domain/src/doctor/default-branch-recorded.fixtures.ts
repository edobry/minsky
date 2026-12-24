/**
 * GitHub's answers to the default-branch read for three repositories, recorded
 * on 2026-12-23 by running the reader against GitHub with a read-only token
 * (mt#6327). Each entry is the list of responses in request order: the GraphQL
 * read, then the rule-set listing. The private repository's node id is redacted.
 * Recorded, not written by hand: do not edit the bodies.
 */

export interface RecordedResponse {
  path: string;
  status: number;
  body: unknown;
}

export const RECORDED_READS: Record<string, RecordedResponse[]> = {
  "edobry/minsky": [
    {
      path: "/graphql",
      status: 200,
      body: {
        data: {
          repository: {
            id: "R_kgDOOgUIMA",
            isPrivate: false,
            defaultBranchRef: {
              name: "main",
              branchProtectionRule: {
                id: "BPR_kwDOOgUIMM4EepwK",
                allowsForcePushes: false,
                allowsDeletions: false,
                requiresCommitSignatures: false,
                isAdminEnforced: false,
                requiresStatusChecks: true,
                requiresStrictStatusChecks: true,
                requiredStatusCheckContexts: [
                  "build",
                  "Prevent Placeholder Tests",
                  "cold-start-migrate",
                  "minsky-reviewer/approval",
                ],
                requiredStatusChecks: [
                  {
                    context: "build",
                    app: {
                      id: "MDM6QXBwMTUzNjg=",
                    },
                  },
                  {
                    context: "Prevent Placeholder Tests",
                    app: {
                      id: "MDM6QXBwMTUzNjg=",
                    },
                  },
                  {
                    context: "cold-start-migrate",
                    app: {
                      id: "MDM6QXBwMTUzNjg=",
                    },
                  },
                  {
                    context: "minsky-reviewer/approval",
                    app: null,
                  },
                ],
                requiresApprovingReviews: true,
                dismissesStaleReviews: true,
              },
              target: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "bundle-boot-smoke",
                      },
                      {
                        __typename: "CheckRun",
                        name: "static-checks",
                      },
                      {
                        __typename: "CheckRun",
                        name: "docker-build-smoke (Dockerfile)",
                      },
                      {
                        __typename: "CheckRun",
                        name: "site-build-smoke",
                      },
                      {
                        __typename: "CheckRun",
                        name: "Prevent Placeholder Tests",
                      },
                      {
                        __typename: "CheckRun",
                        name: "docker-build-smoke (services/reviewer/Dockerfile)",
                      },
                      {
                        __typename: "CheckRun",
                        name: "docker-build-smoke (services/cockpit/Dockerfile)",
                      },
                      {
                        __typename: "CheckRun",
                        name: "lint",
                      },
                      {
                        __typename: "CheckRun",
                        name: "test-unit-part (1/1)",
                      },
                      {
                        __typename: "CheckRun",
                        name: "test-suites",
                      },
                      {
                        __typename: "CheckRun",
                        name: "typecheck-infra",
                      },
                      {
                        __typename: "CheckRun",
                        name: "test-forced-tz-part (1/1)",
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      path: "/repos/edobry/minsky/rulesets",
      status: 200,
      body: [],
    },
  ],
  "edobry/peezombie.me": [
    {
      path: "/graphql",
      status: 200,
      body: {
        data: {
          repository: {
            id: "R_kgDOUFhI4Q",
            isPrivate: false,
            defaultBranchRef: {
              name: "main",
              branchProtectionRule: null,
              target: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "build",
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      path: "/repos/edobry/peezombie.me/rulesets",
      status: 200,
      body: [],
    },
  ],
  "edobry/Minsky-Infra": [
    {
      path: "/graphql",
      status: 200,
      body: {
        data: {
          repository: {
            id: "R_private_redacted",
            isPrivate: true,
            defaultBranchRef: {
              name: "main",
              branchProtectionRule: null,
              target: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "check",
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      path: "/repos/edobry/Minsky-Infra/rulesets",
      status: 403,
      body: {
        message: "Upgrade to GitHub Pro or make this repository public to enable this feature.",
        documentation_url: "https://docs.github.com/rest/repos/rules#get-all-repository-rulesets",
        status: "403",
      },
    },
  ],
};
