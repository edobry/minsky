import { join } from "path";

/** Only known read shapes. The command itself remains the authority for its values. */
export function eligibleRead(args: readonly string[]): boolean {
  if (args.length === 1 && args[0] === "--version") return true;
  const [group, verb] = args;
  if (group === "config" && verb === "get") {
    const keys = args.slice(2).filter((arg) => arg !== "--json");
    return args.length <= 4 && keys.length === 1 && /^[\w.][\w.-]*$/.test(keys[0] ?? "");
  }
  const tasks = group === "tasks" && verb === "list";
  const rules = group === "rules" && verb === "list";
  if (!tasks && !rules) return false;

  const seen = new Set<string>();
  for (let i = 2; i < args.length; i++) {
    const token = args[i] ?? "";
    const eq = token.indexOf("=");
    const flag = eq < 0 ? token : token.slice(0, eq);
    if (seen.has(flag)) return false;
    seen.add(flag);
    if (token === "--json" || (tasks && (token === "--all" || token === "--all-projects")))
      continue;
    const allowed =
      ["--since", "--until", "--tag"].includes(flag) ||
      (tasks && ["--limit", "--status", "--kind", "--filter"].includes(flag)) ||
      (rules && flag === "--format");
    if (!allowed) return false;
    const value = eq < 0 ? args[++i] : token.slice(eq + 1);
    if (!value || value.startsWith("-")) return false;
    if (flag === "--limit" && !/^\d+$/.test(value)) return false;
  }
  return true;
}

const EDITOR_PATHS = new Set([
  ".claude/launch.json",
  ".codex/config.toml",
  ".cursor/permissions.json",
]);

/** Git porcelain v2 with --branch, --no-ahead-behind, -uall, --no-renames and -z. */
export function checkoutHead(status: string): string | undefined {
  const fields = status.split("\0");
  if (fields.pop() !== "") return;
  const oid = /^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(fields.shift() ?? "")?.[1];
  if (!oid || !fields.shift()?.startsWith("# branch.head ")) return;
  if (fields[0]?.startsWith("# branch.upstream ")) {
    fields.shift();
    if (/^# branch\.ab \+(?:\?|\d+) -(?:\?|\d+)$/.test(fields[0] ?? "")) fields.shift();
  }
  for (const field of fields) {
    if (!field.startsWith("? ")) return;
    const path = field.slice(2);
    if (
      !EDITOR_PATHS.has(path) &&
      !/^evals\/pilot\/preflight\/instance_[\w.-]+\.json$/.test(path)
    ) {
      return;
    }
  }
  return oid;
}

export function isolatedEnv(home: string, base: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  };
  for (const name of ["PATH", "LANG", "LC_ALL"]) {
    const value = base[name];
    if (value) result[name] = value;
  }
  return result;
}

export interface CliAotDeps {
  enabled(root: string): boolean;
  revision(root: string): string | undefined;
  active(root: string, head: string): string | undefined;
  backoff(root: string, head: string): boolean;
  prepare(root: string, head: string): void;
  execute(file: string, args: readonly string[]): void;
}

export function runLinkedCli(
  root: string,
  args: readonly string[],
  deps: CliAotDeps
): (() => void) | undefined {
  if (!eligibleRead(args)) return;
  try {
    if (!deps.enabled(root)) return;
    const head = deps.revision(root);
    if (!head) return;
    const exe = deps.active(root, head);
    if (exe) {
      // execve replaces us on success. Only a failure before launch can return to Bun.
      deps.execute(exe, args);
    } else if (!deps.backoff(root, head)) {
      // Let the launcher finish any JS rebuild before starting the native compiler.
      return () => {
        try {
          deps.prepare(root, head);
        } catch {
          // intentional-swallow: preparation is optional after choosing Bun.
        }
      };
    }
  } catch {
    // intentional-swallow: an unavailable native path must not prevent ordinary CLI dispatch.
  }
}
