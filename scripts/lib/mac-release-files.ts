import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { releaseFile, type ReleaseFile } from "./mac-release";

/** Vite is external for cockpit --dev only. The production page is already compiled. */
const runtimePackages = ["@pnpm/tabtab", "tiktoken", "typescript", "reflect-metadata"];
const modules = "node_modules";
const descriptor = "package.json";

export function fileDigest(path: string): string {
  return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
}

function walk(dir: string, visit: (file: string) => void, skipModules = false): void {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (
      skipModules &&
      (item.name.startsWith(".") ||
        [modules, "coverage", "test", "tests", "examples", "patches"].includes(item.name))
    )
      continue;
    if (item.isDirectory()) walk(path, visit, skipModules);
    else if (item.isFile()) visit(path);
    else throw new Error("Symlink or special file in release input");
  }
}

/** Only explicit dependencies may resolve across a package boundary. Keep nested versions nested. */
export function copyRuntimePackages(root: string, stage: string): string[] {
  const required: string[] = [];
  const base = realpathSync(join(root, modules));
  const copied = new Set<string>();
  function copyDependency(name: string, from: string): void {
    if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]*$/i.test(name)) {
      throw new Error("Invalid package name");
    }
    let dir = from;
    for (;;) {
      const candidate = join(dir, modules, name);
      if (lstatSync(join(candidate, descriptor), { throwIfNoEntry: false })) {
        const actual = realpathSync(candidate);
        if (!actual.startsWith(base + sep)) throw new Error("Runtime package escapes install");
        const destination = relative(root, candidate);
        if (copied.has(destination)) return;
        copied.add(destination);
        walk(
          actual,
          (source) => {
            const file = join(destination, relative(actual, source));
            if (file.endsWith(".map") || file.startsWith("node_modules/typescript/bin/")) return;
            if (!releaseFile(file)) throw new Error(`Unshippable runtime asset in ${name}`);
            required.push(file);
            const target = join(stage, file);
            mkdirSync(dirname(target), { recursive: true });
            copyFileSync(source, target);
          },
          true
        );
        const pkg = JSON.parse(readFileSync(join(stage, destination, descriptor), "utf8"));
        for (const dep of Object.keys(pkg.dependencies ?? {})) copyDependency(dep, candidate);
        return;
      }
      if (dir === root) throw new Error(`Unresolved production package: ${name}`);
      dir = dirname(dir);
    }
  }
  for (const name of runtimePackages) copyDependency(name, root);
  return required;
}

export function requiredTree(root: string, destination: string) {
  const files: string[] = [];
  walk(root, (source) => files.push(join(destination, relative(root, source))));
  return files;
}

export function stageLauncher(root: string, stage: string): string {
  const pkg = JSON.parse(readFileSync(join(root, descriptor), "utf8"));
  writeFileSync(
    join(stage, descriptor),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      type: "module",
      private: true,
    })
  );
  mkdirSync(join(stage, "scripts"));
  const launcher = "scripts/cli-entry.ts";
  copyFileSync(join(root, launcher), join(stage, launcher));
  return pkg.version;
}

export function inventory(root: string): ReleaseFile[] {
  const files: ReleaseFile[] = [];
  walk(root, (file) => {
    const path = relative(root, file);
    if (path !== "release.json") files.push({ path, sha256: fileDigest(file) });
  });
  return files;
}
