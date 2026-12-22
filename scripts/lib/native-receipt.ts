import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assetDirectoryForExecutable } from "@minsky/shared/native-distribution";

const RECEIPT = ".verified-sha256";

function fingerprint(executable: string): string {
  const assets = assetDirectoryForExecutable(executable);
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
  return hash.digest("hex");
}

/** Only called after the relocated build passed verification. This is not a signature. */
export function recordVerification(executable: string): void {
  writeFileSync(join(assetDirectoryForExecutable(executable), RECEIPT), fingerprint(executable), {
    flag: "wx",
  });
}

export function verifiedDigest(executable: string): string {
  const receipt = join(assetDirectoryForExecutable(executable), RECEIPT);
  const digest = fingerprint(executable);
  if (
    !lstatSync(receipt, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(receipt, "utf8") !== digest
  ) {
    throw new Error("Unverified or changed native distribution. Rebuild with --verify.");
  }
  return digest;
}
