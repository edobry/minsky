/* eslint-disable custom/no-real-fs-in-tests -- it records the real file system calls of the process it is loaded into */
/**
 * Preloaded into a real start of a command by `loaded-files.test.ts`: writes to the file named by
 * `OPENED_FILES_LOG` which files the process opened, and at its exit which modules it loaded.
 */
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const logPath = process.env["OPENED_FILES_LOG"];
if (!logPath) throw new Error("OPENED_FILES_LOG is not set");
const append = fs.appendFileSync.bind(fs);
const record = (target: unknown): void => {
  if (target instanceof URL) append(logPath, `${fileURLToPath(target)}\n`);
  else if (typeof target === "string") append(logPath, `${resolve(target)}\n`);
};

type Opener = (target: unknown, ...rest: unknown[]) => unknown;
function wrap(owner: object, names: readonly string[]): void {
  const functions = owner as Record<string, Opener>;
  for (const name of names) {
    const original = functions[name];
    if (original === undefined) throw new Error(`no ${name} to record`);
    functions[name] = function (this: unknown, target, ...rest) {
      record(target);
      return original.call(this, target, ...rest);
    };
  }
}
wrap(fs, ["readFileSync", "readFile", "openSync", "open", "createReadStream"]);
wrap(promises, ["readFile", "open"]);
wrap(Bun, ["file"]);
syncBuiltinESMExports();

process.on("exit", () => {
  for (const path of Object.keys(require.cache)) record(path);
});
