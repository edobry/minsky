/**
 * Calls that only wait for a status, on a server that has to restart (mt#6021).
 *
 * The local MCP server restarts for new code once no call is running. With many clients, long waits
 * overlap all the time, so that moment never came: it waited its full 33 minutes and then cut off
 * 18 calls. A wait changes nothing and can be asked again, so it ends when a restart is due.
 *
 * The restart concerns every call on the server, so it travels as the context the call runs in and
 * not as an argument. Outside such a server, as in the CLI, a wait simply waits.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** Marks the result of a wait that ended for a restart. No other result has this field. */
export interface EndedForRestart {
  notFinished: string;
}

export const SERVER_RESTARTS =
  "NOT FINISHED. The Minsky server restarts for new code, so this wait ended early.";

export const ENDED_FOR_RESTART: EndedForRestart = {
  notFinished:
    `${SERVER_RESTARTS} The rest of this result is the last known state, not the outcome. ` +
    "Make the same call again in about a minute.",
};

/** The restart of one server, and the calls that run on it. */
export class ServerRestart {
  private due = false;
  private readonly pauses = new Set<() => void>();
  private readonly ended = new Set<object>();

  get isDue(): boolean {
    return this.due;
  }

  /** How many calls ended their wait early. */
  get endedWaits(): number {
    return this.ended.size;
  }

  /** From now on, the waits of this server's calls end after their next look. */
  announce(): void {
    this.due = true;
    for (const end of this.pauses) end();
  }

  /** Runs a call so that the waits in it learn of the restart. */
  run<T>(call: () => T): T {
    return hosting.run({ restart: this }, call);
  }

  /** Pauses for the call with this context. True, at once, when the restart is due. */
  async endsPause(context: object, pause: () => Promise<void>): Promise<boolean> {
    if (!this.due) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.pauses.add(resolve);
      await Promise.race([pause(), promise]).finally(() => this.pauses.delete(resolve));
    }
    if (this.due) this.ended.add(context);
    return this.due;
  }
}

const hosting = new AsyncLocalStorage<{ restart: ServerRestart }>();

/** Whether the server that runs this call waits for its calls to end, to restart after them. */
export function isRestartDue(): boolean {
  return hosting.getStore()?.restart.isDue ?? false;
}

/**
 * The pause between two looks of a wait. Resolves to true, at once, when the server has to restart:
 * the wait then returns what it saw last, with {@link ENDED_FOR_RESTART}.
 */
export async function pauseOrRestart(
  ms: number,
  sleep: (ms: number) => Promise<void>
): Promise<boolean> {
  const context = hosting.getStore();
  if (context) return context.restart.endsPause(context, () => sleep(ms));
  await sleep(ms);
  return false;
}
