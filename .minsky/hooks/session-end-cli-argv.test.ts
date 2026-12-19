/**
 * The SessionEnd hooks spawn `minsky <args>`. Nothing typechecks those args
 * against the CLI: a hook that names a command path the CLI does not have still
 * runs, exits 0 (SessionEnd hooks always do) and records `exitCode: 1` in a log
 * nobody reads. The guard-events hook did exactly that on every run from the
 * day it shipped.
 *
 * These tests hand each hook's args to `scripts/resolve-cli-argv.ts`, which
 * builds the command tree with the CLI's own `createCli`, puts a recording
 * no-op in place of every action and lets Commander parse the args. So what
 * passes here is what the real CLI accepts, as the tree stands in this
 * checkout: a command renamed or moved on the CLI side fails these tests with
 * the hooks untouched, and so does a flag that lost its value or a new required
 * positional. The checked-in completion manifest is not consulted, because it
 * can be stale.
 *
 * The resolver runs in its own process, once for the whole file: building the
 * tree registers every shared command in a process-wide registry, which must
 * not leak into the other hook tests.
 */
import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import {
  GUARD_EVENTS_INGEST_ARGS,
  runGuardEventsIngestOnSessionEnd,
} from "./guard-events-ingest-on-session-end";
import { releaseCommandFor } from "./release-work-package-claims-on-session-end";
import { transcriptEmbedArgs, transcriptIngestArgs } from "./transcript-ingest-on-session-end";
import { Command } from "commander";
import {
  RESULT_MARKER,
  resolveArgvLists,
  type ResolvedCliArgv,
} from "../../scripts/resolve-cli-argv";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
/** Generous: the resolver takes about a second, but CI and a loaded machine vary. */
const RESOLVE_TIMEOUT_MS = 90_000;

const CASES = {
  guardEvents: [...GUARD_EVENTS_INGEST_ARGS],
  guardEventsOldArgs: ["guard-events", "ingest"],
  guardEventsExtraPositional: [...GUARD_EVENTS_INGEST_ARGS, "extra"],
  release: releaseCommandFor("minsky", { session_id: SESSION_ID, reason: "logout" }).slice(1),
  transcriptIngest: transcriptIngestArgs(SESSION_ID),
  transcriptEmbed: transcriptEmbedArgs(SESSION_ID),
  // What Commander must reject, so that a hook drifting into one of these fails here.
  flagMissingItsValue: ["transcripts", "index-embeddings", "--session"],
  valueOnBooleanFlag: ["transcripts", "ingest", `--session=${SESSION_ID}`, "--ended=1"],
  unknownFlag: ["transcripts", "ingest", "--no-such-flag"],
  commandGroupOnly: ["observability", "guard-events"],
} satisfies Record<string, string[]>;

type CaseName = keyof typeof CASES;

let resolvedOnce: Record<CaseName, ResolvedCliArgv> | undefined;

/** Resolve every case against the real CLI tree, in one child process. */
function resolved(): Record<CaseName, ResolvedCliArgv> {
  if (resolvedOnce) return resolvedOnce;

  const names = Object.keys(CASES) as CaseName[];
  const child = Bun.spawnSync(
    [
      process.execPath,
      join(REPO_ROOT, "scripts", "resolve-cli-argv.ts"),
      JSON.stringify(names.map((name) => CASES[name])),
    ],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe", timeout: RESOLVE_TIMEOUT_MS }
  );
  const line = child.stdout
    .toString()
    .split("\n")
    .find((candidate) => candidate.startsWith(RESULT_MARKER));
  if (child.exitCode !== 0 || !line) {
    throw new Error(
      `resolve-cli-argv did not answer (exit ${child.exitCode}): ${child.stderr.toString().slice(0, 500)}`
    );
  }
  const results = JSON.parse(line.slice(RESULT_MARKER.length)) as ResolvedCliArgv[];
  if (results.length !== names.length) {
    throw new Error(`resolve-cli-argv answered ${results.length} of ${names.length} cases`);
  }

  const byName = {} as Record<CaseName, ResolvedCliArgv>;
  names.forEach((name, index) => {
    byName[name] = results[index] as ResolvedCliArgv;
  });
  resolvedOnce = byName;
  return byName;
}

describe("importing the resolver", () => {
  it("leaves this process's argv and environment alone", () => {
    // The names above were imported at the top of this file. The resolver sets
    // both of these when it RUNS; set on import, they would be inherited by
    // every child process a later test spawns.
    expect(process.argv).not.toContain("--help");
    expect(process.env.MINSKY_SKIP_CLI_AUTORUN).toBeUndefined();
  });
});

describe("resolveArgvLists on a hand-made tree", () => {
  function tree(): Command {
    const program = new Command("cli");
    const group = program.command("group");
    group
      .command("runs")
      .description("has an action")
      .action(() => {
        throw new Error("a real action ran");
      });
    // Registered, named and described, but with no action: the CLI would do nothing.
    group.command("inert").description("has no action");
    return program;
  }

  it("reports a command with an action as reached, without running its action", async () => {
    const [result] = await resolveArgvLists(
      tree(),
      [{ id: "group.runs", name: "runs", description: "has an action" }],
      [["group", "runs"]]
    );
    expect(result).toMatchObject({ ok: true, path: ["group", "runs"], commandIds: ["group.runs"] });
  });

  it("reports a command with no action as reaching nothing, whatever its name and description", async () => {
    const [result] = await resolveArgvLists(
      tree(),
      [{ id: "group.inert", name: "inert", description: "has no action" }],
      [["group", "inert"]]
    );
    expect(result).toMatchObject({ ok: false, code: "no-command-reached" });
    expect(result?.commandIds).toBeUndefined();
  });

  it("refuses a tree in which no command shows an action", async () => {
    const program = new Command("cli");
    program.command("inert");
    await expect(resolveArgvLists(program, [], [["inert"]])).rejects.toThrow(
      /no command in the tree/
    );
  });
});

describe("guard-events SessionEnd hook", () => {
  it(
    "its args reach the CLI command with id guard-events.ingest",
    () => {
      const result = resolved().guardEvents;
      expect(result).toMatchObject({ ok: true, path: [...GUARD_EVENTS_INGEST_ARGS] });
      expect(result.commandIds).toEqual(["guard-events.ingest"]);
    },
    RESOLVE_TIMEOUT_MS
  );

  it(
    "the args it used to spawn are an unknown command: the bug the constant fixes",
    () => {
      // `minsky guard-events ingest` — what the hook spawned on every run before.
      expect(resolved().guardEventsOldArgs).toMatchObject({
        ok: false,
        code: "commander.unknownCommand",
      });
    },
    RESOLVE_TIMEOUT_MS
  );

  it("spawns exactly the checked args after the binary", () => {
    const spawned: string[][] = [];
    const outcome = runGuardEventsIngestOnSessionEnd(
      { session_id: SESSION_ID, cwd: "/unused", hook_event_name: "SessionEnd" },
      {
        runCommand: (cmd) => {
          spawned.push(cmd);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        appendLog: () => {},
        resolveLogPath: () => "/unused/log.jsonl",
        now: () => new Date("2026-01-01T00:00:00.000Z"),
        minskyBin: "minsky",
      }
    );
    expect(spawned).toEqual([["minsky", ...GUARD_EVENTS_INGEST_ARGS]]);
    expect(outcome.ingestExitCode).toBe(0);
  });
});

describe("the other SessionEnd hooks' args are accepted by the CLI too", () => {
  it(
    "work-package release: tasks release-conversation <id> --reason <r>",
    () => {
      const result = resolved().release;
      expect(result).toMatchObject({ ok: true, path: ["tasks", "release-conversation"] });
      expect(result.commandIds).toEqual(["tasks.release-conversation"]);
    },
    RESOLVE_TIMEOUT_MS
  );

  it(
    "transcript ingest: transcripts ingest with its three flags",
    () => {
      const result = resolved().transcriptIngest;
      expect(result).toMatchObject({ ok: true, path: ["transcripts", "ingest"] });
      expect(result.commandIds).toEqual(["transcripts.ingest"]);
    },
    RESOLVE_TIMEOUT_MS
  );

  it(
    "transcript embeddings: transcripts index-embeddings --session=<id>",
    () => {
      const result = resolved().transcriptEmbed;
      expect(result).toMatchObject({ ok: true, path: ["transcripts", "index-embeddings"] });
      expect(result.commandIds).toEqual(["transcripts.index-embeddings"]);
    },
    RESOLVE_TIMEOUT_MS
  );
});

describe("the check rejects what the CLI rejects", () => {
  it(
    "a flag that takes a value, given none",
    () => {
      expect(resolved().flagMissingItsValue).toMatchObject({
        ok: false,
        code: "commander.optionMissingArgument",
      });
    },
    RESOLVE_TIMEOUT_MS
  );

  it(
    "a value given to a boolean flag",
    () => {
      expect(resolved().valueOnBooleanFlag).toMatchObject({
        ok: false,
        code: "commander.unknownOption",
      });
    },
    RESOLVE_TIMEOUT_MS
  );

  it(
    "a flag the command does not declare",
    () => {
      expect(resolved().unknownFlag).toMatchObject({ ok: false, code: "commander.unknownOption" });
    },
    RESOLVE_TIMEOUT_MS
  );

  it(
    "a positional argument the command does not take",
    () => {
      expect(resolved().guardEventsExtraPositional).toMatchObject({
        ok: false,
        code: "commander.excessArguments",
      });
    },
    RESOLVE_TIMEOUT_MS
  );

  it(
    "args that stop at a command group and name no command",
    () => {
      expect(resolved().commandGroupOnly.ok).toBe(false);
    },
    RESOLVE_TIMEOUT_MS
  );
});
