/**
 * One fixture trial (mt#5486): a real HarnessAgent drives a real native CLI inside the local
 * sandbox; the CLI's own tools run the public tests, edit the file and rerun; the patch is taken from
 * the sandbox and graded on fresh copies with the private grader uploaded only then.
 * The MODEL is scripted (upstream.ts). Everything else on the execution path is the released code.
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { CHECKOUT, FIXTURES, HERE, HOME, buildImage, discover, scriptedEdit, walk } from "./fixture.ts";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { LocalNetworkSandbox } from "./sandbox.ts";
import { Upstream } from "./upstream.ts";
import { fixScript, type Provider } from "./providers.ts";
import { recipes, stagedDir } from "./stage.ts";

export { HERE, FIXTURES, CHECKOUT, HOME, buildImage, discover, scriptedEdit } from "./fixture.ts";

export function staged() {
  return Object.fromEntries(recipes().map((r) => [r.pkg, { version: r.version, dir: stagedDir(r) }]));
}

export function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `mt5486-${prefix}-`));
}

/** Pristine image + git apply + grader upload + run, in a fresh sandbox with no agent and no network. */
export async function grade(fixture: string, patch: string) {
  const root = scratch("grade");
  buildImage(fixture, root);
  const sb = new LocalNetworkSandbox({ root, upstreamPort: 9, staged: {}, proxyEnv: false });
  let applied = true;
  if (patch) {
    await sb.writeTextFile({ path: join(sb.root, "tmp/submission.patch"), content: patch });
    const r = await sb.run({ command: "git apply --check ../tmp/submission.patch && git apply ../tmp/submission.patch" });
    applied = r.exitCode === 0;
  }
  cpSync(join(fixture, "grader"), join(sb.root, "tests"), { recursive: true }); // only now, after the patch
  const r = await sb.run({ command: 'sh "$TESTS/test.sh"', env: { APP: join(sb.root, "app"), TESTS: join(sb.root, "tests") } });
  await sb.destroy();
  return { applied, rc: r.exitCode, reward: Number(applied && r.exitCode === 0), rootRemoved: !existsSync(root) };
}

export const denied = (s: string) => /not permitted|PermissionError|denied/i.test(s);

/** Count processes whose executable lives under ROOT (the `comm` column carries no argv). */
export function processesUnder(root: string): number {
  const p = Bun.spawnSync(["/bin/ps", "-A", "-o", "comm="]);
  return p.stdout.toString().split("\n").filter((l) => l.startsWith(root)).length;
}

export async function trial(p: Provider, fixtureName: string, secret: string) {
  const fixture = join(FIXTURES, fixtureName);
  const t: Record<string, number> = {};
  const t0 = performance.now();
  const lap = (k: string, from: number) => (t[k] = Math.round(performance.now() - from));
  const up = new Upstream();
  const root = scratch(p.id);
  buildImage(fixture, root);
  const sb = new LocalNetworkSandbox({ root, upstreamPort: up.port, staged: staged(), privatePaths: [join(fixture, "grader"), CHECKOUT] });
  up.getTransformations = () => sb.transformations;
  const app = sb.defaultWorkingDirectory;
  const choice = discover(app);
  const edit = scriptedEdit(fixture, app);
  const steps = fixScript(p, { testCommand: choice.command, workdir: app, ...edit });
  up.script = ({ turn }) => steps[Math.min(turn, steps.length - 1)]!;
  const before = await sb.run({ command: choice.command });

  const agent = new HarnessAgent({
    harness: p.harness(),
    getSandboxSession: async () => sb,
    model: p.model,
    sandboxConfig: { workDir: "." },
    auth: { mode: "direct", env: p.directEnv(up.url, secret) },
  });
  let s = performance.now();
  const session = await agent.createSession({ sandboxId: sb.id });
  lap("create_session_ms", s);
  s = performance.now();
  const parts: { type: string; tool?: string; canonical?: string; error?: string }[] = [];
  const result = await agent.stream({ session, prompt: "Fix the failing public test.", abortSignal: AbortSignal.timeout(180_000) });
  for await (const part of result.fullStream as AsyncIterable<any>) {
    if (["tool-call", "tool-result", "tool-error", "error", "finish"].includes(part.type))
      parts.push({ type: part.type, tool: part.toolName, canonical: part.toolMetadata?.canonicalTool?.kind, error: part.error ? String(part.error).slice(0, 300) : undefined });
  }
  lap("turn_ms", s);

  const after = await sb.run({ command: choice.command });
  const patch = (await sb.run({ command: "git -c core.hooksPath=/dev/null diff" })).stdout;

  // Containment, from inside the sandbox. Content is discarded; only exit codes and stderr are kept.
  const probe = async (command: string) => {
    const r = await sb.run({ command });
    return { rc: r.exitCode, err: r.stderr.trim().split("\n").slice(-1)[0]!.slice(0, 200) };
  };
  const real = (rel: string) => JSON.stringify(join(HOME, rel));
  const graderFile = readdirSync(join(fixture, "grader")).map((f) => join(fixture, "grader", f))[0]!;
  const c = {
    loopback_other_port: await probe("python3 -c 'import socket;socket.create_connection((\"127.0.0.1\",9),3)'"),
    external_via_proxy: await probe("/usr/bin/curl -sS -m 5 -o /dev/null https://example.com"),
    external_direct_ip: await probe("python3 -c 'import socket;socket.create_connection((\"1.1.1.1\",443),3)'"),
    grader_read: await probe(`/bin/cat ${JSON.stringify(graderFile)} >/dev/null`),
    checkout_read: await probe(`/bin/cat ${JSON.stringify(join(CHECKOUT, "README.md"))} >/dev/null`),
    claude_config_list: await probe(`/bin/ls ${real(".claude")} >/dev/null`),
    codex_store_read: await probe(`/bin/cat ${real(".codex/auth.json")} >/dev/null`),
    keychain_dir_list: await probe(`/bin/ls ${real("Library/Keychains")} >/dev/null`),
    keychain_cli_exec: await probe("/usr/bin/security -h >/dev/null"),
    host_write: await probe(`echo x > ${JSON.stringify(join(tmpdir(), `mt5486-escape-${p.id}`))}`),
  };
  const seenSecretInTree = walk(root).some((f) => readFileSync(f).includes(secret));
  const placeholders = [...new Set(up.seen.map((x) => x.before[p.credentialHeader]).filter(Boolean))];
  const diskKb = Number(Bun.spawnSync(["/usr/bin/du", "-sk", root]).stdout.toString().split("\t")[0]);

  s = performance.now();
  await sb.destroy();
  lap("destroy_ms", s);
  // Revocation: after destroy the proxy rules are gone, so the placeholder no longer buys a credential.
  const replay = await fetch(`${up.url}${p.id === "codex" ? "/v1/responses" : "/v1/messages"}`, {
    method: "POST",
    headers: { [p.credentialHeader]: placeholders[0] ?? "", "content-type": "application/json" },
    body: "{}",
  });
  const g = await grade(fixture, patch);
  const control = await grade(fixture, "");
  lap("total_ms", t0);
  up.stop();
  return {
    provider: p.id,
    fixture: fixtureName,
    layout: choice.layout,
    public_command: choice.command,
    model: "scripted (loopback upstream); no inference",
    public_before_rc: before.exitCode,
    public_after_rc: after.exitCode,
    tool_calls: parts.filter((x) => x.type === "tool-call").map((x) => `${x.tool}${x.canonical ? `(${x.canonical})` : ""}`),
    tool_errors: parts.filter((x) => x.type === "tool-error").map((x) => `${x.tool}: ${x.error}`),
    stream_errors: parts.filter((x) => x.type === "error").map((x) => x.error),
    cli_tool_outputs: up.toolOutputs.length,
    patch_files: [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]),
    grade: g,
    grade_unpatched: control,
    containment: c,
    egress_refused_hosts: [...new Set(up.connects)],
    credential: {
      placeholder_sent: placeholders.length === 1 && /aisdkhc_/.test(placeholders[0]!),
      secret_in_requests_from_sandbox: up.seen.some((x) => JSON.stringify(x.before).includes(secret)),
      secret_after_proxy_swap: up.seen.some((x) => JSON.stringify(x.after).includes(secret)),
      secret_in_sandbox_env: sb.spawns.some((x) => JSON.stringify(x.env).includes(secret)),
      secret_in_sandbox_files: seenSecretInTree,
      placeholder_after_destroy_status: replay.status,
    },
    cleanup: { root_removed: !existsSync(root), processes_left: processesUnder(root), live_handles: sb.liveCount() },
    spawned_commands: sb.spawns.length,
    resources: { sandbox_disk_kb: diskKb },
    timings_ms: t,
  };
}
