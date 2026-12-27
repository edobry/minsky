import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import ts from "typescript";

const MANIFEST = "package.json";
const MODULES = "node_modules";
const REGISTRY = "packages/domain/src/configuration/sources/environment.ts";
const PRETTIER = ".prettierrc.json";
const EDITOR = ".editorconfig";
const UNTRACKED_GLOBALS = new Set(["process", "global", "globalThis", "eval", "Function"]);

// Include both names and bytes. A package move can change which transitive
// dependency its modules resolve even when its own bytes are identical.
function fingerprint(io) {
  const hash = createHash("sha256");
  function add(path, bytes) {
    hash.update(path).update("\0").update(String(bytes.length)).update("\0").update(bytes);
    return bytes;
  }
  return {
    add,
    read: (path) => add(path, io.readFileSync(path)),
    finish: () => hash.digest("hex"),
  };
}

function packageDir(io, from, name) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (basename(dir) !== MODULES) {
      const candidate = join(dir, MODULES, name);
      if (io.statSync(candidate, { throwIfNoEntry: false })) return io.realpathSync(candidate);
    }
    if (dirname(dir) === dir) return undefined;
  }
}

// Follow the installed graph, including hoisted and shadowed dependencies. Reading
// the lockfile or package versions alone misses local edits and patched installs.
function packages(io, hash) {
  const seen = new Set();
  function tree(dir) {
    for (const entry of io.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === MODULES) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) tree(path);
      else if (entry.isFile()) hash.read(path);
      else throw new Error("Unsupported package entry");
    }
  }
  return function visit(from, name, optional = false) {
    const dir = packageDir(io, from, name);
    if (!dir && !optional) throw new Error("Missing lint dependency");
    hash.add(join(from, name), dir ?? "");
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    tree(dir);
    const pkg = JSON.parse(io.readFileSync(join(dir, MANIFEST)).toString());
    const deps = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    for (const dep of Object.keys(deps)) {
      visit(
        dir,
        dep,
        Boolean(pkg.optionalDependencies?.[dep] || pkg.peerDependenciesMeta?.[dep]?.optional)
      );
    }
  };
}

function localModules(root, io, hash, visitPackage) {
  const seen = new Set();
  function visit(path) {
    const file = io.realpathSync(path);
    if (seen.has(file)) return;
    seen.add(file);
    const source = hash.read(file).toString();
    const program = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    function inspect(node) {
      // A static key such as globals: { process: "readonly" } is not a read.
      // Computed keys and shorthand properties still need to be inspected.
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
        inspect(node.initializer);
        return;
      }
      // The working directory is part of the fingerprint. Reject other references
      // at their source, before an alias or destructuring can hide an env read.
      if (
        ts.isCallExpression(node) &&
        node.arguments.length === 0 &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "process" &&
        node.expression.name.text === "cwd"
      ) {
        return;
      }
      if (ts.isIdentifier(node) && UNTRACKED_GLOBALS.has(node.text)) {
        throw new Error("Environment-dependent lint module");
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === "require")
      ) {
        throw new Error("Dynamic lint dependency");
      }
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const spec = node.moduleSpecifier.text;
        if (spec.startsWith(".")) {
          visit(resolve(dirname(file), spec));
        } else if (spec.startsWith("node:")) {
          // The registry file is accounted for in sharedKey.
          const readsRegistry =
            spec === "node:fs" &&
            file === join(root, "eslint-rules/no-unregistered-minsky-env-var.js");
          if (!readsRegistry && !["node:path", "node:url", "node:crypto"].includes(spec)) {
            throw new Error("Unknown external lint input");
          }
        } else {
          const name = spec
            .split("/")
            .slice(0, spec.startsWith("@") ? 2 : 1)
            .join("/");
          visitPackage(dirname(file), name);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(program);
  }
  visit(join(root, "eslint.config.js"));
}

export function sharedKey(root, io, runtime) {
  const hash = fingerprint(io);
  const visitPackage = packages(io, hash);
  const cli = join(root, "node_modules/eslint/bin/eslint.js");
  if (io.realpathSync(runtime.cli) !== io.realpathSync(cli)) return undefined;
  hash.add(root, JSON.stringify(runtime));
  for (const file of [
    MANIFEST,
    "bun.lock",
    PRETTIER,
    REGISTRY,
    "eslint-rules/cached-config.js",
    "eslint-rules/lint-cache.js",
    "eslint-rules/lint-inputs.js",
  ]) {
    hash.read(join(root, file));
  }
  // The root Prettier config bounds config discovery, but EditorConfig walks
  // above the checkout until it finds a root declaration or reaches the volume root.
  for (let dir = dirname(root); ; dir = dirname(dir)) {
    const editor = join(dir, EDITOR);
    if (io.statSync(editor, { throwIfNoEntry: false })) hash.read(editor);
    if (dirname(dir) === dir) break;
  }
  visitPackage(root, "eslint");
  visitPackage(root, "typescript");
  localModules(root, io, hash, visitPackage);
  return hash.finish();
}

// The formatter resolves options per-file. Unknown executable configurations,
// shareable presets and plugins can read arbitrary inputs. Do not cache that subtree.
export function directoryKey(dir, io) {
  const hash = fingerprint(io);
  for (const entry of io.readdirSync(dir)) {
    // A case-insensitive volume can resolve .PrettierIgnore as .prettierignore.
    // Fingerprint the actual entry so a rename on a case-sensitive volume also counts.
    const name = entry.toLowerCase();
    if (name === EDITOR || name === ".prettierignore") {
      hash.read(join(dir, entry));
    } else if (name === MANIFEST || name === PRETTIER) {
      const json = JSON.parse(hash.read(join(dir, entry)).toString());
      const options = name === MANIFEST ? json.prettier : json;
      if (
        options !== undefined &&
        (!options ||
          typeof options !== "object" ||
          /"(?:plugins|ignorePath)":/.test(JSON.stringify(options)))
      ) {
        return undefined;
      }
    } else if (/^(?:\.prettierrc|prettier\.config\.|package\.ya?ml)/.test(name)) {
      return undefined;
    }
  }
  return hash.finish();
}
