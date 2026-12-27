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

const FORMAT = "prettier/prettier";

// Keep plugin identity consistent across overlapping flat config blocks. Wrap only
// the rule, so ESLint still applies its normal parser, severity and directives.
function wrapPrettier(pending, clean) {
  const plugins = new Map();
  return (block) => {
    const plugin = block.plugins?.prettier;
    const rule = plugin?.rules?.prettier;
    if (!rule?.create) return block;
    if (!plugins.has(plugin)) {
      const prettier = {
        ...rule,
        create(context) {
          const file = pending.get(context.physicalFilename);
          if (!file) return rule.create(context);
          // Options can load plugins and ignore files outside the tracked inputs.
          if (
            context.id !== FORMAT ||
            context.filename !== context.physicalFilename ||
            context.options.length
          ) {
            file.whole = false;
            return rule.create(context);
          }
          file.format = `format:${file.key}`;
          return clean.has(file.format) ? {} : rule.create(context);
        },
      };
      plugins.set(plugin, { ...plugin, rules: { ...plugin.rules, prettier } });
    }
    return { ...block, plugins: { ...block.plugins, prettier: plugins.get(plugin) } };
  };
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

  function processor(checkImports) {
    return {
      supportsAutofix: true,
      preprocess(text, filename) {
        // A string block preserves the physical filename and original text including BOM.
        if (!filename.startsWith(deps.root + sep)) return [text];
        const directory = directoryDigest(dirname(filename));
        if (!directory) return [text];
        const key = digest(`${directory}${filename}\0${text}`);
        // Inline config can turn on non-local rules outside their ordinary scopes.
        const whole = !checkImports && !/eslint/i.test(text);
        pending.set(filename, { key, whole });
        return whole && clean.has(key) ? [] : [text];
      },
      postprocess(blocks, filename) {
        const messages = blocks.flat();
        const file = pending.get(filename);
        pending.delete(filename);
        // ESLint includes suppressed findings here. A clean formatter result proves
        // nothing about other rules, even when those rules reported no findings.
        if (file?.whole && messages.length === 0) next.add(file.key);
        else if (file?.format && !messages.some((m) => m.fatal || m.ruleId === FORMAT)) {
          next.add(file.format);
        }
        return messages;
      },
    };
  }

  // Let ESLint apply each block's exact files and ignores, including overlapping blocks.
  const imports = processor(true);
  const wrap = wrapPrettier(pending, clean);
  return [
    { processor: processor(false) },
    ...config
      .map(wrap)
      .map((block) => (checksImports(block) ? { ...block, processor: imports } : block)),
  ];
}
