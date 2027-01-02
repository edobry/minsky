import { z } from "zod";

// The caller verifies project, provider and placement before classifying a row.
// Pending and confirmed conversations take the same route to inspection.
const match = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({
    kind: z.literal("matching-cloud"),
    workspaceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  }),
  z.strictObject({ kind: z.literal("other-cloud") }),
  z.strictObject({ kind: z.literal("invalid") }),
]);

const requestSchema = z.strictObject({
  intent: z.enum(["local", "cloud"]),
  recover: z.boolean(),
  lookup: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("unavailable") }),
    z.strictObject({ status: z.literal("available"), records: z.array(match).readonly() }),
  ]),
});

export type WorkspaceStartMatch = z.infer<typeof match>;
export type WorkspaceStartRequest = z.infer<typeof requestSchema>;
export type WorkspaceStartRoute =
  | { route: "local" }
  | { route: "reserve" }
  | { route: "inspect"; workspaceId: string }
  | { route: "refused"; reason: "unavailable" | "invalid" | "conflict" | "cloud-recovery" };

/** Decide which preconditions run next. No route grants a reservation or a worker turn. */
export function selectWorkspaceStartRoute(input: WorkspaceStartRequest): WorkspaceStartRoute {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return { route: "refused", reason: "invalid" };
  const { intent, recover, lookup } = parsed.data;
  if (lookup.status === "unavailable") return { route: "refused", reason: "unavailable" };
  const { records } = lookup;
  if (records.some((record) => record.kind === "invalid")) {
    return { route: "refused", reason: "invalid" };
  }

  if (intent === "local") {
    return records.every((record) => record.kind === "local")
      ? { route: "local" }
      : { route: "refused", reason: "conflict" };
  }
  if (recover) return { route: "refused", reason: "cloud-recovery" };
  if (records.length === 0) return { route: "reserve" };
  const [only] = records;
  if (records.length === 1 && only?.kind === "matching-cloud") {
    return { route: "inspect", workspaceId: only.workspaceId };
  }
  return { route: "refused", reason: "conflict" };
}
