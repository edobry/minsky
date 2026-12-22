import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RECEIPT = ".verified-sha256";

/** Build evidence stored beside the executable. The runtime never reads it. */
export function receiptPath(executable: string): string {
  return `${executable}${RECEIPT}`;
}

function fingerprint(executable: string): string {
  const stat = lstatSync(executable);
  if (!stat.isFile()) throw new Error(`Invalid native file or symlink: ${executable}`);
  if (!(stat.mode & 0o111)) throw new Error("Missing executable permission");
  return createHash("sha256")
    .update(JSON.stringify(["file", stat.mode & 0o111, stat.size]))
    .update(readFileSync(executable))
    .digest("hex");
}

/** Only called after the relocated build passed verification. This is not a signature. */
export function recordVerification(executable: string): void {
  writeFileSync(receiptPath(executable), fingerprint(executable), { flag: "wx" });
}

export function verifiedDigest(executable: string): string {
  const receipt = receiptPath(executable);
  const digest = fingerprint(executable);
  if (
    !lstatSync(receipt, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(receipt, "utf8") !== digest
  ) {
    throw new Error("Unverified or changed native distribution. Rebuild with --verify.");
  }
  return digest;
}

/**
 * Fingerprint of a release installed before runtime assets were embedded: the
 * executable plus its sibling `.assets` tree, with the receipt inside the tree.
 * Kept so existing installs stay verifiable and can be rolled back or removed.
 */
export function legacyVerifiedDigest(executable: string): string {
  const assets = `${executable}.assets`;
  const hash = createHash("sha256");
  function visit(path: string, relative: string): void {
    const stat = lstatSync(path);
    if (stat.isDirectory() && relative !== "") {
      hash.update(JSON.stringify(["directory", relative]));
      for (const name of readdirSync(path).sort()) {
        if (path === assets && name === RECEIPT) continue;
        visit(join(path, name), join(relative, name));
      }
    } else if (stat.isFile() && path !== assets) {
      if (!relative && !(stat.mode & 0o111)) throw new Error("Missing executable permission");
      hash.update(JSON.stringify(["file", relative, stat.mode & 0o111, stat.size]));
      hash.update(readFileSync(path));
    } else {
      throw new Error(`Invalid native file or symlink: ${path}`);
    }
  }
  visit(executable, "");
  visit(assets, "assets");
  const digest = hash.digest("hex");
  const receipt = join(assets, RECEIPT);
  if (
    !lstatSync(receipt, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(receipt, "utf8") !== digest
  ) {
    throw new Error("Unverified or changed native distribution. Rebuild with --verify.");
  }
  return digest;
}
