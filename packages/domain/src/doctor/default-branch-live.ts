/**
 * Reading and writing a repository's default-branch rule on GitHub (mt#6327).
 *
 * READ. One GraphQL query plus one REST read:
 *
 *   - `repository.defaultBranchRef.branchProtectionRule` is the rule GitHub
 *     itself applies to the default branch, so no pattern matching is done
 *     here; the rule's own pattern is read with it. The REST address
 *     (`/branches/{b}/protection`) fails on the App token (mt#3532); this
 *     field answered for every token tried here, and all of those were
 *     administrators. What it answers to a token that is not one was NOT
 *     verified, so `viewerCanAdminister` is read too, and "no rule" from a
 *     token that is not an administrator is reported as unreadable.
 *   - `GET /repos/{o}/{r}/rulesets` is where GitHub states a plan refusal
 *     ("Upgrade to GitHub Pro or make this repository public…", HTTP 403), and
 *     it shows rule sets, so a repository protected by rule sets is never
 *     reported as unprotected.
 *
 * The three outcomes stay apart all the way out: a rule (or none) that was
 * read, a refusal by the plan, and "could not be read". A failed read is never
 * turned into "no rule".
 *
 * WRITE. GraphQL `createBranchProtectionRule` when no rule exists, and
 * `updateBranchProtectionRule` carrying ONLY the fields that differ when one
 * does. The REST `PUT` replaces the whole rule, and this read does not return
 * everything a full replacement would have to keep.
 *
 * One thing the update does not do: add a required check to a rule whose
 * existing checks are bound to an App this read cannot name. Adding a check
 * rewrites the whole list, and GitHub returns `app: null` both for "any
 * source" and for an App the token cannot see, so writing the list back could
 * loosen a binding. That part is reported and left for a person.
 *
 * And one rule it does not write to at all: a rule whose pattern is not
 * exactly the default branch's name (`*`, `ma*`). Such a rule covers other
 * branches, and the scope here is the default branch.
 *
 * Collaborators (`fetch`) are injected; nothing here logs or prints, and the
 * token appears in no result.
 */

import type { BranchRules, DefaultBranchRead, RuleDifference } from "./default-branch-standard";

export interface GitHubApiDeps {
  /** Test seam; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export const READ_QUERY = `query DefaultBranchProtection($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    id
    isPrivate
    viewerCanAdminister
    defaultBranchRef {
      name
      branchProtectionRule {
        id
        pattern
        allowsForcePushes
        allowsDeletions
        requiresCommitSignatures
        isAdminEnforced
        requiresStatusChecks
        requiresStrictStatusChecks
        requiredStatusCheckContexts
        requiredStatusChecks { context app { id } }
        requiresApprovingReviews
        dismissesStaleReviews
      }
      target {
        ... on Commit {
          statusCheckRollup {
            contexts(first: 100) {
              nodes { __typename ... on CheckRun { name } ... on StatusContext { context } }
            }
          }
        }
      }
    }
  }
}`;

export const CREATE_MUTATION = `mutation CreateDefaultBranchRule($input: CreateBranchProtectionRuleInput!) {
  createBranchProtectionRule(input: $input) { branchProtectionRule { id pattern } }
}`;

export const UPDATE_MUTATION = `mutation UpdateDefaultBranchRule($input: UpdateBranchProtectionRuleInput!) {
  updateBranchProtectionRule(input: $input) { branchProtectionRule { id pattern } }
}`;

const PLAN_REFUSAL = /upgrade to github|make this repository public/i;
const DEFAULT_TIMEOUT_MS = 15_000;

interface RuleNode {
  id: string;
  pattern: string;
  allowsForcePushes: boolean;
  allowsDeletions: boolean;
  requiresCommitSignatures: boolean;
  isAdminEnforced: boolean;
  requiresStatusChecks: boolean;
  requiresStrictStatusChecks: boolean;
  requiredStatusCheckContexts: string[] | null;
  requiredStatusChecks: Array<{ context: string; app: { id: string } | null }> | null;
  requiresApprovingReviews: boolean;
  dismissesStaleReviews: boolean;
}

interface ReadData {
  repository: {
    id: string;
    isPrivate: boolean;
    viewerCanAdminister: boolean;
    defaultBranchRef: {
      name: string;
      branchProtectionRule: RuleNode | null;
      target?: {
        statusCheckRollup?: {
          contexts?: { nodes?: Array<{ name?: string; context?: string } | null> };
        } | null;
      } | null;
    } | null;
  } | null;
}

type GraphqlResult<T> = { ok: true; data: T } | { ok: false; reason: string; message: string };

function requestHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "x-github-api-version": "2022-11-28",
  };
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function postGraphql<T>(
  query: string,
  variables: Record<string, unknown>,
  token: string,
  deps: GitHubApiDeps
): Promise<GraphqlResult<T>> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = deps.apiBaseUrl ?? "https://api.github.com";
  try {
    const response = await fetchImpl(`${base}/graphql`, {
      method: "POST",
      headers: requestHeaders(token),
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (response.status === 401) {
      return { ok: false, reason: "GitHub rejected the token (HTTP 401)", message: "" };
    }
    if (!response.ok) {
      return { ok: false, reason: `GitHub answered HTTP ${response.status}`, message: "" };
    }
    const body = (await response.json()) as {
      data?: T | null;
      errors?: Array<{ type?: string; message?: string }>;
    };
    const first = body.errors?.[0];
    if (first) {
      const message = first.message ?? "";
      const reason =
        first.type === "NOT_FOUND"
          ? "the repository was not found, or the token cannot see it"
          : `GitHub answered: ${message || first.type || "an error without a message"}`;
      return { ok: false, reason, message };
    }
    if (!body.data) return { ok: false, reason: "GitHub answered without data", message: "" };
    return { ok: true, data: body.data };
  } catch (error) {
    return { ok: false, reason: `the request failed: ${failureText(error)}`, message: "" };
  }
}

type RuleSetRead =
  | { kind: "count"; count: number }
  | { kind: "plan-refused"; message: string }
  | { kind: "unknown" };

async function readRuleSets(
  ownerRepo: string,
  token: string,
  deps: GitHubApiDeps
): Promise<RuleSetRead> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = deps.apiBaseUrl ?? "https://api.github.com";
  try {
    const response = await fetchImpl(`${base}/repos/${ownerRepo}/rulesets`, {
      headers: requestHeaders(token),
      signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (response.status === 403) {
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      const message = body.message ?? "";
      return PLAN_REFUSAL.test(message) ? { kind: "plan-refused", message } : { kind: "unknown" };
    }
    if (!response.ok) return { kind: "unknown" };
    const body: unknown = await response.json();
    if (!Array.isArray(body)) return { kind: "unknown" };
    const active = body.filter((entry) => {
      const set = entry as { target?: string; enforcement?: string };
      return (set.target ?? "branch") === "branch" && (set.enforcement ?? "active") === "active";
    });
    return { kind: "count", count: active.length };
  } catch {
    // intentional-swallow: an unreadable rule-set list is reported as unknown, never as zero.
    return { kind: "unknown" };
  }
}

function toBranchRules(node: RuleNode): BranchRules {
  return {
    allowsForcePushes: node.allowsForcePushes,
    allowsDeletions: node.allowsDeletions,
    requiresPullRequest: node.requiresApprovingReviews,
    dismissesStaleReviews: node.dismissesStaleReviews,
    requiresStatusChecks: node.requiresStatusChecks,
    requiresStrictStatusChecks: node.requiresStrictStatusChecks,
    requiredChecks: [...(node.requiredStatusCheckContexts ?? [])],
    requiresCommitSignatures: node.requiresCommitSignatures,
    isAdminEnforced: node.isAdminEnforced,
  };
}

/** Never throws. `ownerRepo` is `owner/name`. */
export async function readDefaultBranchProtection(
  ownerRepo: string,
  token: string,
  deps: GitHubApiDeps = {}
): Promise<DefaultBranchRead> {
  const [owner, name, ...rest] = ownerRepo.split("/");
  if (!owner || !name || rest.length > 0) {
    return { kind: "unreadable", repo: ownerRepo, reason: "not an owner/name repository" };
  }
  const result = await postGraphql<ReadData>(READ_QUERY, { owner, name }, token, deps);
  if (!result.ok) return { kind: "unreadable", repo: ownerRepo, reason: result.reason };
  const repository = result.data.repository;
  if (!repository) {
    return {
      kind: "unreadable",
      repo: ownerRepo,
      reason: "the repository was not found, or the token cannot see it",
    };
  }
  const ruleSets = await readRuleSets(ownerRepo, token, deps);
  if (ruleSets.kind === "plan-refused") {
    return { kind: "plan-refused", repo: ownerRepo, message: ruleSets.message };
  }
  const ref = repository.defaultBranchRef;
  const rule = ref?.branchProtectionRule ?? null;
  if (ref && !rule && !repository.viewerCanAdminister) {
    // Not verified with a non-administrator token: GitHub may answer `null` for a rule such a
    // token is not shown. "No rule" is only believed from a token that is certain to see one.
    return {
      kind: "unreadable",
      repo: ownerRepo,
      reason:
        "GitHub returned no rule, and the token is not an administrator of the repository, so a rule may exist that this token is not shown",
    };
  }
  const observed = (ref?.target?.statusCheckRollup?.contexts?.nodes ?? [])
    .map((node) => node?.name ?? node?.context ?? "")
    .filter(Boolean);
  return {
    kind: "read",
    repo: ownerRepo,
    repositoryId: repository.id,
    isPrivate: repository.isPrivate,
    defaultBranch: ref?.name ?? null,
    rules: rule ? toBranchRules(rule) : null,
    ruleId: rule?.id ?? null,
    rulePattern: rule?.pattern ?? null,
    checkBindings: (rule?.requiredStatusChecks ?? []).map((check) => ({
      context: check.context,
      appId: check.app?.id ?? null,
    })),
    observedChecks: [...new Set(observed)].sort(),
    ruleSetCount: ruleSets.kind === "count" ? ruleSets.count : null,
  };
}

export interface ProtectionMutation {
  kind: "create" | "update";
  input: Record<string, unknown>;
  /** Differences this mutation deliberately leaves, each with the reason. */
  left: Array<{ difference: RuleDifference; reason: string }>;
}

type ReadRepository = Extract<DefaultBranchRead, { kind: "read" }>;

function widerPatternReason(pattern: string, branch: string): string {
  return `the rule that covers ${branch} has the pattern "${pattern}", which can cover other branches too, and changing it would change them; change it in the repository's branch settings, or add a rule for ${branch} alone there`;
}

const UNNAMED_BINDING_REASON =
  "adding a required check rewrites the whole list, and GitHub does not show which App an existing check is bound to; add it in the repository's branch settings";

/**
 * The mutation that brings the live rule up to the standard, or null when
 * nothing can be written. Pure.
 */
export function planProtectionMutation(
  read: ReadRepository,
  differences: readonly RuleDifference[]
): ProtectionMutation | null {
  if (!read.defaultBranch || differences.length === 0) return null;
  if (read.ruleId && read.rulePattern !== read.defaultBranch) {
    // The command's scope is the default branch. A rule named by a pattern is not written to.
    const reason = widerPatternReason(read.rulePattern ?? "", read.defaultBranch);
    return {
      kind: "update",
      input: {},
      left: differences.map((difference) => ({ difference, reason })),
    };
  }
  const fields: Record<string, unknown> = {};
  const left: ProtectionMutation["left"] = [];
  for (const difference of differences) {
    switch (difference.rule) {
      case "allowsForcePushes":
      case "allowsDeletions":
        fields[difference.rule] = false;
        break;
      case "requiresPullRequest":
        fields.requiresApprovingReviews = true;
        fields.requiredApprovingReviewCount = 0;
        break;
      case "requiredChecks": {
        const unnamed = read.checkBindings.some((binding) => binding.appId === null);
        if (unnamed) {
          left.push({ difference, reason: UNNAMED_BINDING_REASON });
          break;
        }
        fields.requiredStatusChecks = [
          ...read.checkBindings.map(({ context, appId }) => ({ context, appId })),
          ...(difference.missingChecks ?? []).map((context) => ({ context })),
        ];
        break;
      }
      default:
        fields[difference.rule] = true;
    }
  }
  if (Object.keys(fields).length === 0) return { kind: "update", input: {}, left };
  return read.ruleId
    ? { kind: "update", input: { branchProtectionRuleId: read.ruleId, ...fields }, left }
    : {
        kind: "create",
        input: { repositoryId: read.repositoryId, pattern: read.defaultBranch, ...fields },
        left,
      };
}

export type ApplyResult =
  | { kind: "applied" }
  | { kind: "nothing-to-write" }
  | { kind: "plan-refused"; message: string }
  | { kind: "failed"; reason: string };

/** Sends the mutation. Never throws; the caller reads the rule again afterwards. */
export async function applyProtectionMutation(
  mutation: ProtectionMutation,
  token: string,
  deps: GitHubApiDeps = {}
): Promise<ApplyResult> {
  if (Object.keys(mutation.input).length === 0) return { kind: "nothing-to-write" };
  const query = mutation.kind === "create" ? CREATE_MUTATION : UPDATE_MUTATION;
  const result = await postGraphql<unknown>(query, { input: mutation.input }, token, deps);
  if (result.ok) return { kind: "applied" };
  return PLAN_REFUSAL.test(result.message)
    ? { kind: "plan-refused", message: result.message }
    : { kind: "failed", reason: result.reason };
}
