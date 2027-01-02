import type { Manifest } from "vite";

/** Include every Vite output, even chunks reached only by navigation. */
export function requiredPageFiles(manifest: Manifest): string[] {
  const files = new Set<string>();
  if (!manifest["index.html"]?.isEntry) throw new Error("Missing page entry");
  for (const chunk of Object.values(manifest)) {
    for (const ref of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
      if (!Object.hasOwn(manifest, ref)) throw new Error("Missing referenced page chunk");
    }
    for (const file of [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])]) {
      const path = `dist/cockpit-web/${file}`;
      if (!releaseFile(path)) throw new Error("Invalid page asset");
      files.add(path);
    }
  }
  return [...files];
}

/** The inputs the tray can select together. A project checkout is never part of a release. */
export const macJobs = [
  "sample-capacity",
  "calibrate-capacity",
  "notice-capacity",
  "check-codex-reset",
  "assess-codex-reset",
  "observe-grok-usage",
  "refresh-claude-usage",
] as const;

export const releasePaths: readonly string[] = [
  "package.json",
  "scripts/cli-entry.ts",
  "dist/.build-stamp",
  "dist/minsky.js",
  "dist/mcp-shim.js",
  "dist/cockpit-web/index.html",
  "dist/cockpit-web/build-info.json",
  "dist/storage/libpg-query.wasm",
  "dist/storage/migrations/pg/meta/_journal.json",
  "dist/storage/migrations/pg/bootstrap/full-schema.sql",
  "dist/storage/migrations/pg/bootstrap/meta.json",
  "node_modules/reflect-metadata/package.json",
  "node_modules/typescript/lib/typescript.js",
  "node_modules/@pnpm/tabtab/package.json",
  "node_modules/tiktoken/package.json",
  "node_modules/tiktoken/tiktoken_bg.wasm",
  "node_modules/tiktoken/tiktoken.cjs",
  "node_modules/reflect-metadata/Reflect.js",
  "node_modules/@pnpm/tabtab/lib/index.js",
  "dist/cockpit-web/favicon.svg",
  "dist/cockpit-web/fonts/geist-latin.woff2",
  "dist/cockpit-web/fonts/jetbrains-mono-latin.woff2",
  "dist/cockpit-web/fonts/ibm-plex-mono-italic-latin.woff2",
  ...macJobs.map((name) => `dist/ops/${name}.js`),
];

// These trees are filled from the build outputs and the explicit dependency closure only.
const assets = [
  /^dist\/cockpit-web\/(?:favicon\.svg|fonts\/[^/]+\.woff2|assets\/[^/]+\.(?:css|js|svg|woff2|png))$/,
  /^dist\/storage\/migrations\/pg\/(?:[^/]+\.sql|meta\/[^/]+\.json)$/,
  /^dist\/hooks\/[^/]+\.ts$/,
  /^dist\/skills\/corpus\/.+\.md$/,
  /^dist\/rules\/corpus\/.+\.mdc$/,
  /^node_modules\/.+\/(?:license|[^/]+\.(?:js|cjs|json|wasm|md|txt|d\.ts))$/i,
  /^node_modules\/@pnpm\/tabtab\/lib\/templates\/completion\.(?:bash|zsh|ps1|fish)$/,
];

type MacAction =
  | { mode: "preview" | "verify" }
  | { mode: "package"; output: string; serial?: number };

export function macReleaseAction(args: string[], clean: boolean): MacAction {
  if (!args.length) return { mode: "preview" };
  if (args.length === 1 && args[0] === "--verify") return { mode: "verify" };
  const [flag, output, option, value] = args;
  const serial = Number(value);
  const withPin =
    args.length === 4 &&
    option === "--serial" &&
    value === String(serial) &&
    Number.isSafeInteger(serial) &&
    serial > 0;
  if ((args.length !== 2 && !withPin) || flag !== "--execute" || !output?.endsWith(".tar.gz")) {
    throw new Error(
      "usage: bun scripts/package-mac.ts [--verify | --execute OUTPUT.tar.gz [--serial N]]"
    );
  }
  if (!clean) throw new Error("A persistent release requires a clean workspace");
  return { mode: "package", output, ...(withPin ? { serial } : {}) };
}

export interface ReleaseFile {
  path: string;
  sha256: string;
}

interface Build {
  version: string;
  platform: string;
  bun: string;
  commit: string;
  webCommit: string;
  buildStamp: string;
}

export interface MacRelease extends Build {
  format: 1;
  files: ReleaseFile[];
}

export function releaseFile(path: string): boolean {
  if (releasePaths.includes(path)) return true;
  if (!assets.some((pattern) => pattern.test(path))) return false;
  if (
    /[\\:]/.test(path) ||
    [...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  ) {
    return false;
  }
  return path.split("/").every((part) => part.length > 0 && !part.startsWith("."));
}

const versionPattern = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

/** The expected names come from the build and its inputs, before the staging walk. */
export function makeMacRelease(
  build: Build,
  files: readonly ReleaseFile[],
  expected: readonly string[]
): MacRelease {
  const { commit, webCommit, version, bun, platform, buildStamp } = build;
  if (
    !/^[a-f0-9]{40}$/.test(commit) ||
    buildStamp !== commit ||
    !/^[a-f0-9]{7,40}$/.test(webCommit) ||
    !commit.startsWith(webCommit) ||
    !versionPattern.test(version) ||
    !versionPattern.test(bun) ||
    !/^darwin-(arm64|x64)$/.test(platform)
  ) {
    throw new Error("Incomplete or mismatched Mac release identity");
  }
  const seen = new Set<string>();
  const byPath = new Set<string>();
  const inventory = files.map(({ path, sha256 }) => {
    const key = path.normalize("NFC").toLowerCase();
    if (!releaseFile(path) || seen.has(key) || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error("Unsafe, duplicate or invalid Mac release entry");
    }
    seen.add(key);
    byPath.add(path);
    return { path, sha256 };
  });
  const required = new Set([...releasePaths, ...expected]);
  for (const path of required) {
    if (!byPath.has(path)) throw new Error(`Missing Mac release file: ${path}`);
  }
  if (required.size !== byPath.size) throw new Error("Unexpected file outside build outputs");
  for (const asset of [
    /^dist\/cockpit-web\/assets\/.+\.js$/,
    /^dist\/cockpit-web\/assets\/.+\.css$/,
    /^dist\/skills\/corpus\/.+\/SKILL\.md$/,
    /^dist\/hooks\/.+\.ts$/,
    /^dist\/rules\/corpus\/.+\.mdc$/,
  ]) {
    if (!expected.some((p) => asset.test(p)))
      throw new Error("Missing required Mac release assets");
  }
  inventory.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { format: 1, version, commit, webCommit, buildStamp, platform, bun, files: inventory };
}

/** Caller authenticates the archive digest independently before it trusts its manifest. */
export function verifyMacRelease(release: MacRelease, files: readonly ReleaseFile[]): void {
  const expected = makeMacRelease(
    release,
    files,
    release.files.map((file) => file.path)
  );
  if (release.format !== expected.format || !Bun.deepEquals(release.files, expected.files)) {
    throw new Error("Mac release contents differ from the manifest");
  }
}
