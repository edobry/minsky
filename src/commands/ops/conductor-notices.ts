/**
 * The sending half of the `capacity-notices` loop (mt#6091): takes waiting notices from the outbox
 * and sends each to the account owner's own channel. It runs in the Ops process, so the child that
 * reads the database and decides never has the channel's settings.
 */
import { localAccount } from "./codex-identity";
import { localCache, readPrivateReset, resetBinding } from "./reset-store";
import { parseCodexPage } from "../../../packages/domain/src/capacity/codex-observation";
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

type CodexSource = Pick<
  Parameters<NoticeOutbox["codex"]["record"]>[0],
  "owner" | "read" | "requestId"
> & { allowsPersonal?: (owner: string, now: number) => boolean };
// Current page and at most two sealed predecessors. Never jump an unread range.
const MAX_OBSERVATION_PAGES = 3;

async function recordCodex(outbox: NoticeOutbox, source: CodexSource, now: () => number) {
  const scan = await outbox.codex.record({
    ...source,
    now,
    scheduled: { allowsPersonal: source.allowsPersonal },
    maxPages: MAX_OBSERVATION_PAGES,
  });
  // Ordinary absence must not fail a Claude-only tick. Only the bounded reason
  // can leave this connection, even when the outbox rolled back a write.
  if (
    scan.state !== "unavailable" ||
    ["account", "client", "missing", "stale"].includes(scan.reason)
  )
    return undefined;
  return scan.reason;
}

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
  codex?: CodexSource
): Promise<void> {
  // Verification belongs to this connection and expires across a channel await.
  let failure: string | undefined;
  for (;;) {
    if (codex) {
      const reason = await recordCodex(outbox, codex, now);
      failure ??= reason;
    }
    const next = outbox.claim(now());
    if (next === null) break;
    const { result, reason } = await send(next, deps);
    outbox.settle(next.key, result);
    // The channel does not work now, so the others wait for the next tick.
    if (result !== "sent") throw new Error(`Conductor notice ${result}: ${reason}`);
  }
  if (failure) throw new Error(`Conductor Codex notice unavailable: ${failure}`);
}

/** A scan beside the sender, never a claim against a previous connection. */
export function createNoticeSender(input: {
  open(): Promise<NoticeOutbox>;
  now(): number;
  channel(): PrincipalChannelDeps;
  source: CodexSource;
}) {
  async function run(deliver: boolean) {
    const outbox = await input.open();
    try {
      if (deliver) await sendNotices(outbox, input.channel(), input.now, input.source);
      else {
        const reason = await recordCodex(outbox, input.source, input.now);
        if (reason) throw new Error(`Conductor Codex notice unavailable: ${reason}`);
      }
    } finally {
      outbox.close();
    }
  }
  return { deliver: () => run(true), recordOnly: () => run(false) };
}

/** The existing Mac enrollment includes Claude messages. It supplies no
 * independent permission for sending personal Codex changes. Keep them pending. */
export function localNoticeSender() {
  return createLocalNoticeSender({
    stateDir: defaultCapacityStateDir,
    cache: localCache,
    account: localAccount,
    channel: createRealPrincipalChannelDeps,
    now: Date.now,
    requestId: () => crypto.randomUUID(),
  });
}

/** Use the same owner binding, observation markers and private outbox on each tick. */
export function createLocalNoticeSender(host: {
  stateDir(): string;
  cache: typeof localCache;
  account: typeof localAccount;
  channel(): PrincipalChannelDeps;
  now(): number;
  requestId(): string;
}) {
  return createNoticeSender({
    open: () => openNoticeOutbox(host.stateDir()),
    channel: host.channel,
    now: host.now,
    source: {
      async owner() {
        const id = await host.account();
        return id ? resetBinding(id) : null;
      },
      read: (page) =>
        readPrivateReset(
          page === undefined ? "observations" : { page },
          parseCodexPage,
          host.cache()
        ),
      requestId: host.requestId,
    },
  });
}
