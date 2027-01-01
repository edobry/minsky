# block-git-gh-cli

**Event:** PreToolUse · **Tools:** `Bash`, `mcp__minsky__session_exec`, `mcp__terminal__run_in_terminal`, `Monitor` · **Decision:** deny
**Source:** `.minsky/hooks/block-git-gh-cli.ts` · **Tests:** `.minsky/hooks/block-git-gh-cli.test.ts`

Denies `git` and `gh` CLI invocations that have a Minsky MCP equivalent, naming the replacement
in the denial message. It covers every tool that runs a shell command. The terminal tool and `Monitor` are judged by the
`Bash` rules. A terminal tab can stand anywhere, so the carve-out for another repository applies to
that tool only when the call names the `cwd` of a new tab, or starts with a `cd` to a literal path.

## Why it exists

MCP tools enforce invariants the raw CLI bypasses — rebase-before-push, session state tracking,
task-linked commits, the PR-freeze invariant. `session_commit` is not a convenience wrapper
around `git commit`; it is the only path that keeps session provenance intact. The guard
enforces the rule that Minsky work goes through MCP tools only.

There is no `MINSKY_SKIP_*` / `MINSKY_ACK_*` override. Denials are absolute; when the hook blocks
something it should not, the fix is to correct the denial table, not to route around it.

## What it denies

A rule table per binary (`gitDenials`, `ghDenials`), matched against the parsed argument list.
Covers `git add` / `commit` / `push` / `status` / `diff` / `fetch` / `pull` / `clone` / `checkout`,
`git -C` (unconditionally — see below), and the `gh` surfaces with MCP equivalents.

Rules flagged `allowedInSessionExec` are skipped when the call arrives via `session_exec`, because
their denial reason OFFERS `session_exec` as a fallback — denying it there would take away the very
path the message just handed the caller. Four rules are carved out this way: `git status`,
`git stash`, `git reset`, `git restore`.

**What those four messages say.** Each message names its MCP tool WITH the `session` argument
first (`git_status`, `git_reset`, `git_stash` and `git_restore` all take a `session` parameter)
and offers `session_exec` as the fallback for what the tool does not cover. There is no
workspace boundary of the form "MCP tool for main, CLI for sessions". Only one of the four has a
real capability gap to point at: `git_restore` has no `source` parameter, so
`git restore --source=<ref> -- <path>` still needs `session_exec` — and that spelling
specifically, because the equivalent `git checkout <ref> -- <path>` is caught by the `checkout`
rule, which has no carve-out.

A denial string is an instruction carrying hook authority, and it ages independently of the tool
surface it names. When you ship an MCP tool covering a carved-out command, update the matching
`reason` in the same PR.

`git -C` is denied on both tools for different reasons: on Bash it redirects to `session_exec`
(which sets cwd itself); on `session_exec` it is both redundant and dangerous, since `-C` could
point git outside the session root.

## Reading branch protection

Start with `forge_branch_protection_get`. If the configured identity cannot read classic
protection, the tool leaves that identity in place. With a GitHub CLI account already signed
in and able to read the repository, you can inspect the exact branch separately. For example,
these reads target `edobry/minsky` and `main`.

```sh
(bp_ref='refs/heads/main' && gh api graphql -f query='query($ref:String!){repository(owner:"edobry",name:"minsky"){ref(qualifiedName:$ref){branchProtectionRule{pattern requiresStrictStatusChecks requiredStatusCheckContexts}}}}' -f ref="$bp_ref" )
gh api --paginate /repos/edobry/minsky/rules/branches/main
```

The first read shows a subset of classic settings. Keep the ref in a variable so a name
like `team/createPullRequest` stays separate from the query the hook inspects. A null
result or missing field cannot establish that protection is off. The second read lists
active rules from rulesets. URL-encode the short branch name there, including any slash
(`feature/foo` becomes `feature%2Ffoo`).

The hook still refuses direct classic REST calls to `/branches/{branch}/protection`.
Neither read grants write access. Existing write controls still apply.

## Carve-outs

### Conflict-resolution `git add`

`git add <paths>` is permitted when every explicitly-named path is in git's unmerged set
(`git diff --name-only --diff-filter=U`). Flags (`-A`, `-u`, `-p`) and `.` count as broad-staging
intent and are never carved out. Fail-closed: if the unmerged set cannot be read, the add is
denied. An audit line goes to stderr on every carve-out.

### Foreign repositories

For every shell tool but `session_exec`, the guard classifies the repository the command is
standing in via `classifyRepoScope`. The folder it classifies is `commandStartDirectory(input)`:

| Tool          | Folder                                                           |
| ------------- | ---------------------------------------------------------------- |
| `Bash`        | the harness's folder                                             |
| terminal tool | its `cwd` argument, when absolute (a new tab); otherwise unknown |
| `Monitor`     | unknown                                                          |

A literal leading `cd` to an absolute path names the folder for all three. Under the terminal tool
and `Monitor`, the `git add` conflict carve-out asks git in the command's own folder, and not at all
when that is unknown; and `gh api graphql` with a relative query file in an unknown folder is
refused.

| Scope           | Meaning                                            | Decision              |
| --------------- | -------------------------------------------------- | --------------------- |
| `project`       | the checkout the hook installation itself lives in | enforce               |
| `session`       | a Minsky session-workspace clone                   | enforce               |
| `external`      | any other git repository                           | allow                 |
| `indeterminate` | no repo root could be established                  | enforce (fail-closed) |

The rationale is that every denial message redirects to a Minsky operation against a
Minsky-managed repo. In a repository Minsky does not manage there is nothing to redirect to, so
the denial blocks work while protecting nothing. A throwaway git repo in a scratch directory, for
example, must be seedable with `git add`.

The carve-out is applied **per parsed command**, and only to invocations whose target repository
actually IS the cwd — `isCwdScopedInvocation`. Four details are load-bearing:

- **`gh` is never carved out.** `gh api PUT /repos/edobry/minsky/pulls/N/merge` names its target
  repository in the URL and behaves identically from any directory. Scoping `gh` by cwd would let
  every gh-policy denial — including the merge surfaces — be bypassed by first `cd`-ing to a
  scratch repo, so the carve-out is decided per parsed command rather than over the whole
  invocation.
- **Path-redirecting git flags are never carved out.** `git -C <path>`, `--git-dir`, and
  `--work-tree` point git at a repository other than the one the shell stands in, so cwd answers
  the wrong question. `git -C` is separately denied unconditionally by design.
- **Session workspaces are detected by path, not by root equality.** A session workspace is a
  CLONE, so its repo root never equals the hook installation's root. Without `isMinskySessionPath`
  every session would classify as `external` and the guard would stop enforcing exactly where
  session provenance matters most.
- **`session_exec` is never scoped out.** Its cwd is a session workspace by construction, and the
  harness folder that the hook receives for that tool is not the session's
  — so the classification would be answering the wrong question.
- **A command that could relocate the cwd vetoes the carve-out, UNLESS the destination is
  literally readable.** Two functions split this:

  - `commandMayRelocateCwd` is the veto. The scope is resolved once, from the start folder of the
    call, which only describes where a git command runs if nothing moves first. The bypass is
    in the permissive direction: with a start folder in a scratch repo, `cd <project> && git push`
    would otherwise be carved out on a scope computed for a directory the push never happens in.
    It covers `cd` / `pushd` / `popd` / `chdir`, `env -C`, a nested `sh -c`, and any
    subshell or command substitution.
  - `resolveLeadingCdTarget` is the narrow exemption. Vetoing on relocation ALONE would make the
    carve-out unreachable in practice: in the Bash tool `cd` is the only way to reach a foreign
    directory at all, so every invocation the carve-out exists for necessarily contains the
    construct that would disable it. So when the FIRST segment is exactly `cd <literal-path>` and
    nothing relocates again, the scope is classified against THAT path instead of the start
    folder. It
    returns null — keeping the veto — for a variable, a substitution, a glob, a `~`, a `cd` with
    flags, a `cd` that is not first, a second relocation, or any subshell. The resolved path is
    only a CANDIDATE: `classifyRepoScope` still has to find a real repo root there, so a `cd` into
    a nonexistent or non-repo directory lands on `indeterminate` and denies.

  Both remain deliberately conservative — a false veto costs a denial, which is the safe direction.

## Command parsing

`splitOnShellOperators` splits on `&&`, `||`, `;`, and `|`, **ignoring operators inside single or
double quotes**. Each segment is tokenized on whitespace; leading `VAR=value`
assignments are stripped; a segment whose first remaining token is not `git` or `gh` is ignored.

Quote-awareness matters because a `|` inside a regex is the ordinary way to write an alternation:
without it, `grep -E 'block-git-gh-cli|git add|guard matcher' docs/` would split into a segment
that literally reads `git add` and be denied, with no git command being run at all. An argument
VALUE that merely mentions a denied command is not an invocation of it.

Unbalanced quotes fall back to the quote-blind splitter (`splitOnShellOperatorsUnquoted`) rather
than swallowing the remainder into one segment: over-splitting can only produce a spurious
denial, never a missed one, which is the direction to fail in.

**Still not a shell lexer, and not a security boundary.** `$(git ...)` subshells and
`sh -c "git push"` are not parsed.

## Related

- The MCP-tools-only rule this guard enforces.
- `hook-files.mdc` — the guard index.
- `block-secret-file-read` — a sibling guard in the same over-fire family (denying greps over
  source that merely mention a trigger token); its matcher is separate.
