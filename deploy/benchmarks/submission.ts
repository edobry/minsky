/** The checks a worker's submission passes before a grader is created for it. */
import { sha256 } from "./payload";
import { SUBMISSION_CAP_BYTES, type Submission } from "./plan";
import type { UnscoredReason, WrapperRecord } from "./result";

const C_ESCAPES: Record<string, string> = { t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\" };

function unquote(text: string): string {
  return text.replace(/\\([0-7]{3}|.)/g, (_, c: string) =>
    c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : (C_ESCAPES[c] ?? c)
  );
}

/** The path of a `diff --git` header. Without renames both sides name the same one. */
function headerPath(rest: string): string | undefined {
  const quoted = /^"a\/((?:[^"\\]|\\.)*)" "b\/((?:[^"\\]|\\.)*)"$/.exec(rest);
  if (quoted) return quoted[1] === quoted[2] ? unquote(quoted[1] ?? "") : undefined;
  const path = rest.slice(2, 2 + (rest.length - 5) / 2);
  return rest === `a/${path} b/${path}` ? path : undefined;
}

const inside = (path: string) =>
  path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

export function pathsInsideProject(diff: Uint8Array): boolean {
  if (diff.length === 0) return true;
  // latin1 keeps every byte as one character, whatever the files hold.
  const lines = Buffer.from(diff).toString("latin1").split("\n");
  // Anything before the first header would be a patch this check never read.
  if (!lines[0]?.startsWith("diff --git ")) return false;
  return lines.every((line) => {
    if (/^(rename|copy) (from|to) /.test(line)) return false;
    if (!line.startsWith("diff --git ")) return true;
    const path = headerPath(line.slice("diff --git ".length));
    return path !== undefined && inside(path);
  });
}

const TREE_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export type Checked = { submission: Submission } | { failure: UnscoredReason };

export function checkSubmission(record: WrapperRecord, payload: Uint8Array | undefined): Checked {
  const { baseTree, finalTree, payloadSha256, payloadBytes } = record;
  if (!payload || !TREE_ID.test(baseTree ?? "") || !TREE_ID.test(finalTree ?? "")) {
    return { failure: "record missing or unreadable" };
  }
  if (payload.length > SUBMISSION_CAP_BYTES) return { failure: "submission over the size cap" };
  const matches = payload.length === payloadBytes && sha256(payload) === payloadSha256;
  if (!matches || !pathsInsideProject(payload)) return { failure: "submission failed its checks" };
  return {
    submission: { diff: payload, baseTree: baseTree as string, finalTree: finalTree as string },
  };
}
