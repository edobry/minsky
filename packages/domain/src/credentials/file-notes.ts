/**
 * The sentences that say what a credential change left on disk.
 *
 * One source for the terminal command and the cockpit routes. They name files
 * and settings, never a value.
 */
import type { AddCredentialResult, RemoveCredentialResult } from "./lifecycle";

/** What removing did beyond the stored key, and what it left. */
export function removalNote({
  alsoUnset,
  leftSet,
  backupFiles,
}: RemoveCredentialResult): string | undefined {
  const sentences: string[] = [];
  if (alsoUnset) sentences.push(`Also unset ${alsoUnset.join(", ")}. No key file was deleted.`);
  if (leftSet) {
    sentences.push(`${leftSet.join(", ")} is still set and was left: nothing reads it.`);
  }
  if (backupFiles) {
    sentences.push(
      `Earlier versions of the configuration are still in ${backupFiles.join(", ")} and can ` +
        "hold what was removed. Delete them if no copy should remain."
    );
  }
  return sentences.length > 0 ? sentences.join(" ") : undefined;
}

/** That adding over a key left the previous one in a backup, and how to remove it. */
export function replacementNote({
  previousKeyBackup,
  olderBackupFiles,
}: Pick<AddCredentialResult, "previousKeyBackup" | "olderBackupFiles">): string | undefined {
  if (!previousKeyBackup) return undefined;
  const sentences = [
    `The previous key is still in ${previousKeyBackup}, the backup of the configuration file.`,
    "Delete that file if no copy should remain.",
  ];
  if (olderBackupFiles) {
    sentences.push(
      `Older backups can hold it too: ${olderBackupFiles.join(", ")}. Delete them as well.`
    );
  }
  return sentences.join(" ");
}
