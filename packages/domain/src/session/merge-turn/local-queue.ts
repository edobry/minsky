/**
 * First come, first served among the merges of one process.
 *
 * The lock in the database works between processes. This queue stands in front of it, because most
 * merges come through one MCP server: here the order is exact, and only the first in line takes a
 * database connection to wait with.
 */
import type { MergeClock, Patience } from "./patience";

interface Entry {
  who: string;
  /** Set while the entry waits; called when it becomes the first. */
  wake?: () => void;
}

export class LocalQueue {
  private readonly lines = new Map<string, Entry[]>();

  constructor(private readonly clock: MergeClock) {}

  /** Who has the turn now, or undefined when nobody has. */
  first(name: string): string | undefined {
    return this.lines.get(name)?.[0]?.who;
  }

  /**
   * Resolves to the function that ends the turn once `who` is first, or to undefined when the
   * patience ran out before that. Then `who` is no longer in the line.
   */
  async enter(name: string, who: string, patience: Patience): Promise<(() => void) | undefined> {
    const line = this.lines.get(name) ?? [];
    this.lines.set(name, line);
    const entry: Entry = { who };
    line.push(entry);
    const leave = (): void => this.leave(name, entry);

    if (line[0] === entry) return leave;
    const isFirst = await this.waitUntilFirst(entry, patience);
    if (isFirst) return leave;
    leave();
    return undefined;
  }

  private waitUntilFirst(entry: Entry, { deadline, signal }: Patience): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (isFirst: boolean): void => {
        cancelTimer();
        signal?.removeEventListener("abort", giveUp);
        entry.wake = undefined;
        resolve(isFirst);
      };
      const giveUp = (): void => finish(false);
      const cancelTimer = this.clock.after(Math.max(0, deadline - this.clock.now()), giveUp);
      signal?.addEventListener("abort", giveUp, { once: true });
      entry.wake = () => finish(true);
    });
  }

  private leave(name: string, entry: Entry): void {
    const line = this.lines.get(name);
    const position = line?.indexOf(entry) ?? -1;
    if (!line || position < 0) return;
    line.splice(position, 1);
    if (line.length === 0) this.lines.delete(name);
    else if (position === 0) line[0]?.wake?.();
  }
}
