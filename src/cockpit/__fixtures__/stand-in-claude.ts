/**
 * Plays `claude -p --input-format stream-json` for the tests of the per-reply transport (mt#7117)
 * and for scripts/verify-claude-per-reply.ts. It copies what the real 2.1.357 was seen to do: an
 * echo when a message is taken in, one conversation file that keeps the message ids, a repeat of an
 * id echoed but not answered, exit 1 on a broken line, exit 143 on SIGTERM, and a second answer
 * when a background command ends.
 *
 * What a message makes it do is in its text: `slow <n>` (n pieces, 100 ms apart), `child` (starts a
 * long command and waits), `background` (answers, and again 600 ms later), `die`, `deaf` (acts on
 * no interrupt), `late` (takes further messages in only after its answer).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const home = process.env["CLAUDE_CONFIG_DIR"];
if (!home) throw new Error("CLAUDE_CONFIG_DIR must point at a scratch folder");
const argument = (name: string) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};
const conversation = argument("--resume") ?? argument("--session-id") ?? crypto.randomUUID();
const projects = join(home, "projects", "stand-in");
mkdirSync(projects, { recursive: true });
const file = join(projects, `${conversation}.jsonl`);
appendFileSync(join(home, "starts.jsonl"), `${JSON.stringify({ pid: process.pid })}\n`);
if (argument("--resume") && !existsSync(file)) {
  process.stderr.write("No conversation found\n");
  process.exit(1);
}
if (argument("--session-id") && existsSync(file)) {
  process.stderr.write("Session ID is already in use\n");
  process.exit(1);
}

const say = (value: Record<string, unknown>) =>
  writeSync(1, `${JSON.stringify({ session_id: conversation, ...value })}\n`);
const save = (value: Record<string, unknown>) =>
  appendFileSync(
    file,
    `${JSON.stringify({ sessionId: conversation, cwd: process.cwd(), timestamp: new Date().toISOString(), ...value })}\n`
  );
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Incoming {
  uuid: string;
  text: string;
}
const queue: Incoming[] = [];
let interrupted = false;
let deaf = false;
let busy = false;
let child: Bun.Subprocess | null = null;

process.on("SIGTERM", () => {
  child?.kill("SIGKILL");
  process.exit(143);
});

function take(message: Incoming): boolean {
  const repeat = existsSync(file) && readFileSync(file, "utf8").includes(message.uuid);
  const body = { role: "user", content: [{ type: "text", text: message.text }] };
  if (!repeat) save({ type: "user", uuid: message.uuid, message: body });
  say({ type: "user", isReplay: true, uuid: message.uuid, message: body });
  return !repeat;
}

function answer(text: string): void {
  const message = { role: "assistant", content: [{ type: "text", text }] };
  save({ type: "assistant", uuid: crypto.randomUUID(), message });
  say({ type: "assistant", message });
}

function result(subtype = "success"): void {
  say({ type: "result", subtype, is_error: false, total_cost_usd: 0.01, num_turns: 1 });
}

async function reply(message: Incoming): Promise<void> {
  say({ type: "system", subtype: "init" });
  if (!take(message)) return;
  const texts = [message.text];
  const { text } = message;
  deaf = text.includes("deaf");
  if (text.includes("die")) {
    process.stderr.write("it broke\n");
    process.exit(1);
  }
  if (text.includes("child")) {
    // In a group of its own, like the commands of the real one.
    const options = { stdin: null, stdout: null, stderr: null, detached: true };
    child = Bun.spawn(["sleep", "300"], options);
    say({ type: "system", subtype: "child", pid: child.pid });
    while (!interrupted || deaf) await sleep(20);
    child.kill("SIGKILL");
  }
  const pieces = Number(/slow (\d+)/.exec(text)?.[1] ?? 1);
  for (let i = 0; i < pieces && !interrupted; i++) {
    const delta = { type: "text_delta", text: `piece ${i} ` };
    say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta } });
    if (pieces > 1) await sleep(100);
    if (text.includes("late")) continue;
    for (const more of queue.splice(0)) if (take(more)) texts.push(more.text);
  }
  if (interrupted) {
    interrupted = false;
    return result("error_during_execution");
  }
  answer(`answer to ${texts.join(" + ")}`);
  if (!text.includes("background")) return result();
  say({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
  result();
  await sleep(600);
  say({ type: "system", subtype: "task_notification" });
  say({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  await sleep(200);
  say({ type: "system", subtype: "init" });
  answer("the background command ended");
  result();
}

async function work(): Promise<void> {
  if (busy) return;
  busy = true;
  for (let next = queue.shift(); next; next = queue.shift()) await reply(next);
  busy = false;
}

let rest = "";
process.stdin.on("data", (chunk: unknown) => {
  const lines = (rest + String(chunk)).split("\n");
  rest = lines.pop() ?? "";
  for (const line of lines) {
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(line) as Record<string, unknown>;
    } catch {
      process.stderr.write("Error parsing streaming input line\n");
      process.exit(1);
    }
    if (input["type"] === "control_request") {
      if (!deaf) interrupted = true;
      continue;
    }
    const { content } = input["message"] as { content: Array<{ text?: string }> };
    queue.push({
      uuid: String(input["uuid"]),
      text: content.map((part) => part.text ?? "").join(""),
    });
  }
  void work();
});
