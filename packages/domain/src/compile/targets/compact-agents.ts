import { join } from "path";
import { z } from "zod";
import { MONOLITHIC_GENERATED_BANNER } from "../../rules/compile/banner-constants";
import type { Rule } from "../../rules/types";
import type { MinskyCompileFsDeps, ProjectBudget } from "../types";

const MAX_BYTES = 32_768;
const REVIEW_BYTES = MAX_BYTES / 2;
const PROJECT = ".minsky";
const ROOT = "AGENTS.md";
const OVERRIDE = "AGENTS.override.md";
const SEPARATOR = "\n\n";
const END = "<!-- End of Minsky project instructions -->";
const id = z.string().regex(/^[a-z][a-z0-9_-]*$/);
const manifest = z
  .object({
    version: z.literal(1),
    sections: z
      .array(
        z
          .object({
            source: id,
            title: z
              .string()
              .trim()
              .min(1)
              .regex(/^[^\r\n]+$/),
          })
          .strict()
      )
      .nonempty(),
    inline: z.array(id),
    skills: z.array(id),
    directories: z.array(z.string().regex(/^[\w-]+(?:\/[\w-]+)*$/)),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

type Reader = Pick<MinskyCompileFsDeps, "readFile">;

async function optionalFile(fs: Reader, path: string) {
  try {
    return await fs.readFile(path, "utf-8");
  } catch (error) {
    if ((error as { code?: string })?.code === "ENOENT") return undefined;
    throw error;
  }
}

// The legacy writer must stand down even when the selection is malformed.
export function compactSelection(workspace: string, fs: Reader) {
  return optionalFile(fs, join(workspace, PROJECT, "agents-md.json"));
}

function requireProcedure(text: string | undefined, path: string) {
  const lines = (text ?? "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .trim()
    .split(/\r?\n/);
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    lines.splice(0, end < 0 ? lines.length : end + 1);
  }
  if (
    !text ||
    !lines.some((line) => /[a-z]/i.test(line) && !/^\s*(?:#|(?:[-*] )?\[.*\]\(.*\)\s*$)/.test(line))
  ) {
    throw new Error(`Missing compact guidance at ${path}`);
  }
  return text.trim();
}

const encoder = new TextEncoder();
function contributor(path: string, content: string) {
  return { path, bytes: encoder.encode(content).length };
}

// Supported working directories share prefixes. Each chain counts its own separators,
// never sibling documents. The project limit is independent of a local CLI override.
async function measureProject(
  workspace: string,
  fs: Reader,
  content: string,
  directories: string[]
): Promise<ProjectBudget> {
  if ((await optionalFile(fs, join(workspace, OVERRIDE)))?.trim()) {
    throw new Error(`${OVERRIDE} would hide the compact project root`);
  }
  const root = contributor(ROOT, content);
  let contributors = [root];
  let bytes = root.bytes;
  const seen = new Map<string, ReturnType<typeof contributor> | undefined>();
  for (const directory of directories) {
    const chain = [root];
    let prefix = "";
    for (const segment of directory.split("/")) {
      prefix = join(prefix, segment);
      if (!seen.has(prefix)) {
        let selected;
        for (const name of [OVERRIDE, ROOT]) {
          const path = join(prefix, name);
          const doc = await optionalFile(fs, join(workspace, path));
          if (doc?.trim()) {
            selected = contributor(path, doc);
            break;
          }
        }
        seen.set(prefix, selected);
      }
      const part = seen.get(prefix);
      if (part) chain.push(part);
    }
    const total = chain.reduce((n, c) => n + c.bytes, (chain.length - 1) * SEPARATOR.length);
    if (total > bytes) {
      contributors = chain;
      bytes = total;
    }
  }
  const detail = contributors.map((c) => `${c.path} (${c.bytes})`).join(", ");
  if (bytes > MAX_BYTES)
    throw new Error(`Project requires ${bytes} bytes, limit ${MAX_BYTES}: ${detail}`);
  return {
    bytes,
    remaining: MAX_BYTES - bytes,
    contributors,
    reviewRoot: root.bytes > REVIEW_BYTES,
  };
}

export async function renderCompactAgents(
  selection: string,
  rules: Rule[],
  workspace: string,
  fs: Reader
) {
  const config = manifest.parse(JSON.parse(selection));
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  const sources = new Set(config.sections.map((section) => section.source));
  if (sources.size !== config.sections.length) throw new Error("Duplicate compact section source");

  // Reviewed fragments are siblings of their owning .mdc rules. This keeps other
  // targets' bodies unchanged, including scoped rules named by the old section map.
  const fragments = await Promise.all(
    config.sections.map(async ({ source, title }) => {
      const rule = byId.get(source);
      if (!rule) throw new Error(`Unknown compact section source: ${source}`);
      const path = join(workspace, PROJECT, "rules", `${source}.codex.md`);
      const body = requireProcedure(await optionalFile(fs, path), path);
      return { rule, body, text: `## ${title}${SEPARATOR}${body}` };
    })
  );
  const index = fragments.at(-1)?.body;
  if (!index) throw new Error("Missing compact guidance index");
  const required = new Set(config.inline);
  for (const [, name] of index.matchAll(/\x60([a-z][a-z0-9_-]*)\x60/g)) {
    if (name && name !== "rules_get") required.add(name);
  }
  for (const name of required) {
    const rule = byId.get(name);
    if (!rule || !rule.path.endsWith(`/${name}.mdc`))
      throw new Error(`Missing rule fallback: ${name}`);
    requireProcedure(rule.content, rule.path);
  }
  for (const rule of rules) {
    if (!required.has(rule.id)) throw new Error(`No compact route for ${rule.id}`);
  }
  await Promise.all(
    config.skills.map(async (name) => {
      const directory = join(workspace, PROJECT, "skills", name);
      const skill =
        (await optionalFile(fs, join(directory, "SKILL.md"))) ??
        (await optionalFile(fs, join(directory, "skill.ts")));
      requireProcedure(skill, directory);
    })
  );
  const content = [
    MONOLITHIC_GENERATED_BANNER,
    "# Project Instructions",
    ...fragments.map((f) => f.text),
    `${END}\n`,
  ].join(SEPARATOR);
  const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  if (digest !== config.sha256) {
    throw new Error(
      `Compact output differs from the reviewed instructions (reviewed ${config.sha256}, generated ${digest})`
    );
  }
  const projectBudget = await measureProject(workspace, fs, content, config.directories);
  const included = fragments.map((f) => ({ ...f.rule, content: f.text }));
  return {
    content,
    projectBudget,
    included,
    rulesIncluded: included.map((r) => r.id),
    rulesSkipped: rules.filter((r) => !sources.has(r.id)).map((r) => r.id),
  };
}
