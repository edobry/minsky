#!/usr/bin/env bun
/**
 * Read-only workspace check for /prepare-pr. Provide one JSON proposal on stdin.
 * "create" compares the published tip with its base. "edit" uses the replacement
 * body and the live PR files. "merge" reads the body that actually survived.
 * A recognized heading still needs human or agent review of the run and its scope.
 */
import { z } from "zod";
import { preflightLine } from "../packages/domain/src/repository/pr-publication-check";
import { execWithPath } from "../.minsky/hooks/types";
import {
  deriveRepoFromGit,
  fetchPrFiles,
  type ExecFn,
  type PrFile,
} from "../.minsky/hooks/pr-context";
import { checkExecutionEvidence } from "../.minsky/hooks/require-execution-evidence-before-merge";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const number = z.number().int().positive().safe();
const text = z.string().refine((value) => value.trim().length > 0);
const proposal = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("create"),
      head: sha,
      title: text,
      body: text,
      base: text.optional(),
      draft: z.boolean().optional(),
    })
    .strict(),
  z
    .object({ mode: z.literal("edit"), head: sha, number, title: text.optional(), body: text })
    .strict(),
  z.object({ mode: z.literal("merge"), head: sha, number }).strict(),
]);
const snapshot = z.object({
  number,
  state: z.literal("open"),
  title: text,
  body: z.string().nullable(),
  head: z.object({ sha }),
  base: z.object({ sha }),
  changed_files: number,
});
const filesSchema = z
  .array(
    z.object({
      filename: text,
      previous_filename: text.nullish(),
      status: z.enum(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]),
    })
  )
  .nonempty();

function uniqueFiles(raw: unknown, expected?: number): PrFile[] {
  const parsed = filesSchema.safeParse(raw);
  if (
    !parsed.success ||
    (expected !== undefined && parsed.data.length !== expected) ||
    new Set(parsed.data.map((f) => f.filename)).size !== parsed.data.length
  ) {
    throw new Error("Incomplete or ambiguous PR file list.");
  }
  return parsed.data;
}

/** Decode git diff --name-status -z without guessing at quoted filenames. */
export function parseChanges(raw: string): PrFile[] {
  const fields = raw.split("\0");
  if (fields.pop() !== "") throw new Error("Truncated branch diff.");
  const files: PrFile[] = [];
  for (let i = 0; i < fields.length; ) {
    const code = fields[i++];
    const name = fields[i++];
    if (!code || !name) throw new Error("Incomplete file record.");
    if (/^[RC]\d{1,3}$/.test(code)) {
      const next = fields[i++];
      if (!next) throw new Error("Missing rename or copy destination.");
      files.push({
        filename: next,
        previous_filename: name,
        status: code.startsWith("R") ? "renamed" : "copied",
      });
    } else {
      const status =
        code === "A"
          ? "added"
          : code === "D"
            ? "removed"
            : code === "M" || code === "T"
              ? "modified"
              : undefined;
      if (!status) throw new Error("Unsupported branch diff status.");
      files.push({ filename: name, status });
    }
  }
  return uniqueFiles(files);
}

type Read = (...cmd: string[]) => string;
function publishedDiff(read: Read, expectedHead: string, base: string) {
  const current = read("git", "symbolic-ref", "HEAD").trim();
  const target = `refs/heads/${base}`;
  if (!current.startsWith("refs/heads/") || current === target || /[\s:*?[]/.test(base)) {
    throw new Error("Expected distinct branch and base names.");
  }
  if (read("git", "rev-parse", "HEAD").trim() !== expectedHead)
    throw new Error("Local head changed.");
  const refs = read("git", "ls-remote", "--heads", "origin", target, current).trim().split("\n");
  function resolve(ref: string): string {
    const matches = refs.map((line) => line.split("\t")).filter((parts) => parts[1] === ref);
    const result = sha.safeParse(matches[0]?.[0]);
    if (matches.length !== 1 || !result.success)
      throw new Error("Cannot establish the published tip.");
    return result.data;
  }
  if (resolve(current) !== expectedHead)
    throw new Error("Remote head differs from the proposed head.");
  const baseSha = resolve(target);
  read("git", "merge-base", "--is-ancestor", baseSha, expectedHead);
  const changes = parseChanges(
    read(
      "git",
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      `${baseSha}...${expectedHead}`,
      "--"
    )
  );
  return { changes, baseSha, head: current.slice("refs/heads/".length) };
}

function review(files: PrFile[], title: string, body: string) {
  const record = checkExecutionEvidence(files, title, body);
  const required = [...record.newTestFiles, ...record.newScripts];
  const status = record.blocked
    ? "missing"
    : record.bypassDetected
      ? "bypass"
      : required.length > 0
        ? "review"
        : "not-required";
  return {
    status,
    required,
    fileCount: files.length,
    bodySha256: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
  };
}

export function checkProposal(
  input: unknown,
  cwd: string,
  exec: ExecFn = execWithPath
): ReturnType<typeof review> & { preflightLine?: string } {
  const parsed = proposal.safeParse(input);
  if (!parsed.success)
    throw new Error("Expected create, edit or merge with a full head and the applicable fields.");
  const request = parsed.data;
  const read: Read = (...cmd) => {
    const options = { cwd, timeout: 15000, rawStdout: true };
    const result = exec(cmd, options);
    if (result.exitCode !== 0 || result.timedOut)
      throw new Error("Cannot verify current PR inputs.");
    return result.stdout;
  };
  const repo = deriveRepoFromGit(cwd, exec);
  if (!repo) throw new Error("Cannot resolve origin.");
  if (request.mode === "create") {
    const [owner, project] = repo.split("/");
    if (!owner || !project) throw new Error("Cannot determine repository.");
    const { head: headSha, title, body, base = "main", draft = false } = request;
    const { changes, baseSha, head } = publishedDiff(read, headSha, base);
    const result = review(changes, title, body);
    const input = { owner, repo: project, head, base, title, body, draft };
    const line =
      result.status === "review" || result.status === "not-required"
        ? preflightLine(input, headSha, baseSha)
        : undefined;
    return { ...result, preflightLine: line };
  }
  const route = `repos/${repo}/pulls/${request.number}`;
  const get = () =>
    snapshot.parse(
      JSON.parse(
        read(
          "gh",
          "api",
          route,
          "--jq",
          "{number,state,title,body,head:{sha:.head.sha},base:{sha:.base.sha},changed_files}"
        )
      )
    );
  const before = get();
  if (before.number !== request.number || before.head.sha !== request.head) {
    throw new Error("Unexpected PR or head.");
  }
  const list = fetchPrFiles(repo, request.number, { cwd, exec });
  if (list.failure || list.warning) throw new Error("Could not verify all PR files.");
  const files = uniqueFiles(list.files, before.changed_files);
  if (JSON.stringify(get()) !== JSON.stringify(before))
    throw new Error("PR changed during verification.");
  return request.mode === "edit"
    ? review(files, request.title ?? before.title, request.body)
    : review(files, before.title, before.body ?? "");
}

if (import.meta.main) {
  try {
    const result = checkProposal(await Bun.stdin.json(), process.cwd());
    console.log(JSON.stringify(result));
    if (result.status === "missing" || result.status === "bypass") process.exitCode = 1;
  } catch {
    // Do not echo a proposed body, provider error or repository URL.
    console.error(
      "Cannot establish the evidence requirement. Verify input, checkout, pushed head and complete PR data."
    );
    process.exitCode = 2;
  }
}
