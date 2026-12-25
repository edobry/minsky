#!/usr/bin/env bun

/** Keep old invocations from being mistaken for a passing check. */
export function retirePushCheck(): void {
  console.error(
    "The standalone quick check is retired. Use the Git hooks or bun run test:all. " +
      "See docs/push-check.md for offline reports."
  );
  process.exitCode = 2;
}

if (import.meta.main) retirePushCheck();
