import { closeSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { log } from "@minsky/shared/logger";
import { notificationShortId } from "@minsky/domain/ask/principal-page";
import { claimNextAskNotification, type AskNotification } from "@minsky/domain/ask/notification";
import { sendTelegramMessage, type FetchFn } from "@minsky/domain/notify/telegram-transport";
import { PersistenceUnavailableError } from "@minsky/domain/persistence/unconfigured-provider";
import {
  buildEntityLink,
  loadEntityLinkBases,
  type EntityLinkBases,
} from "../adapters/shared/entity-links";
import { describeServerPersistenceUnavailability } from "./db-providers";
import { getStateDir } from "./lifecycle";
import { createIntervalSweeper } from "./sweepers";

// Match the Cockpit inbox badge. One claim per tick leaves later Asks free to be answered.
const INTERVAL_MS = 10_000;
// Same bound as the other outbound principal notices in ops/conductor-notices.
const SEND_TIMEOUT_MS = 20_000;

interface Channel {
  chatId: string;
  token: string;
}

interface Failure {
  stage: "activation" | "claim" | "delivery";
  askId?: string;
  status?: number;
  persistence?: "unconfigured" | "unavailable" | "unknown";
}

// Keep the distinction in the Cockpit diagnosis without logging the driver detail
// that follows it. Unrecognized messages and raw transport errors stay private.
function persistenceCause(error: PersistenceUnavailableError): NonNullable<Failure["persistence"]> {
  if (error.message.startsWith("Persistence is not configured:")) return "unconfigured";
  if (error.message.startsWith("Postgres IS configured,")) return "unavailable";
  return "unknown";
}

export interface AskNotificationDeps {
  schedule: typeof createIntervalSweeper;
  activatedAtNs(): bigint;
  claim(sinceNs: bigint): Promise<AskNotification | null>;
  links(): Promise<EntityLinkBases>;
  fetchFn: FetchFn;
  report(failure: Failure): void;
}

/**
 * An empty file marks the first activation on this installation. Opening for
 * append without writing preserves its timestamp, including on concurrent starts.
 * Use the same lower bound after a restart so pending work survives downtime.
 */
export function askNotificationsActivatedAtNs(dir: string): bigint {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(join(dir, "ask-notifications.started"), "a", 0o600);
  try {
    return fstatSync(fd, { bigint: true }).mtimeNs;
  } finally {
    closeSync(fd);
  }
}

function notificationText(ask: AskNotification, bases: EntityLinkBases): string {
  const label = notificationShortId(ask.shortId) ?? ask.id;
  const link = buildEntityLink("ask", ask.id, bases);
  const message = `I need your answer on ${label} in Cockpit.`;
  return link ? `${message}\n${link}` : message;
}

export function startAskNotifications(channel: Channel, deps: AskNotificationDeps): () => void {
  // The inbound channel also supports groups. Personal decisions belong only in a private chat.
  if (!/^[1-9]\d*$/.test(channel.chatId)) return () => {};

  let sinceNs: bigint | undefined;
  const shutdown = new AbortController();
  const stop = deps.schedule({
    name: "ask notifications",
    intervalMs: INTERVAL_MS,
    async tick(signal) {
      const failure: Failure = { stage: "activation" };
      try {
        sinceNs ??= deps.activatedAtNs();
        const bases = await deps.links();
        if (signal.aborted || shutdown.signal.aborted) return { ok: false };
        failure.stage = "claim";
        const ask = await deps.claim(sinceNs);
        if (!ask) return { ok: true };

        // No plain-text or topic retry. A lost acknowledgement may follow actual delivery.
        failure.stage = "delivery";
        failure.askId = ask.id;
        const result = await sendTelegramMessage({
          token: channel.token,
          chatId: channel.chatId,
          text: notificationText(ask, bases),
          fetchFn: (url, init) =>
            deps.fetchFn(url, {
              ...init,
              signal: AbortSignal.any([
                signal,
                shutdown.signal,
                AbortSignal.timeout(SEND_TIMEOUT_MS),
              ]),
            }),
        });
        if (result.ok) return { ok: true };
        if (result.status !== undefined) failure.status = result.status;
      } catch (error) {
        // intentional-swallow: report only the stage and known cause, never a bot token URL.
        if (failure.stage === "claim" && error instanceof PersistenceUnavailableError) {
          failure.persistence = persistenceCause(error);
        }
      }
      deps.report(failure);
      return { ok: false };
    },
  });
  return () => {
    shutdown.abort();
    stop();
  };
}

export function startLocalAskNotifications(
  channel: Channel,
  getDb: () => Promise<PostgresJsDatabase | null>
): () => void {
  if (process.env.NODE_ENV === "test") return () => {};
  return startAskNotifications(channel, {
    schedule: createIntervalSweeper,
    activatedAtNs: () => askNotificationsActivatedAtNs(getStateDir()),
    async claim(sinceNs) {
      const db = await getDb();
      if (!db)
        throw new PersistenceUnavailableError(await describeServerPersistenceUnavailability());
      return claimNextAskNotification(db, sinceNs);
    },
    links: loadEntityLinkBases,
    fetchFn: fetch,
    report: (failure) => log.warn("cockpit: Ask notification failed", { ...failure }),
  });
}
