#!/usr/bin/env bun
/**
 * Points the command line, hooks, workspace scripts and the tray's services at the managed
 * local database, or holds them, or puts back what was there before (mt#6014).
 *
 *   bun scripts/select-local-database.ts hold                     no program may connect
 *   bun scripts/select-local-database.ts use --clients <folder>   use the logins in the folder
 *   bun scripts/select-local-database.ts restore                  the state before the first change
 *
 * Shows what it would do. Add --execute to do it.
 *
 * Options for `use`:
 *   --port <n>          the database's port on 127.0.0.1 (default 51282)
 *   --with-reviewer     the Reviewer runs on this Mac, so the tray needs its login too
 *
 * The folder holds one folder per login with ca.crt, tls.crt, tls.key and pass, as the
 * install command makes them. Two files change in ~/.local/state/minsky:
 *
 *   local-cli.json               command line, hooks, scripts and schema migrations
 *   local-service-database.json  the tray's services. It reads the file when it starts.
 *
 * Each service also gets a file `dsn` with its address and password, beside `pass`.
 * `restore` puts back all of these files as they were, or removes them. No secret is ever
 * printed.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  LOCAL_CLI_ROLE,
  LOCAL_CLI_SELECTION_RELATIVE_PATH,
  LOCAL_MIGRATION_ROLE,
} from "@minsky/domain/configuration/local-cli-selection";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

import { lockLocalCliSelection } from "./lib/local-cli-selection-lock";

const DATABASE = "minsky";
const DEFAULT_PORT = "51282";
/** The tray accepts a high port only (cockpit-tray/src-tauri/src/supervisor/service_db.rs). */
const MIN_PORT = 10_000;
const LOGIN_FILES = ["ca.crt", "tls.crt", "tls.key", "pass"];
const SERVICES = { cockpit: "minsky_cockpit", mcp: "minsky_mcp", ops: "minsky_native_ops" };
const REVIEWER = { reviewer: "minsky_native_reviewer" };

const cliFile = join(homedir(), LOCAL_CLI_SELECTION_RELATIVE_PATH);
const stateDir = resolve(cliFile, "..");
const trayFile = join(process.env.MINSKY_STATE_DIR || stateDir, "local-service-database.json");
/**
 * What was there before the first change: a copy of each file, and which file it was. Its
 * presence means that `restore` has work.
 */
const beforeDir = join(stateDir, "local-database-before");
const manifestFile = join(beforeDir, "files.json");
/** The name of the copy, or null for a file that did not exist. */
type Manifest = Record<string, string | null>;

interface Change {
  path: string;
  /** New content, or null to remove the file. */
  content: string | null;
  note: string;
}

/** The rules of `private_file` and `private_dir` in the tray's service_db.rs. */
function requirePrivate(path: string, kind: "file" | "directory"): void {
  const found = existsSync(path) ? lstatSync(path) : null;
  const mode = kind === "file" ? 0o600 : 0o700;
  if (!found || !(kind === "file" ? found.isFile() : found.isDirectory())) {
    throw new Error(`${path} is not a ${kind}`);
  }
  if ((found.mode & 0o777) !== mode) {
    throw new Error(`${path} must have mode ${mode.toString(8)}`);
  }
  if (found.uid !== process.getuid?.()) throw new Error(`${path} belongs to another user`);
  if (kind === "file" && (found.size === 0 || found.nlink !== 1)) {
    throw new Error(`${path} is empty or has a second name`);
  }
}

function loginFolder(clients: string, login: string): string {
  const folder = join(clients, login);
  requirePrivate(folder, "directory");
  for (const name of LOGIN_FILES) requirePrivate(join(folder, name), "file");
  return folder;
}

function use(clientsOption: string | undefined, portOption: string, withReviewer: boolean) {
  if (!clientsOption) throw new Error("use needs --clients <folder>");
  const port = Number(portOption);
  if (!Number.isInteger(port) || port < MIN_PORT || port > 65_535) {
    throw new Error(`--port must be a number from ${MIN_PORT} to 65535`);
  }
  // The tray refuses a path that contains a link.
  const clients = realpathSync(resolve(clientsOption));
  const changes: Change[] = [];

  const services: Record<string, { role: string; dsnFile: string; tlsDir: string }> = {};
  for (const [service, login] of Object.entries({
    ...SERVICES,
    ...(withReviewer ? REVIEWER : {}),
  })) {
    const tlsDir = loginFolder(clients, login);
    const url = new URL(`postgres://127.0.0.1:${port}/${DATABASE}?sslmode=verify-full`);
    const password = (readFileSync(join(tlsDir, "pass"), "utf8") as string).replace(/\n$/, "");
    url.username = login;
    // The tray decodes it, so every reserved character has to be escaped, "%" included.
    url.password = encodeURIComponent(password);
    const dsn = url.href;
    const dsnFile = join(tlsDir, "dsn");
    changes.push({ path: dsnFile, content: dsn, note: `address with password for ${service}` });
    services[service] = { role: login, dsnFile, tlsDir };
  }

  const entry = (login: string) => {
    const tlsDir = loginFolder(clients, login);
    return { tlsDir, passwordFile: join(tlsDir, "pass") };
  };
  const cli = {
    version: 1,
    mode: "cli",
    port,
    database: DATABASE,
    ...entry(LOCAL_CLI_ROLE),
    migrate: entry(LOCAL_MIGRATION_ROLE),
  };
  const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;
  changes.push({
    path: trayFile,
    content: json({ version: 1, services }),
    note: `logins for the tray's services: ${Object.keys(services).join(", ")}`,
  });
  // Last, so that the command line switches only when everything else is in place.
  changes.push({
    path: cliFile,
    content: json(cli),
    note: `${LOCAL_CLI_ROLE} for the command line, hooks and scripts, ${LOCAL_MIGRATION_ROLE} for migrations`,
  });
  return changes;
}

function hold(): Change[] {
  const content = `${JSON.stringify({ version: 1, mode: "hold" })}\n`;
  const note = "the command line, hooks and scripts refuse to connect. Services are not affected";
  return [{ path: cliFile, content, note }];
}

function readManifest(): Manifest {
  return JSON.parse(readFileSync(manifestFile, "utf8") as string) as Manifest;
}

function restore(): Change[] {
  if (!existsSync(manifestFile)) {
    throw new Error("nothing to restore: this command has changed nothing");
  }
  return Object.entries(readManifest()).map(([path, copy]) =>
    copy === null
      ? { path, content: null, note: "it did not exist before" }
      : {
          path,
          content: readFileSync(join(beforeDir, copy), "utf8") as string,
          note: "as it was before",
        }
  );
}

/** Keep each file as it was before its first change. A later change must not overwrite that. */
function saveBefore(changes: Change[]): void {
  mkdirSync(beforeDir, { recursive: true, mode: 0o700 });
  const manifest: Manifest = existsSync(manifestFile) ? readManifest() : {};
  for (const { path } of changes) {
    if (path in manifest) continue;
    const copy = existsSync(path) ? `copy-${Object.keys(manifest).length}` : null;
    if (copy) copyFileSync(path, join(beforeDir, copy));
    manifest[path] = copy;
  }
  write({ path: manifestFile, content: JSON.stringify(manifest, null, 2), note: "" });
}

function write({ path, content }: Change): void {
  if (content === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o700 });
  // A reader sees the old file or the whole new one.
  const making = `${path}.${process.pid}`;
  writeFileSync(making, content, { mode: 0o600 });
  chmodSync(making, 0o600);
  renameSync(making, path);
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      clients: { type: "string" },
      port: { type: "string", default: DEFAULT_PORT },
      "with-reviewer": { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
    },
  });
  const [action, ...rest] = positionals;
  if (rest.length > 0) throw new Error(`unexpected argument: ${rest.join(" ")}`);
  if (action !== "use" && action !== "hold" && action !== "restore") {
    throw new Error("say what to do: hold, use --clients <folder>, or restore");
  }

  // A preview is read-only. For a write, protect the first read of the backup or selection too.
  let release: (() => void) | undefined;
  if (values.execute) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    release = lockLocalCliSelection(stateDir);
  }
  try {
    let changes: Change[];
    if (action === "use") changes = use(values.clients, values.port, values["with-reviewer"]);
    else if (action === "hold") changes = hold();
    else changes = restore();

    for (const { path, content, note } of changes) {
      const verb = content === null ? "remove" : existsSync(path) ? "replace" : "create";
      console.log(`${values.execute ? "" : "would "}${verb} ${path}\n    ${note}`);
    }
    if (!values.execute) {
      console.log("Nothing was changed. Add --execute to do this.");
      return;
    }
    if (action !== "restore") saveBefore(changes);
    for (const change of changes) write(change);
    if (action === "restore") rmSync(beforeDir, { recursive: true, force: true });
    if (action !== "hold") console.log("Restart the tray, because it reads its file at the start.");
  } finally {
    release?.();
  }
}

try {
  main();
} catch (error) {
  console.error(`select-local-database: ${getLoggableErrorSummary(error)}`);
  process.exit(1);
}
