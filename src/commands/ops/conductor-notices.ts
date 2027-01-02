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
import { resetNoticeStateSchema } from "../../../packages/domain/src/capacity/codex-reset-notice";
import {
  captureResetDay,
  localDaySource,
  type ResetDaySource,
  type ResetService,
} from "./conductor-reset-delivery";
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
  resolvePrincipalChannel,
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

function isCodexSource(source: CodexSource | ResetDaySource): source is CodexSource {
  return "owner" in source;
}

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
  if (scan.state !== "unavailable" && scan.pendingEvidence) return "gap";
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

type PersonalCheck = {
  chatId: string | undefined;
  owner: CodexSource["owner"];
  read: CodexSource["read"];
  snapshot: CodexSource["personalSnapshot"];
  proof: ReturnType<NoticeOutbox["codex"]["deliveryCheck"]>;
  now: () => number;
};

function personalCheck(
  outbox: NoticeOutbox,
  source: CodexSource,
  key: string,
  now: () => number
): PersonalCheck {
  return {
    chatId: source.personalChatId,
    proof: outbox.codex.deliveryCheck(key),
    owner: () => source.owner(),
    read: (index) => source.read(index),
    snapshot: (indices) => source.personalSnapshot?.(indices) ?? null,
    now,
  };
}

// Capture the asynchronous reads, then reconcile the owner's signed snapshot
// synchronously at the point of transport or final suppression.
async function prepareCheck(permission: PersonalCheck) {
  const { indices, current } = permission.proof();
  const archives = await Promise.all(indices.map((index) => permission.read(index)));
  const owner = await permission.owner();
  const head = owner ? await permission.read() : null;
  if (!head || owner !== (await permission.owner())) return () => false;
  const last = await permission.read();
  return () => {
    const snapshot = permission.snapshot?.(indices);
    return (
      !!snapshot &&
      snapshot.owner === owner &&
      Bun.deepEquals(head, last) &&
      Bun.deepEquals(last, snapshot.head) &&
      Bun.deepEquals(archives, snapshot.archives ?? []) &&
      current(owner, snapshot.head, archives, permission.now)
    );
  };
}

async function confirmSuppression(
  outbox: NoticeOutbox,
  key: string,
  deps: PrincipalChannelDeps,
  source: CodexSource,
  now: () => number
) {
  const permission = personalCheck(outbox, source, key, now);
  let confirm: () => boolean;
  try {
    const channel = await resolvePrincipalChannel(deps);
    if (!channel.configured || channel.config.chatId !== permission.chatId) return;
    confirm = await prepareCheck(permission);
  } catch {
    // intentional-swallow: unavailable private evidence leaves the notice pending.
    return;
  }
  outbox.suppress(key, now, () => {
    try {
      return confirm();
    } catch {
      // intentional-swallow: a failed final snapshot cannot authorize suppression.
      return false;
    }
  });
}

/**
 * Sends one notice and says whether it may be tried again. A timeout, a dropped connection or a
 * server error can follow a delivery, so those are not repeated.
 */
async function send(
  outbox: NoticeOutbox,
  notice: StoredNotice,
  deps: PrincipalChannelDeps,
  permission?: PersonalCheck
): Promise<{ result: "sent" | "unconfirmed" | "retry" | "deferred"; reason: string }> {
  let mayHaveArrived = false;
  let checkingCodex = false;
  const result = await notifyPrincipal({
    message: notice.text,
    silent: !notice.ring,
    deps: {
      ...deps,
      async fetchFn(url, init) {
        let confirm: (() => boolean) | undefined;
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
          confirm = await prepareCheck(permission);
        }
        const start = () => {
          checkingCodex = false;
          mayHaveArrived = true;
          return deps.fetchFn(url, {
            ...init,
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          });
        };
        try {
          const request = confirm ? outbox.startCodex(notice, confirm, start) : start();
          if (!request) throw new Error("Codex notice permission unavailable");
          const response = await request;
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
  source?: CodexSource | ResetDaySource,
  resetDay?: ResetDaySource
): Promise<void> {
  const codex = source && isCodexSource(source) ? source : undefined;
  const day = resetDay ?? (source && !isCodexSource(source) ? source : undefined);
  let resetFailed = false;
  if (day) {
    try {
      await captureResetDay(outbox.resetDays, day, now);
    } catch {
      // intentional-swallow: the independent principal channel must run even on a bad marker.
      resetFailed = true;
    }
  }
  // Verification belongs to this connection and expires across a channel await.
  let failure: string | undefined;
  const deferred: string[] = [];
  // The proofless search budget belongs to this tick, across every Claude send.
  const skipped: string[] = [];
  const retire: string[] = [];
  for (;;) {
    if (codex && deferred.length < MAX_MESSAGES_PER_DAY) {
      const reason = await recordCodex(outbox, codex, now);
      failure ??= reason;
    }
    const next = outbox.claim(now(), deferred, skipped, retire);
    if (next === null) break;
    const permission =
      next.kind === "codex-change" && codex
        ? personalCheck(outbox, codex, next.key, now)
        : undefined;
    const { result, reason } = await send(outbox, next, deps, permission);
    if (result === "deferred") {
      // No transport attempt. Leave this key pending for a new tick, but
      // still let independent notices use the channel on this one.
      deferred.push(next.key);
      outbox.settle(next.key, "deferred", next);
      continue;
    }
    outbox.settle(next.key, result, next);
    // The channel does not work now, so the others wait for the next tick.
    if (result !== "sent") throw new Error(`Conductor notice ${result}: ${reason}`);
  }
  if (codex) for (const key of retire) await confirmSuppression(outbox, key, deps, codex, now);
  if (deferred.length) throw new Error("Conductor notice retry: send-failed");
  if (failure) throw new Error(`Conductor Codex notice unavailable: ${failure}`);
  if (resetFailed) throw new Error("Cannot reconcile reset day");
}

/** A scan beside the sender, never a claim against a previous connection. */
export function createNoticeSender(input: {
  open(): Promise<NoticeOutbox>;
  now(): number;
  channel(): PrincipalChannelDeps;
  source: CodexSource;
  resetDay?: ResetDaySource;
}) {
  async function run(deliver: boolean) {
    const outbox = await input.open();
    try {
      if (deliver) {
        await sendNotices(outbox, input.channel(), input.now, input.source, input.resetDay);
      } else {
        const reason = await recordCodex(outbox, input.source, input.now);
        if (reason) throw new Error(`Conductor Codex notice unavailable: ${reason}`);
      }
    } finally {
      outbox.close();
    }
  }
  return { deliver: () => run(true), recordOnly: () => run(false) };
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
    resetDay: {
      read: () =>
        readPrivateReset("notice", (value) => resetNoticeStateSchema.parse(value), host.cache()),
      requestId: host.requestId,
    },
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
