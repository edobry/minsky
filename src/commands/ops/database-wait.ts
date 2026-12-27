/**
 * Whether the database the ops jobs use can be used right now (mt#6042).
 *
 * Ops adds no reconnecting of its own. When the database is away at the start, the
 * container holds a degraded substitute for `persistence`, retries it on each `get()`
 * and reports the recovery through `onRecovered` (mt#5324), as for the Minsky server.
 * This module asks for `persistence`, which is what drives that retry, and listens for
 * the recovery.
 *
 * A database that stops while Ops runs leaves the real provider in place, so for that
 * case a query is sent: the server's readiness probe (mt#4471), never waited for by the
 * health body.
 */
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import {
  createReadinessProbe,
  type ReadinessProbe,
} from "@minsky/domain/persistence/readiness-probe";
import { classifyConnectionFailure } from "@minsky/domain/persistence/connection-failure";
import { isSqlCapable } from "@minsky/domain/persistence/types";
import { isDegradedSubstitute } from "@minsky/domain/persistence/unconfigured-provider";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";

/** A query that takes longer than this counts as no answer. The server's probe uses the same. */
const ANSWER_TIMEOUT_MS = 5_000;

/**
 * The server saying that it is stopping or starting (`57P01` to `57P03`, what queries
 * get while Postgres restarts) or that the connection broke (class `08`). A cancelled
 * statement (`57014`) is not among them: that is the job's own query being slow.
 */
const SERVER_GOING_OR_COMING = /^(08...|57P0[123])$/;

/**
 * Whether a tick's error says that the database was the reason: it could not be
 * reached, or the connection was lost. The kinds are those of
 * `classifyConnectionFailure`, which reads the driver's code from the error's cause
 * chain, so an error wrapped by Drizzle or by the job counts. A rejected login does
 * not count, because waiting does not cure it. An error without a code counts only
 * when it is the provider's own "persistence unavailable".
 */
export function databaseWasTheReason(error: unknown): boolean {
  let link: unknown = error;
  for (let depth = 0; depth < 8 && typeof link === "object" && link !== null; depth++) {
    if ((link as { bootDeferrable?: unknown }).bootDeferrable === true) return true;
    link = (link as { cause?: unknown }).cause;
  }
  const { kind, code } = classifyConnectionFailure(error);
  if (kind === "auth") return false;
  return kind !== "unknown" || (code !== null && SERVER_GOING_OR_COMING.test(code));
}

/**
 * Why the database cannot be used. `not-set-up`: Ops has not been able to set up its
 * database since it started, because nothing accepts the connection or because the
 * database answers but cannot be used as it is (the `vector` extension is missing, for
 * example). `no-answer`: it was set up, and a test query now fails or takes too long.
 */
export type OpsDatabaseAwayReason = "not-set-up" | "no-answer";

export interface OpsDatabase {
  /**
   * True while the database cannot be used, from what is known now. It never waits: it
   * starts a question whose answer the next call sees.
   */
  away(): boolean;
  /** As `away()`, with the reason: null while the database can be used. */
  awayBecause(): OpsDatabaseAwayReason | null;
  /** Ask the database now. False when it does not answer. */
  answers(): Promise<boolean>;
  /** Call `listener` each time the database is usable again after it was not. */
  onReturned(listener: () => void): void;
}

export function createOpsDatabase(
  container: AppContainerInterface,
  timeoutMs: number = ANSWER_TIMEOUT_MS
): OpsDatabase {
  const listeners: Array<() => void> = [];
  let lastAnswered = true;
  let probe: ReadinessProbe | undefined;

  const persistence = (): unknown =>
    container.has?.("persistence") ? container.get("persistence") : undefined;

  /** True while the container is still without the real provider. */
  const substituted = (provider: unknown): boolean =>
    isDegradedSubstitute(provider) || container.isRecovering?.("persistence") === true;

  const note = (answered: boolean, reason?: string): void => {
    if (answered === lastAnswered) return;
    lastAnswered = answered;
    if (!answered) {
      log.warn("ops_database.away", { event: "ops_database.away", reason });
      return;
    }
    log.info("ops_database.returned", { event: "ops_database.returned" });
    for (const listener of listeners) listener();
  };

  const answers = async (): Promise<boolean> => {
    const provider = persistence();
    if (substituted(provider)) {
      note(false);
      return false;
    }
    // No database configured, or none in this container: nothing to wait for.
    if (!isSqlCapable(provider) || !provider.getRawSqlConnection) return true;
    probe ??= createReadinessProbe({
      timeoutMs,
      runProbeQuery: async () => {
        const current = persistence();
        const sql = isSqlCapable(current) ? await current.getRawSqlConnection?.() : null;
        if (!sql) throw new Error("no raw database connection");
        await sql`select 1`;
      },
    });
    const result = await probe.check();
    note(result.ok, result.reason);
    return result.ok;
  };

  container.onRecovered?.("persistence", () => {
    // The substitute never answered, so this is a return even if nothing had asked yet.
    lastAnswered = false;
    note(true);
  });

  const awayBecause = (): OpsDatabaseAwayReason | null => {
    if (substituted(persistence())) {
      note(false);
      return "not-set-up";
    }
    void answers().catch((error) => {
      log.warn("ops_database.question_failed", { error: getLoggableErrorSummary(error) });
    });
    return lastAnswered ? null : "no-answer";
  };

  return {
    away: () => awayBecause() !== null,
    awayBecause,
    answers,
    onReturned: (listener) => void listeners.push(listener),
  };
}
