import { createHash, randomUUID } from "node:crypto";
import { dirname, join, sep } from "node:path";

export function workspaceSnapshot(root, io, uniqueName) {
  const cache = join(root, ".cache");
  const dir = join(cache, "minsky-eslint");
  const snapshot = join(dir, "clean");
  const linked = () =>
    [cache, dir, snapshot].some((path) =>
      io.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()
    );
  return {
    readSnapshot: () => (linked() ? undefined : io.readFileSync(snapshot, "utf8")),
    writeSnapshot(data) {
      if (linked()) return;
      io.mkdirSync(dir, { recursive: true });
      const temp = join(dir, uniqueName());
      io.writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
      try {
        // Concurrent processes can displace one another's entries, never expose a partial set.
        io.renameSync(temp, snapshot);
      } finally {
        io.rmSync(temp, { force: true });
      }
    },
  };
}

const digest = (value) => createHash("sha256").update(value).digest("hex");

// Any failure in the cache is a miss. Config loading and linting never pass through here.
function optional(read) {
  try {
    return read();
  } catch {
    // intentional-swallow: the input is unverifiable, so ESLint will do the work.
    return undefined;
  }
}

function readClean(readSnapshot) {
  const data = optional(readSnapshot);
  if (!data) return new Set();
  const [checksum, ...entries] = data.split("\n");
  return digest(entries.join("\n")) === checksum ? new Set(entries) : new Set();
}

function checksImports(block) {
  return Object.entries(block.rules ?? {}).some(([name, value]) => {
    const level = Array.isArray(value) ? value[0] : value;
    return name.startsWith("import/") && level !== "off" && level !== 0;
  });
}

// CI uses ESLint's native cache. Its per-file config hash includes settings.
// A new value on each load keeps import checks fresh even if the only change
// is the disappearance of a target outside the checkout or a package declaration.
export function freshImportChecks(config, run = randomUUID()) {
  return config.map((block) =>
    checksImports(block)
      ? { ...block, settings: { ...block.settings, "minsky/import-resolution-run": run } }
      : block
  );
}

function unsupported(block) {
  const options = block.languageOptions?.parserOptions;
  return block.processor || options?.project || options?.projectService || block.basePath;
}

/**
 * Read the shared inputs before importing the config, whose modules capture state
 * at load time. Recheck before publishing so an edit during lint cannot seed the
 * next run. Each process publishes a complete, independent set of clean keys.
 */
export async function loadLintConfig(deps) {
  const shared = optional(deps.sharedKey);
  const config = await deps.loadConfig();
  if (!shared || !Array.isArray(config) || config.some(unsupported)) return config;

  const clean = readClean(deps.readSnapshot);
  const next = new Set();
  const pending = new Map();
  const directories = new Map();

  function directoryDigest(dir) {
    if (directories.has(dir)) return directories.get(dir).key;
    const parent = dir === deps.root ? shared : directoryDigest(dirname(dir));
    const own = optional(() => deps.directoryKey(dir));
    const key = parent && own && digest(parent + own);
    directories.set(dir, { own, key });
    return key;
  }

  deps.onExit((code) => {
    if (code !== 0 || shared !== optional(deps.sharedKey)) return;
    for (const [dir, { own }] of directories) {
      if (own !== optional(() => deps.directoryKey(dir))) return;
    }
    const body = [...next].join("\n");
    optional(() => deps.writeSnapshot(`${digest(body)}\n${body}`));
  });

  const processor = {
    supportsAutofix: true,
    preprocess(text, filename) {
      // A string block preserves the physical filename and the original text including
      // BOM. Inline config can turn on non-local rules outside their ordinary scopes.
      if (!filename.startsWith(deps.root + sep) || /eslint/i.test(text)) return [text];
      const directory = directoryDigest(dirname(filename));
      if (!directory) return [text];
      const key = digest(`${directory}${filename}\0${text}`);
      pending.set(filename, key);
      return clean.has(key) ? [] : [text];
    },
    postprocess(blocks, filename) {
      const messages = blocks.flat();
      const key = pending.get(filename);
      pending.delete(filename);
      // This includes suppressed diagnostics. Never serialize or reconstruct findings.
      if (key && messages.length === 0) next.add(key);
      return messages;
    },
  };
  // Let ESLint apply each block's exact files and ignores. A matching import
  // check replaces the cache processor, including when several blocks overlap.
  const fresh = {
    supportsAutofix: true,
    preprocess: (text) => [text],
    postprocess: (blocks) => blocks.flat(),
  };
  return [
    { processor },
    ...config.map((block) => (checksImports(block) ? { ...block, processor: fresh } : block)),
  ];
}
