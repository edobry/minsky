/** Isolated preload for the synthetic notification probe. Fail on marker drift. */
import { plugin } from "bun";
import { appendFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

const timingFile = join(process.cwd(), "timing.tsv");
let replay: ((path: string) => void) | undefined;
function note(phase: string, file: string = "-") {
  if (phase === "stat" && replay) replay(file);
  appendFileSync(timingFile, `${Date.now()} ${basename(file, ".jsonl")} ${phase}\n`);
}

type Callback = (event: string, file: string) => void;
type Watch = (root: string, options: object, callback: Callback) => unknown;
function replayWatch(watch: Watch): Watch {
  return (root, options, callback) => {
    replay = (path) => {
      setTimeout(() => callback("change", relative(root, path)), 5_000).unref();
    };
    return watch(root, options, (_, name) => note("suppressed", String(name)));
  };
}
Object.assign(globalThis, { recordTranscriptTiming: note, replayWatch });
let last = performance.now();
setInterval(() => {
  const now = performance.now();
  const gap = Math.round(now - last);
  if (gap > 50) note("gap", String(gap));
  last = now;
}, 25).unref();

plugin({
  name: "transcript-timing",
  setup(build) {
    build.onLoad(
      { filter: /\/(transcript-watcher|agent-transcript-ingest-service)\.ts$/ },
      async ({ path }) => {
        let source = await Bun.file(path).text();
        const before = (marker: string, phase: string, id = '"-"') => {
          if (!source.includes(marker)) throw new Error(`Missing marker for ${phase}`);
          source = source.replace(
            marker,
            `globalThis.recordTranscriptTiming("${phase}", ${id});\n${marker}`
          );
        };
        if (path.endsWith("transcript-watcher.ts")) {
          if (process.env["TRANSCRIPT_PROBE_REPLAY"] === "1") {
            source = source.replace(
              "watcher = fsWatch(",
              "watcher = globalThis.replayWatch(fsWatch)("
            );
          }
          before("tracker.setRunning(true);", "watch");
          before("this.tailer.setOffset(abs, stat.size);", "seed", "abs");
          before("this.cancelStartupCheck = checkStartupAppends", "seeded");
          before(
            "if (!filename || !filename.endsWith(JSONL_EXT))",
            "raw",
            'String(filename ?? "-")'
          );
          before("onSize(current.nlink", "stat", "path");
          before("observed.set(path, size);", "check", "path");
          before("if (this.inFlight.has(jsonlPath))", "process", "jsonlPath");
          before("const ingest = this.ingestFileImpl", "ingest", "jsonlPath");
        } else {
          before("let turnExtractError: Error | undefined;", "committed", "agentSessionId");
        }
        return { contents: source, loader: "ts" };
      }
    );
  },
});
