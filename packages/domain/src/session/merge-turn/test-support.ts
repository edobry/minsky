/** Time and a database for the tests of the merge turn. Neither passes or answers by itself. */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { LockDatabase } from "./database-lock";
import type { MergeClock } from "./patience";

/** Lets everything run that waits for a promise and not for time. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export class ManualClock implements MergeClock {
  private time = 0;
  private readonly timers = new Set<{ at: number; every?: number; action: () => void }>();

  now(): number {
    return this.time;
  }

  after(ms: number, action: () => void): () => void {
    return this.add({ at: this.time + ms, action });
  }

  every(ms: number, action: () => void): () => void {
    return this.add({ at: this.time + ms, every: ms, action });
  }

  /** How many timers somebody still counts on. */
  get pending(): number {
    return this.timers.size;
  }

  private add(timer: { at: number; every?: number; action: () => void }): () => void {
    this.timers.add(timer);
    return () => this.timers.delete(timer);
  }

  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    await settle();
    for (;;) {
      const [next] = [...this.timers].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at);
      if (!next) break;
      this.time = next.at;
      if (next.every === undefined) this.timers.delete(next);
      else next.at += next.every;
      next.action();
      await settle();
    }
    this.time = end;
  }
}

interface Connection {
  pid: number;
  alive: boolean;
  lockTimeoutMs: number;
  /** Rejects the transaction, as the driver does when its connection closes. */
  close: (error: Error) => void;
}

interface Lock {
  holder?: Connection;
  waiting: { connection: Connection; grant: () => void; fail: (error: Error) => void }[];
}

const dialect = new PgDialect();

/**
 * Advisory transaction locks as PostgreSQL has them: one holder, the others in order, a time limit
 * for the wait, and a release when the transaction or its connection ends.
 */
export class FakeLockServer implements LockDatabase {
  private nextPid = 100;
  private readonly locks = new Map<string, Lock>();
  private readonly holders = new Map<number, number>();
  /** When set, every new transaction fails with it. */
  unreachable?: Error;
  /** Signs of life that arrived. */
  signs = 0;
  /**
   * How often something was sent on a connection that is closed. The real driver answers that with
   * an uncaught exception, which ends the process.
   */
  crashes = 0;

  constructor(private readonly clock: MergeClock) {}

  /** The process or the network of the one that has the lock is gone. */
  killHolder(): void {
    for (const { holder } of this.locks.values()) {
      if (holder) this.end(holder, new Error("write CONNECTION_CLOSED"));
    }
  }

  /** The connections of those who wait break. */
  killWaiting(): void {
    for (const lock of this.locks.values()) {
      for (const { connection, fail } of lock.waiting.splice(0)) {
        const error = new Error("write CONNECTION_CLOSED");
        fail(error);
        this.end(connection, error);
      }
    }
  }

  /** The server has dropped the lock, and the driver has not noticed. */
  forgetHolder(): void {
    for (const lock of this.locks.values()) this.passOn(lock);
  }

  // eslint-disable-next-line custom/no-excessive-as-unknown -- a transaction of drizzle has many more parts than the one that is used
  transaction = (async (work: (tx: { execute: (query: SQL) => Promise<unknown> }) => unknown) => {
    if (this.unreachable) throw this.unreachable;
    const { promise: closed, reject } = Promise.withResolvers<never>();
    closed.catch(() => {});
    const pid = this.nextPid++;
    const connection: Connection = { pid, alive: true, lockTimeoutMs: Infinity, close: reject };
    const execute = (query: SQL): Promise<unknown> => this.run(query, connection);
    // The driver sends `commit` or `rollback` when the work comes to an end.
    const finish = (): void => this.checkOpen(connection);
    const working = Promise.resolve(work({ execute })).finally(finish);
    try {
      return await Promise.race([working, closed]);
    } finally {
      this.end(connection);
    }
  }) as unknown as LockDatabase["transaction"];

  // eslint-disable-next-line custom/no-excessive-as-unknown -- the same for the result of drizzle's `execute`
  execute = ((query: SQL) => this.run(query)) as unknown as LockDatabase["execute"];

  private checkOpen({ alive }: Connection): void {
    if (alive) return;
    this.crashes++;
    throw new Error("write CONNECTION_CLOSED");
  }

  private end(connection: Connection, error?: Error): void {
    connection.alive = false;
    this.holders.delete(connection.pid);
    if (error) connection.close(error);
    for (const lock of this.locks.values()) if (lock.holder === connection) this.passOn(lock);
  }

  private passOn(lock: Lock): void {
    const next = lock.waiting.shift();
    lock.holder = next?.connection;
    next?.grant();
  }

  private async run(query: SQL, connection?: Connection): Promise<unknown[]> {
    const { sql, params } = dialect.sqlToQuery(query);
    if (connection) this.checkOpen(connection);
    if (sql.includes("set_config") && connection) {
      connection.lockTimeoutMs = Number.parseInt(String(params[0]), 10);
      return [];
    }
    if (sql.includes("pg_advisory_xact_lock_shared") && connection) {
      this.holders.set(connection.pid, Number(params[1]));
      return [];
    }
    if (sql.includes("pg_advisory_xact_lock") && connection) {
      await this.takeLock(String(params[1]), connection);
      return [];
    }
    if (sql.includes("pg_backend_pid")) {
      const held = [...this.locks.values()].some(({ holder }) => holder === connection);
      return held ? [{ pid: connection?.pid }] : [];
    }
    if (sql.includes("AS number")) {
      const holder = [...this.locks.values()].find((lock) => lock.holder)?.holder;
      const number = holder && this.holders.get(holder.pid);
      return number === undefined ? [] : [{ number }];
    }
    if (sql === "SELECT 1") {
      this.signs++;
      return [];
    }
    throw new Error(`the fake database does not know: ${sql}`);
  }

  private takeLock(name: string, connection: Connection): Promise<void> {
    const lock = this.locks.get(name) ?? { waiting: [] };
    this.locks.set(name, lock);
    if (!lock.holder) {
      lock.holder = connection;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const callOff = this.clock.after(connection.lockTimeoutMs, () => {
        lock.waiting = lock.waiting.filter((other) => other.connection !== connection);
        // As drizzle throws it: its own error, with that of PostgreSQL as the cause.
        const cause = { code: "55P03", severity: "ERROR", message: "lock timeout" };
        reject(new Error("Failed query", { cause }));
      });
      const grant = (): void => {
        callOff();
        resolve();
      };
      const fail = (error: Error): void => {
        callOff();
        reject(error);
      };
      lock.waiting.push({ connection, grant, fail });
    });
  }
}
