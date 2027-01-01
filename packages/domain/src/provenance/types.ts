/**
 * Authorship Provenance Types
 *
 * Domain types for the three-tier authorship model. Provenance records track
 * the causal chain from task → session → artifact, with observable signals
 * that feed into tier computation.
 *
 * @see mt#846 — Design: authorship semantics for bot-identity operations
 * @see mt#923 — Phase 1: provenance chain data model
 */

/** Authorship tier — determines git author, trailers, and PR labels. */
export enum AuthorshipTier {
  /** Human provided substantial direction and design. */
  HUMAN_AUTHORED = 1,
  /** Mixed contribution — both human and agent shaped the outcome. */
  CO_AUTHORED = 2,
  /** Agent-initiated with minimal human involvement. */
  AGENT_AUTHORED = 3,
}

/** Role a participant played in producing the artifact. */
export type ParticipantRole = "director" | "implementer" | "reviewer" | "approver";

/** How the work was initiated. */
export type InitiationMode = "dispatched" | "autonomous" | "interactive";

/**
 * Who created the originating task — the single source for the `TaskOrigin`
 * union AND the `task_origin` Postgres enum on `tasks.origin` (mt#5136), so
 * the PR-time provenance row and the task row share one vocabulary rather
 * than two enums that drift.
 *
 * Editing this tuple is a SCHEMA change: `taskOriginEnum` in
 * `storage/schemas/task-embeddings.ts` is built from it, so a new value needs
 * a deliberate `bun run db:generate:pg` migration (Postgres can add enum
 * values but never remove one), and the Zod `origin` on the domain create
 * schema reads it too. Keep the `as const` — `z.enum` requires the tuple.
 */
export const TASK_ORIGIN_VALUES = ["human", "agent", "automated"] as const;

/** Who created the originating task. */
export type TaskOrigin = (typeof TASK_ORIGIN_VALUES)[number];

/** Who authored the task spec. */
export type SpecAuthorship = "human" | "agent" | "mixed";

/** Exhaustive list of artifact types — derive the TS union and Zod enum from this single source. */
export const ARTIFACT_TYPES = ["commit", "pr", "review", "issue_comment"] as const;

/** Type of artifact tracked by provenance. */
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

/** A participant in the artifact's creation. */
export interface Participant {
  identity: string;
  role: ParticipantRole;
}

/** Full provenance record as stored in the database. */
export interface ProvenanceRecord {
  id: string;
  /** PRs use lowercase host/owner/repo#number. Historical bare numbers lack repository evidence. */
  artifactId: string;
  artifactType: ArtifactType;
  taskId: string | null;
  sessionId: string | null;
  transcriptId: string | null;
  taskOrigin: TaskOrigin | null;
  specAuthorship: SpecAuthorship | null;
  initiationMode: InitiationMode | null;
  humanMessages: number;
  totalMessages: number;
  corrections: number;
  participants: Participant[];
  substantiveHumanInput: string | null;
  trajectoryChanges: unknown | null;
  authorshipTier: AuthorshipTier | null;
  tierRationale: string | null;
  policyVersion: string;
  judgingModel: string | null;
  computedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** Input for creating a provenance record — computed fields omitted. */
export interface CreateProvenanceInput {
  /** For PRs use formatPrArtifactId or prArtifactIdFromUrl. */
  artifactId: string;
  artifactType: ArtifactType;
  taskId?: string;
  sessionId?: string;
  taskOrigin?: TaskOrigin;
  specAuthorship?: SpecAuthorship;
  initiationMode?: InitiationMode;
  humanMessages?: number;
  totalMessages?: number;
  corrections?: number;
  participants?: Participant[];
}

/** Signals used for preliminary tier computation. */
export interface TierSignals {
  taskOrigin?: TaskOrigin;
  specAuthorship?: SpecAuthorship;
  initiationMode?: InitiationMode;
}

/** Summary returned by ProvenanceService.recomputeAll(). */
export interface RecomputeSummary {
  total: number;
  recomputed: number;
  tierChanged: number;
  skippedNoTranscript: number;
  /**
   * Rows skipped because no workspace->conversation link exists, as opposed to
   * a linked conversation whose transcript is absent (mt#3101, PR #2232 R1).
   * Reporting both under one counter is the same conflation this task exists to
   * remove — an operator reading `skippedNoTranscript: 1305` would conclude the
   * transcripts are missing when the real gap is the link.
   */
  skippedNoLink: number;
  errors: number;
  /** Distribution of final tiers: "1" | "2" | "3" → count */
  tierDistribution: Record<string, number>;
  /** Only populated in dry-run mode. */
  changes?: Array<{ artifactId: string; oldTier: number | null; newTier: number }>;
}
