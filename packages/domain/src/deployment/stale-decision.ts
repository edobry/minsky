/**
 * One running service deciding whether a moved checkout makes it stale. The Minsky server, the
 * reviewer and the ops daemon all decide through this, so they agree on what a slow and what a
 * failed decision means.
 */

/**
 * Which of the changed files make the service stale. A promise is allowed because the real answer
 * follows the service's imports, and its other work has to go on meanwhile.
 */
export type StaleFilesFn = (
  changedFiles: readonly string[],
  repoRoot: string
) => string[] | Promise<string[]>;

export class StaleDecision {
  private running: Promise<void> | null = null;

  constructor(
    private readonly staleFiles: StaleFilesFn,
    /** Told about a rule that failed, and about a `settle` that threw. */
    private readonly onFailure: (err: unknown) => void
  ) {}

  /** Whether a decision is being made. Do not start another one meanwhile. */
  isRunning(): boolean {
    return this.running !== null;
  }

  /**
   * Hands `settle` the files that make the service stale, at once or later. When the rule fails,
   * that is every changed file: a restart too many costs a pause, a missing one leaves old code
   * running with nothing to show it.
   */
  decide(
    changedFiles: readonly string[],
    repoRoot: string,
    settle: (relevant: readonly string[]) => void
  ): void {
    const failed = (err: unknown) => {
      this.onFailure(err);
      settle(changedFiles);
    };
    let answer: string[] | Promise<string[]>;
    try {
      answer = this.staleFiles(changedFiles, repoRoot);
    } catch (err: unknown) {
      failed(err);
      return;
    }
    if (Array.isArray(answer)) {
      settle(answer);
      return;
    }
    this.running = answer
      .then(settle, failed)
      .catch(this.onFailure)
      .finally(() => {
        this.running = null;
      });
  }

  /** Resolves once no decision is being made. */
  async settled(): Promise<void> {
    await this.running;
  }
}
