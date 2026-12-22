# Changeset Command Reference

## Overview

Minsky provides a unified changeset abstraction with consistent terminology and functionality. The abstraction is platform-shaped, but **GitHub PRs are the only implemented backend** (there are no GitLab or Bitbucket adapters).

## Command Architecture

### Repository-Wide Operations (VCS Agnostic)

Use `repo changeset` for cross-session analysis and repository-wide changeset operations:

```bash
# List all changesets in repository
minsky repo changeset list [--status open|merged|closed] [--author username] [--limit N]

# Compact rows from the PR list request only (no reviews, comments or commits)
minsky repo changeset list --status open --summary

# Search changesets by query across titles, descriptions, comments
minsky repo changeset search "authentication fix" [--status open] [--author username]

# Get detailed information about any changeset
minsky repo changeset get 154 [--details]

# Show platform capabilities
minsky repo changeset info [--json]

# Filter by specific session
minsky repo changeset list --session task-mt#NNNN
minsky repo changeset search "bug fix" --session my-session
```

### Session-Specific Operations

Use `session pr` for current session workflow (workspace-scoped):

```bash
minsky session pr create --title "Add feature" --type feat [--body "..."] [--bodyPath file.md]
minsky session pr edit --title "Updated title" [--body "..."]
minsky session pr list [--status open]
minsky session pr get [sessionId]
minsky session pr approve [--review-comment "LGTM"]
minsky session pr merge
```

`session pr *` and repo-scoped `repo changeset *` are the canonical command
families. The `session changeset *` / `session cs *` aliases over the same
functionality no longer exist — use `session pr *` above.

### Summary listing

`repo changeset list --summary` (MCP: `changeset_list` with `summary: true`) returns one row per PR with `id`, `title`, `status`, `sourceBranch`, `targetBranch`, `author`, `updatedAt`, and `link` when `mcp.entityLinks` is configured. It asks for up to 100 PRs, which is also the most it can return. When the list fills the limit, the result has `truncated: true` and a notice that it may be cut; further pages are not handled yet.

## Platform Support

**GitHub is the only implemented changeset backend.** `detectPlatform()` fails fast with a clear error for non-GitHub repositories.

- ✅ Full PR support with reviews, comments, status checks
- ✅ Draft PRs, branch protection, auto-merge
- ✅ Rich metadata via the shared `repository/github-pr-*` layer (single Octokit construction path)

The session-domain prepared-merge-commit workflow (pr/ branches for local git) exists in the session layer and is not a changeset adapter. Adding another platform (GitLab, Bitbucket, etc.) means implementing a new `ChangesetAdapter` and registering its factory; the `ChangesetPlatform` union deliberately retains the other platform identifiers as stable public API for that future.

## Authentication

Changeset commands (`repo changeset list|search|get|info`, and the underlying `changeset_*` MCP tools) need a GitHub token to call the GitHub API. The GitHub adapter resolves a token in this order:

1. An explicitly injected `TokenProvider` (test/programmatic callers only).
2. `config.token` passed to the adapter factory.
3. A configured `github.serviceAccount` (GitHub App) — the recommended path. See [GitHub App Bot Identity Setup](./github-app-bot-setup.md) for the full walkthrough; this is the same authenticated channel `session pr *` commands already use.
4. The `GITHUB_TOKEN` / `GH_TOKEN` environment variables.

**If none of the above resolve a token, changeset commands refuse rather than run unauthenticated.** Running unauthenticated would mean GitHub API requests capped at 60 requests/hour per IP address (vs 5,000/hour authenticated), a limit shared across every unauthenticated caller on that IP, so it could trip with no warning at an unpredictable time. An unresolved token therefore raises a clear error at the first API call, naming every credential path that was checked (injected `TokenProvider`, `config.token`, `github.serviceAccount`, `GITHUB_TOKEN`/`GH_TOKEN`).

**To fix a refusal**, do one of:

- Set `GITHUB_TOKEN` (or `GH_TOKEN`) in your shell environment.
- Add `github.token` to your Minsky config (`~/.config/minsky/config.yaml`).
- Configure a GitHub App service account — see [GitHub App Bot Identity Setup](./github-app-bot-setup.md). Recommended for multi-user or hosted deployments, since it doesn't depend on any one operator's personal token.

## Usage Examples

### Cross-Session Analysis

```bash
# Find all open changesets by specific author
minsky repo changeset list --status open --author alice

# Search for changesets related to authentication
minsky repo changeset search "authentication" --searchComments true

# Get details about any changeset (works across platforms)
minsky repo changeset get 42 --details
```

### Session Workflow

```bash
# Start working on a task
minsky session start --task mt#NNNN

# Create changeset when ready
minsky session pr create --title "Implement feature" --type feat

# List current session's changesets
minsky session pr list

# Approve and merge
minsky session pr approve --review-comment "LGTM"
minsky session pr merge
```

### Platform Information

```bash
# Check what changeset features are available
minsky repo changeset info --json

# Example output:
{
  "platform": "github-pr",
  "features": {
    "approval_workflow": true,
    "draft_changesets": true,
    "file_comments": true,
    "status_checks": true
  }
}
```

## Integration with Existing Workflows

All existing `session pr` commands continue to work without changes. The new changeset commands provide:

1. **Consistent terminology** across VCS platforms
2. **Repository-wide operations** for analysis and search
3. **Platform-agnostic interfaces** for future VCS support
4. **Backward compatibility** with existing session workflows

## MCP Tool Availability

All changeset commands are also available via MCP tools for remote access and integration:

- `changeset_list`, `changeset_search`, `changeset_get`, `changeset_info` (repo-scoped, backend-agnostic)
- `session_pr_create`, `session_pr_approve`, `session_pr_merge`, etc. (workspace-scoped)

The `body` that `session_pr_create` returns is the text it sent to the forge, after removing a first
line that repeated the title. It is not a reading of what the forge stored.

This enables programmatic access to changeset operations for automation and integration scenarios.
