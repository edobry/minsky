#!/usr/bin/env bun
/** Run from a trusted installation. This command never unpacks or executes the candidate. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  MAX_PIN_BYTES,
  requireProtectedMacDirectory,
  verifyMacCandidate,
  type MacGit,
} from "./lib/mac-pin";

const systemPath = "/usr/bin:/bin";

function readRegular(path: string, checkLength: (size: number) => boolean): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !checkLength(stat.size)) throw new Error("Invalid Mac release input");
    // A file that grows during the read must not increase the allocation beyond the signed size.
    const data = Buffer.alloc(stat.size);
    for (let offset = 0; offset < data.length; ) {
      const count = readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new Error("Truncated Mac release input");
      offset += count;
    }
    if (fstatSync(fd).size !== stat.size) throw new Error("Mac release input changed");
    return data;
  } finally {
    closeSync(fd);
  }
}

function trustedFile(path: string) {
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (info.mode & 0o022) !== 0 ||
    (info.uid !== process.getuid?.() && info.uid !== 0)
  ) {
    throw new Error("Expected a protected local trust directory and regular files");
  }
}

// Compare directory identities too, including case aliases on a Mac.
function requireSeparateTrust(repository: string, trust: string) {
  const root = statSync(repository);
  for (let path = trust; ; path = dirname(path)) {
    const parent = statSync(path);
    if (parent.dev === root.dev && parent.ino === root.ino) {
      throw new Error("Mac release trust must be independent of the infrastructure repository");
    }
    if (path === dirname(path)) break;
  }
}

/** The operator owns the local repository and its config. Only its signed Git objects are inputs. */
function localGit(gitDir: string, signers: string): MacGit {
  if (!statSync(gitDir).isDirectory()) throw new Error("Expected a local Git directory");
  const options = [
    "--no-replace-objects",
    "--no-lazy-fetch",
    "--no-optional-locks",
    `--git-dir=${gitDir}`,
    "-c",
    "gpg.format=ssh",
    "-c",
    "gpg.minTrustLevel=fully",
    "-c",
    "gpg.openpgp.program=/usr/bin/false",
    "-c",
    "gpg.x509.program=/usr/bin/false",
    "-c",
    "gpg.ssh.program=/usr/bin/ssh-keygen",
    "-c",
    `gpg.ssh.allowedSignersFile=${signers}`,
  ];
  return (command, ...args) => {
    const result = Bun.spawnSync(["/usr/bin/git", ...options, command, ...args], {
      cwd: "/",
      env: {
        PATH: systemPath,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
      maxBuffer: 64 * 1024,
    });
    // A successful signature verification itself prints a diagnostic to stderr.
    if (!result.success || (command !== "verify-commit" && result.stderr.length)) {
      throw new Error(`Cannot authenticate Mac service release (${command})`);
    }
    return result.stdout.toString("utf8");
  };
}

function preview(args: string[]) {
  const [source, infraCommit, localTrust, archive, ...extra] = args;
  if (!source || !infraCommit || !localTrust || !archive || extra.length) {
    throw new Error(
      "Usage: bun scripts/verify-mac-pin.ts GIT_DIRECTORY COMMIT TRUST_DIRECTORY ARCHIVE"
    );
  }
  const gitDir = realpathSync(source);
  const repository = basename(gitDir).toLowerCase() === ".git" ? dirname(gitDir) : gitDir;
  requireProtectedMacDirectory(localTrust, process.getuid?.(), lstatSync);
  const trust = localTrust;
  requireSeparateTrust(repository, trust);
  const signers = join(trust, "allowed_signers");
  const state = join(trust, "selection");
  trustedFile(signers);
  trustedFile(state);
  const history = readRegular(state, (size) => size > 0 && size <= MAX_PIN_BYTES).toString("utf8");
  const { pin, decision } = verifyMacCandidate(
    { infraCommit, history, platform: `${process.platform}-${process.arch}`, bun: Bun.version },
    localGit(gitDir, signers),
    (size) => readRegular(resolve(archive), (length) => length === size)
  );
  return { infraCommit, pin, decision };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(preview(Bun.argv.slice(2))));
  } catch (error) {
    // Filesystem paths, signature output and untrusted JSON never belong in a shared error.
    const usage = error instanceof Error && error.message.startsWith("Usage: ");
    console.error(usage ? error.message : "Mac release verification failed");
    process.exitCode = 1;
  }
}
