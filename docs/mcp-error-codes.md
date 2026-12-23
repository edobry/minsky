# MCP error codes

When an MCP tool handler fails with a structured error, `error.data.code` carries one of the
canonical codes from `packages/domain/src/errors/mcp-error-codes.ts`. That file is the source of
truth: each code is documented inline there, and the list is kept alphabetized. Agents and other
clients should branch on `error.data.code` rather than regex-parsing `error.message`.

| Code                | Meaning                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `COMMIT_MSG_FAILED` | A commit-msg hook blocked the commit; `subprocessOutput` carries the hook stderr.                                 |
| `CONFLICT`          | A git merge conflict prevented the operation (a genuine conflict — see below).                                    |
| `PRE_COMMIT_FAILED` | A pre-commit hook blocked the commit; `subprocessOutput` carries the hook stderr.                                 |
| `RATE_LIMITED`      | The upstream API (e.g. GitHub) rejected the request due to rate limiting. Wait for the reset window, then retry.  |
| `SERVICE_DEGRADED`  | The upstream API is degraded or unavailable (5xx). Not a problem with your branch or PR — retry once it recovers. |
| `SUBPROCESS_FAILED` | A subprocess invoked during the operation exited non-zero.                                                        |
| `VALIDATION_ERROR`  | Input parameters failed validation.                                                                               |

## How `session.pr.merge` classifies failures

`session.pr.merge` distinguishes failure classes rather than reporting every merge-API failure as a
conflict:

- **`CONFLICT`**: only for genuine merge conflicts (GitHub reports `mergeable: false`, or a 405/422
  with conflict semantics). Remediation: `session.update` (rebase) and resolve.
- **`RATE_LIMITED`**: the merge call hit the API rate limit. Remediation: wait, then retry. Do not
  rebase; the branch is fine.
- **`SERVICE_DEGRADED`**: upstream 5xx (check githubstatus.com). Remediation: wait, then retry.
- When GitHub has not yet computed mergeability (`mergeable: null`), the merge path polls briefly;
  if it is still unknown it fails with a distinct "merge readiness could not be determined" error
  rather than a false conflict.
- The structured error's `summary` includes the original upstream error message (truncated), so
  the real failure is always visible to the operator.

The distinction matters because a degraded GitHub API used to surface as a merge conflict, which
sends an agent to rebase a branch that has nothing wrong with it.
