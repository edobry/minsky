import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";

/** The presence claim writes that a tool call starts and does not wait for (mt#2562). */
export class ClaimWrites {
  private readonly open = new Set<Promise<void>>();

  /** Presence is best effort: a write that fails is logged and reaches no caller. */
  follow(write: Promise<void>, tool: string): void {
    const ended = write
      .catch((err: unknown) => {
        log.debug("presence claim write failed (non-blocking)", {
          error: getLoggableErrorSummary(err),
          tool,
        });
      })
      .finally(() => this.open.delete(ended));
    this.open.add(ended);
  }

  /**
   * Resolves once every write followed so far has ended, also one that failed or found nothing to
   * claim. For tests.
   */
  async settled(): Promise<void> {
    await Promise.all(this.open);
  }
}
