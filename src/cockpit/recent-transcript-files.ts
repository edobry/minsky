/** The busiest hour measured for verify-cockpit-memory had 101 writers.
 * Keep this cap independent of the number of archived files on disk. */
const RECENT_FILES = 101;
type SizeListener = (size: number | undefined, previous: number) => void;
type Subscribe = (path: string, listener: SizeListener) => (() => void) | undefined;

export class RecentTranscriptFiles {
  private readonly observers = new Map<string, () => void>();
  private stopped = false;

  constructor(
    private readonly subscribe: Subscribe,
    private readonly changed: (path: string) => void,
    private readonly limit = RECENT_FILES
  ) {}

  /** Files that already signalled while discovery was running are newer than the snapshot. */
  seed(times: ReadonlyMap<string, number>) {
    if (this.stopped) return;
    const live = [...this.observers.keys()];
    const newest = [...times]
      .filter(([path]) => !this.observers.has(path))
      .sort((a, b) => b[1] - a[1]);
    const seeded: string[] = [];
    for (const [path] of newest) {
      if (this.observers.size >= this.limit) break;
      this.touch(path);
      if (this.observers.has(path)) seeded.push(path);
    }
    // Registration is newest first so a failure can fall through. Restore
    // eviction order without reopening the successful subscriptions.
    for (const path of seeded.reverse()) this.touch(path);
    for (const path of live) this.touch(path);
  }

  touch(path: string) {
    if (this.stopped) return;
    const existing = this.observers.get(path);
    if (existing) {
      this.observers.delete(path);
      this.observers.set(path, existing);
      return;
    }
    const cancel = this.subscribe(path, (size, previous) => {
      if (!cancel || this.observers.get(path) !== cancel) return;
      if (size === undefined) {
        this.observers.delete(path);
        cancel();
        return;
      }
      if (size === previous) return;
      this.touch(path);
      this.changed(path);
    });
    if (!cancel) return;
    // Replace a working subscription only after its successor registered.
    const oldest = this.observers.keys().next().value;
    if (this.observers.size >= this.limit && oldest !== undefined) {
      this.observers.get(oldest)?.();
      this.observers.delete(oldest);
    }
    this.observers.set(path, cancel);
  }

  stop() {
    this.stopped = true;
    for (const cancel of this.observers.values()) cancel();
    this.observers.clear();
  }
}
