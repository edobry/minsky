/** Bind a Grok observation to a hashed local subject. Never persist email or raw whoami. */
import { z } from "zod";
import type { GrokContinuity } from "./grok-observation";

const whoami = z.object({
  isAuthenticated: z.boolean(),
  userInfo: z
    .object({
      userId: z.union([z.string().min(1), z.number().int().positive()]),
    })
    .optional(),
});

export function grokOwnerBinding(userId: string) {
  return new Bun.CryptoHasher("sha256").update(`xai:${userId}`).digest("hex");
}

export function readGrokIdentity(stdout: string | null): {
  owner: string | null;
  authenticated: boolean | null;
} {
  if (!stdout) return { owner: null, authenticated: null };
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    // intentional-swallow: whoami output can contain account data.
    return { owner: null, authenticated: null };
  }
  const parsed = whoami.safeParse(value);
  if (!parsed.success) return { owner: null, authenticated: null };
  if (!parsed.data.isAuthenticated) return { owner: null, authenticated: false };
  const userId = parsed.data.userInfo?.userId;
  if (userId === undefined) return { owner: null, authenticated: true };
  return { owner: grokOwnerBinding(String(userId)), authenticated: true };
}

export function grokContinuity(
  previousOwner: string | null,
  identity: { owner: string | null; authenticated: boolean | null }
): GrokContinuity {
  if (identity.authenticated === false) return "unauthenticated";
  if (!identity.owner) return "unknown";
  if (previousOwner && previousOwner !== identity.owner) return "changed";
  return "same";
}
