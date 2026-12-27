/**
 * What `git merge` and `git checkout` tell the caller they did.
 */

interface OutcomeDetails {
  conflicts: boolean;
  conflictDetails?: string;
}

export function mergeResultMessage(result: OutcomeDetails, preview: boolean | undefined): string {
  if (preview) {
    return result.conflicts
      ? result.conflictDetails || "Preview: the merge would have conflicts. Nothing was merged."
      : "Preview: no conflicts found. Nothing was merged.";
  }
  return result.conflicts
    ? result.conflictDetails || "Merge completed with conflicts"
    : "Merge completed successfully";
}

export function checkoutResultMessage(
  result: OutcomeDetails,
  preview: boolean | undefined
): string {
  if (preview) {
    return result.conflicts
      ? result.conflictDetails ||
          "Preview: uncommitted changes would be lost. Nothing was switched."
      : "Preview: no uncommitted changes would be lost. Nothing was switched.";
  }
  return result.conflicts
    ? result.conflictDetails || "Checkout completed with warnings"
    : "Checkout completed successfully";
}
