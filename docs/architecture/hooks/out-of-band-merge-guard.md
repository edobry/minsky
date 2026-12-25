# Out-of-Band Merge Guard

> Detail extracted from `.minsky/rules/hook-files.mdc` — cross-references and worked examples
> for this hook/guard. The compiled rule corpus carries only a terse index entry; this file is the
> durable detail.

A PreToolUse hook on `mcp__minsky__session_pr_merge` and on every tool that runs a shell command (when the
command invokes `gh api PUT /pulls/N/merge`) blocks a merge when the PR body documents a
coupled out-of-band coordination step. The failure mode: a PR merged with a documented
"out-of-band" Railway service-config flip that is never executed leaves the codebase + Railway
in a half-shipped state where the next push crashes the build. This hook catches
that class at the merge surface.

**Hook file:** `.claude/hooks/block-out-of-band-merge.ts`

**How it works:**

1. Resolves the PR number — for `session_pr_merge`, by the head branch of the target that the call
   names (`gh pr list --head <branch>`); for the `gh api PUT` bypass path, by extracting `<N>` from the URL pattern `/pulls/<N>/merge`.
   The repository is the one the command's path names (`repos/<owner>/<repo>/pulls/<N>/merge`);
   for `{owner}/{repo}` placeholders or shell variables `Bash` and `session_exec` take the harness
   folder's `origin`. The terminal tool and `Monitor` take no repository from that folder: a merge
   that names none is refused.
2. Fetches the PR body via `gh pr view <N> --json body`.
3. Scans the body for trigger phrases (case-insensitive — 2 standalone + 3 pair-required):
   `post-merge config`, `serviceInstanceUpdate` (standalone), `Railway config change`,
   `rootDirectory`, `dockerfilePath` (pair-required). `out-of-band` is a PAIR_PARTNER but not a
   trigger (see Pair-requirement section below).
   The two standalone phrases are each either a literal coordination instruction
   ("post-merge config") or a Railway/GraphQL identifier with near-zero benign use; the three
   pair-required phrases are generic enough that they need a pair partner to fire.
4. On match, blocks with a structured message naming each matched phrase, a short surrounding
   excerpt for context, and the override mechanism.

**Markdown-aware filtering:** before substring scanning, the hook elides three
markdown contexts that carry textual references rather than coordination instructions, per
CommonMark:

- **Inline code spans** — backtick-delimited with variable run length
  (`` `rootDirectory` `` and ` `rootDirectory` ` both elided). The closing run must
  match the opening run length and not be followed by another backtick.
- **Fenced code blocks** — backtick OR tilde fences (3+ markers), opening line indented
  up to 3 spaces, optional info string, CRLF-tolerant; closing fence matches the opening
  marker exactly.
- **Blockquote lines** — up to 3 leading spaces, one or more `>` markers (covers nested
  quotes like `>>`), CRLF-tolerant.

The elision pass replaces matched content with same-length whitespace, preserving
character positions so excerpts in the denial message still slice from the ORIGINAL
body and show real surrounding context. Trigger phrases in bare prose (e.g., "after
merge, set rootDirectory to empty") continue to fire — only textual references in
markdown contexts are filtered out. The false positive this prevents: a DEPLOY.md docs update
whose field-name references in code spans trip the substring matcher, so the author has to
paraphrase them in the PR body.

**Known limitation:** CommonMark "lazy continuation" — a blockquote paragraph wrapped
onto subsequent lines without a leading `>` marker — is not elided on the wrapped lines.
The first marked line is still elided; only the wrapped continuation remains scannable.
This is rare in PR bodies (CommonMark renderers do handle it, but humans usually repeat
the `>` marker per line); flagged here so a future false-positive can be diagnosed
quickly.

**Pair-requirement:** the trigger phrases are split into two categories:

- **STANDALONE phrases** (fire on any bare-prose occurrence): `post-merge config`,
  `serviceInstanceUpdate`. These describe coordination shapes with no benign use pattern.
  `out-of-band` is not in this category, to prevent false positives
  on architectural prose (e.g., "out-of-band consumers" describing module callers in
  the import graph). It is a PAIR_PARTNER.
- **PAIR-REQUIRED phrases** (fire only when paired with a partner in the same
  CommonMark paragraph): `rootDirectory`, `dockerfilePath`, `Railway config change`.
  These are Railway/config-field identifiers that legitimately appear in PR bodies
  as test-plan documentation, synthesizer-shipping descriptions, or synthesizer
  cross-references.

The PAIR_PARTNER phrases are `out-of-band` and `post-merge` (the bare `post-merge`
form matches both `post-merge` and `post-merge config`). When a pair-required
phrase appears in the SAME PARAGRAPH (text separated by a blank line) as a partner,
the combination is the strong signal; when it appears alone, it's likely a reference.
`out-of-band` is a PAIR_PARTNER (activates pair-required phrases when co-occurring)
but is NOT itself a trigger — it doesn't fire alone on architectural prose.

False-positive classes the pair-requirement suppresses: docs referencing Railway field names
(bare-prose mentions of `rootDirectory` etc. with no partner in the paragraph), synthesizer-shipping
descriptions, and architectural prose such as "out-of-band consumers (smoke scripts, unit tests)"
describing module callers. A bare-prose `serviceInstanceUpdate` is sufficient on its own to fire,
because it is a Railway/GraphQL mutation name with no benign use in a PR body.

**Known limitation:** historical-incident descriptions that put both a pair-required
phrase AND a partner in the same paragraph (e.g., "task mt#NNNN PR #NNNN (rootDirectory
flip documented as out-of-band)") still fire under pair-requirement because the
pair-partner is in the same paragraph. Resolving this without breaking the actual
coordination signal requires a different mechanism (e.g.,
`## Originating-Context` heading exclusion or NLP-based intent classification) and
is not handled yet.

**On block:** the hook denies with this shape:

> "PR #N's body documents a coupled out-of-band step. Confirm the step is completed (or
> pre-authorized) BEFORE merging. Matched trigger phrases: [list with excerpts]. If the
> out-of-band step has been completed (or is intentionally deferred with acknowledgment),
> set `MINSKY_ACK_OOB_MERGE=1` in your environment and retry. The override is audit-logged."

**Override mechanism:** Set `MINSKY_ACK_OOB_MERGE=1` in your environment before invoking
the merge. The override emits an audit-log line to stdout naming the PR, matched phrases,
and timestamp. Use only when the out-of-band step is genuinely complete (or intentionally
deferred with operator acknowledgment).

**Fail-open posture:** if `gh pr view` fails (network, auth, PR not found), the hook emits
a warning to stderr and ALLOWS the merge. This matches `check-branch-fresh.ts` — the hook
should never block a merge for reasons unrelated to its own concern.

**Failure mode guarded against:** a Railway `rootDirectory` + `dockerfilePath` flip documented
as "out-of-band, post-merge" in the PR body but never executed; the auto-mode classifier denies
the GraphQL mutation post-merge, leaving the deploy in a half-shipped state.

**Relationship to `/plan-task` gate criterion (h):** that criterion is the planning-time
complement — it catches contract-propagation gaps at task-planning time. This hook is the
merge-time complement; both fire independently. The planning gate has a coverage hole when a
task doesn't go through `/plan-task`.
This hook catches the class at the actual decision point regardless of the planning path.

## Task-id resolution

This gate gets its target from the shared `merge-gate-task-resolution.ts` module. For the order, the
warning and the refusal see [Merge-Gate Task Resolution](./merge-gate-task-resolution.md).
