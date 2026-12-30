import type { Octokit } from "@octokit/rest";
import type { PRInfo } from "./index";
import { createHash } from "node:crypto";

interface Submission {
  owner: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

const PREFIX = "<!-- minsky-pr-preflight:";
const SHA = /^[a-f0-9]{40}$/;

/**
 * The first line is local input to the create command. Strip it before sending the PR.
 * This fingerprint detects changes between a manual evidence check and publication.
 * It neither authenticates a caller nor grants permission to publish.
 */
export function preflightLine(input: Submission, headSha: string, baseSha: string): string {
  if (!SHA.test(headSha) || !SHA.test(baseSha) || input.body.includes(PREFIX)) {
    throw new Error("Invalid PR preflight inputs.");
  }
  const { owner, repo, head, base, title, body, draft } = input;
  const values = [
    owner.toLowerCase(),
    repo.toLowerCase(),
    head,
    base,
    headSha,
    baseSha,
    title,
    body,
    draft,
  ];
  return `${PREFIX + createHash("sha256").update(JSON.stringify(values)).digest("hex")} -->`;
}

/** Return the description only for a complete local envelope. Ordinary PRs are untouched. */
export function preflightDescription(body?: string): string | undefined {
  if (!body?.startsWith(PREFIX)) return;
  const end = body.indexOf("\n");
  if (end < 0 || !/^[a-f0-9]{64} -->$/.test(body.slice(PREFIX.length, end))) return;
  return body.slice(end + 1);
}

/** Called after the last push. A read failure or mismatch never calls create. */
export async function publishChecked<T>(
  input: Submission,
  readBranch: (branch: string) => Promise<string>,
  create: (proposal: Submission) => Promise<T>
): Promise<T> {
  if (!input.body.includes(PREFIX)) return create(input);
  const body = preflightDescription(input.body);
  if (body === undefined) throw new Error("Malformed PR preflight line.");
  const proposal = { ...input, body };
  const [head, base] = await Promise.all([readBranch(input.head), readBranch(input.base)]);
  if (input.body !== `${preflightLine(proposal, head, base)}\n${body}`) {
    throw new Error(
      "PR inputs changed after the execution evidence check. No PR was created. Check the pushed branch, base and final description again."
    );
  }
  return create(proposal);
}

/** The existing GitHub client is used for both reads and creation. */
export async function publishPushedPr(octokit: Octokit, input: Submission, workdir: string) {
  const { owner, repo } = input;
  const response = await publishChecked(
    input,
    async (branch) => {
      const result = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${branch}` });
      if (result.data.ref !== `refs/heads/${branch}`)
        throw new Error("GitHub returned a different branch.");
      return result.data.object.sha;
    },
    (proposal) => octokit.rest.pulls.create({ ...proposal })
  );
  const pr = response.data;
  const prInfo: PRInfo = {
    number: pr.number,
    url: pr.html_url,
    state: pr.state as "open" | "closed" | "merged",
    metadata: {
      id: pr.id,
      node_id: pr.node_id,
      head_sha: pr.head.sha,
      base_ref: pr.base.ref,
      created_at: pr.created_at,
      updated_at: pr.updated_at,
      owner,
      repo,
      workdir,
      draft: pr.draft,
    },
  };
  return { pr, prInfo };
}
