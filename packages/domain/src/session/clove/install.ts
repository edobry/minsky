import { join } from "node:path";
import { z } from "zod";

const REQUIRED = new Set(["cpu-features", "esbuild", "sharp", "ssh2"]);
const LIFECYCLE = ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"];
const MODULES = "node_modules";

const ROOT_SCRIPTS = {
  prepare: "husky && bun run src/hooks/compile-after-move.ts prepare",
  postinstall: "bun -e \"try{require('fs').chmodSync('scripts/cli-entry.ts',0o755)}catch{}\"",
};
const manifest = z.object({
  scripts: z.record(z.string(), z.string()).default({}),
  trustedDependencies: z.never().optional(),
});

export function checkLifecycle(value: unknown, root: boolean) {
  const parsed = manifest.safeParse(value);
  if (!parsed.success) throw new Error("Unexpected worker manifest or trust configuration");
  const scripts = Object.fromEntries(
    Object.entries(parsed.data.scripts).filter(([key]) => LIFECYCLE.includes(key))
  );
  if (!Bun.deepEquals(scripts, root ? ROOT_SCRIPTS : {})) {
    throw new Error("Unsupported worker lifecycle");
  }
}

/** Accept the complete list printed by the selected Bun binary. No hand-maintained grant list. */
export function parseDefaultTrust(text: string) {
  const [header, ...lines] = text.trimEnd().split("\n");
  const count = /^Default trusted dependencies \((\d+)\):$/.exec(header ?? "")?.[1];
  const names = new Set<string>();
  for (const line of lines) {
    const name = /^ - ((?:@[\w.-]+\/)?[\w.-]+)$/.exec(line)?.[1];
    if (!name) throw new Error("Unexpected Bun trust entry");
    names.add(name);
  }
  if (!names.size || names.size !== lines.length || names.size !== Number(count)) {
    throw new Error("Incomplete Bun trust list");
  }
  return names;
}

export interface PackageEntry {
  name: string;
  version: string;
  scripts: Record<string, string>;
  canonical: string;
  device: number;
  inode: string;
}

export interface InstallHost {
  verifyOwner(): Promise<{ repo: string; device: number }>;
  /** Validated frozen lock and the pinned Bun runtime's own default trust list. */
  inventory(): Promise<{
    packages: Record<string, readonly unknown[]>;
    trusted: ReadonlySet<string>;
  }>;
  inspect(path: string): PackageEntry;
  setAside(path: string, identity: PackageEntry): void;
  install(): Promise<void>;
  probe(path: string, name: string): Promise<void>;
}

// Bun lock keys separate packages with a slash, including the slash inside a scope.
function placement(repo: string, key: string) {
  const parts = key.split("/");
  const names: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const name = part.startsWith("@") ? `${part}/${parts[++i] ?? ""}` : part;
    if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name) || name === MODULES) {
      throw new Error("Unsupported lockfile package path");
    }
    names.push(name);
  }
  return { path: join(repo, ...names.flatMap((name) => [MODULES, name])), name: names.at(-1) };
}

async function nativePackages(host: InstallHost) {
  const owner = await host.verifyOwner();
  const { packages, trusted } = await host.inventory();
  const repairs = new Map<string, PackageEntry>();
  const found = new Set<string>();
  const recheck = async () => {
    if (!Bun.deepEquals(await host.verifyOwner(), owner)) throw new Error("Worker changed");
  };

  for (const [key, row] of Object.entries(packages)) {
    if (row.length === 1) continue; // Workspace links are checked separately.
    const spec = row[0];
    // The final @ separates the version, including for a scoped package.
    const name = typeof spec === "string" && /^(.+)@[^@]+$/.exec(spec)?.[1];
    if (!name || row.length !== 4) throw new Error("Unexpected lock entry");
    const { path, name: installedAs } = placement(owner.repo, key);
    if (!trusted.has(name) && (!installedAs || !trusted.has(installedAs))) continue;
    if (name !== installedAs) throw new Error("Unsupported trusted alias");
    const entry = host.inspect(path);
    if (
      entry.canonical !== path ||
      entry.device !== owner.device ||
      entry.name !== name ||
      `${entry.name}@${entry.version}` !== spec
    ) {
      throw new Error("Unverified private dependency");
    }
    if (!LIFECYCLE.some((key) => Object.hasOwn(entry.scripts, key))) {
      if (REQUIRED.has(name)) throw new Error("Missing native lifecycle");
      continue;
    }
    if (!REQUIRED.has(name)) throw new Error("Missing lifecycle verification for package");
    repairs.set(path, entry);
    found.add(name);
  }
  if (found.size !== REQUIRED.size) throw new Error("Missing required native dependencies");

  await recheck();
  return { repairs, recheck };
}

export async function verifyPrivateInstall(host: InstallHost) {
  const { repairs, recheck } = await nativePackages(host);
  for (const [path, entry] of repairs) await host.probe(path, entry.name);
  await recheck();
}

/** Only for an unissued, pristine worker. A failed repair leaves the owner intact. */
export async function preparePrivateInstall(host: InstallHost) {
  const { repairs, recheck } = await nativePackages(host);
  for (const [path, original] of repairs) {
    if (!Bun.deepEquals(host.inspect(path), original)) throw new Error("Package identity changed");
    host.setAside(path, original);
  }
  await recheck();
  await host.install();
  await recheck();
  for (const [path, original] of repairs) {
    const current = host.inspect(path);
    if (
      current.inode === original.inode ||
      !Bun.deepEquals({ ...current, inode: original.inode }, original)
    ) {
      throw new Error("Unexpected restored dependency");
    }
    await host.probe(path, original.name);
  }
}
