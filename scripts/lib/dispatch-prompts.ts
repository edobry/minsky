/**
 * Reads Task/Agent dispatch prompts out of local Claude Code transcripts, for the
 * measure-* and calibrate-* scripts that replay detectors over real dispatches.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * The default Claude Code transcript directory for this project.
 *
 * Claude Code stores a project's transcripts under a directory named by
 * flattening the project's absolute path (`/`, `.` and `:` -> `-`). Deriving it
 * from `cwd` rather than hardcoding one operator's path keeps it reproducible on
 * another machine. The separator is normalized first (`\` -> `/`) so a Windows
 * `C:\Users\...` cwd flattens correctly too.
 */
export function defaultTranscriptDir(): string {
  const flattened = process.cwd().replace(/\\/g, "/").replace(/[/.:]/g, "-");
  return path.join(os.homedir(), ".claude", "projects", flattened);
}

/** Extract every dispatch prompt from the local transcripts. */
export function collectDispatchPrompts(transcriptDir: string, limit?: number): string[] {
  let files: string[];
  try {
    files = fs
      .readdirSync(transcriptDir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => path.join(transcriptDir, f));
  } catch {
    // intentional-swallow: an absent transcript dir means an empty corpus, which the caller
    // reports as a SKIP rather than a failure.
    return [];
  }

  const prompts: string[] = [];
  for (const file of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      // intentional-swallow: one unreadable transcript must not abort the sweep.
      continue;
    }
    for (const line of raw.split("\n")) {
      if (line.trim() === "" || !line.includes('"prompt"')) continue;
      try {
        const rec = JSON.parse(line) as {
          type?: string;
          message?: { content?: { type?: string; name?: string; input?: { prompt?: string } }[] };
        };
        // A transcript also holds copies of API requests; those would count each dispatch twice.
        if (rec.type !== "assistant") continue;
        for (const block of rec.message?.content ?? []) {
          if (block.type !== "tool_use") continue;
          if (block.name !== "Task" && block.name !== "Agent") continue;
          const p = block.input?.prompt;
          if (typeof p === "string" && p.trim().length > 0) prompts.push(p);
        }
      } catch {
        // intentional-swallow: a torn line is expected in a live-appended log.
        continue;
      }
      if (limit !== undefined && prompts.length >= limit) return prompts;
    }
  }
  return prompts;
}
