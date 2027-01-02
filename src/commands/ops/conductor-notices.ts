/**
 * The sending half of the `capacity-notices` loop (mt#6091): takes waiting notices from the outbox
 * and sends each to the account owner's own channel. It runs in the Ops process, so the child that
 * reads the database and decides never has the channel's settings.
 */
import {
  captureResetDay,
  localDaySource,
  type ResetDaySource,
  type ResetService,
} from "./conductor-reset-delivery";
import { defaultCapacityStateDir } from "../../../packages/domain/src/capacity/live";
import {
  openNoticeOutbox,
  type NoticeOutbox,
  type StoredNotice,
} from "../../../packages/domain/src/capacity/notice-outbox";
import {
  createRealPrincipalChannelDeps,
  notifyPrincipal,
  type PrincipalChannelDeps,
} from "../../../packages/domain/src/notify/principal-channel";

const SEND_TIMEOUT_MS = 20_000;
/** Failures from before a connection existed: the request cannot have arrived. */
const NEVER_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

/**
 * Sends one notice and says whether it may be tried again. A timeout, a dropped connection or a
 * server error can follow a delivery, so those are not repeated.
 */
async function send(
  notice: StoredNotice,
  deps: PrincipalChannelDeps
): Promise<{ result: "sent" | "unconfirmed" | "retry"; reason: string }> {
  let mayHaveArrived = false;
  const result = await notifyPrincipal({
    message: notice.text,
    silent: !notice.ring,
    deps: {
      ...deps,
      async fetchFn(url, init) {
        mayHaveArrived = true;
        try {
          const response = await deps.fetchFn(url, {
            ...init,
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          });
          mayHaveArrived = response.ok || response.status >= 500;
          return response;
        } catch (error) {
          mayHaveArrived = !NEVER_CONNECTED.has(String((error as { code?: unknown })?.code));
          throw error;
        }
      },
    },
  });
  if (result.delivered) return { result: "sent", reason: "" };
  return { result: mayHaveArrived ? "unconfirmed" : "retry", reason: result.reason };
}

/** Sends what is waiting. Throws, without any channel detail, when something was not delivered. */
export async function sendNotices(
  outbox: NoticeOutbox,
  deps: PrincipalChannelDeps,
  now: () => number = Date.now,
  source?: ResetDaySource
): Promise<void> {
  let failed = false;
  if (source) {
    try {
      await captureResetDay(outbox.resetDays, source, now);
    } catch {
      // intentional-swallow: the independent principal channel must run even on a bad marker.
      failed = true;
    }
  }
  for (let next = outbox.claim(now()); next !== null; next = outbox.claim(now())) {
    const { result, reason } = await send(next, deps);
    outbox.settle(next.key, result);
    // The channel does not work now, so the others wait for the next tick.
    if (result !== "sent") throw new Error(`Conductor notice ${result}: ${reason}`);
  }
  if (failed) throw new Error("Cannot reconcile reset day");
}

/** Production wiring: the real outbox and the real channel. */
export async function sendWaitingNotices(service?: ResetService): Promise<void> {
  const outbox = await openNoticeOutbox(defaultCapacityStateDir());
  try {
    await sendNotices(outbox, createRealPrincipalChannelDeps(), Date.now, localDaySource(service));
  } finally {
    outbox.close();
  }
}
