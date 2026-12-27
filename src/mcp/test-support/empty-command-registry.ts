/**
 * Gives every test of a file an empty shared command register, and hands the register back
 * afterwards as the file found it (mt#3575).
 *
 * `sharedCommandRegistry` is one object per process, and a suite runs many test files in one
 * process, in a random order. A file that registers commands there and leaves them makes the next
 * file's own registration throw ("Command with ID '...' is already registered"). A file that
 * empties it when it is done takes the commands away that an earlier file had registered and a
 * later one still expects. Call this once at the top of a test file that registers commands.
 */
import { afterEach, beforeEach } from "bun:test";
import { sharedCommandRegistry } from "../../adapters/shared/command-registry";

export function useEmptyCommandRegistry(): void {
  let registeredBefore: ReturnType<typeof sharedCommandRegistry.getAllCommands> = [];

  beforeEach(() => {
    registeredBefore = sharedCommandRegistry.getAllCommands();
    sharedCommandRegistry.clear();
  });

  afterEach(() => {
    sharedCommandRegistry.clear();
    for (const command of registeredBefore) {
      sharedCommandRegistry.registerCommand(command, { allowOverwrite: true });
    }
  });
}
