import { matchesCodexLogin } from "@minsky/domain/capacity/sign-ins";
import { constants, lstatSync, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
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

async function matchesConfig(root: string, uid: number, account: string) {
  const config = await open(
    join(root, "config.toml"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!config) return true;
  try {
    const info = await config.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o022) !== 0 || info.size > MAX_BYTES)
      return false;
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await config.read(bytes);
    return (
      bytesRead === info.size &&
      supportsFileAccount({ ...Bun.TOML.parse(bytes.toString("utf8", 0, bytesRead)) }, account)
    );
  } finally {
    await config.close();
  }
}

/** Snapshot before spawning. Even a replacement under the same login must invalidate setup. */
export function signInStamp(root: string): string | null {
  try {
    const file = lstatSync(join(root, "auth.json"), { bigint: true });
    const config = lstatSync(join(root, "config.toml"), { bigint: true, throwIfNoEntry: false });
    if (!file.isFile() || (config && !config.isFile())) return null;
    return [file, config]
      .map((s) => (s ? [s.dev, s.ino, s.ctimeNs, s.mtimeNs].join(":") : "absent"))
      .join("/");
  } catch {
    // intentional-swallow: unknown ownership is never enough to start a drive.
    return null;
  }
}

// Only the native account key leaves this function. Never log parser errors or file contents.
export async function localAccount(binding?: {
  root: string;
  stamp: string | null;
  email: string;
}) {
  const uid = process.getuid?.();
  const root = binding?.root ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  if (uid === undefined || !isAbsolute(root)) return null;
  if (binding && (!binding.stamp || binding.stamp !== signInStamp(root))) return null;
  try {
    const dir = await lstat(root);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022) !== 0) return null;
    const file = await open(
      join(root, "auth.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const info = await file.stat();
      if (!safeMetadata(info, uid)) return null;
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== info.size) return null;
      const content: unknown = JSON.parse(bytes.toString("utf8", 0, bytesRead));
      const key = signedInAccount(content);
      if (!key || !(await matchesConfig(root, uid, key))) return null;
      if (
        binding &&
        (!matchesCodexLogin(content, key, binding.email) || binding.stamp !== signInStamp(root))
      )
        return null;
      return key;
    } finally {
      await file.close();
    }
  } catch {
    // intentional-swallow: missing, rotating and malformed sign-in data disclose no details.
    return null;
  }
}
