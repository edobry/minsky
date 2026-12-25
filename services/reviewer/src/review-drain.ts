import { AsyncLocalStorage } from "node:async_hooks";

// A provider may start several async calls deep in a review. Scope its hard
// deadline to that app without coupling the model API to HTTP shutdown.
const deadline = new AsyncLocalStorage<AbortSignal>();
export const providerDeadline = (): AbortSignal | undefined => deadline.getStore();

// Names the review a provider call belongs to, for logs written far below it.
export const providerReview = new AsyncLocalStorage<string>();

type Outcome = "timed_out" | "drained";

/**
 * An admitted request can register a review after an await, and that review
 * can in turn start persistence work. Count until quiescence, including those
 * handoffs. Only reviews and merge syncs contribute to /health.inflightCount.
 */
export class ReviewDrain {
  private readonly interruption = new AbortController();
  private remaining = 0;
  private active = 0;
  private onIdle?: () => void;
  private closing?: Promise<Outcome>;
  private holding = false;

  get closed(): boolean {
    return this.closing !== undefined;
  }

  /**
   * Start no more reviews, because another process is about to take over (mt#5914). Running
   * reviews go on, and so does everything else: requests are still accepted, to be recorded
   * for that process. There is no way back.
   */
  hold(): void {
    this.holding = true;
  }

  get held(): boolean {
    return this.holding;
  }

  /** False once a restart is due or a shutdown has begun. */
  get startsReviews(): boolean {
    return !this.holding && !this.closed;
  }

  get inflightCount(): number {
    return this.active;
  }

  get pending(): number {
    return this.remaining;
  }

  // Preserve an integer review count while keeping the tray busy through
  // authenticated admission and terminal writes that outlast the model call.
  get busyCount(): number {
    return this.active || (this.remaining ? 1 : 0);
  }

  reserve(): () => void {
    this.remaining++;
    return () => {
      if (--this.remaining === 0) this.onIdle?.();
    };
  }

  follow<T>(promise: Promise<T>): Promise<T> {
    const done = this.reserve();
    promise.then(done, done);
    return promise;
  }

  review<T>(run: () => Promise<T>): Promise<T> {
    if (this.interruption.signal.aborted) {
      return Promise.reject(new Error("Reviewer shutdown interrupted work"));
    }
    this.active++;
    return this.follow(
      deadline.run(this.interruption.signal, async () => {
        try {
          return await run();
        } finally {
          this.active--;
        }
      })
    );
  }

  close(timeoutMs: number): Promise<Outcome> {
    this.closing ??= new Promise<Outcome>((resolve) => {
      if (this.remaining === 0) return resolve("drained");
      const timer = setTimeout(() => {
        this.onIdle = undefined;
        this.interruption.abort();
        resolve("timed_out");
      }, timeoutMs);
      this.onIdle = () => {
        clearTimeout(timer);
        this.onIdle = undefined;
        resolve("drained");
      };
    });
    return this.closing;
  }
}
