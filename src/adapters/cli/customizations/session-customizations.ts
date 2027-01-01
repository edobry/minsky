/**
 * Session Command Customizations
 * @migrated Extracted from cli-command-factory.ts for focused responsibility
 */
import { CommandCategory } from "../../shared/command-registry";
import type { CategoryCommandOptions } from "../../shared/bridges/cli-bridge";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDir } from "@minsky/shared/paths";

/**
 * Get session command customizations configuration
 * @returns Session category customization options
 */
export function getSessionCustomizations(): {
  category: CommandCategory;
  options: CategoryCommandOptions;
} {
  return {
    category: CommandCategory.SESSION,
    options: {
      aliases: ["sess"],
      commandOptions: {
        "session.list": {
          aliases: ["ls"],
          useFirstRequiredParamAsArgument: false,
          parameters: {
            verbose: {
              alias: "v",
              description: "Show detailed session information",
            },
          },
        },
        "session.start": {
          parameters: {
            sessionId: {
              asArgument: true,
              description: "Session ID (optional, alternative to --task)",
            },
            task: {
              alias: "t",
              description:
                "Task ID to associate with the session (required if --description not provided)",
            },
            description: {
              alias: "d",
              description: "Description for auto-created task (required if --task not provided)",
            },
          },
          outputFormatter: (result: Record<string, unknown>) => {
            // Check if JSON output was requested
            if (result.json) {
              log.cli(JSON.stringify(result, null, 2));
              return;
            }

            // Quiet callers consume stdout as a directory. A retained workspace is not usable.
            if (result.success === false) {
              const session = result.session as
                | { sessionId?: string; setup?: { reason?: string } }
                | undefined;
              const id = session?.sessionId ?? result.sessionId;
              const reason = session?.setup?.reason ?? result.reason ?? "unverified setup";
              log.cliError(
                typeof result.error === "string"
                  ? result.error
                  : `Workspace ${id ?? ""} is not ready (${reason}). Check setup before using it.`
              );
              return;
            }

            // Check if quiet mode was requested
            if (result.quiet) {
              // In quiet mode, only output session directory path
              if (result.session) {
                const session = result.session as Record<string, unknown>;
                const sessionDir = `${getMinskyStateDir()}/sessions/${session.sessionId}`;
                log.cli(sessionDir);
              }
              return;
            }

            // Format the session start success message. Plain, information-only
            // output (mt#2213) — no emojis, success banner, or "Next steps"
            // tutorial, per the project's professional-communication preference.
            // Labels are padded to a common width so the values align.
            if (result.success && result.session) {
              const session = result.session as Record<string, unknown>;
              log.cli("Session started.");

              if (session.taskId) {
                log.cli(`Task:       ${session.taskId}`);
              }

              if (session.branch) {
                log.cli(`Branch:     ${session.branch}`);
              }

              if (session.sessionId) {
                log.cli(`Session ID: ${session.sessionId}`);
              }

              if (session.repoName) {
                log.cli(`Repository: ${session.repoName}`);
              }
            } else {
              // Fallback to JSON output if result structure is unexpected
              log.cli(JSON.stringify(result, null, 2));
            }
          },
        },
        "session.get": {
          parameters: {
            sessionId: {
              asArgument: true,
              description: "Session ID (optional, alternative to --task)",
            },
            task: {
              alias: "t",
              description: "Task ID associated with the session",
            },
          },
        },
        "session.dir": {
          parameters: {
            sessionId: {
              asArgument: true,
              description: "Session ID",
            },
            task: {
              alias: "t",
              description: "Task ID associated with the session",
            },
          },
        },
        "session.delete": {
          parameters: {
            sessionId: {
              asArgument: true,
              description: "Session ID",
            },
            task: {
              alias: "t",
              description: "Task ID associated with the session",
            },
          },
        },
        "session.update": {
          parameters: {
            sessionId: {
              asArgument: true,
              description: "Session ID",
            },
            task: {
              alias: "t",
              description: "Task ID associated with the session",
            },
          },
        },
        // Replaced session.pr with subcommands
        "session.pr.create": {
          useFirstRequiredParamAsArgument: false,
          parameters: {
            // === CORE PARAMETERS (Always visible) ===
            title: {
              description: "Title for the PR (auto-generated if not provided)",
            },
            body: {
              description: "Body text for the PR",
            },
            bodyPath: {
              description: "Path to file containing PR body text",
            },
            sessionId: {
              description: "Session ID (auto-detected from workspace if not provided)",
            },
            task: {
              alias: "t",
              description: "Task ID associated with the session (auto-detected if not provided)",
            },

            // === PROGRESSIVE DISCLOSURE CONTROL ===
            advanced: {
              description: "Show advanced options for conflict resolution and debugging",
            },

            // === ADVANCED PARAMETERS (Expert-level control) ===
            noStatusUpdate: {
              description: "Skip updating task status (use with --advanced)",
            },
            debug: {
              description: "Enable debug output (use with --advanced)",
            },
            autoResolveDeleteConflicts: {
              description: "Auto-resolve delete/modify conflicts (use with --advanced)",
            },
            skipConflictCheck: {
              description: "Skip proactive conflict detection (use with --advanced)",
            },
            draft: {
              description: "Create a draft PR (GitHub only). Refused without --draft-reason",
            },
            draftReason: {
              description: "Why the user asked for a draft. Written into the PR body",
            },
          },
        },
        // New PR subcommands
        "session.pr.list": {
          useFirstRequiredParamAsArgument: false,
          parameters: {
            session: {
              description: "Filter PRs by specific session ID",
            },
            task: {
              alias: "t",
              description: "Task ID",
            },
            status: {
              description:
                "Filter by PR status. Valid options: open, closed, merged, draft, created, unknown, not_found, all (or comma-separated combinations)",
            },
            repo: {
              description: "Repository path",
            },
            json: {
              description: "Output in JSON format",
            },
            verbose: {
              description: "Show detailed PR information",
            },
          },
        },
        "session.pr.get": {
          useFirstRequiredParamAsArgument: false,
          parameters: {
            sessionId: {
              description: "Session ID to look up PR for (positional)",
            },
            task: {
              alias: "t",
              description: "Task ID",
            },
            repo: {
              description: "Repository path",
            },
            json: {
              description: "Output in JSON format",
            },
            content: {
              description: "Include PR description and diff content",
            },
          },
        },
        "session.edit-file": {
          useFirstRequiredParamAsArgument: false,
          parameters: {
            session: {
              alias: "s",
              description: "Session ID (auto-detected from workspace if not provided)",
            },
            path: {
              description: "Path to the file within the session workspace",
            },
            instruction: {
              alias: "i",
              description: "Instructions describing the edit to make",
            },
            patternFile: {
              alias: "f",
              description: "Path to file containing edit pattern (alternative to stdin)",
            },
            dryRun: {
              alias: "n",
              description: "Preview changes without writing to disk",
            },
            createDirs: {
              description: "Create parent directories if they don't exist",
            },
            fullReplace: {
              description:
                "Override the marker-less fail-closed guard (mt#2400) to intentionally " +
                "replace an existing file's entire content",
            },
            json: {
              description: "Output in JSON format",
            },
            debug: {
              description: "Enable debug output",
            },
          },
          outputFormatter: (result) => {
            if (result.json) {
              return JSON.stringify(result, null, 2);
            }

            if (result.type === "dry-run") {
              return result.message;
            } else if (result.type === "edit-applied") {
              return result.message;
            }

            return "Edit completed successfully";
          },
        },
      },
    },
  };
}
