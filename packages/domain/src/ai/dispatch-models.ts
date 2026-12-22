/**
 * Dispatchable-model registry (mt#3040) — the canonical source of truth for
 * "which models a principal can launch a driven session on" from the cockpit.
 *
 * Deliberately DISTINCT from `packages/domain/src/ai/model-catalog.ts`, which
 * answers a different question (provider API model ids like `gpt-4o` for the
 * AI-completion/provider service). This registry names the harness dispatch
 * TIERS and the model the genuine `claude` binary is given for each. The two
 * catalogs share no ids; a new registry is the right structural choice, not a
 * repurposing of the provider catalog (mt#3040 spec §Implementation notes —
 * introduce, not extend).
 *
 * Pure data + pure functions, no imports — safe to import from the domain and
 * adapter layers, the cockpit Express route, AND the Vite-bundled cockpit web
 * UI (the launch picker), which resolves it as a runtime import from
 * `@minsky/domain`. It lives in the domain package because `packages/domain`
 * consumes it and must not import from a UI tree (mt#3043); the sibling
 * precedent for a module shared across both surfaces is
 * `src/cockpit/web/lib/entity-codec.ts`.
 */

export interface DispatchModel {
  /** Stable id — the `<select>` value and the wire value in the launch request. */
  id: string;
  /** Tier name ("Opus"). {@link modelVersionLabel} of `modelId` names the version. */
  label: string;
  /**
   * The full model name a Cockpit launch passes to `claude --model`, and the
   * one place the version is written down. Not the short alias: what an alias
   * means is the installed client's choice, and it lagged a version behind
   * (mt#5990). Bump this when a new version ships.
   *
   * `id` is still what `tasks_dispatch` hands the harness Agent tool, which
   * accepts only the short tier names.
   */
  modelId: string;
}

/**
 * The launchable tiers, in escalation order. `fable` is the strongest; a
 * principal picks it for a task whose difficulty warrants it (the originating
 * mt#3040 use case: "this one needs Fable").
 */
export const DISPATCH_MODELS: readonly DispatchModel[] = [
  { id: "sonnet", label: "Sonnet", modelId: "claude-sonnet-5-6" },
  { id: "opus", label: "Opus", modelId: "claude-opus-5-6" },
  { id: "haiku", label: "Haiku", modelId: "claude-haiku-5-5" },
  { id: "fable", label: "Fable", modelId: "claude-fable-5-2" },
] as const;

/**
 * The default launch model when the principal expresses no preference. Sonnet
 * matches the pre-mt#3040 subagent-routing default (the model the CLI would
 * otherwise resolve to) — the override slice changes what the principal CAN
 * pick, not the default they get when they don't (mt#3040 §Decision).
 */
export const DEFAULT_DISPATCH_MODEL_ID = "sonnet";

/** Type guard: is `v` a recognized dispatch-model id? */
export function isDispatchModelId(v: unknown): v is string {
  return typeof v === "string" && DISPATCH_MODELS.some((m) => m.id === v);
}

/**
 * Resolve a dispatch-model id to the model name for `claude --model`. Returns
 * `undefined` for anything that is not a registry id — callers reject it, or
 * pass an already-pinned name through, rather than silently falling back to a
 * default the principal didn't pick.
 */
export function resolveDispatchModelArg(id: string): string | undefined {
  return DISPATCH_MODELS.find((m) => m.id === id)?.modelId;
}

/**
 * The harness-generated retry sentinel Claude Code records in place of a real
 * model (mt#3260). Never a tier, and never rendered as one.
 *
 * **This is the one declaration of the literal (mt#4237).** It was hand-copied
 * into three modules until then, with nothing checking they agreed — and the
 * drift would have been silent in both directions: a module still holding the
 * old spelling does not throw, it just stops recognizing retry turns, so
 * {@link modelTierLabel} would hand a harness retry a tier and the cockpit
 * would render it as though a model spoke.
 *
 * It lives HERE rather than in `packages/shared` — where cross-boundary facts
 * normally go — because this module's "no imports" property (see the file
 * docblock) is load-bearing, and consuming the constant from anywhere else
 * would force an import and break it. Everything else imports from here:
 * `../subagent/transcript-metrics.ts`, `../transcripts/agent-transcript-ingest-service.ts`,
 * and the cockpit web tree, which may because `@minsky/domain/ai/dispatch-models`
 * is on `eslint.config.js`'s cockpit import allowlist.
 */
export const SYNTHETIC_MODEL_SENTINEL = "<synthetic>";

/**
 * TIER label for an arbitrary recorded model id — `"claude-opus-5"` → `"Opus"`.
 *
 * Reads the tier out of the id instead of enumerating builds, so it does not go
 * stale at the next model bump. {@link modelVersionLabel} is the sibling that
 * names the version too.
 *
 * Returns `undefined` for an unrecognized id, a missing one, and for the
 * synthetic-retry sentinel. Callers render NOTHING in that case — never a
 * guessed default, per the honest-degradation requirement in mt#3845 SC1
 * (ask#7348, principal-selected 2026-08-08).
 */
export function modelTierLabel(model: string | null | undefined): string | undefined {
  if (typeof model !== "string") return undefined;
  const id = model.trim();
  if (id.length === 0 || id === SYNTHETIC_MODEL_SENTINEL) return undefined;

  // Tier extraction. Anchored at a segment boundary rather than a bare
  // substring so a future id that merely CONTAINS a tier word (a fine-tune
  // slug, a vendor prefix like `us.anthropic.claude-…`) still resolves on its
  // real tier segment and nothing else can smuggle one in.
  const match = /(?:^|[./-])claude[./-](opus|sonnet|haiku|fable)(?:$|[./-])/i.exec(id);
  const tier = match?.[1]?.toLowerCase();
  if (tier === undefined) return undefined;

  return DISPATCH_MODELS.find((m) => m.id === tier)?.label;
}

/**
 * A full Claude model name: tier, major, optional minor, then only the suffixes
 * that do not change the version (date, provider revision, context window).
 */
const VERSIONED_MODEL_ID =
  /(?:^|[./])claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:-v\d+(?::\d+)?)?(?:\[[^\]]*\])?$/i;

/**
 * Tier and version of a recorded model id — `"claude-opus-4-8"` → `"Opus 4.8"`.
 * The version comes from the id itself, so a stored run keeps the label of what
 * it ran on after the registry moves on. `undefined` when the id cannot be read
 * (a short alias, another provider, a missing value): callers show the raw id.
 */
export function modelVersionLabel(model: string | null | undefined): string | undefined {
  const match = VERSIONED_MODEL_ID.exec(model?.trim() ?? "");
  if (!match) return undefined;
  const [, , major, minor] = match;
  const tier = modelTierLabel(model);
  return `${tier} ${minor === undefined ? major : `${major}.${minor}`}`;
}

/**
 * The model that should have run, when a run reports another one (mt#5990).
 * `asked` is what was passed to `--model`; a registry short name stands for the
 * version this file lists, so a client that resolves it differently shows up.
 * `undefined` when they agree or when either side cannot be read.
 */
export function modelMismatch(
  asked: string | null | undefined,
  reported: string | null | undefined
): string | undefined {
  if (!asked) return undefined;
  const expected = resolveDispatchModelArg(asked) ?? asked;
  const want = modelVersionLabel(expected);
  const got = modelVersionLabel(reported);
  return want !== undefined && got !== undefined && want !== got ? expected : undefined;
}
