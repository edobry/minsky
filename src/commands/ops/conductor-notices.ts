/**
 * The sending half of the `capacity-notices` loop (mt#6091): takes waiting notices from the outbox
 * and sends each to the account owner's own channel. It runs in the Ops process, so the child that
 * reads the database and decides never has the channel's settings.
 */
import { localAccount, localCodexHome } from "./codex-identity";
import { localCache, readPrivateReset, resetBinding } from "./reset-store";
import {
  parseCodexPage,
  type CodexPage,
} from "../../../packages/domain/src/capacity/codex-observation";
import { defaultCapacityStateDir } from "../../../packages/domain/src/capacity/live";
import {
  MAX_MESSAGES_PER_DAY,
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
> & {
  /** The host supplies the approved chat independently of channel configuration. */
  personalChatId?: string;
  /** Confirm the owner, head and requested archive pages together without yielding. */
  personalSnapshot?: (indices: readonly number[]) => {
    owner: string;
    head: CodexPage;
    archives?: readonly (CodexPage | null)[];
  } | null;
  allowsPersonal?: (owner: string, now: number, chatId: string) => boolean;
};
// Current page and at most two sealed predecessors. Never jump an unread range.
const MAX_OBSERVATION_PAGES = 3;

async function recordCodex(outbox: NoticeOutbox, source: CodexSource, now: () => number) {
  const chatId = source.personalChatId;
  const grant = source.allowsPersonal;
  const snapshot = source.personalSnapshot;
  const scan = await outbox.codex.record({
    ...source,
    now,
    scheduled: {
      allowsPersonal: (owner, at) =>
        typeof chatId === "string" &&
        chatId.trim().length > 0 &&
        source.personalChatId === chatId &&
        typeof snapshot === "function" &&
        source.personalSnapshot === snapshot &&
        source.allowsPersonal === grant &&
        grant?.(owner, at, chatId) === true,
    },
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
  deps: PrincipalChannelDeps,
  permission?: {
    chatId: string | undefined;
    owner: CodexSource["owner"];
    read: CodexSource["read"];
    snapshot: CodexSource["personalSnapshot"];
    proof: ReturnType<NoticeOutbox["codex"]["deliveryCheck"]>;
    now: () => number;
  }
): Promise<{ result: "sent" | "unconfirmed" | "retry" | "deferred"; reason: string }> {
  let mayHaveArrived = false;
  let checkingCodex = false;
  const result = await notifyPrincipal({
    message: notice.text,
    silent: !notice.ring,
    deps: {
      ...deps,
      async fetchFn(url, init) {
        if (notice.kind === "codex-change") {
          checkingCodex = true;
          // The source can advance independently of the outbox while credentials
          // resolve. Check the actual destination and re-read the signed page.
          // Leave the original notice pending if either check fails.
          const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          if (
            !permission?.chatId ||
            typeof body !== "object" ||
            body === null ||
            !("chat_id" in body) ||
            body.chat_id !== permission.chatId
          )
            throw new Error("Codex notice permission unavailable");
          const { indices, current } = permission.proof();
          const archives = await Promise.all(indices.map((index) => permission.read(index)));
          const owner = await permission.owner();
          const head = owner ? await permission.read() : null;
          if (!head || owner !== (await permission.owner()))
            throw new Error("Codex notice permission unavailable");
          // The producer can advance during the second owner lookup. The owner
          // can also change during that final read. Reconcile both in one
          // synchronous host snapshot and do not yield again before transport.
          const last = await permission.read();
          const snapshot = permission.snapshot?.(indices);
          if (
            !snapshot ||
            snapshot.owner !== owner ||
            !Bun.deepEquals(head, last) ||
            !Bun.deepEquals(last, snapshot.head) ||
            !Bun.deepEquals(archives, snapshot.archives ?? []) ||
            !current(owner, snapshot.head, archives, permission.now)
          )
            throw new Error("Codex notice permission unavailable");
        }
        checkingCodex = false;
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
  if (checkingCodex) return { result: "deferred", reason: result.reason };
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
  const deferred: string[] = [];
  // The proofless search budget belongs to this tick, across every Claude send.
  const skipped: string[] = [];
  for (;;) {
    if (codex && deferred.length < MAX_MESSAGES_PER_DAY) {
      const reason = await recordCodex(outbox, codex, now);
      failure ??= reason;
    }
    const next = outbox.claim(now(), deferred, skipped);
    if (next === null) break;
    const permission =
      next.kind === "codex-change" && codex
        ? {
            chatId: codex.personalChatId,
            proof: outbox.codex.deliveryCheck(next.key),
            owner: () => codex.owner(),
            read: (index?: number) => codex.read(index),
            snapshot: (indices: readonly number[]) => codex.personalSnapshot?.(indices) ?? null,
            now,
          }
        : undefined;
    const { result, reason } = await send(next, deps, permission);
    if (result === "deferred") {
      // No transport attempt. Leave this key pending for a new tick, but
      // still let independent notices use the channel on this one.
      deferred.push(next.key);
      outbox.settle(next.key, "deferred");
      continue;
    }
    outbox.settle(next.key, result);
    // The channel does not work now, so the others wait for the next tick.
    if (result !== "sent") throw new Error(`Conductor notice ${result}: ${reason}`);
  }
  if (deferred.length) throw new Error("Conductor notice retry: send-failed");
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
    codexHome: localCodexHome,
    channel: createRealPrincipalChannelDeps,
    now: Date.now,
    requestId: () => crypto.randomUUID(),
  });
}

/** Use the same owner binding, observation markers and private outbox on each tick. */
export function createLocalNoticeSender(host: {
  stateDir(): string;
  cache: typeof localCache;
  codexHome(): string;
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
        const id = await localAccount(host.codexHome());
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
