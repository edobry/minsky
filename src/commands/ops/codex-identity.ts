import { matchesCodexLogin } from "@minsky/domain/capacity/sign-ins";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { UUID_SHAPE } from "@minsky/domain/capacity/collector";

const MAX_BYTES = 64 * 1024;
const binding = z.object({
  auth_mode: z.literal("chatgpt"),
  tokens: z.object({ account_id: z.string().regex(UUID_SHAPE) }),
});

export function signedInAccount(input: unknown): string | null {
  const parsed = binding.safeParse(input);
  return parsed.success ? parsed.data.tokens.account_id : null;
}

export function safeMetadata(
  file: Pick<Stats, "uid" | "mode" | "nlink" | "size" | "isFile">,
  uid: number
) {
  return (
    file.isFile() &&
    file.uid === uid &&
    file.nlink === 1 &&
    (file.mode & 0o077) === 0 &&
    file.size > 0 &&
    file.size <= MAX_BYTES
  );
}

// A file may remain after switching to a different credential store.
export function supportsFileAccount(config: Record<string, unknown>, account: string) {
  const {
    cli_auth_credentials_store: store,
    forced_login_method: method,
    forced_chatgpt_workspace_id: workspace,
  } = config;
  return (
    (store === undefined || store === "file") &&
    (method === undefined || method === "chatgpt") &&
    (workspace === undefined || workspace === account)
  );
}

/** Codex writes auth.json in place, so a reader can meet an empty or half-written file. */
class HalfWritten extends Error {}
class UnsafeFile extends Error {}

/** A small file, read without following a link. `safe` sees the opened file, not the path. */
function readSmall(path: string, safe: (info: Stats) => boolean): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!safe(info) || info.size > MAX_BYTES) throw new UnsafeFile();
    const bytes = Buffer.alloc(info.size + 1);
    const length = readSync(file, bytes);
    if (length !== info.size) throw new HalfWritten();
    return bytes.toString("utf8", 0, length);
  } finally {
    closeSync(file);
  }
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

function matchesConfig(root: string, uid: number, account: string): boolean {
  try {
    const config = readSmall(
      join(root, "config.toml"),
      (info) => info.isFile() && info.uid === uid && (info.mode & 0o022) === 0
    );
    return supportsFileAccount({ ...Bun.TOML.parse(config) }, account);
  } catch (err) {
    if (err instanceof HalfWritten) throw err;
    // intentional-swallow: Codex replaces this file as a whole, so any other fault is a lasting one.
    return isMissing(err);
  }
}

function parseSignIn(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // intentional-swallow: a parser's message can quote a token.
    throw new HalfWritten();
  }
}

export type SignInRefusal = "missing" | "unsafe" | "config" | "login";
export type LocalSignIn = { account: string } | { refused: SignInRefusal } | "unreadable";

/**
 * The native account signed in under `root`, and with `email` only if that login owns it.
 *
 * Compares identities, never file metadata: Codex rewrites auth.json when it renews a token and
 * config.toml when it first opens a project. Only a file in the middle of a write is "unreadable"
 * and worth another look. Every other fault is a refusal that names its kind.
 */
export function readLocalSignIn(root: string, email?: string): LocalSignIn {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(root)) return { refused: "unsafe" };
  try {
    const dir = lstatSync(root);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022) !== 0)
      return { refused: "unsafe" };
    const text = readSmall(join(root, "auth.json"), (info) =>
      // Empty is how Codex begins a write, so here the size is no fault.
      safeMetadata(
        {
          uid: info.uid,
          mode: info.mode,
          nlink: info.nlink,
          size: info.size || 1,
          isFile: () => info.isFile(),
        },
        uid
      )
    );
    const content = parseSignIn(text);
    const account = signedInAccount(content);
    if (!account) return { refused: "missing" };
    if (!matchesConfig(root, uid, account)) return { refused: "config" };
    if (email !== undefined && !matchesCodexLogin(content, account, email))
      return { refused: "login" };
    return { account };
  } catch (err) {
    // intentional-swallow: only the kind of failure leaves here, never a path or file content.
    if (err instanceof HalfWritten) return "unreadable";
    return { refused: isMissing(err) ? "missing" : "unsafe" };
  }
}

export function localCodexHome() {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

// Only the native account key leaves this function. Never log parser errors or file contents.
export async function localAccount(root = localCodexHome()): Promise<string | null> {
  const signIn = readLocalSignIn(root);
  return typeof signIn === "object" && "account" in signIn ? signIn.account : null;
}
