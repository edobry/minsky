# False `[no-deploy-impact]` claim check

Denies a commit whose message asserts `[no-deploy-impact]` while a staged file is deploy surface.

- **Posture:** blocks the commit. Fails open, loudly, if git is unreadable.
- **Override:** `MINSKY_SKIP_NO_DEPLOY_IMPACT_CHECK=1`.
- **Source:** `src/hooks/no-deploy-impact-claim-detector.ts`, run from `src/hooks/commit-msg.ts`.

## Why it runs at commit-msg

It is a COMMIT-MSG hook, not a pre-commit step: git gives the message only to `commit-msg`, which
also runs AFTER the regeneration-and-re-stage steps, so the staged set it reads is the one that
ships.

## What it denies

The message asserts the tag and `isDeploySurfaceFile` returns true for any staged file, INCLUDING
deletions. Deleting deploy surface is deploy impact, and the check reads paths, not content.

A BACKTICKED or FENCED tag is discussion, not a claim, so docs and retrospectives about the tag do
not fire. Fences are stripped before inline spans, since the inline rule alone mis-parses a fence
rather than merely missing it. The git read is skipped entirely when no claim is present.

## History

Added after the fourth instance of this class in 17 days (PRs #3104, #3148, #3203, #3219). The
earlier tiers were prose and a memory (mem#1162) that was never retrieved before the next recurrence.
