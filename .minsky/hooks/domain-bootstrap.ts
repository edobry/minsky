// Shared domain bootstrap for hook processes (mt#3019).
//
// A hook is its OWN entry point. The CLI's `cli.ts` and the MCP server both do
// two things at boot that a hook process does not inherit:
//
//   1. Load the tsyringe reflect polyfill. Domain classes reached through the
//      persistence factory are `@injectable()`; without `reflect-metadata` the
//      very IMPORT of `packages/domain/src/persistence/factory` throws
//      "tsyringe requires a reflect polyfill".
//   2. Initialize the process-global domain configuration system. Without it,
//      `PersistenceService.initialize()` throws "Configuration not initialized.
//      Call initializeConfiguration() first."
//
// Layer 1 is the one that bites first and is the easiest to miss: it throws at
// MODULE LOAD, OUTSIDE `resolvePersistenceProvider`'s try/catch, so it never
// becomes the documented `null` return — it propagates to whatever wraps the
// import. Layer 2 IS inside that try, so it degrades to `null` and reads as
// "DB unavailable". A hook missing layer 1 and a hook missing layer 2 therefore
// fail with completely different signatures, which is why mt#3019's original
// diagnosis named only layer 2.
//
// `record-subagent-invocation.ts` was missing BOTH for the entire life of the
// `subagent_invocations` table: 62 rows written between 2026-07-08 and
// 2026-07-22, zero of them carrying any hook-written column.
//
// @see mt#3019 — this module; the two-layer diagnosis and prod evidence
// @see mt#2958 — standalone-dup-probe.ts, where this pattern was first written inline
// @see mt#3046 — the entry-point smoke test that makes a dead bootstrap detectable
// @see packages/domain/src/config-setup.ts — the canonical setupConfiguration()

// Layer 1. STATIC and unconditional: it must be resolved before ANY domain
// module is imported, and importing THIS module is what guarantees that for a
// hook whose own domain imports are dynamic. Cheap — a polyfill install, no
// domain code loaded.
import "reflect-metadata";

/**
 * Hook processes install NO connect-timeout override (mt#3879).
 *
 * They used to force 2s. That value was set on the belief that `connect_timeout`
 * bounds a hanging socket, so a small number looked like cheap insurance against
 * a hook burning the harness's host budget. postgres-js documents it as bounding
 * "the startup phase of the connection (tcp, protocol negotiation, and auth)" —
 * the whole handshake, not a stuck socket — and measurement from a cold
 * hook-shaped process put that handshake far above 2s:
 *
 *     DNS 6-353ms | TCP 866-1016ms | TLS 1406-1735ms  => 2.3-2.6s of socket alone
 *     full resolvePersistenceProvider(): 3.3-3.7s warmed, 4.3-5.5s cold
 *
 * So the cap sat under half the floor and could never be reached: every
 * DB-backed hook resolved a null provider and failed open, deterministically,
 * for weeks — silently, because failing open is what a hook is supposed to do
 * when the domain layer is unusable.
 *
 * The fix is to stop diverging rather than to pick a new number. With no
 * override, hooks inherit the same default every other Minsky process uses
 * (10s, applied at `postgres-provider.ts` and `validation-operations.ts`),
 * which already bounds the hang the original 2s was reaching for and is ~1.8x
 * the slowest observed cold resolve. An operator-set
 * `MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT` still wins, as it did before.
 *
 * The cost this accepts: when Postgres is genuinely unreachable, a DB-backed
 * hook now waits ~10s instead of ~2s before failing open. That is the same
 * exposure every other process already carries, and it buys back checks that
 * were not running at all. Removing the per-process cold connect entirely is
 * the structural fix — mt#2430 / ADR-038's daemon topology — and is tracked
 * separately rather than solved by a timeout value.
 */

/**
 * Make the domain layer usable from a hook process.
 *
 * Idempotent, and safe to call from several hooks in one process (the guard
 * dispatcher runs many guards in a single Bun process, so a second call must
 * be a no-op rather than a re-initialization).
 *
 * Must be called BEFORE the first `resolvePersistenceProvider()` /
 * `getConfiguration()` / embedding-factory call, so configuration is
 * initialized before anything reads it.
 *
 * Never throws: a bootstrap failure is returned as a value so the caller can
 * honor its own fail-safe contract (hooks must not block the event they
 * observe) and report the ACTUAL message instead of a generic degradation.
 */
export async function ensureHookDomainBootstrap(): Promise<
  { ok: true } | { ok: false; error: string }
> {
  try {
    // mt#5667: a private local CLI selection (or maintenance hold) must take effect before
    // configuration is read, so a hold fails here as `{ ok: false }` — the hook's existing
    // fail-open contract — without any database socket. No-op when no selection exists.
    // Layer 2. Dynamic so the domain config module tree is loaded only when a
    // hook actually reaches its DB path, not at hook-registration time.
    const { isConfigurationInitialized } = await import(
      "../../packages/domain/src/configuration/index"
    );
    const { applyLocalCliSelectionForHook } = await import(
      "../../packages/domain/src/configuration/local-cli-selection"
    );
    // A hook never takes a service bypass from its own argv, and an already-initialized
    // configuration with a selection present fails closed (see applyLocalCliSelectionForHook).
    applyLocalCliSelectionForHook(isConfigurationInitialized());
    if (!isConfigurationInitialized()) {
      const { setupConfiguration } = await import("../../packages/domain/src/config-setup");
      await setupConfiguration();
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Render a `resolvePersistenceProviderOrError()` failure into the one line a
 * hook's degraded path reports.
 *
 * Lives here, beside the bootstrap every hook with a DB path already imports,
 * because it is needed by all of them. It was written inline in
 * `standalone-dup-probe.ts` (mt#3750) when exactly one call site had been
 * converted; mt#3869 converted the rest, and a formatter shared by seven hooks
 * does not belong inside one of them.
 *
 * What this replaced, at each site, was a FIXED string — "persistence provider
 * unavailable" — naming no cause at all, or naming one the control flow had
 * already excluded. A hook process exits immediately after its decision, so its
 * stderr and anything the domain layer logs at debug level are discarded unread:
 * whatever this returns is typically the ONLY account of the failure a reader
 * ever gets. A 22-invocation critical-escalation guard-health streak was read as
 * a config-init failure for three days while the real error was a driver
 * `CONNECT_TIMEOUT` (mt#3750).
 *
 * ADR-035 §Decision rule 3 is the standing form of this: "configured but
 * failing" MUST be distinguishable from "not configured." A `| null` return
 * collapses them; `errorClass` is what separates them at a glance, which is why
 * it is kept unconditionally — it discriminates the failure even when `error`
 * scrubs to nothing.
 *
 * Both fields come from `resolvePersistenceProviderOrError`, which
 * credential-scrubs `error` before returning it: some of these messages are
 * persisted into guard-health records and rendered into an operator-facing
 * banner.
 *
 * Structurally typed rather than importing `PersistenceProviderResolution`, so
 * this module keeps its domain imports dynamic (see layer 1 above).
 */
export function describeProviderResolutionFailure(failure: {
  error: string;
  errorClass: string;
}): string {
  return `persistence provider unavailable: ${failure.errorClass}: ${failure.error}`;
}

/**
 * Escape SQL `LIKE` metacharacters (`\`, `%`, `_`) so a token containing `_`
 * (snake_case identifiers, output labels) does not over-match as a wildcard.
 * Shared by the hooks that probe the task-spec corpus with `LIKE`.
 */
export function escapeLike(token: string): string {
  return token.replace(/([\\%_])/g, "\\$1");
}
