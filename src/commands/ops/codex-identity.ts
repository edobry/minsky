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

/** A small file, read without following a link. `safe` sees the opened file, not the path. */
function readSmall(path: string, safe: (info: Stats) => boolean): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!safe(info) || info.size > MAX_BYTES) throw new Error("unsafe sign-in file");
    const bytes = Buffer.alloc(info.size + 1);
    const length = readSync(file, bytes);
    if (length !== info.size) throw new Error("sign-in file changed while reading");
    return bytes.toString("utf8", 0, length);
  } finally {
    closeSync(file);
  }
}

function matchesConfig(root: string, uid: number, account: string): boolean {
  let config: string;
  try {
    config = readSmall(
      join(root, "config.toml"),
      (info) => info.isFile() && info.uid === uid && (info.mode & 0o022) === 0
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
  return supportsFileAccount({ ...Bun.TOML.parse(config) }, account);
}

export type LocalSignIn = { account: string } | "refused" | "unreadable";

/**
 * The native account signed in under `root`, and with `email` only if that login owns it.
 *
 * Compares identities, never file metadata: Codex rewrites auth.json when it renews a token and
 * config.toml when it first opens a project. It writes auth.json in place, so a reader can meet
 * half a file: "unreadable" is worth another look, "refused" is not.
 */
export function readLocalSignIn(root: string, email?: string): LocalSignIn {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(root)) return "refused";
  try {
    const dir = lstatSync(root);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022) !== 0) return "refused";
    const content: unknown = JSON.parse(
      readSmall(join(root, "auth.json"), (info) => safeMetadata(info, uid))
    );
    const account = signedInAccount(content);
    if (!account || !matchesConfig(root, uid, account)) return "refused";
    if (email !== undefined && !matchesCodexLogin(content, account, email)) return "refused";
    return { account };
  } catch {
    // intentional-swallow: missing, rotating and malformed sign-in data disclose no details.
    return "unreadable";
  }
}

// Only the native account key leaves this function. Never log parser errors or file contents.
export async function localAccount(binding?: { root: string; email: string }) {
  const root = binding?.root ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const signIn = readLocalSignIn(root, binding?.email);
  return typeof signIn === "string" ? null : signIn.account;
}
