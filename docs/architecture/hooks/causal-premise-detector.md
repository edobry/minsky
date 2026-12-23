# Causal-Premise Detector (calibration)

> Extracted from `.minsky/rules/hook-files.mdc` — full narration, cross-references, and worked
> examples for this hook/guard. The compiled rule corpus carries only a terse index entry; this
> file is the durable detail.

A `UserPromptSubmit` hook that scans the prior assistant turn for volunteered
causal/mechanism claims about tool or system behavior that lack same-turn
verification. In calibration mode it logs matches to a JSONL file
and injects **nothing** — the injection gate (`INJECTION_ENABLED`) is `false`.
After ~10 fires, review the FP rate; only then flip the flag to enable
`additionalContext` injection. This is the same rollout pattern as
the retrospective-trigger-scanner.

**Hook file:** `.claude/hooks/causal-premise-detector.ts`

**Detector contract:**

- **Fires on** a volunteered causal/mechanism claim about TOOL/SYSTEM behavior:
  - Retrodictive: "X behaved this way **because** Y", "the reason is Y",
    "X blocks/causes Y" — where Y invokes a structural mechanism (identity /
    permission / config / algorithm / data-shape).
  - Forward: "running X will do Y", "X is unsafe because Z".
  - AND the same turn contains **no** backing tool call AND **no** `file:line`
    or `node_modules/…` citation.
- **Does NOT fire** when the claim is immediately backed by a same-turn tool
  result or a cited source.

**Calibration JSONL:** `.minsky/causal-premise-calibration.jsonl` — each
match record contains: `timestamp`, `session_id`, `matchedPhrases[]`, and
`hadSameTurnVerification` (boolean). Review after ~10 fires to determine the
FP rate before enabling injection.

**Why this exists:** an unverified causal story about tool or system behavior gets repeated as
fact. Failure modes it guards against:

- A git error attributed to a missing `-u` flag when the real cause was a detached HEAD.
- A branch-name-mangling story when the real cause was an unprefixed filter plus hyphens.
- "The reviewer shares the author's identity so APPROVE is blocked" — false; the bot ids are
  distinct.
- A fabricated out-of-band migration event when the real cause was migrations edited after
  being applied.
- A forward predictive claim — `migrate --execute` "unsafe" — based on an unread drizzle
  mechanism.

**Companion skill:** `.claude/skills/check-premise/SKILL.md` — agent-invoked
step: "list the premises this claim rests on; check the cheapest falsifier
first."

**Override mechanism:** Set `MINSKY_ACK_CAUSAL_PREMISE=1` (or `true` / `yes`)
to suppress detection and emit an audit line to stdout (non-JSON per sibling
hook convention).

**Env-var registration:** `MINSKY_ACK_CAUSAL_PREMISE` is registered in
`HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule. The override
env-var name's source of truth lives in the hook file as the exported constant
`OVERRIDE_ENV_VAR`.

**Fail-open posture:** any error reading the transcript or running detection
exits 0 with a `console.error` warning. The hook never blocks the user prompt.

**Cross-references:**

- The memory "Verify the premises of a causal explanation before asserting it" — the incident
  log and escalation trigger for this failure class
- `.claude/hooks/substrate-bypass-detector.ts` — sibling UserPromptSubmit
  hook with the same architecture
- `.claude/hooks/retrospective-trigger-scanner.ts` — sibling hook;
  calibration-first rollout pattern this hook mirrors
- The `custom/no-unregistered-minsky-env-var` ESLint rule + `HOOK_ONLY_ENV_VARS` (env-var
  registration contract)
- This guard's process dispatch runs on the ADR-028 guard dispatcher; detection logic and the
  `INJECTION_ENABLED` calibration-first gate are independent of it — see
  "Guard-Dispatcher Framework (ADR-028)" in `.minsky/rules/hook-files.mdc`.
