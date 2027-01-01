/**
 * Compile Operation
 *
 * Top-level operation that the CLI adapter calls. Encapsulates target lookup,
 * stale-check routing, and dry-run handling.
 */

import realFs from "fs/promises";
import path from "path";
import { parse as parseYaml } from "yaml";
import { resolveWorkspacePath } from "../workspace";
import { isLocalFileIgnored } from "../configuration/sources/local-files";
import { createMinskyCompileService, type MinskyCompileService } from "./compile-service";
import type { MinskyCompileServiceResult, MinskyCompileTargetOutcome } from "./compile-service";
import type { MinskyCompileFsDeps, SkippedSource } from "./types";
import { mergeSkippedSources } from "./targets/skip-recorder";
import { unreadableRuleSources } from "./targets/rule-loader";
import { applyRuleSelection, discoverRuleSourcesUnfiltered } from "./rule-sources";
import type { SizeBudget } from "./size-budget";
import type { MemoryLoadingMode } from "../configuration/schemas/memory";
import { unknownCompileTargetMessage } from "../rules/compile/target-error-hint";
import {
  readMonolithicOwnership,
  monolithicSkipIfNotOurs,
  monolithicOutputName,
  type MonolithicOwnership,
} from "./monolithic-ownership";
import { readDeclaredCompileTargets, selectDeclaredTargets } from "./declared-targets";

/**
 * A target a bare invocation SKIPPED, with why.
 *
 * `kind` exists so callers can act on the two gates differently without
 * string-matching the prose (mt#4986). They have opposite remedies: a
 * `"harness"` skip is opted into with `--target`, while doing that on a
 * `"foreign"` skip would overwrite the user's file — the exact thing the gate
 * is protecting.
 */
export interface MinskyCompileGatedTarget {
  target: string;
  /**
   * Why the target was skipped. Three kinds, three different remedies:
   * `"harness"` — opt in with `--target`; `"foreign"` — the user's file, move it
   * aside first; `"absent"` (mt#5003) — intended, the content is delivered
   * elsewhere and nothing is wrong.
   */
  kind: "harness" | "foreign" | "absent";
  reason: string;
}

export interface RunMinskyCompileOptions {
  /** Target to compile. When omitted, all applicable targets are probed and compiled (mt#2803). */
  target?: string;
  /** Override output path/directory. */
  output?: string;
  /** Print content without writing files. */
  dryRun?: boolean;
  /** Exit non-zero if output is stale. Does not write files. */
  check?: boolean;
  /** Workspace path (resolved automatically if omitted). */
  workspacePath?: string;
  /** Injectable fs for testing — target-probing and pass-through to the compile service. Uses real fs/promises when omitted. */
  fsDeps?: MinskyCompileFsDeps;
  /**
   * Per-call size-budget override (mt#2992, threaded from the CLI's
   * `warnChars`/`failChars` params). Only `claude.md`/`agents.md` read this
   * — every other target ignores it.
   */
  sizeBudget?: Partial<SizeBudget>;
  /**
   * Memory-loading mode (mt#2992, threaded from config at the CLI layer).
   * Only `claude.md` reads this — every other target ignores it.
   */
  memoryLoadingMode?: MemoryLoadingMode;
  /**
   * Replace per-file outputs that exist without a generation banner (mt#5065).
   * Default off: such a file is the user's and is refused with a reason under
   * `skippedForeignOutputs`. On, it is written and listed under
   * `foreignOverwritten`. The `init` / `setup` precedent for the flag name.
   */
  overwrite?: boolean;
}

/**
 * Maps which `.minsky/` source dirs are present to the new-pipeline compile
 * targets a bare `minsky compile` invocation should regenerate (mt#2803).
 * Mirrors `compileCheckTargets`'s mapping in src/hooks/pre-commit.ts —
 * intentionally duplicated rather than imported: that file already imports
 * from `@minsky/domain`, so an import in the other direction would be
 * circular. Keep the two mappings in sync if a new target is added.
 * Exported for unit testing.
 *
 * mt#3058 cutover: `claude.md`, `agents.md`, and `claude-rules` moved here from
 * the legacy `rules compile` pipeline. All three are sourced from
 * `.minsky/rules/`, so they gate on `present.rules` alongside `cursor-rules-ts`.
 * The new pipeline is now the sole bare-invocation writer of CLAUDE.md /
 * AGENTS.md / .claude/rules — the legacy `probeLegacyCompileTargets` no longer
 * returns them (packages/domain/src/rules/operations/crud-operations.ts).
 */
export function minskyCompileTargetsFromPresence(present: {
  skills: boolean;
  rules: boolean;
  agents: boolean;
  hooks: boolean;
  /**
   * Whether a `.codex/` directory exists in the workspace (mt#3854).
   *
   * Gated on the OUTPUT tree, not on a `.minsky/` source dir, and that
   * asymmetry is deliberate. Every other flag here asks "is there something to
   * compile FROM"; this one asks "has this workspace opted IN to the Codex
   * harness". Probing the source would regenerate `.codex/` on every clone in
   * the fleet, because `.minsky/hooks` and `.minsky/agents` are always present
   * — creating a harness config nobody asked for. mt#3854 SC3 states it
   * directly: a bare `compile` refreshes these "when `.codex/` is present — and
   * does NOT create `.codex/` on a machine that has never had it."
   *
   * To adopt Codex in a workspace, run the targets explicitly once
   * (`minsky compile --target codex-hooks --target codex-agents`); the
   * directory then exists and bare invocations keep it fresh from there.
   *
   * Optional so callers that never probe it (most tests, any pre-mt#3854 caller)
   * get the old target set: absent means "not adopted".
   */
  codex?: boolean;
  /**
   * The harness recorded for this project (`workspace.harness` in
   * `.minsky/config.local.yaml`, written by `performSetup`). Optional: when
   * absent — an unsignalled project, or any caller that does not probe it —
   * behaviour is exactly as before, so this is additive for existing callers.
   */
  harness?: string;
  /**
   * Whether each harness-specific output ALREADY exists on disk. A target whose
   * output is present is always regenerated, even when the harness gate below
   * would otherwise skip it: a project that has `.cursor/rules/` or `AGENTS.md`
   * is demonstrably consuming them, and leaving them to rot stale is worse than
   * writing them. Minsky's own repository has both, so this is also what keeps
   * this change a no-op here.
   */
  existingOutputs?: { cursorRules: boolean; agentsMd: boolean };
  /**
   * Whether each monolithic output on disk is the user's own file (mt#4986
   * SC3, mt#5003). See {@link minskyCompileTargetsWithGateReport} for the rationale.
   */
  ownership?: { claudeMd: MonolithicOwnership; agentsMd: MonolithicOwnership };
}): string[] {
  // mt#4866 SC3. `cursor-rules-ts` and `agents.md` were selected on the presence
  // of `.minsky/rules/` alone, regardless of harness — so a bare `minsky compile`
  // after a Claude-Code-only `init` wrote 6 `.cursor/rules/*.mdc` files and a
  // 90-byte `AGENTS.md` that nothing in that project reads. Measured live
  // 2026-09-04: with `workspace.harness: claude-code` recorded and only
  // `.minsky/rules/` present, the probe returned all four rules-sourced targets.
  //
  // The RFC states the intended behaviour directly (§Phase 0): "a bare `minsky
  // compile` after a Claude-Code-only `init` stops also writing `.cursor/rules/`
  // and `AGENTS.md`". Both halves, hence `agents.md` is gated here and not left
  // harness-agnostic.
  //
  // `claude.md` and `claude-rules` are NOT gated — they are the two channels
  // Claude Code actually implements (mt#3107), so under this harness they are
  // exactly what should be written.
  //
  // Two escapes, both required by SC3 and both already exercised: an explicit
  // `--target` never reaches this function (`runMinskyCompile` returns early), and
  // an output that already exists stays maintained via `existingOutputs`.
  const { targets } = minskyCompileTargetsWithGateReport(present);
  return targets;
}

/**
 * Which targets a bare invocation compiles, AND which the harness gate SKIPPED.
 *
 * The gate is otherwise invisible: a skipped target simply does not appear, which
 * is indistinguishable from a target that was never applicable. That matters most
 * for the pre-commit staleness check, where a silently-narrowed target set is the
 * difference between "these outputs are current" and "these outputs are not being
 * maintained and nothing will tell you" (PR #3623 R1).
 *
 * `gatedOut` names each skipped target with its reason, so callers can surface it.
 * Returns the same `targets` array {@link minskyCompileTargetsFromPresence} does —
 * that function delegates here, so the two can never disagree.
 */
export function minskyCompileTargetsWithGateReport(present: {
  skills: boolean;
  rules: boolean;
  agents: boolean;
  hooks: boolean;
  /** Whether `.codex/` exists — the Codex opt-in (mt#3854). See `minskyCompileTargetsFromPresence`. */
  codex?: boolean;
  harness?: string;
  existingOutputs?: { cursorRules: boolean; agentsMd: boolean };
  /**
   * WHO OWNS each monolithic output on disk (mt#4986 SC3, extended mt#5003).
   *
   * One tri-state per file rather than a pair of booleans. An earlier revision
   * carried `foreignOutputs` and `ownedOutputs` separately, which made
   * `{ foreign: true, owned: true }` representable — a state that cannot exist,
   * and whose resolution then depended on the order the checks happened to run
   * in. The union makes it unrepresentable instead.
   *
   * Absent defaults to `"absent"` for both, and that default is deliberate: a
   * caller that does not probe gets the new "do not create a CLAUDE.md"
   * behaviour rather than silently keeping the old one.
   */
  ownership?: { claudeMd: MonolithicOwnership; agentsMd: MonolithicOwnership };
  /** The project's `compile.targets` list (mt#6290). See `./declared-targets`. */
  declared?: readonly string[];
}): { targets: string[]; gatedOut: MinskyCompileGatedTarget[] } {
  const claudeCodeOnly = present.harness === "claude-code";
  const cursorRulesExists = present.existingOutputs?.cursorRules ?? false;
  const agentsMdExists = present.existingOutputs?.agentsMd ?? false;
  const claudeMd = present.ownership?.claudeMd ?? "absent";
  const agentsMd = present.ownership?.agentsMd ?? "absent";
  // "Not ours and not absent" — the user's file, or one we cannot classify.
  // Both mean "never write it" (mt#4986).
  const notOurs = (o: MonolithicOwnership): boolean => o === "foreign" || o === "unreadable";

  const targets: string[] = [];
  const gatedOut: MinskyCompileGatedTarget[] = [];

  const harnessGate = (target: string, output: string): MinskyCompileGatedTarget => ({
    target,
    kind: "harness",
    reason:
      `harness is "claude-code", which does not read ${output}, and ${output} does not ` +
      `already exist. Compile it explicitly with --target to opt in, or create ${output} ` +
      `once and it will be maintained from then on.`,
  });

  // mt#4986. Deliberately NOT phrased as "…does not exist": the file is right
  // there, which is what makes the old rule read its presence as consent.
  const foreignGate = (target: string, output: string): MinskyCompileGatedTarget => ({
    target,
    kind: "foreign",
    reason:
      `${output} exists but does not carry Minsky's generated-file banner, so it is treated ` +
      `as yours and is never overwritten. Move it aside and re-run to hand the file to Minsky.`,
  });

  // mt#5003. NOT a defect and NOT a skip the operator needs to act on — it is
  // where the always-apply rules are SUPPOSED to go now. Kept a distinct `kind`
  // from `foreign` so a caller does not report an ordinary fresh project as
  // "your file was left alone", which would be alarming and false.
  const absentGate = (
    target: string,
    output: string,
    destination: string
  ): MinskyCompileGatedTarget => ({
    target,
    kind: "absent",
    reason:
      `${output} does not exist, and Minsky no longer creates one — always-apply rules are ` +
      `delivered through ${destination} instead, which this harness loads at launch. Run ` +
      `\`minsky compile --target ${target}\` if you want the file anyway; it will then be ` +
      `maintained from that point on.`,
  });

  if (present.declared) {
    const selected = selectDeclaredTargets(present.declared, present, present.ownership);
    return {
      targets: selected.targets,
      gatedOut: selected.foreign.map((f) => foreignGate(f.target, f.output)),
    };
  }

  if (present.skills) targets.push("claude-skills");
  if (present.rules) {
    if (!claudeCodeOnly || cursorRulesExists) targets.push("cursor-rules-ts");
    else gatedOut.push(harnessGate("cursor-rules-ts", ".cursor/rules"));

    // mt#5003. `claude.md` is now selected only when a `CLAUDE.md` we generated
    // already exists — we MAINTAIN ours, we do not CREATE one. The absent case
    // used to fall through to "write it", which is how a fresh managed project
    // got a 15 KB CLAUDE.md; its always-apply rules now go to `.claude/rules/`
    // as `paths`-less files instead (ask#11711).
    //
    // An operator who wants the file can still opt in explicitly with
    // `--target claude.md` — that path returns early in `runMinskyCompile` and
    // never reaches this probe — and from then on it exists, so this gate keeps
    // it maintained. Same affordance the `AGENTS.md` harness gate already offers.
    if (claudeMd === "generated") targets.push("claude.md");
    else if (notOurs(claudeMd)) gatedOut.push(foreignGate("claude.md", "CLAUDE.md"));
    else gatedOut.push(absentGate("claude.md", "CLAUDE.md", ".claude/rules/"));

    if (notOurs(agentsMd)) {
      gatedOut.push(foreignGate("agents.md", "AGENTS.md"));
    } else if (!claudeCodeOnly || agentsMdExists) {
      targets.push("agents.md");
    } else {
      gatedOut.push(harnessGate("agents.md", "AGENTS.md"));
    }

    targets.push("claude-rules");
  }
  if (present.agents) targets.push("claude-agents");
  if (present.hooks) targets.push("claude-hooks");
  if (present.hooks) targets.push("cursor-hooks");
  // Codex targets need BOTH the opt-in directory and their own source tree —
  // `.codex/` present with no `.minsky/hooks` would otherwise emit an empty
  // hooks directory and, with orphan detection on, report every existing file
  // there as stale.
  if (present.codex) {
    if (present.hooks) targets.push("codex-hooks");
    if (present.agents) targets.push("codex-agents");
  }

  return { targets, gatedOut };
}

/**
 * The harness recorded for this project, or `undefined` when none is.
 *
 * Reads `workspace.harness` from `.minsky/config.local.yaml` — the gitignored
 * machine-local overlay `performSetup` writes it to (`setup.ts`) — falling back to
 * the committed `.minsky/config.yaml` for projects that recorded it there.
 *
 * Deliberately a direct file read rather than a call into the configuration
 * system: this runs inside the compile probe, which is injectable-fs-only by
 * design (`MinskyCompileFsDeps`) so the target-selection tests stay hermetic.
 * Pulling the config loader in here would drag its own IO into that seam.
 *
 * Fails OPEN — any read or parse problem yields `undefined`, which means "no
 * harness recorded", which means the pre-mt#4866 target set. An unreadable config
 * must not silently STOP writing outputs a project depends on; the failure
 * direction is toward writing more, not less.
 */
export async function readRecordedHarness(
  workspacePath: string,
  fsDeps: MinskyCompileFsDeps
): Promise<string | undefined> {
  for (const fileName of ["config.local.yaml", "config.yaml"]) {
    const isLocal = fileName === "config.local.yaml";
    if (isLocal && isLocalFileIgnored(workspacePath, `.minsky/${fileName}`)) continue;
    try {
      const raw = await fsDeps.readFile(path.join(workspacePath, ".minsky", fileName), "utf-8");
      const parsed = parseYaml(raw) as { workspace?: { harness?: unknown } } | null;
      const harness = parsed?.workspace?.harness;
      if (typeof harness === "string" && harness.length > 0) return harness;
    } catch {
      // intentional-swallow: a missing or unparseable config is the common case
      // (most projects record no harness at all), and the fallback — undefined,
      // meaning "gate nothing" — is the safe direction. Nothing actionable is
      // lost: the next file is tried, and the caller's behaviour is unchanged.
    }
  }
  return undefined;
}

/**
 * Probe which new-pipeline compile targets have an existing `.minsky/`
 * source dir, driving the bare (no `--target`) invocation's default target
 * set (mt#2803). Returns an empty array when no source dir exists (fresh
 * repo) — callers fall back to the single "claude-skills" default in that
 * case, matching pre-mt#2803 behavior. Exported for unit testing.
 */
export async function probeMinskyCompileTargets(
  workspacePath: string,
  fsDeps: MinskyCompileFsDeps
): Promise<string[]> {
  return (await probeMinskyCompileTargetsWithGateReport(workspacePath, fsDeps)).targets;
}

/**
 * As {@link probeMinskyCompileTargets}, plus which targets the gates SKIPPED.
 *
 * Added by mt#4986 for the same reason `minskyCompileTargetsWithGateReport`
 * exists one layer down: the gate is otherwise invisible, and for a `"foreign"`
 * skip invisibility is the defect itself — the whole point is telling the
 * operator their file was left alone. `runMinskyCompile` dropped the report on
 * the floor, so a bare `minsky compile` in a project with its own `CLAUDE.md`
 * printed only the targets that DID run and said nothing about the one that
 * did not.
 */
export async function probeMinskyCompileTargetsWithGateReport(
  workspacePath: string,
  fsDeps: MinskyCompileFsDeps
): Promise<{ targets: string[]; gatedOut: MinskyCompileGatedTarget[] }> {
  const pathExists = async (candidate: string): Promise<boolean> => {
    try {
      await fsDeps.access(candidate);
      return true;
    } catch {
      return false;
    }
  };

  return minskyCompileTargetsWithGateReport({
    declared: await readDeclaredCompileTargets(workspacePath, fsDeps),
    skills: await pathExists(path.join(workspacePath, ".minsky", "skills")),
    rules: await pathExists(path.join(workspacePath, ".minsky", "rules")),
    agents: await pathExists(path.join(workspacePath, ".minsky", "agents")),
    hooks: await pathExists(path.join(workspacePath, ".minsky", "hooks")),
    // mt#3854: the OUTPUT tree, not a source dir — see the `codex` field's doc comment.
    codex: await pathExists(path.join(workspacePath, ".codex")),
    // mt#4866 SC3: the harness gate, plus the already-exists escape that keeps a
    // project already consuming these outputs from having them go stale.
    harness: await readRecordedHarness(workspacePath, fsDeps),
    existingOutputs: {
      cursorRules: await pathExists(path.join(workspacePath, ".cursor", "rules")),
      agentsMd: await pathExists(path.join(workspacePath, "AGENTS.md")),
    },
    // mt#4986 SC3 / mt#5003: whose file is it. Read here, at the one place that
    // already touches the filesystem, so the pure mapping above stays testable
    // without fs stubbing — the same split `existingOutputs` already uses.
    ownership: {
      claudeMd: await readMonolithicOwnership(path.join(workspacePath, "CLAUDE.md"), fsDeps),
      agentsMd: await readMonolithicOwnership(path.join(workspacePath, "AGENTS.md"), fsDeps),
    },
  });
}

/**
 * Compile exactly one target. Extracted so the bare-invocation multi-target
 * loop (mt#2803) can invoke it once per probed target.
 */
async function compileSingleMinskyTarget(
  compileService: MinskyCompileService,
  targetId: string,
  options: RunMinskyCompileOptions,
  workspacePath: string
): Promise<MinskyCompileServiceResult> {
  if (!compileService.getTarget(targetId)) {
    throw new Error(unknownCompileTargetMessage(targetId, compileService.getAvailableTargets()));
  }

  const result = await compileService.compile(
    targetId,
    {
      workspacePath,
      outputPath: options.output,
      dryRun: options.dryRun,
      check: options.check,
      sizeBudget: options.sizeBudget,
      memoryLoadingMode: options.memoryLoadingMode,
      overwrite: options.overwrite,
    },
    options.fsDeps
  );
  return options.check ? staleForUnreadableRuleSources(result) : result;
}

/**
 * In `--check`, a target that met a rule source it cannot read is stale, whatever its files
 * look like (mt#6318). Exported for unit testing.
 *
 * Comparing files does not catch every case. A real compile writes no rule file while a rule
 * source is broken, so the files on disk stay as they were; and the check's own comparison saw
 * the broken source only through `cursor-rules-ts`, which expects one file per source. A project
 * without that target, or a broken path-scoped rule that never had a file, passed the check.
 * This is what keeps the commit step, which runs `compile --check` per target, from letting a
 * broken rule source through.
 *
 * `staleFile` names the source in place of a file and says what to do, in the order to do it:
 * repair the source, then compile. The instruction is on the first line and the reason after
 * it, because a reason can have several lines and the commit step shows the first.
 *
 * A target whose only output is a file Minsky did not generate is left alone: a `CLAUDE.md` or
 * `AGENTS.md` without Minsky's banner is the user's own (`monolithic-ownership.ts`), the
 * compile never writes it, and so it is not stale whatever the rule sources are. That is the
 * result with no file of ours and a refused output.
 */
export function staleForUnreadableRuleSources(
  result: MinskyCompileServiceResult
): MinskyCompileServiceResult {
  const unreadable = (result.skippedSources ?? []).filter((source) => source.kind === "rule");
  const [first] = unreadable;
  if (!first) return result;
  const onlyOutputIsNotOurs =
    result.filesWritten.length === 0 && (result.skippedForeignOutputs?.length ?? 0) > 0;
  if (onlyOutputIsNotOurs) return result;
  return {
    ...result,
    stale: true,
    staleFile:
      `${unreadableRuleSources(unreadable)}. ${REPAIR_THEN_COMPILE} ` +
      `Reason: ${unreadable.map((source) => source.reason).join("; ")}`,
  };
}

/** What to do about a rule source that cannot be read, in the order to do it. */
export const REPAIR_THEN_COMPILE = "Repair that source, then compile.";

/**
 * Compile the new-pipeline TypeScript-definition targets.
 *
 * With an explicit `options.target`, compiles exactly that one target
 * (unchanged behavior). On a bare invocation (no `target`), probes which
 * targets have an existing `.minsky/` source dir (mt#2803,
 * {@link probeMinskyCompileTargets}) and compiles every one of them so a
 * partial regen is never silently reported as success. When no source dir
 * exists (fresh repo), falls back to the single "claude-skills" default.
 *
 * When the probe resolves to more than one target, the top-level result's
 * `filesWritten` / `definitionsIncluded` / `definitionsSkipped` are the
 * concatenation across targets, `stale` is aggregated via OR (check mode
 * only), `target` is a comma-joined id list, and the new `targets` field
 * carries the full per-target breakdown. Single-target invocations (explicit
 * `--target`, or a bare invocation that probes to exactly one target) return
 * the classic single-target shape unchanged.
 */
export async function runMinskyCompile(
  options: RunMinskyCompileOptions
): Promise<MinskyCompileServiceResult> {
  const workspacePath = options.workspacePath ?? (await resolveWorkspacePath({}));
  const compileService = createMinskyCompileService();
  const fsDeps: MinskyCompileFsDeps = options.fsDeps ?? (realFs as MinskyCompileFsDeps);

  // mt#573 SC5. Computed once per run, ahead of any target, and merged into
  // whichever result shape is returned below.
  const selectionReasons = await describeRuleSelectionIssues(workspacePath, fsDeps);
  const withSelectionReasons = (result: MinskyCompileServiceResult): MinskyCompileServiceResult => {
    // One form for every run, one target or several: a list, empty when nothing was left out.
    const listed = { ...result, skippedSources: result.skippedSources ?? [] };
    return selectionReasons.length === 0
      ? listed
      : { ...listed, skipReasons: [...selectionReasons, ...(result.skipReasons ?? [])] };
  };

  if (options.target) {
    return withSelectionReasons(
      await compileSingleMinskyTarget(compileService, options.target, options, workspacePath)
    );
  }

  // mt#2803: bare invocation — regenerate every applicable target instead of
  // silently compiling only the single new-pipeline default.
  const { targets: probedTargets, gatedOut } = await probeMinskyCompileTargetsWithGateReport(
    workspacePath,
    fsDeps
  );
  // The fallback is for a project with no sources yet. A project whose declared targets are all
  // left alone as the user's files compiles nothing instead.
  const targetIds =
    probedTargets.length > 0 || gatedOut.some((g) => g.kind === "foreign")
      ? probedTargets
      : ["claude-skills"];

  // mt#4986 SC2. A target gated out as FOREIGN never runs, so its own refusal
  // never fires and `skippedForeignOutputs` would be empty — the operator would
  // be told nothing at all, which is the defect in a quieter form. Seed the
  // report from the gate instead. The `"harness"` kind is deliberately NOT
  // seeded here: that gate is normal narrowing, already documented, and not a
  // file anyone is protecting.
  const gateSkippedForeign: { path: string; reason: string }[] = [];
  for (const entry of gatedOut) {
    if (entry.kind !== "foreign") continue;
    // Explicit lookup, not a ternary (PR #3643 R1): a third monolithic target
    // would otherwise be silently reported against AGENTS.md — a wrong PATH in
    // an operator-facing message, which nothing type-checks. An unknown target
    // yields no entry rather than a fabricated one.
    const outputName = monolithicOutputName(entry.target);
    if (outputName === undefined) continue;
    // Re-reads the file rather than reconstructing the reason from the gate's
    // boolean: the reason has to name WHY (unreadable vs. hand-authored), and the
    // helper is the one place that pairs the read with the wording it licenses.
    const skip = await monolithicSkipIfNotOurs(path.join(workspacePath, outputName), fsDeps);
    if (skip !== undefined) gateSkippedForeign.push(skip);
  }

  const [onlyTargetId] = targetIds;
  if (targetIds.length === 1 && onlyTargetId) {
    const single = await compileSingleMinskyTarget(
      compileService,
      onlyTargetId,
      options,
      workspacePath
    );
    const merged = [...gateSkippedForeign, ...(single.skippedForeignOutputs ?? [])];
    return withSelectionReasons(
      merged.length > 0 ? { ...single, skippedForeignOutputs: merged } : single
    );
  }

  const targets: MinskyCompileTargetOutcome[] = [];
  const filesWritten: string[] = [];
  const definitionsIncluded: string[] = [];
  const definitionsSkipped: string[] = [];
  const skippedForeignOutputs: { path: string; reason: string }[] = [...gateSkippedForeign];
  const foreignOverwritten: string[] = [];
  let skippedSources: SkippedSource[] = [];
  let overallStale = false;

  for (const targetId of targetIds) {
    const single = await compileSingleMinskyTarget(
      compileService,
      targetId,
      options,
      workspacePath
    );
    targets.push({ ...single, target: targetId });
    if (single.stale) overallStale = true;
    filesWritten.push(...single.filesWritten);
    definitionsIncluded.push(...single.definitionsIncluded);
    definitionsSkipped.push(...single.definitionsSkipped);
    // mt#4986 SC2: concatenated like the other per-target arrays, so a caller
    // reading only the top-level result still learns a file was left alone.
    skippedForeignOutputs.push(...(single.skippedForeignOutputs ?? []));
    // mt#5065: same treatment for the replacements `--overwrite` performed.
    foreignOverwritten.push(...(single.foreignOverwritten ?? []));
    // A broken rule is left out by every target that reads the rules: it is listed once. A
    // skill and a rule of one name stay two entries.
    skippedSources = mergeSkippedSources(skippedSources, single.skippedSources);
  }

  return withSelectionReasons({
    target: targetIds.join(", "),
    filesWritten,
    definitionsIncluded,
    definitionsSkipped,
    skippedForeignOutputs: skippedForeignOutputs.length > 0 ? skippedForeignOutputs : undefined,
    foreignOverwritten: foreignOverwritten.length > 0 ? foreignOverwritten : undefined,
    skippedSources,
    check: options.check,
    stale: options.check ? overallStale : undefined,
    targets,
  });
}

/**
 * Describe anything in the project's rule selection that could not be honoured
 * (mt#573 SC5).
 *
 * Two classes, and both are reported rather than skipped silently:
 *
 * - **An id the project does not have.** A preset member, an `enabled` entry or
 *   a `disabled` entry naming a rule that is not in `.minsky/rules/` — most
 *   often because the user deleted the file by hand after selecting it. The
 *   resolver intersects with the corpus, so such an id changes nothing; without
 *   this message it changes nothing SILENTLY, which is indistinguishable from
 *   working. That indistinguishability is the whole defect this task exists to
 *   remove: before it, `rules disable <anything>` persisted happily and altered
 *   no output at all.
 * - **A `disabled` entry naming a `base` rule.** Base is not declinable
 *   (ask#11286), so the entry is ignored — and an ignored config line the user
 *   wrote deliberately has to say so.
 *
 * Emitted through `skipReasons`, the channel the CLI already renders, rather
 * than `log.warn`, which `resolveDiagnosticSink` DISCARDS for a one-shot
 * command — the mt#3119 finding that the surrounding code documents at length.
 *
 * Returns `[]` — and reads no frontmatter — when the project expressed no
 * selection, which is every project today.
 */
async function describeRuleSelectionIssues(
  workspacePath: string,
  fsDeps: MinskyCompileFsDeps
): Promise<string[]> {
  let outcome: Awaited<ReturnType<typeof applyRuleSelection>>;
  try {
    outcome = await applyRuleSelection(
      await discoverRuleSourcesUnfiltered(workspacePath, fsDeps),
      workspacePath,
      fsDeps
    );
  } catch {
    // intentional-swallow: this is a REPORT about the compile, not part of it.
    // A project whose rules directory cannot be read has a real problem, and
    // the targets themselves surface it — failing the compile from inside its
    // diagnostic would replace that message with a worse one.
    return [];
  }
  if (!outcome.applied) return [];

  const reasons: string[] = [];
  if (outcome.parseError !== undefined) {
    reasons.push(
      `[compile:rules] the project's rule selection could not be read, so NO selection was ` +
        `applied and the full corpus was compiled — ${outcome.parseError}. Fix the file and ` +
        `re-run; until then any \`enabled\`/\`disabled\` entries in it are not in effect.`
    );
  }
  if (outcome.unresolvedIds.length > 0) {
    reasons.push(
      `[compile:rules] this project's rule selection names ${outcome.unresolvedIds.length} ` +
        `rule id(s) it does not have: ${outcome.unresolvedIds.join(", ")}. They were ignored. ` +
        `Run \`minsky rules list\` to see what is present, or \`minsky rules enable <id>\` ` +
        `after restoring the file.`
    );
  }
  // Reported separately from the ids above (PR #3651 R1). An unknown preset
  // name is not a missing file, so "restore the file" is the wrong remedy and
  // `rules list` is the wrong place to look — `rules presets` is.
  if (outcome.unresolvedPresets.length > 0) {
    reasons.push(
      `[compile:rules] ${outcome.unresolvedPresets.join(", ")} — no such preset. Presets are ` +
        `derived from the tier metadata on this project's rules, so the available set depends ` +
        `on which rules it has; run \`minsky rules presets\` to see them.`
    );
  }
  if (outcome.refusedDisables.length > 0) {
    reasons.push(
      `[compile:rules] ${outcome.refusedDisables.join(", ")} cannot be disabled — base-tier ` +
        `rules are not declinable, because declining them breaks Minsky. The \`disabled\` ` +
        `entries were ignored and the rules are still active.`
    );
  }
  return reasons;
}
