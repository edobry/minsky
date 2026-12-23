# Nested-Fork Dispatch Guard

> Detail extracted from `.minsky/rules/hook-files.mdc`. The compiled rule corpus carries only a
> terse index entry; this file is the durable detail, matching the sibling pattern used by every
> other guard hook.

PreToolUse on `Agent`. The `dispatch-intent-write-gate.ts` guard (see
`dispatch-intent-write-gate.md`) is **opt-in**: an undeclared nested fork bypasses it entirely.
This guard closes the gap one layer earlier: it denies a
NESTED `fork` dispatch — the caller's `agent_id` is itself set, meaning a subagent (not the main
thread) is doing the dispatching — unless a live dispatch-intent declaration (read-only OR
implementation) already covers the calling subagent's session.

Top-level fork dispatch from the main agent is unaffected. Non-fork nested dispatch (`Explore`,
`general-purpose`, ...) is unaffected — only nested `fork` dispatch carries the full-context risk:
a fork inherits the full conversation context of the dispatcher.

**Hook:** `block-nested-fork-dispatch.ts` — a thin binding. It reads
`subagent_type` off the payload (`isForkDispatch`), reads the override off the environment
(`isOverrideActive`), and reuses `dispatch-intent-store.ts` plus `isSubagentContext` /
`resolveSessionIdFromInput` from `dispatch-intent-write-gate.ts` for session resolution.

**Decision:** `decideNestedForkDispatchGate` in
`packages/domain/src/detectors/nested-fork-dispatch-gate.ts`. It takes the ANSWERS the binding
established — is this a fork, is it nested, is the override on, which session, which declarations,
what time — rather than a hook payload and a defaulted `env`. A dependency parameter with a
default value (e.g. `env: NodeJS.ProcessEnv = process.env`) is forbidden by ADR-026 rule 2; the
parameter is absent rather than required, because reading an override is fact-gathering and
fact-gathering belongs to the binding.

**Override:** `MINSKY_ALLOW_NESTED_FORK=1` (launch-time-only).

**Fail posture:** fail-open on store-read errors only.

## Cross-references

- `dispatch-intent-write-gate.md` — the sibling opt-in gate this guard closes a bypass of
