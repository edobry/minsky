/**
 * MCP adapter for session-aware file editing operations
 * Provides session-scoped edit_file and search_replace tools that match Cursor's interface
 *
 * mt#1792: heavy handler-module imports deferred into getHandler thunks.
 * Top-level imports are limited to lightweight metadata/schema dependencies
 * (CommandMapper type, schema types, logger, error utilities). The runtime
 * dependencies (fs/promises, applyEditPattern, diff utils, Buffer) load on
 * first tool call and are cached by the JS module system thereafter.
 */
import type { CommandMapper } from "../../mcp/command-mapper";
import { log } from "@minsky/shared/logger";
import { getErrorMessage, getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { ScopedRuleDelivery } from "@minsky/domain/session/scoped-rule-delivery";
import { scopedRuleMapper } from "./scoped-rule-answer";

// Import schemas that haven't been migrated yet — needed at registration time
// for tools/list metadata. These are lightweight schema-only imports.
import {
  SessionSearchReplaceSchema,
  SessionFileEditSchema,
  type SessionSearchReplace,
  type SessionFileEdit,
} from "./schemas/common-parameters";

/**
 * Interface for edit file operation - now using shared type
 */
type EditFileArgs = SessionFileEdit;

/**
 * Interface for search replace operation - now using shared type
 */
type SearchReplaceArgs = SessionSearchReplace;

/**
 * Registers session-aware file editing tools with the MCP command mapper
 */
export function registerSessionEditTools(
  commandMapper: CommandMapper,
  container?: import("@minsky/domain/composition/types").AppContainerInterface,
  scopedRules?: () => ScopedRuleDelivery
): void {
  // mt#6159: edit answers carry the matching path-scoped rules.
  const mapper = scopedRuleMapper(
    commandMapper,
    async (sessionId) => {
      const { createPathResolver } = await import("./session-files");
      return createPathResolver(container).getSessionWorkspacePath(sessionId);
    },
    scopedRules
  );
  // Session edit file tool — lazy handler (mt#1792)
  mapper.addCommand({
    name: "session.edit_file",
    description: `Use this tool to make an edit to an existing file. This will be read by a less intelligent model, which will quickly apply the edit. You should make it clear what the edit is, while also minimizing the unchanged code you write.

When writing the edit, you should specify each edit in sequence, with the special comment // ... existing code ... to represent unchanged code in between edited lines.

For example:

// ... existing code ...
FIRST_EDIT
// ... existing code ...
SECOND_EDIT
// ... existing code ...
THIRD_EDIT
// ... existing code ...

You should still bias towards repeating as few lines of the original file as possible to convey the change. But, each edit should contain sufficient context of unchanged lines around the code you're editing to resolve ambiguity.
DO NOT omit spans of pre-existing code (or comments) without using the // ... existing code ... comment to indicate its absence. If you omit the existing code comment, the model may inadvertently delete these lines.
If you plan on deleting a section, you must provide context before and after to delete it. If the initial code is \`code
Block 1
Block 2
Block 3
code\`, and you want to remove Block 2, you would output \`// ... existing code ...
Block 1
Block 3
// ... existing code ...\`.
Make sure it is clear what the edit should be, and where it should be applied.
Make edits to a file in a single edit_file call instead of multiple edit_file calls to the same file. The apply model can handle many distinct edits at once.

PROVIDER UNAVAILABLE: if the model provider refuses or lacks its key the call fails; use session_search_replace or session_write_file instead. The principal can enter the key, hidden, in the cockpit credentials form or with \`minsky config credentials add morph\` in a terminal.

FAIL-CLOSED (mt#2400): editing an EXISTING file with content that has NO '// ... existing code ...' marker is REFUSED, because it would silently overwrite the whole file. For an intentional full rewrite, use session_write_file, or pass fullReplace=true.

COLLAPSE-GUARD (mt#2577): a marker edit whose apply result is dramatically smaller than the original is also REFUSED — the apply model likely mis-resolved a marker and dropped content it should have preserved. Re-issue with tighter, smaller marker regions, or pass allowShrink=true for an intentional large deletion.

CHECK WHERE IT LANDED (mt#3071): the response reports \`changedRange\` ({originalStart, originalCount, finalStart, finalCount}, diff-hunk coordinates; null when the apply changed nothing) plus \`diff\` and \`diffSummary\` for the region actually written. A marker apply can fail at its intended anchor and write its replacement at a DIFFERENT, structurally-similar anchor while still reporting success — the two guards above only catch MAGNITUDE anomalies, and a mislocated edit is small and well-formed. Compare \`changedRange\` against the region you meant to edit; if they disagree, the edit landed somewhere else.`,
    parameters: SessionFileEditSchema,
    getHandler: async () => {
      // mt#1792: defer heavy runtime imports until first call.
      // These modules are loaded once and cached by the JS module system.
      const [
        { Buffer },
        { createSuccessResponse, createErrorResponse },
        { generateUnifiedDiff, generateDiffSummary, computeChangedRange },
        { applySessionFileEditOperation },
      ] = await Promise.all([
        import("buffer"),
        import("@minsky/domain/schemas"),
        import("../../utils/diff"),
        import("@minsky/domain/session/session-file-edit-operation"),
      ]);

      // Lazy DI: defer sessionProvider lookup until dispatch time. Tool
      // registration runs before container.initialize() so a direct lookup here
      // would observe container.has("sessionProvider") === false (mt#1799).
      const sessionProvider = () =>
        container?.has("sessionProvider") ? container.get("sessionProvider") : undefined;

      return async (rawArgs: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const args = rawArgs as EditFileArgs;
        try {
          const result = await applySessionFileEditOperation({
            sessionId: args.sessionId,
            path: args.path,
            content: args.content,
            instructions: args.instructions,
            dryRun: args.dryRun,
            createDirs: args.createDirs,
            fullReplace: args.fullReplace,
            allowShrink: args.allowShrink,
            sessionProvider,
          });

          // Handle dry-run mode
          if (args.dryRun) {
            // Generate diff for dry-run mode
            const diff = generateUnifiedDiff(
              result.originalContent,
              result.finalContent,
              args.path
            );
            const diffSummary = generateDiffSummary(result.originalContent, result.finalContent);

            log.debug("Session file edit dry-run completed", {
              session: args.sessionId,
              path: args.path,
              resolvedPath: result.resolvedPath,
              fileExisted: result.fileExisted,
              proposedContentLength: result.finalContent.length,
              diffSummary,
            });

            return createSuccessResponse({
              timestamp: new Date().toISOString(),
              path: args.path,
              session: args.sessionId,
              resolvedPath: result.resolvedPath,
              dryRun: true,
              proposedContent: result.finalContent,
              diff,
              diffSummary,
              changedRange: computeChangedRange(result.originalContent, result.finalContent),
              edited: result.fileExisted,
              created: !result.fileExisted,
            });
          }

          log.debug("Session file edit successful", {
            session: args.sessionId,
            path: args.path,
            resolvedPath: result.resolvedPath,
            fileExisted: result.fileExisted,
            contentLength: result.finalContent.length,
          });

          // mt#3071: the apply path reports WHERE the edit landed, not just that
          // it happened. A marker apply can fail at its intended anchor and write
          // its replacement at a different, structurally-similar one; `edited:
          // true` + a byte count cannot distinguish that from a correct apply, so
          // catching it used to depend on the caller separately diffing the file.
          // The diff here is bounded by the size of the CHANGE (one hunk, ±3 lines
          // of context), not the size of the file.
          return createSuccessResponse({
            path: args.path,
            session: args.sessionId,
            edited: result.fileExisted,
            created: !result.fileExisted,
            bytesWritten: Buffer.from(result.finalContent, "utf8").byteLength,
            diff: generateUnifiedDiff(result.originalContent, result.finalContent, args.path),
            diffSummary: generateDiffSummary(result.originalContent, result.finalContent),
            changedRange: computeChangedRange(result.originalContent, result.finalContent),
          });
        } catch (error) {
          const errorMessage = getErrorMessage(error);
          log.error("Session file edit failed", {
            session: args.sessionId,
            path: args.path,
            error: getLoggableErrorSummary(error),
          });

          return createErrorResponse(errorMessage, undefined, {
            path: args.path,
            session: args.sessionId,
          });
        }
      };
    },
  });

  // Session search replace tool — lazy handler (mt#1792)
  mapper.addCommand({
    name: "session.search_replace",
    description:
      "Replace text in a file within a session workspace. By default, requires exactly one occurrence (for safety). Set replace_all=true to replace all occurrences. FAIL-CLOSED (mt#2400): a replace_all matching 2+ occurrences that would grow the file beyond 1.5x its original size is REFUSED as a likely runaway duplication — pass allow_growth=true if the large growth is intended, or use session_write_file for a full rewrite.",
    parameters: SessionSearchReplaceSchema,
    getHandler: async () => {
      // mt#1792: defer heavy runtime imports until first call.
      const [
        { writeFile },
        { readTextFile },
        { SessionPathResolver },
        { createSuccessResponse, createErrorResponse },
        { exceedsGrowthThreshold, REPLACE_ALL_GROWTH_REFUSAL_FACTOR },
      ] = await Promise.all([
        import("fs/promises"),
        import("@minsky/shared/fs"),
        import("@minsky/domain/session/session-path-resolver"),
        import("@minsky/domain/schemas"),
        import("@minsky/domain/ai/edit-pattern-utils"),
      ]);

      const pathResolver = new SessionPathResolver(() =>
        container?.has("sessionProvider") ? container.get("sessionProvider") : undefined
      );

      return async (rawArgs: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const args = rawArgs as SearchReplaceArgs;
        try {
          // Resolve parameter aliases: old_string/new_string (Claude Code Edit tool convention)
          // take precedence when provided, falling back to search/replace
          const searchText = args.search ?? args.old_string;
          const replaceText = args.replace ?? args.new_string;

          // Validate required parameters to catch parameter naming mismatches early
          if (searchText == null || typeof searchText !== "string") {
            const receivedKeys = Object.keys(args).join(", ");
            throw new Error(
              `Missing required parameter "search" (or alias "old_string"). Received parameters: [${receivedKeys}]. ` +
                `Expected: sessionId, path, search, replace (or old_string, new_string)`
            );
          }
          if (replaceText == null || typeof replaceText !== "string") {
            const receivedKeys = Object.keys(args).join(", ");
            throw new Error(
              `Missing required parameter "replace" (or alias "new_string"). Received parameters: [${receivedKeys}]. ` +
                `Expected: sessionId, path, search, replace (or old_string, new_string)`
            );
          }

          // mt#2408: an empty search string has no well-defined occurrences and
          // would otherwise drive an unbounded scan. Reject it explicitly.
          if (searchText === "") {
            throw new Error(
              `Search text (or "old_string") must be a non-empty string; received an empty string.`
            );
          }

          const resolvedPath = await pathResolver.resolvePath(args.sessionId, args.path);

          // Validate file exists
          await pathResolver.validatePathExists(resolvedPath);

          // Read file content
          const content = await readTextFile(resolvedPath);

          // Count occurrences
          const occurrences = countOccurrences(content, searchText);

          if (occurrences === 0) {
            throw new Error(`Search text not found in file: "${searchText}"`);
          }

          const replaceAll = args.replace_all ?? false;

          if (!replaceAll && occurrences > 1) {
            throw new Error(
              `Search text found ${occurrences} times. Please provide more context to make it unique, or set replace_all=true to replace all occurrences.`
            );
          }

          // Perform replacement
          let newContent: string;
          let replacementCount: number;

          if (replaceAll) {
            newContent = content.replaceAll(searchText, () => replaceText);
            replacementCount = occurrences;

            // mt#2400 fail-closed guard: a replace_all matching 2+ occurrences
            // that balloons the file past 1.5x its original size is, far more
            // often than not, a runaway duplication (the mt#1361 family) rather
            // than an intended expansion. Refuse unless the caller opts in.
            if (
              occurrences > 1 &&
              !args.allow_growth &&
              exceedsGrowthThreshold(content.length, newContent.length)
            ) {
              throw new Error(
                `Refusing replace_all on "${args.path}": result would grow the file from ${content.length} to ${newContent.length} bytes ` +
                  `(more than ${REPLACE_ALL_GROWTH_REFUSAL_FACTOR}x) across ${occurrences} occurrences — a likely runaway duplication. ` +
                  `If this growth is intended, pass allow_growth=true; otherwise narrow the search text or use session_write_file for a full rewrite.`
              );
            }
          } else {
            newContent = content.replace(searchText, () => replaceText);
            replacementCount = 1;
          }

          // Write back
          await writeFile(resolvedPath, newContent, "utf8");

          log.debug("Session search replace successful", {
            session: args.sessionId,
            path: args.path,
            resolvedPath,
            searchLength: searchText.length,
            replaceLength: replaceText.length,
            replacementCount,
            replaceAll,
          });

          return createSuccessResponse({
            path: args.path,
            session: args.sessionId,
            edited: true,
            replaced: true,
            replacementCount,
            searchText,
            replaceText,
          });
        } catch (error) {
          const errorMessage = getErrorMessage(error);
          log.error("Session search replace failed", {
            session: args.sessionId,
            path: args.path,
            error: errorMessage,
          });

          return createErrorResponse(errorMessage, undefined, {
            path: args.path,
            session: args.sessionId,
          });
        }
      };
    },
  });

  log.debug("Session edit tools registered successfully");
}

/**
 * Count occurrences of a string in content.
 *
 * mt#2408: an empty `search` is treated as 0 occurrences. `indexOf("", position)`
 * returns `position` and `search.length === 0`, so the loop's `position += 0`
 * would never advance — an infinite loop. Returning 0 here makes the function
 * total for any caller, independent of the per-tool non-empty validation.
 */
export function countOccurrences(content: string, search: string): number {
  if (search === "") {
    return 0;
  }

  let count = 0;
  let position = 0;

  while ((position = content.toString().indexOf(search, position)) !== -1) {
    count++;
    position += search.length;
  }

  return count;
}
