/**
 * Runs `run` for every item, at most `limit` at once, starting them in order. The results
 * are in the order of the items, whichever ends first.
 *
 * After the first failure no other item starts. The call then waits until the running ones
 * have ended and rejects with that first failure, so that the caller never goes on while
 * work it started is still running. Later failures go to `onLaterFailure`.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
  onLaterFailure: (err: unknown, item: T) => void
): Promise<R[]> {
  // A limit below 1 would start nothing and return no results, which a caller could take
  // for work that was done and found nothing.
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`mapBounded: the limit must be a whole number above 0, got ${limit}`);
  }
  const results: R[] = [];
  const pending = items.entries();
  let failure: { error: unknown } | undefined;

  const worker = async (): Promise<void> => {
    // The workers share one iterator, so each item is taken once.
    for (const [index, item] of pending) {
      try {
        results[index] = await run(item);
      } catch (err) {
        // intentional-swallow: the first failure is thrown below, the others are handed over.
        if (failure) onLaterFailure(err, item);
        else failure = { error: err };
      }
      if (failure) return;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  if (failure) throw (failure as { error: unknown }).error;
  return results;
}
