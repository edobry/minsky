/**
 * Railway API token provider (mt#2124).
 *
 * Validates Railway API tokens against the GraphQL API's `me` query.
 * Railway tokens are generated at https://railway.app/account/tokens
 * and authenticate as Bearer tokens against https://backboard.railway.com/graphql/v2.
 */
import {
  CHECK_TIMEOUT_MS,
  DISPLAY_NAME,
  accountName,
  httpFailure,
  unanswered,
} from "../check-results";
import type { CredentialProvider, CredentialCheckResult } from "../types";

const RAILWAY_GRAPHQL_URL = "https://backboard.railway.com/graphql/v2";
const ME_QUERY = `query { me { name email } }`;

async function callMe(token: string): Promise<CredentialCheckResult> {
  let response: Response;
  try {
    response = await fetch(RAILWAY_GRAPHQL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query: ME_QUERY }),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (error) {
    return unanswered(error);
  }

  if (response.status === 401) {
    return { ok: false, detail: "401 Unauthorized — token invalid or revoked", unauthorized: true };
  }
  if (!response.ok) {
    return httpFailure(response.status);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // intentional-swallow: the parse error can quote the response, which is never repeated
    return { ok: false, detail: "response was not valid JSON" };
  }

  const data = body as {
    data?: { me?: { name?: unknown; email?: unknown } };
    errors?: unknown[];
  } | null;
  if (data?.errors) {
    return { ok: false, detail: "GraphQL error: Railway refused the query" };
  }
  const me = data?.data?.me;
  if (!me) {
    return { ok: false, detail: "unexpected response shape — no me field" };
  }
  const name =
    accountName(me.name, DISPLAY_NAME, token) ?? accountName(me.email, DISPLAY_NAME, token);
  const line = `railway:${name ?? "authenticated"}`;
  // Already state-shaped — `status` repeats it (mt#5031). Bounded in practice by
  // the account's own display name; the class test asserts the budget holds.
  return { ok: true, detail: line, status: line };
}

export const railwayProvider: CredentialProvider = {
  id: "railway",
  displayName: "Railway",
  configPath: "railway.apiToken",
  acquireUrl: "https://railway.app/account/tokens",
  scopeGuidance:
    "Account or workspace API token from the Railway dashboard. Used by Pulumi for IaC management.",
  validate: callMe,
  test: callMe,
};
