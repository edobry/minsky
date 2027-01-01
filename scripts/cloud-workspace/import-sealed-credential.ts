#!/usr/bin/env bun
/**
 * Store a credential that was encrypted where it was shown, so that nobody types
 * it, copies it or passes it on in clear.
 *
 *   bun scripts/cloud-workspace/import-sealed-credential.ts prepare
 *   bun scripts/cloud-workspace/import-sealed-credential.ts import --provider tailscale \
 *     [--sha256 <hex>] < encrypted.hex
 *
 * `prepare` makes a key pair on this machine and prints the public part. The
 * page that shows the credential encrypts it with WebCrypto (RSA-OAEP, SHA-256,
 * the printed label). `import` opens the block in memory, checks the form of the
 * value and stores it the way `minsky config credentials add` does, which asks
 * the provider first whether it accepts the credential.
 *
 * `addCredential` stores a credential also when its check finds a fault, such as
 * a missing scope. `import` then says so and ends with exit code 1.
 *
 * The value is in no output, argument or error text. An argument that is not
 * known is not repeated either: it could be the credential, pasted by mistake.
 */

import "reflect-metadata";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addCredential, getCredentialProvider, replacementNote } from "@minsky/domain/credentials";
import type { AddCredentialResult } from "@minsky/domain/credentials";
import {
  createExchangeId,
  createHandoverKeyPair,
  fingerprint,
  groupHex,
  HandoverRefusedError,
  openSecret,
} from "@minsky/domain/session/cloud/key-handover";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { isSensitiveKey } from "../../src/utils/redaction";

/** What a value must look like before it is sent to its provider. */
const VALUE_FORMS: Readonly<Record<string, RegExp>> = {
  tailscale: /^tskey-client-[A-Za-z0-9_-]+$/,
};

const USAGE =
  "Usage: import-sealed-credential.ts prepare\n" +
  `       import-sealed-credential.ts import --provider ${Object.keys(VALUE_FORMS).join("|")} ` +
  "[--sha256 <hex>] < encrypted.hex";

const KEPT = "Nothing was stored. The key pair is kept, so the import can be tried again.";

export interface ImportDeps {
  /** Holds the key pair and the label between the two commands. */
  keyFile: string;
  files: {
    /** Null when the file is not there. */
    read(path: string): string | null;
    /** Replaces the file; only its owner can read it. */
    writePrivate(path: string, text: string): void;
    remove(path: string): void;
  };
  readInput(): Promise<string>;
  /** Whether the configuration commands hide a setting of this name. */
  isMasked(settingName: string): boolean;
  store(providerId: string, value: string): Promise<AddCredentialResult>;
  print(line: string): void;
  printError(line: string): void;
}

/** A failure whose text is fixed here and safe to show. */
class ImportFailure extends Error {}

function prepare(deps: ImportDeps): void {
  const pair = createHandoverKeyPair();
  const label = createExchangeId();
  deps.files.writePrivate(deps.keyFile, JSON.stringify({ label, privateKey: pair.privateKey }));
  deps.print("A new key pair is ready; an earlier one is replaced.");
  deps.print("Encrypt with RSA-OAEP, SHA-256 and this label (UTF-8).");
  deps.print(`Label: ${label}`);
  deps.print(`SHA-256 of the public key: ${fingerprint(pair.publicKey)}`);
  deps.print(`Public key (SPKI, hex): ${groupHex(pair.publicKey)}`);
}

function readKeyFile(deps: ImportDeps): { label: string; privateKey: string } {
  const text = deps.files.read(deps.keyFile);
  if (text === null) throw new ImportFailure("There is no key pair. Run `prepare` first.");
  try {
    const { label, privateKey } = JSON.parse(text) as Record<string, unknown>;
    if (typeof label === "string" && typeof privateKey === "string") return { label, privateKey };
  } catch {
    // intentional-swallow: a parse error can quote the private key.
  }
  throw new ImportFailure("The key pair cannot be read. Run `prepare` again.");
}

function parseImportOptions(args: readonly string[]): { providerId: string; sha256?: string } {
  let providerId: string | undefined;
  let sha256: string | undefined;
  for (let index = 0; index < args.length; index += 2) {
    const value = args[index + 1];
    if (value === undefined) throw new ImportFailure(USAGE);
    if (args[index] === "--provider") providerId = value;
    else if (args[index] === "--sha256") sha256 = value;
    else throw new ImportFailure(USAGE);
  }
  if (providerId === undefined || !Object.hasOwn(VALUE_FORMS, providerId)) {
    throw new ImportFailure(USAGE);
  }
  return { providerId, sha256 };
}

async function importSealed(args: readonly string[], deps: ImportDeps): Promise<void> {
  const { providerId, sha256 } = parseImportOptions(args);
  const settingName = getCredentialProvider(providerId)?.configPath.split(".").pop();
  if (settingName === undefined || !deps.isMasked(settingName)) {
    throw new ImportFailure(
      `The configuration commands would show this setting in clear, so it is not stored. ${KEPT}`
    );
  }
  const { label, privateKey } = readKeyFile(deps);

  let value: string;
  try {
    value = openSecret({ block: await deps.readInput(), sha256 }, privateKey, label);
  } catch (error) {
    if (!(error instanceof HandoverRefusedError)) throw error;
    throw new ImportFailure(`${error.message} ${KEPT}`);
  }
  if (!VALUE_FORMS[providerId]?.test(value)) {
    throw new ImportFailure(`The value does not look like a ${providerId} credential. ${KEPT}`);
  }

  let result: AddCredentialResult;
  try {
    result = await deps.store(providerId, value);
  } catch {
    // intentional-swallow: an error of the writer can quote the configuration file.
    throw new ImportFailure(
      "Writing the configuration broke off with an error. Check with `minsky config credentials " +
        "list` whether the credential is there. The key pair is kept."
    );
  }
  if (!result.stored) {
    throw new ImportFailure(
      `The check with the provider did not succeed: ${result.validate.detail}. ${KEPT}`
    );
  }
  deps.print(`stored (${value.length} characters)`);
  const note = replacementNote(result);
  if (note) deps.print(note);
  try {
    deps.files.remove(deps.keyFile);
  } catch {
    // intentional-swallow: the credential is stored; what is left to do is said here.
    deps.printError(`The used key pair could not be deleted. Delete ${deps.keyFile}.`);
  }

  const checks = [result.validate, result.test ?? result.validate];
  const faults = checks.filter((check) => !check.ok || check.scopeGap).map(({ detail }) => detail);
  if (faults.length > 0) {
    throw new ImportFailure(
      "Warning: the credential is stored, but do not use it until this is fixed: " +
        `${[...new Set(faults)].join("; ")}.`
    );
  }
  deps.print(`Check: ${checks.at(-1)?.detail}`);
}

/** Returns the exit code. */
export async function runImportSealedCredential(
  args: readonly string[],
  deps: ImportDeps
): Promise<number> {
  const [command, ...rest] = args;
  try {
    if (command === "prepare" && rest.length === 0) prepare(deps);
    else if (command === "import") await importSealed(rest, deps);
    else throw new ImportFailure(USAGE);
    return 0;
  } catch (error) {
    // Any other error may quote what it worked on, which can be the credential.
    const known = error instanceof ImportFailure;
    deps.printError(known ? error.message : "The command broke off with an unexpected error.");
    return 1;
  }
}

function realDeps(): ImportDeps {
  return {
    keyFile: join(getMinskyStateDirWithOverride(), "sealed-credential-import", "key-pair.json"),
    files: {
      read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
      writePrivate: (path, text) => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        chmodSync(dirname(path), 0o700);
        // `mode` counts only for a new file, so an old one goes first.
        rmSync(path, { force: true });
        writeFileSync(path, text, { mode: 0o600, flag: "wx" });
      },
      remove: (path) => rmSync(path, { force: true }),
    },
    readInput: () => Bun.stdin.text(),
    isMasked: isSensitiveKey,
    store: addCredential,
    print: (line) => console.log(line),
    printError: (line) => console.error(line),
  };
}

if (import.meta.main) {
  process.exitCode = await runImportSealedCredential(process.argv.slice(2), realDeps());
}
