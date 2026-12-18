/**
 * Shared test helpers for starting a `ManifestFlowProvisioner` on a free port.
 *
 * Used by manifest-flow-provisioner.test.ts and provisioner-jwt.test.ts so the
 * mt#3605 bind-race retry lives in one place.
 */

import net from "net";
import {
  ManifestFlowProvisioner,
  type ManifestFlowProvisionerOptions,
} from "./manifest-flow-provisioner";
import type { AppCredentials, AppManifestSpec } from "./types";

export const SAMPLE_SPEC: AppManifestSpec = {
  name: "test-app",
  repo: "owner/repo",
  owner: "owner",
  permissions: { pull_requests: "write" },
  events: [],
  inactive: true,
};

/**
 * Bind an OS-assigned TCP port, then release it immediately so
 * `ManifestFlowProvisioner` (which requires a concrete, pre-known port — see
 * its constructor) can bind the same number a moment later. Mirrors
 * `src/cockpit/port-recovery.test.ts`'s `bindListener`/`closeListener`/
 * `findFreePort` helpers (mt#3124, mt#2764's reviewed fix design).
 */
export async function getFreePort(): Promise<number> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("listener has no address"));
        return;
      }
      resolve(addr.port);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Attempts to win the probe-then-bind race before giving up (mt#3605). */
const MAX_BIND_ATTEMPTS = 3;

/**
 * Upper bound on how long to wait for a bind failure to surface (mt#3605).
 *
 * This is a CEILING, not a fixed delay: the wait below races the provision
 * promise against this timer, so a rejection returns immediately and only the
 * success path pays the full window. That keeps a loaded runner from silently
 * skipping the retry because the rejection took longer than a tight fixed
 * sleep to arrive (PR #2570 R1).
 */
const BIND_SETTLE_MAX_MS = 100;

/** Base delay between bind attempts; jittered to avoid a thundering herd. */
const BIND_RETRY_BASE_MS = 10;

/**
 * True iff `err` is the shape a lost port race takes — `Bun.serve()` failing to
 * bind. Deliberately NARROW: every other rejection `provision()` can produce
 * (BrowserCancelledError, the not-installed-in-time timeout, a GitHub API
 * error) must fall through so the retry cannot mask a real failure. This
 * mirrors mt#2764's rule for the sibling helper in
 * `src/commands/mcp/start-command.test.ts` — retry the bind-race SHAPE only,
 * never a genuine timeout.
 */
function isPortBindRace(err: unknown): boolean {
  if (err && typeof err === "object" && (err as { code?: unknown }).code === "EADDRINUSE") {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  // Three phrasings, because the `code` property is not guaranteed to be present
  // on every runtime/version (PR #2570 R1):
  //   - `EADDRINUSE`               — the symbolic code, when it reaches the text
  //   - `Is port 52595 in use?`    — Bun's `Bun.serve()` wording
  //   - `address already in use`   — Node's libuv wording, and most POSIX strerror
  return /EADDRINUSE|is port \d+ in use|address (already )?in use/i.test(message);
}

/**
 * Mint a free port and start a provisioner on it, retrying the whole
 * probe-construct-bind sequence when the bind loses the race.
 *
 * `getFreePort()` above releases the port before `ManifestFlowProvisioner`
 * re-binds it, leaving a TOCTOU window: under the parallel suite another
 * process can take the port in between. That is not hypothetical — it fired
 * twice in one `run-tests-gated.ts` run on 2026-08-03 (port 52595), failing
 * the fail-closed pre-push gate on an unrelated branch. The probe cannot hold
 * the port instead, because the constructor needs a concrete port number
 * before it binds (the manifest's `redirect_url` embeds it — see mt#3124).
 *
 * Retrying is therefore the mitigation, matching the reviewed design mt#2764
 * landed for the same race in `start-command.test.ts`.
 *
 * NOTE for callers: the `construction-failure path (mt#3124)` test below must
 * NOT use this helper — it holds the port on purpose to assert the collision
 * surfaces correctly, and a retry would defeat exactly what it verifies.
 *
 * Contract of the returned `result` (PR #2570 R1): it is the provisioner's OWN
 * promise, unwrapped and unmodified. This helper attaches an internal observer
 * to it, which only marks it handled — it neither swallows the rejection nor
 * substitutes a different one, so callers still `await` it for the credentials
 * or assert on it with `expect(result).rejects...` exactly as they would on a
 * direct `provision()` call. `attempts` reports how many binds it took.
 */
export async function startProvisionerOnFreePort(
  options: Omit<ManifestFlowProvisionerOptions, "port">,
  spec: AppManifestSpec = SAMPLE_SPEC,
  // Seam so the retry path itself is testable: the race is a real-world timing
  // window that cannot be produced on demand, so the regression test below
  // injects a probe that hands back a port it is deliberately holding.
  probePort: () => Promise<number> = getFreePort
): Promise<{ port: number; result: Promise<AppCredentials>; attempts: number }> {
  let lastBindError: unknown;

  for (let attempt = 1; attempt <= MAX_BIND_ATTEMPTS; attempt++) {
    const port = await probePort();
    const started = new ManifestFlowProvisioner({ port, ...options }).provision(spec);

    // Record an early rejection. Attached SYNCHRONOUSLY, before any await:
    // `provision()` rejects on a failed bind within a microtask, and Bun
    // reports an unhandled rejection at queue drain — so deferring this
    // handler until after the settle wait fails the run on the very rejection
    // we are trying to absorb. Observed while building this test.
    //
    // `.catch()` returns a NEW promise; `started` stays rejected and is simply
    // marked handled, so callers can still attach their own
    // `expect(...).rejects` assertion to it.
    let rejection: unknown;
    let rejected = false;
    const observed = started.catch((err: unknown) => {
      rejected = true;
      rejection = err;
    });

    // Race the rejection against the ceiling rather than sleeping a fixed
    // interval: a bind failure is acted on the moment it arrives, and a slow
    // runner still gets the full window before we conclude the bind held.
    await Promise.race([observed, new Promise((r) => setTimeout(r, BIND_SETTLE_MAX_MS))]);

    if (rejected && isPortBindRace(rejection)) {
      lastBindError = rejection;
      // Jittered backoff so racing suites do not re-probe in lockstep. The
      // jitter is derived from the PID rather than `Math.random()`: the herd
      // being spread is across concurrent test PROCESSES, so a per-process
      // constant de-correlates them exactly as well while staying
      // deterministic within a run (and `custom/no-real-fs-in-tests` flags
      // `Math.random()` in tests, which CI treats as an error).
      const jitter = process.pid % BIND_RETRY_BASE_MS;
      await new Promise((r) => setTimeout(r, BIND_RETRY_BASE_MS * attempt + jitter));
      continue;
    }

    return { port, result: started, attempts: attempt };
  }

  throw new Error(
    `Could not bind a free port after ${MAX_BIND_ATTEMPTS} attempts: ${String(lastBindError)}`
  );
}
