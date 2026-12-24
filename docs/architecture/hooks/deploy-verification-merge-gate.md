# Deploy-Verification Merge Gate + Post-Merge Reminder

> Extracted from `.minsky/rules/hook-files.mdc` — full incident narration, cross-references, and
> worked examples for this hook/guard. The compiled rule corpus carries only a terse index entry;
> this file is the durable detail.

A pair of hooks that close the execution-evidence coverage hole for deploy/infra PRs that add NO
test files. The "Execution evidence:" gate fires only when a PR adds new test files; a PR that
changes DEPLOYED BEHAVIOR but adds no tests (config-as-code, Dockerfile, railway.json, deploy
workflow) would skip it entirely. The recorded failure: a PR merging `infra/index.ts` +
`services/reviewer/railway.json`, applied to prod, was reported DONE on `pulumi up` exit-0 while the
reviewer service crash-looped for ~30 min.

**Hook files:**

- `.claude/hooks/deploy-surface-detector.ts` — pure detector
  (`isDeploySurfaceFile` / `findDeploySurfaceFiles`) over the deploy surface.
  It declares no patterns of its own: it re-exports them from
  `packages/domain/src/deployment/deploy-surface.ts`, the single source of
  truth, which covers application SOURCE as well as platform config. The
  re-export is literal — the hook does
  `import { DEPLOY_SURFACE_PATTERNS, isDeploySurfaceFile, isLocalAppDeploySurfaceFile }
from "../../packages/domain/src/deployment/deploy-surface"` and re-exports all
  three — so grepping the hook file for a pattern list finds none; follow the
  import. Read that module rather than any prose copy of it, which goes stale as the
  surface widens.
- `.claude/hooks/require-deploy-verification-before-merge.ts` — PreToolUse on
  `mcp__minsky__session_pr_merge`. Blocks the merge of a deploy-surface PR unless the
  body has a `Deploy verification:` section. Fetches the PR through
  `pr-context.ts`.
- `.claude/hooks/deploy-verification-after-merge.ts` — PostToolUse on
  `mcp__minsky__session_pr_merge`. On a deploy-surface merge success, injects a
  MANDATORY reminder to run `mcp__minsky__deployment_wait-for-latest` -> SUCCESS +
  confirm the runtime started; tool-flake is a BLOCKER, not a license to defer;
  "applied" / "pulumi up exit-0" is the action, not the outcome. Informational
  (always exits 0); reads the PR ref from the merge `tool_result` metadata.

**Architectural note (why a gate + injection, not a hard DONE-block):** DONE is set
ATOMICALLY at merge by `applyPostMergeStateSync`, and the deploy only exists AFTER
merge — so the gate cannot require deploy-SUCCESS EVIDENCE pre-merge. The gate requires
a post-merge-verification COMMITMENT in the body; the PostToolUse injection makes the
actual verification mandatory on the merge turn. This is the deploy-surface analog of
the execution-evidence gate + `drive-pr-to-convergence.ts` injection pair. The lifecycle-deferral
(defer DONE in `applyPostMergeStateSync`) is the named escalation rung if this tier
proves insufficient.

**Escape hatches (PreToolUse gate):**

1. PR title contains `[no-deploy-impact]` — the surface match is a false positive
   (e.g. a comment-only edit to a deploy-config file). Allows with a warning.
2. PR body contains a `Deploy verification:` section — the commitment.
3. `MINSKY_SKIP_DEPLOY_VERIFY=1` — operator override, audit-logged.

**Marker acceptance:** both this hook's `Deploy verification:` marker and the
sibling `Execution evidence:` marker (in
`require-execution-evidence-before-merge.ts`) accept, case-insensitive: a plain label
line WITH a required colon (`Deploy verification:`, `Execution evidence:`), OR a Markdown
heading of ANY level (1-6) with an OPTIONAL trailing colon (`## Deploy verification`,
`### Deploy verification:`, and the `Execution evidence` equivalents). The colon remains
required for the non-heading form so bare prose mentions don't false-positive; heading
level and trailing colon are both flexible because agents naturally write evidence as a
Markdown section. This broadened acceptance exists because a PR with a complete
`## Execution evidence` section but no trailing colon would otherwise be blocked at merge — a
diagnose-and-edit round-trip. Denial messages from both hooks name the accepted forms explicitly.

**Put-off wording.** A section that only puts the check off does not count: "will verify later",
"to be verified", "not yet deployed", "deferred", or a `[<id>-deferred: mt#<number>]` marker. A
section may use these when a sentence elsewhere in it names a concrete check: what is done (run,
check, confirm, wait, or "after merge") and to what (`deployment_wait-for-latest`, `/health`, a URL,
the build identity, the deployment of the merge commit). That sentence may carry the marker, but not
a put-off word, a negation, or "may", "should" or "later", and fenced lines do not count. A
sentence also does not count under a line that puts off what follows. Such a line is one with put-off
words and a colon ("Deferred:"), above a list or a paragraph, or a put-off label with no subject of
its own ("Deferred.", "The verification is deferred."), above a list. Lists are read with any usual
marker (`-`, `*`, `+`, `1.`, `1)`, `a)`, `[ ]`, table rows). A list under "After merge:" counts, and a
plain negation above it ("After merge (not before):") does not change that. A negated use ("not a license to defer") is ignored. A section with none of these words needs only content.
The denial says whether no section was found or one was refused, and quotes the words.

Not handled yet: the check reads words, not meaning. A section that puts the check off in one
sentence and names an unrelated check in another passes. So does a check in a paragraph under a label
without a colon, and one in the second paragraph under a line with a colon.

**A file list GitHub did not give.** For a PR that was found, "the list could not be read" is not
"the PR touches no deploy surface". The gate asks once more (at most 15s, less when the hook's 60s
are running out). If that fails too, it refuses the merge when some list could make it refuse, and
otherwise allows with a warning. It records no deploy surface for that merge, and the fire log says
`crashed`. The reminder after the merge does not ask again (two asks of 15s do not fit in its 30s):
it says that it could not read the list, also with `MINSKY_SKIP_DEPLOY_VERIFY` set.

**A pull request GitHub did not answer about.** The gate asks once more (at most 5s). If that is not
answered either, it refuses the merge and names `MINSKY_SKIP_DEPLOY_VERIFY`, which is read from the
environment the chat was started with; the fire log says `crashed`.

**Fail-open posture:** an unresolvable repo, GitHub's answer that there is no open pull request, or a
non-deploy-surface PR → allow, with a warning where there was nothing to check. The PostToolUse hook is
informational and exits 0 on any failure.

**Env-var registration:** `MINSKY_SKIP_DEPLOY_VERIFY` is registered in
`HOOK_ONLY_ENV_VARS` (`packages/domain/src/configuration/sources/environment.ts`); the
override-env name's source of truth is the exported `OVERRIDE_ENV_VAR` constant in the
gate hook.

**Paired skill-steps:** `/implement-task` §8 carries the
deploy-surface check, run before the PR; §10 carries the MANDATORY-before-done framing,
deferral-text-is-not-evidence, and the three enforced rules (applied != outcome;
tool-flake-is-blocker; DONE != deploy-healthy).

**Local-app deploy surface — cockpit-tray.** The post-merge reminder is
**target-aware**. Alongside the Railway surface above, `cockpit-tray/src-tauri/**` (the tray's
native Rust binary) is recognized as a **local-app** deploy target: the tray "deploys" to the
operator's `/Applications` via `cockpit-tray/scripts/install-local.sh`, and unlike `src/cockpit/**`
(auto-rebuilt + auto-restarted by the tray) its binary is NOT auto-rebuilt — a
merged change is invisible until reinstalled. So a merge touching that path injects a
**reinstall reminder** (`buildTrayReinstallReminder`: run `install-local.sh`; the AGENT does it,
not the operator — telling the operator to reinstall manually is the §Turnkey-not-portal
anti-pattern). It is deliberately **reminder-only, not
pre-merge-blocked** — a local reinstall is low-stakes and reversible. The tray surface is kept
SEPARATE from `DEPLOY_SURFACE_PATTERNS` (via `isLocalAppDeploySurfaceFile` /
`LOCAL_APP_DEPLOY_SURFACE_PATTERNS` in `packages/domain/src/deployment/deploy-surface.ts`) so the
pre-merge gate AND the `session.pr.drive` deploy-watch — both keyed on the Railway patterns — never
treat a tray change as a Railway deploy. A PR touching both surfaces gets both reminders. The
Railway override `MINSKY_SKIP_DEPLOY_VERIFY` is scoped to the **Railway** reminder only — it does
NOT suppress the tray reinstall reminder: the tray reminder is the sole structural
prompt for a tray merge, so a Railway-motivated skip must not silence it. This fires
mechanically instead of relying on agent memory across conversations; the eventual
elimination is auto-update, which is gated on Apple Developer signing (declined).

**Gap A extension — usability-claim check.** A SECOND, independent condition lives on
the same PreToolUse hook (`require-deploy-verification-before-merge.ts`): a build-surface PR
(tray `src-tauri/**` only) whose body asserts altitude-4 usability ("you can use it now" /
"ready to use" / "it's live", per `claim-confidence.mdc` Axis A) without an explicit rebuild +
reinstall acknowledgment is hard-blocked. This closes the specific gap where a PR body claims the
feature is usable immediately post-merge for a build/install-class deliverable, when in fact
`deployed < usable` for that class until the principal (or the agent, per the reinstall-reminder
mechanism above) rebuilds/reinstalls. `[no-deploy-impact]` does NOT bypass this check — a tray
build-surface file IS a deploy/build surface by definition; the only escapes are adding the
rebuild/reinstall acknowledgment itself, or `MINSKY_SKIP_USABILITY_CLAIM_CHECK=1` (independent of
`MINSKY_SKIP_DEPLOY_VERIFY`, since the two checks guard different failure modes).

**Cross-references:**

- `require-execution-evidence-before-merge.ts` — sibling gate (test-file surface)
- `drive-pr-to-convergence.ts` — architectural template (PostToolUse injection)
- bundle-boot-smoke — CI gate for the MCP bundle (does NOT cover Railway
  config-as-code build-resolution changes — this pair's class)
- The `custom/no-unregistered-minsky-env-var` ESLint rule + `HOOK_ONLY_ENV_VARS` (env-var
  registration contract)

## Task-id resolution

This gate gets its target from the shared `merge-gate-task-resolution.ts` module. For the order, the
warning and the refusal see [Merge-Gate Task Resolution](./merge-gate-task-resolution.md).
