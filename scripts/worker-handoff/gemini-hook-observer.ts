import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
  discoveryReason,
  inspectHookSources,
  sanitizedDiscoveryRefusal,
  settingsFailure,
  type DiscoverySource,
} from "./gemini-hook-sources";
import { HookSourceChanged, openChangeMonitor } from "./macos-vnode-watch";

// This profile is intentionally narrow. Another distribution needs its own discovery check.
const VERSION = "1.6.4";
const ROOT = "/opt/homebrew/Caskroom/antigravity-cli";
const COMMAND = "/opt/homebrew/bin/agy";
const VERSION_TIMEOUT = 5_000;
const MAX_MANIFEST = 64 * 1024;
const MAX_SOURCES = 256;

function requireKnown(ok: boolean): asserts ok {
  if (!ok) throw new Error("Unverified Gemini hook environment.");
}

function snapshot(stat: BigIntStats) {
  const { dev, ino, mode, uid, nlink, size, ctimeNs, mtimeNs } = stat;
  return [dev, ino, mode, uid, nlink, size, ctimeNs, mtimeNs].join(":");
}

function pathInfo(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Pin every existing component, including the parent of each absent optional file. */
export function observeFiles() {
  const monitor = openChangeMonitor();
  const pinned = new Map<string, { fd: number; stamp: string }>();
  let closed = false;

  function guard(
    path: string,
    role: "source" | "executed-binary" = "source"
  ): ReturnType<DiscoverySource["guard"]> {
    const item = pathInfo(path);
    if (!item) return "absent";
    if (item.isSymbolicLink()) return "link";
    const directory = item.isDirectory();
    requireKnown(directory || (item.isFile() && item.nlink === 1n));
    const stamp = snapshot(item);
    const prior = pinned.get(path);
    if (!prior) {
      requireKnown(pinned.size < MAX_SOURCES);
      const fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
      pinned.set(path, { fd, stamp });
      monitor.add(fd, role);
      requireKnown(snapshot(fstatSync(fd, { bigint: true })) === stamp);
    } else {
      requireKnown(prior.stamp === stamp);
    }
    return directory ? "directory" : "file";
  }

  function read(path: string) {
    const entry = pinned.get(path);
    requireKnown(entry !== undefined);
    const stat = fstatSync(entry.fd, { bigint: true });
    requireKnown(stat.isFile() && stat.size <= BigInt(MAX_MANIFEST));
    // Refuse malformed source bytes. A replacement character could change a selector.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return decoder.decode(readFileSync(entry.fd));
  }

  return {
    guard,
    read,
    entries: (path: string) => readdirSync(path),
    manifest: (path: string): unknown => JSON.parse(read(path)),
    check() {
      requireKnown(!closed);
      // Check the kernel first so a timestamp mismatch cannot mask a queued event.
      // Check it again below to cover changes during the descriptor and path comparisons.
      monitor.check();
      for (const [path, { fd, stamp }] of pinned) {
        requireKnown(snapshot(fstatSync(fd, { bigint: true })) === stamp);
        requireKnown(snapshot(lstatSync(path, { bigint: true })) === stamp);
      }
      monitor.check();
    },
    close() {
      if (closed) return;
      closed = true;
      let clean = true;
      for (const { fd } of pinned.values()) {
        try {
          closeSync(fd);
        } catch {
          // intentional-swallow: keep closing the other descriptors and refuse the result below.
          clean = false;
        }
      }
      monitor.close();
      requireKnown(clean);
    },
  };
}

export function verifyGeminiWrapper(content: string, binary: string): void {
  // Match the installed Homebrew wrapper exactly, including its two spaces before "$@".
  const expected = `#!/bin/bash\nAGY_CLI_DISABLE_AUTO_UPDATE="true" exec "${binary}"  "$@"\n`;
  requireKnown(content === expected);
}

function executable(files: ReturnType<typeof observeFiles>) {
  const wrapper = realpathSync(COMMAND);
  const installation = dirname(dirname(wrapper));
  const build = installation.slice(ROOT.length + 1);
  requireKnown(
    dirname(installation) === ROOT &&
      /^1\.6\.4,\d+$/.test(build) &&
      wrapper === join(installation, ".homebrew-command-wrappers", "agy")
  );
  const parents: string[] = [];
  for (let path = dirname(wrapper); path !== "/"; path = dirname(path)) parents.unshift(path);
  for (const path of parents) requireKnown(files.guard(path) === "directory");
  const binary = join(installation, "antigravity");
  requireKnown(
    files.guard(wrapper) === "file" && files.guard(binary, "executed-binary") === "file"
  );
  verifyGeminiWrapper(files.read(wrapper), binary);
  // Use the checked real path, not a second PATH lookup or an unchecked symlink.
  return wrapper;
}

export function observationFailure(error: unknown) {
  return error instanceof HookSourceChanged ? ("monitor-event" as const) : discoveryReason(error);
}

export function observationDetails(error: unknown) {
  const category = observationFailure(error);
  const detail = settingsFailure(error);
  return detail
    ? { observationFailure: category, settingsFailure: detail }
    : { observationFailure: category };
}

export function openGeminiHookObserver(cwd: string) {
  const files = observeFiles();
  let stage = "home";
  try {
    const { homedir: home, uid } = userInfo();
    requireKnown(home === homedir() && home === process.env.HOME);
    stage = "discovery";
    inspectHookSources({ home, cwd }, files);
    stage = "working directory";
    const current = lstatSync(cwd);
    requireKnown(current.uid === uid && (current.mode & 0o777) === 0o700);
    stage = "executable";
    const command = executable(files);
    // Keep the real subscription home. No alternate configuration roots, shell startup
    // files, inherited project selectors or provider credentials in the environment.
    const env = Object.freeze({ HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
    stage = "before version";
    files.check();
    stage = "version";
    const version = Bun.spawnSync([command, "--version"], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: VERSION_TIMEOUT,
    });
    const observedVersion = version.stdout.toString().trim();
    requireKnown(
      version.exitCode === 0 && version.stderr.length === 0 && observedVersion === VERSION
    );
    stage = "stability";
    files.check();
    return {
      observedVersion,
      command,
      cwd,
      env,
      check() {
        requireKnown(readdirSync(cwd).length === 0);
        files.check();
      },
      close: files.close,
    };
  } catch (error) {
    files.close();
    if (error instanceof HookSourceChanged) throw new HookSourceChanged("Hook source changed.");
    if (stage === "discovery") throw sanitizedDiscoveryRefusal(error);
    throw new Error(`Cannot establish Gemini hook coverage at ${stage}.`);
  }
}
