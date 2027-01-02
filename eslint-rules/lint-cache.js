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

// One checksum covers all entries. Clean and formatter keys stand alone.
// For local reports a tab separates the key from JSON, which escapes tabs
// and line breaks in diagnostic text.
const SEPARATOR = "\t";
const FORMAT = "prettier/prettier";

function readResults(readSnapshot) {
  const results = { clean: new Set(), local: new Map() };
  const data = optional(readSnapshot);
  if (typeof data !== "string") return results;
  const [checksum, ...entries] = data.split("\n");
  if (digest(entries.join("\n")) !== checksum) return results;
  for (const entry of entries) {
    const split = entry.indexOf(SEPARATOR);
    if (split === -1) results.clean.add(entry);
    else results.local.set(entry.slice(0, split), entry);
  }
  return results;
}

// Decode at the point of use so a caller cannot mutate the next report.
function readLocal(local, key, sourceLength) {
  const entry = local.get(key);
  if (!entry) return undefined;
  const messages = optional(() => JSON.parse(entry.slice(key.length + SEPARATOR.length)));
  return reusableMessages(messages, sourceLength) ? { entry, messages } : undefined;
}

function validFix(fix, sourceLength) {
  const range = fix?.range;
  return (
    typeof fix?.text === "string" &&
    Array.isArray(range) &&
    range.length === 2 &&
    range.every(Number.isSafeInteger) &&
    0 <= range[0] &&
    range[0] <= range[1] &&
    range[1] <= sourceLength
  );
}

const optionalString = (value) => value === undefined || typeof value === "string";
const position = (value) => Number.isSafeInteger(value) && value > 0;

function validLocation({ line, column, endLine, endColumn }) {
  if (!position(line) || !position(column)) return false;
  if (endLine === undefined && endColumn === undefined) return true;
  return (
    position(endLine) &&
    position(endColumn) &&
    (endLine > line || (endLine === line && endColumn >= column))
  );
}

function validEdits({ fix, suggestions }, sourceLength) {
  if (fix !== undefined && !validFix(fix, sourceLength)) return false;
  return (
    suggestions === undefined ||
    (Array.isArray(suggestions) &&
      suggestions.every(
        (s) =>
          typeof s?.desc === "string" &&
          optionalString(s.messageId) &&
          validFix(s.fix, sourceLength)
      ))
  );
}

function reusableMessages(messages, sourceLength) {
  return (
    Array.isArray(messages) &&
    messages.every(
      (m) =>
        m?.fatal === undefined &&
        typeof m?.ruleId === "string" &&
        m.ruleId.length > 0 &&
        m.ruleId !== FORMAT &&
        !m.ruleId.startsWith("import/") &&
        (m.severity === 1 || m.severity === 2) &&
        validLocation(m) &&
        optionalString(m.messageId) &&
        (m.nodeType === null || optionalString(m.nodeType)) &&
        validEdits(m, sourceLength) &&
        typeof m.message === "string" &&
        Array.isArray(m.suppressions) &&
        m.suppressions.length > 0 &&
        m.suppressions.every((s) => s?.kind === "directive" && typeof s.justification === "string")
    )
  );
}

// Use the same parsed comments ESLint consults when it enables rules inline.
// A missing API, unknown directive or rule setting requires fresh lint.
function onlySuppressionDirectives(sourceCode) {
  const nodes = optional(() => sourceCode.getInlineConfigNodes());
  return (
    Array.isArray(nodes) &&
    nodes.every(
      (node) =>
        (node?.type === "Line" || node?.type === "Block") &&
        typeof node.value === "string" &&
        /^\s*eslint-(?:disable(?:-(?:next-)?line)?|enable)(?:\s|$)/u.test(node.value)
    )
  );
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
          if (file.inline) file.verified = onlySuppressionDirectives(context.sourceCode);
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
 * next run. Each process publishes a complete, independent snapshot.
 */
export async function loadLintConfig(deps) {
  const shared = optional(deps.sharedKey);
  const config = await deps.loadConfig();
  if (!shared || !Array.isArray(config) || config.some(unsupported)) return config;

  const { clean, local } = readResults(deps.readSnapshot);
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
        const inline = !checkImports && !whole;
        const sourceLength = text.length;
        const replay = inline && readLocal(local, key, sourceLength);
        pending.set(filename, { key, whole, inline, replay, sourceLength });
        return replay || (whole && clean.has(key)) ? [] : [text];
      },
      postprocess(blocks, filename) {
        const messages = blocks.flat();
        const file = pending.get(filename);
        pending.delete(filename);
        if (file?.replay) {
          next.add(file.replay.entry);
          return messages.concat(file.replay.messages);
        }
        if (file?.whole && messages.length === 0) next.add(file.key);
        else if (file?.format && !messages.some((m) => m.fatal || m.ruleId === FORMAT)) {
          // A clean formatter result alone proves nothing about other rules.
          const encoded =
            file.verified && reusableMessages(messages, file.sourceLength)
              ? optional(() => JSON.stringify(messages))
              : undefined;
          next.add(encoded ? `${file.key}${SEPARATOR}${encoded}` : file.format);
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
