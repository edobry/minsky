/** The inputs the tray can select together. A project checkout is never part of a release. */
export const macJobs = [
  "sample-capacity",
  "calibrate-capacity",
  "notice-capacity",
  "check-codex-reset",
  "assess-codex-reset",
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

type MacAction = { mode: "preview" | "verify" } | { mode: "package"; output: string };

export function macReleaseAction(args: string[], clean: boolean): MacAction {
  if (!args.length) return { mode: "preview" };
  if (args.length === 1 && args[0] === "--verify") return { mode: "verify" };
  const [flag, output] = args;
  if (args.length !== 2 || flag !== "--execute" || !output?.endsWith(".tar.gz")) {
    throw new Error("usage: bun scripts/package-mac.ts [--verify | --execute OUTPUT.tar.gz]");
  }
  if (!clean) throw new Error("A persistent release requires a clean workspace");
  return { mode: "package", output };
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

export function makeMacRelease(build: Build, files: readonly ReleaseFile[]): MacRelease {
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
  for (const path of releasePaths) {
    if (!byPath.has(path)) throw new Error(`Missing Mac release file: ${path}`);
  }
  inventory.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { format: 1, version, commit, webCommit, buildStamp, platform, bun, files: inventory };
}

/** Caller authenticates the archive digest independently before it trusts its manifest. */
export function verifyMacRelease(release: MacRelease, files: readonly ReleaseFile[]): void {
  const expected = makeMacRelease(release, files);
  if (release.format !== expected.format || !Bun.deepEquals(release.files, expected.files)) {
    throw new Error("Mac release contents differ from the manifest");
  }
}
