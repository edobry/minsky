/**
 * Does one step again and again, until it is closed (mt#7117). A step that fails is tried again,
 * ever more rarely, and never ends the loop or reaches the process as an unhandled rejection: that
 * would end the server and every other chat with it.
 */
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";

/** This many failures in a row are more than a file that was replaced at the wrong moment. */
const STUCK_AFTER = 3;
const MAX_PAUSE_MS = 60_000;

export abstract class StepLoop {
  private closed = false;
  private woken = false;
  private endPause: () => void = () => {};
  /** Resolves when the loop has ended. */
  finished: Promise<void> = Promise.resolve();

  /** `name` is for the log. `failurePauseMs` is the first pause after a failure. */
  constructor(
    private readonly name: string,
    private readonly failurePauseMs: number
  ) {}

  protected abstract step(): Promise<void>;
  /** Null: nothing to do until {@link wake}. */
  protected abstract pauseMs(): number | null;
  /** The step keeps failing. Called once, until one works again. */
  protected abstract onStuck(error: string): void;
  protected abstract onClosed(): void;

  get open(): boolean {
    return !this.closed;
  }

  protected start(): void {
    this.finished = this.run();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  /** Look again at once, also when the loop is in the middle of a step. */
  protected wake(): void {
    this.woken = true;
    this.endPause();
  }

  private async run(): Promise<void> {
    let failures = 0;
    let lastError = "";
    while (!this.closed) {
      try {
        await this.step();
        failures = 0;
        lastError = "";
      } catch (err) {
        failures += 1;
        const error = String(getLoggableErrorSummary(err));
        if (error !== lastError) log.error(`[driven-session] ${this.name}: ${error}`);
        lastError = error;
        if (failures === STUCK_AFTER) this.guarded(() => this.onStuck(error));
      }
      if (!this.closed) {
        await this.pause(
          failures === 0
            ? this.pauseMs()
            : Math.min(this.failurePauseMs * 2 ** Math.min(failures, 10), MAX_PAUSE_MS)
        );
      }
    }
    this.guarded(() => this.onClosed());
  }

  private guarded(act: () => void): void {
    try {
      act();
    } catch (err) {
      log.error(`[driven-session] ${this.name}: ${getLoggableErrorSummary(err)}`);
    }
  }

  private async pause(ms: number | null): Promise<void> {
    if (!this.woken) {
      await new Promise<void>((resolve) => {
        const timer = ms === null ? undefined : setTimeout(resolve, ms);
        timer?.unref();
        this.endPause = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    this.woken = false;
  }
}
