import { dirname, resolve } from "node:path";
import { verifyMacRelease, type MacRelease, type ReleaseFile } from "./mac-release";

interface TrustDirectory {
  uid: number;
  mode: number;
  isDirectory(): boolean;
}

/** Visit parents first so no lookup crosses a replaceable directory or symbolic link. */
export function requireProtectedMacDirectory(
  path: string,
  uid: number | undefined,
  inspect: (path: string) => TrustDirectory
): void {
  if (path !== resolve(path)) throw new Error("Expected a normalized absolute Mac trust path");
  const chain = [path];
  for (let current = path; current !== dirname(current); ) {
    current = dirname(current);
    chain.push(current);
  }
  for (const directory of chain.reverse()) {
    const info = inspect(directory);
    if (!info.isDirectory() || (info.mode & 0o022) !== 0 || (info.uid !== uid && info.uid !== 0)) {
      throw new Error("Expected a protected Mac trust directory and ancestors");
    }
  }
}

type BuildIdentity = Pick<MacRelease, "commit" | "version" | "platform" | "bun">;

export interface MacPin extends BuildIdentity {
  format: 1;
  serial: number;
  bytes: number;
  sha256: string;
}

export interface MacCandidate {
  /** A specific signed revision in the infrastructure repository, distinct from the build. */
  infraCommit: string;
  platform: string;
  bun: string;
  /** The independently managed initial commit or the most recently accepted canonical pin. */
  history: string;
}

/** Throw on failure. The adapter must disable replacements, network and untrusted signers. */
export type MacGit = (command: string, ...args: string[]) => string;

const objectId = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const file = "mac-services.json";
// A pin has eight fixed fields, two bounded version strings and no variable payload.
export const MAX_PIN_BYTES = 1024;

function validVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(
      value
    );
  if (!match) return false;
  const [, , , , pre, meta] = match;
  return (
    !pre?.split(".").some((part) => !part || /^0\d+$/.test(part)) && !meta?.split(".").includes("")
  );
}

function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function serialize(pin: MacPin): string {
  const { format, serial, commit, version, platform, bun, bytes, sha256 } = pin;
  if (
    format !== 1 ||
    !positive(serial) ||
    typeof commit !== "string" ||
    !objectId.test(commit) ||
    !validVersion(version) ||
    (platform !== "darwin-arm64" && platform !== "darwin-x64") ||
    !validVersion(bun) ||
    !positive(bytes) ||
    typeof sha256 !== "string" ||
    !digest.test(sha256)
  ) {
    throw new Error("Invalid Mac release pin");
  }
  return `${JSON.stringify({ format, serial, commit, version, platform, bun, bytes, sha256 })}\n`;
}

export function parseMacPin(text: string): MacPin {
  if (text.length > MAX_PIN_BYTES) throw new Error("Oversized Mac release pin");
  const pin = JSON.parse(text) as MacPin;
  // Parsing alone accepts duplicate names, unknown fields and alternative numeric encodings.
  if (!pin || serialize(pin) !== text) throw new Error("Expected a canonical Mac release pin");
  return pin;
}

function checksum(data: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

/** Produce a proposal only. Neither the package nor its publisher grants trust. */
export function createMacPin(build: BuildIdentity, serial: number, archive: Uint8Array): string {
  return serialize({
    ...build,
    format: 1,
    serial,
    bytes: archive.byteLength,
    sha256: checksum(archive),
  });
}

function signedPin(commit: string, git: MacGit) {
  if (
    typeof commit !== "string" ||
    !objectId.test(commit) ||
    git("cat-file", "-t", commit) !== "commit\n"
  ) {
    throw new Error("Expected a full infrastructure commit");
  }
  git("verify-commit", commit);
  const entry = git("ls-tree", "-z", "--full-tree", commit, "--", file);
  const match = /^100644 blob ([0-9a-f]{40})\tmac-services\.json\0$/.exec(entry);
  if (!match?.[1]) throw new Error("Expected one regular Mac pin blob");
  const blob = match[1];
  const size = Number(git("cat-file", "-s", blob));
  if (!positive(size) || size > MAX_PIN_BYTES) throw new Error("Invalid signed pin length");
  const text = git("cat-file", "blob", blob);
  if (Buffer.byteLength(text) !== size) throw new Error("Incomplete signed pin");
  return parseMacPin(text);
}

function compareHistory({ history, infraCommit }: MacCandidate, pin: MacPin) {
  if (history === `initial ${infraCommit}\n`) return "initial" as const;
  let accepted: MacPin;
  try {
    accepted = parseMacPin(history);
  } catch (cause) {
    throw new Error("Invalid or conflicting Mac release history", { cause });
  }
  if (pin.serial > accepted.serial) return "advance" as const;
  if (serialize(pin) === history) return "unchanged" as const;
  throw new Error("Replayed or conflicting release serial");
}

/** Read the archive last. Hand the same bytes to extraction, never reopen the source by path. */
export function verifyMacCandidate(
  candidate: MacCandidate,
  git: MacGit,
  readArchive: (bytes: number) => Uint8Array
) {
  const pin = signedPin(candidate.infraCommit, git);
  if (pin.platform !== candidate.platform || pin.bun !== candidate.bun) {
    throw new Error("Wrong Mac architecture or Bun runtime");
  }
  const decision = compareHistory(candidate, pin);
  const archive = readArchive(pin.bytes);
  if (archive.byteLength !== pin.bytes || checksum(archive) !== pin.sha256) {
    throw new Error("Mac archive length or digest mismatch");
  }
  return { pin, decision, archive };
}

/** After safe extraction, check both the selected build and the entire extracted inventory. */
export function verifyPinnedRelease(
  pin: MacPin,
  release: MacRelease,
  files: readonly ReleaseFile[]
): void {
  if (
    pin.commit !== release.commit ||
    pin.version !== release.version ||
    pin.platform !== release.platform ||
    pin.bun !== release.bun
  ) {
    throw new Error("Extracted Mac release differs from the signed pin");
  }
  verifyMacRelease(release, files);
}
