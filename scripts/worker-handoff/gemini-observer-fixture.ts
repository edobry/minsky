import "reflect-metadata";
import { strict as assert } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectWorker } from "@minsky/domain/session/worker-preparation";
import { preparedWorker } from "../../src/adapters/shared/commands/session/worker-handoff";
import { observeFiles } from "./gemini-hook-observer";
import { inspectHookSources } from "./gemini-hook-sources";
import { HookSourceChanged } from "./macos-vnode-watch";
import { checkRestrictedGemini, type ReviewHost } from "./restricted-gemini";

// End-to-end OS check. Use the real observer in a private, invented tree. Only the
// worker is scripted. The launch callback never runs an executable or reads a profile.
const home = "/fixture";
const cwd = "/empty";
const model = "gemini-4-neon-medium";
const assignment = {
  type: "review",
  intent: "read-only",
  instructions: "Choose the larger of 3 and 5.",
  workerContext: "synthetic",
  targetClient: "antigravity",
  model,
} as const;

function reply() {
  const id = { conversation_id: "fixture" };
  const step = { ...id, state: "DONE" };
  return [
    { ...id, event: "init", init: { model, cwd, permission_mode: "request-review", tools: [] } },
    {
      event: "step_update",
      step_update: { ...step, step_index: 0, step_type: "user_input" },
    },
    {
      event: "step_update",
      step_update: { ...step, step_index: 1, step_type: "agent_response", text_delta: "5" },
    },
    {
      event: "result",
      result: { ...id, num_turns: 1, status: "SUCCESS", response: "5" },
    },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
}

async function check(change: "none" | "transient" | "settings") {
  const root = mkdtempSync(join(tmpdir(), "observer-"));
  const physical = (path: string) => join(root, path);
  const personal = physical(`${home}/.gemini`);
  const config = join(personal, "config");
  const cli = join(personal, "antigravity-cli");
  const folders = [physical(home), physical(cwd), personal, config, cli];
  const settings = join(cli, "settings.json");
  const hook = join(config, "hooks.json");
  const target = selectWorker(assignment, [{ model, efforts: [] }]);
  const plan = { parentClient: "codex", target, catalogSource: "local" } as const;
  const packet = preparedWorker(plan, assignment, "mt#8897", "observer-fixture");
  let launched = 0;
  let detected = false;
  const host: ReviewHost = {
    open() {
      const files = observeFiles();
      try {
        inspectHookSources(
          { home, cwd },
          {
            guard: (path) => files.guard(physical(path)),
            entries: (path) => files.entries(physical(path)),
            manifest: (path) => files.manifest(physical(path)),
          }
        );
        return {
          cwd,
          command: "/not-an-executable",
          env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
          close: files.close,
          check() {
            try {
              files.check();
            } catch (error) {
              detected = error instanceof HookSourceChanged;
              throw error;
            }
          },
        };
      } catch (error) {
        files.close();
        throw error;
      }
    },
    async launch() {
      launched++;
      if (change === "transient") {
        writeFileSync(hook, "{}", { flag: "wx" });
        unlinkSync(hook);
      } else if (change === "settings") {
        writeFileSync(settings, '{"showThinking":false}');
      }
      return { code: 0, stderrBytes: 0, stdout: reply() };
    },
  };

  try {
    assert.equal(statSync(root).mode & 0o777, 0o700);
    for (const folder of folders) mkdirSync(folder, { mode: 0o700 });
    writeFileSync(settings, '{"showThinking":true}', { flag: "wx" });
    const before = readdirSync(config);
    const original = statSync(settings).ino;
    const result = await checkRestrictedGemini(
      packet,
      cwd,
      (request) => ({
        ...request,
        authorized: true,
        publicInput: true,
        currentSubscription: true,
        noInheritedContext: true,
        toolIsolation: true,
        timeoutMs: 1000,
      }),
      host
    );
    assert.equal(launched, 1);
    assert.deepEqual(readdirSync(config), before);
    assert.equal(statSync(settings).ino, original);
    assert.equal(detected, change !== "none");
    if (change === "none") {
      assert.equal(result.state, "completed");
      return result.accept("5").state;
    } else {
      assert.equal(result.state, "rejected");
      assert.equal(result.mayRetry, false);
      assert.equal("answer" in result, false);
      assert.equal(
        "observationFailure" in result ? result.observationFailure : undefined,
        "monitor-event"
      );
      return result.state;
    }
  } finally {
    unlinkSync(settings);
    for (const folder of folders.reverse()) rmdirSync(folder);
    rmdirSync(root);
  }
}

if (import.meta.main) {
  const summary = {
    clean: await check("none"),
    transient: await check("transient"),
    settings: await check("settings"),
  };
  process.stdout.write(JSON.stringify(summary));
}
