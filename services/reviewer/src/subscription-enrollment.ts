#!/usr/bin/env bun
import { log } from "./logger";
import {
  createAuthorization,
  authorizationFailure,
  type EnrollmentFailure,
  exchangeAuthorization,
  revokeAuthorization,
} from "./subscription-authorization";
import {
  createSubscriptionTokenSource,
  OPENAI_SUBSCRIPTION_API_BASE,
  type SubscriptionTokenState,
} from "./openai-subscription-auth";
import { ownSubscription, requireGrant, revocableGrant } from "./subscription-owner";

const HOST = "127.0.0.1";
const PORT = 1455;
const ORIGIN = `http://${HOST}:${PORT}`;
const WINDOW_MS = 8 * 60_000;
const RESPONSE_FLUSH_MS = 2_000;
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'",
  "Referrer-Policy": "no-referrer",
};
type Result = "enrolled" | "failed" | "revoked" | "revocation-unconfirmed";

interface Enrollment {
  signal?: AbortSignal;
  state: string;
  url: string;
  exchange(callback: URL): Promise<SubscriptionTokenState>;
  save(grant: SubscriptionTokenState): void;
  revoke(grant: SubscriptionTokenState): Promise<void>;
  finish(status: Result, failure?: EnrollmentFailure): void;
}

export function enrollmentHandler(flow: Enrollment) {
  let claimed = false;
  const cancel = () => {
    if (claimed) return;
    claimed = true;
    flow.finish("failed", { stage: "cancelled", cleanup: "not_attempted" });
  };
  if (flow.signal?.aborted) cancel();
  else flow.signal?.addEventListener("abort", cancel, { once: true });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const invalid = () =>
      new Response("Invalid or expired sign-in", { status: 400, headers: HEADERS });
    if (claimed || request.method !== "GET" || url.origin !== ORIGIN) return invalid();
    if (url.pathname === "/login" && !url.search)
      return new Response(null, { status: 302, headers: { ...HEADERS, location: flow.url } });
    const states = url.searchParams.getAll("state");
    if (url.pathname !== "/auth/callback" || states.length !== 1 || states[0] !== flow.state)
      return invalid();
    claimed = true;
    let grant: SubscriptionTokenState | undefined;
    try {
      grant = await flow.exchange(url);
      flow.save(requireGrant(grant));
    } catch (error) {
      if (!grant) {
        flow.finish("failed", authorizationFailure(error));
      } else {
        let confirmed = false;
        try {
          await flow.revoke(grant);
          confirmed = true;
        } catch {
          // An interrupted revoke leaves remote cleanup unconfirmed.
        }
        flow.finish(confirmed ? "revoked" : "revocation-unconfirmed", {
          stage: "storage_publish",
          cleanup: confirmed ? "confirmed" : "unconfirmed",
        });
      }
      return invalid();
    }
    flow.finish("enrolled");
    return new Response("Reviewer is enrolled. You may close this tab.", { headers: HEADERS });
  };
}

// Protect the first signal through the response flush, including failures.
// Once a callback is claimed, aborting the window only closes admission.
export async function withEnrollmentSignals<T>(
  signals: {
    once(name: string, listener: () => void): unknown;
    off(name: string, listener: () => void): unknown;
  },
  run: (window: AbortController) => Promise<T>
): Promise<T> {
  const window = new AbortController();
  const close = () => window.abort();
  signals.once("SIGTERM", close);
  signals.once("SIGINT", close);
  try {
    return await run(window);
  } finally {
    signals.off("SIGTERM", close);
    signals.off("SIGINT", close);
  }
}

async function enroll(
  window: AbortController,
  save: Enrollment["save"],
  beforeExchange: () => void
): Promise<Result> {
  const expectedSubject = process.env.REVIEWER_EXPECTED_SUBJECT;
  if (!expectedSubject?.trim()) throw Error("Expected subject required");
  const attempt = createAuthorization();
  const done = Promise.withResolvers<{ status: Result; failure?: EnrollmentFailure }>();
  const handler = enrollmentHandler({
    signal: window.signal,
    ...attempt,
    save,
    exchange: (callback) => {
      return exchangeAuthorization(attempt, callback, { expectedSubject, beforeExchange });
    },
    revoke: revokeAuthorization,
    finish: (status, failure) => done.resolve({ status, failure }),
  });
  // The timeout closes admission. Let an accepted exchange finish or revoke
  // before the pod exits, even if it arrived at the end of the window.
  const server = Bun.serve({
    hostname: HOST,
    port: PORT,
    idleTimeout: 120,
    fetch: handler,
    error: () => new Response(null, { status: 500, headers: HEADERS }),
  });
  const timer = setTimeout(() => window.abort(), WINDOW_MS);
  log.info("Reviewer enrollment ready on loopback");
  const { status, failure } = await done.promise;
  if (failure)
    log.error("Reviewer enrollment failed", { stage: failure.stage, cleanup: failure.cleanup });
  clearTimeout(timer);
  await stopEnrollmentServer(server);
  return status;
}

interface StoppableServer {
  stop(force?: boolean): Promise<void>;
}
function scheduleDeadline(fn: () => void, ms: number) {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
}

// Admission has closed and the exchange has settled. Give Bun time to write
// the browser response, but do not let a stalled connection keep us alive.
export async function stopEnrollmentServer(
  server: StoppableServer,
  schedule = scheduleDeadline
): Promise<void> {
  const graceful = server.stop(false);
  const deadline = Promise.withResolvers<true>();
  const cancel = schedule(() => deadline.resolve(true), RESPONSE_FLUSH_MS);
  const stalled = await Promise.race([graceful.then(() => false), deadline.promise]).finally(
    cancel
  );
  if (stalled) await server.stop(true);
}

export async function revokeStoredGrant(
  state: SubscriptionTokenState | null,
  revoke: (grant: SubscriptionTokenState) => Promise<void>,
  remove: () => void,
  disable: (state: SubscriptionTokenState) => void
): Promise<void> {
  const current = revocableGrant(state);
  // Persist only the handles needed for retries. A crash after remote success
  // must never leave a still-fresh access token available to a successor.
  const grant: SubscriptionTokenState = {
    hostId: current.hostId,
    clientId: current.clientId,
    refreshToken: current.refreshToken,
    previousRefreshToken: current.revocationOnly
      ? current.previousRefreshToken
      : current.refreshToken,
    revocationOnly: true,
  };
  disable(grant);
  await revoke(grant);
  if (grant.revocationOnly && grant.previousRefreshToken !== grant.refreshToken) {
    await revoke({ ...grant, refreshToken: grant.previousRefreshToken });
  }
  remove();
}

async function main(command: string | undefined) {
  const { store, beginEnrollment, publish, disable, remove } = ownSubscription(process.env);
  const prior = store.read();
  if (command === "enroll") {
    if (prior) throw Error("Existing enrollment");
    const result = await withEnrollmentSignals(process, (window) =>
      enroll(window, publish, beginEnrollment)
    );
    if (result === "revoked")
      log.error(
        "Remote revocation confirmed after enrollment failure. Check offline storage before retrying."
      );
    else log.info(result);
    if (result !== "enrolled") process.exitCode = 1;
    return;
  }
  if (command === "revoke") {
    await revokeStoredGrant(prior, revokeAuthorization, remove, disable);
    log.info("revoked");
    return;
  }
  if (command !== "verify") throw Error("Expected enroll, verify or revoke");
  requireGrant(prior);
  const token = await createSubscriptionTokenSource(store).getAccessToken();
  const response = await fetch(`${OPENAI_SUBSCRIPTION_API_BASE}/models`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw Error("Catalog unavailable");
  await response.body?.cancel();
  log.info("ChatGPT plan catalog reachable");
}

if (import.meta.main) {
  try {
    await main(Bun.argv[2]);
  } catch {
    log.error(
      "Subscription operation failed. Check the command, ownership, grant and private storage."
    );
    process.exitCode = 1;
  }
}
