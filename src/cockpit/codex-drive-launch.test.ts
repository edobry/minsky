/* eslint-disable custom/no-real-fs-in-tests -- Verify executable permissions and lifetime at the OS boundary. */
import { expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  statSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnAcpAgent } from "./acp-transport";
import {
  startDrivenSession,
  resumeDrivenSession,
  stopDrivenSession,
  DrivenSessionRegistry,
  type SpawnFn,
} from "./driven-session-host";
import {
  codexRuntime,
  codexAdapterArgs,
  createApiLauncher,
  resolveInstalledAdapter,
} from "./codex-drive-launch";

test("packaged launches retain automatic adapter resolution without using the drive's cwd", () => {
  expect(codexAdapterArgs(() => null)).toEqual([
    "x",
    "--bun",
    "@agentclientprotocol/codex-acp@1.8.0",
  ]);
  expect(codexAdapterArgs(() => "/installed/adapter.js")).toEqual([
    "--no-env-file",
    "/installed/adapter.js",
  ]);
});

test("API launcher is owner-only, reusable until close, and contains no key values", () => {
  const launcher = createApiLauncher();
  const folder = dirname(launcher.path);
  try {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Cannot verify the API launcher's owner");
    for (const file of [folder, launcher.path]) {
      const stat = statSync(file);
      expect(stat.mode & 0o777).toBe(0o700);
      expect(stat.uid).toBe(uid);
    }
    const program = readFileSync(launcher.path, "utf8");
    expect(program).toContain("env_key");
    expect(program).toContain("OPENAI_API_KEY");
    expect(program).not.toContain("account/login");
    expect(program).not.toContain("approval_policy");
    expect(program).not.toContain("sandbox_mode");
    expect(program).not.toContain("process.argv");
    expect(existsSync(launcher.path)).toBe(true);
  } finally {
    launcher.close();
    launcher.close();
  }
  expect(existsSync(folder)).toBe(false);
});

test("a packaged binary can use a locally installed adapter without resolving project dependencies", () => {
  const resolved = "/opt/lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js";
  expect(
    resolveInstalledAdapter(
      true,
      () => {
        throw new Error("must not use a virtual root");
      },
      () => resolved
    )
  ).toBe(resolved);
  expect(
    resolveInstalledAdapter(
      true,
      () => null,
      () => "/tmp/another-program"
    )
  ).toBeNull();
});

test("a native Cockpit without Bun on PATH explains the prerequisite before starting a drive", () => {
  expect(() => codexRuntime(() => null)).toThrow(/Bun.*Cockpit.*PATH/);
  expect(codexRuntime(() => "/opt/bin/bun")).toBe("/opt/bin/bun");
});

const fixtureAdapter = `#!/usr/bin/env bun
import {createInterface} from "node:readline";
import {writeFileSync,appendFileSync,realpathSync} from "node:fs";
const entry=realpathSync(Bun.main);
if(process.env.MINSKY_CODEX_ACP_ENTRY!==entry) {
 writeFileSync("outcome","adapter entry missing");
 process.exit(1);
}
import {spawnSync} from "node:child_process";
const child=spawnSync(process.env.CODEX_PATH,["app-server"],{env:process.env,stdio:["ignore","pipe","pipe"],timeout:3000});
if(child.status!==0 || child.stdout.toString().trim()!=="verified"){
 const reason=["Cannot find","resolve","No selected","Cannot verify","execve","SyntaxError","ENOENT"].filter(code=>child.stderr?.toString().includes(code));
 writeFileSync("outcome",JSON.stringify({failure:"launcher",status:child.status,reason}));
 process.exit(1);
}
writeFileSync("outcome","verified");
for await (const line of createInterface({input:process.stdin})) {
 const {id,method,params}=JSON.parse(line);
 appendFileSync("outcome"," "+method);
 let result;
 if(method==="initialize")result={protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}};
 else if(method==="authentication/status")result={type:"gateway",name:"minsky-openai"};
 else if(method==="session/new")result={sessionId:"saved"};
 else if(method==="session/resume" && params.sessionId==="saved")result={};
 else process.exit(1);
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}`;
const fixtureCli = `#!/usr/bin/env bun
const args=process.argv.slice(2);
if (args[0]==="app-server" && args.includes('model_provider="minsky-openai"')
  && args.some(s=>s.includes('env_key="OPENAI_API_KEY"')) && process.env.OPENAI_API_KEY==="fixture"
  && !process.env.BUN_OPTIONS && !process.env.CODEX_API_KEY) console.log("verified");
else {process.exit(1);}`;

test.each(["new", "resume"])(
  "API %s uses the package runner's selected entry without an installed adapter",
  async (operation) => {
    const cwd = mkdtempSync(join(tmpdir(), "drive-runner-"));
    const bin = join(cwd, "node_modules", ".bin");
    const dist = join(cwd, "node_modules", "@agentclientprotocol", "codex-acp", "dist");
    const cli = join(cwd, "node_modules", "@openai", "codex", "bin");
    const outcome = join(cwd, "outcome");
    const entry = join(dist, "index.js");
    const name = "minsky-synthetic-codex";
    try {
      for (const dir of [bin, dist, cli]) mkdirSync(dir, { recursive: true });
      writeFileSync(entry, fixtureAdapter, { mode: 0o700 });
      writeFileSync(join(cli, "codex.js"), fixtureCli, { mode: 0o700 });
      symlinkSync(entry, join(bin, name));
      const registry = new DrivenSessionRegistry();
      const spawnFn: SpawnFn = (command, _args, opts) => {
        const selected = codexAdapterArgs(() => null);
        // Only the fixture package may run. The package runner cannot install anything.
        expect(selected[0]).toBe("x");
        return spawnAcpAgent(command, ["x", "--no-install", "--bun", name], opts);
      };
      const env = {
        HOME: cwd,
        CODEX_HOME: cwd,
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      };
      const base = { registry, env, spawnFn, getOpenAiApiKey: () => "fixture", mcpConfig: null };
      const route = {
        cwd,
        transportId: "acp",
        authMode: "api-key" as const,
        harnessKind: "codex",
        permissionMode: "default" as const,
      };
      const { record } =
        operation === "new"
          ? startDrivenSession({ ...base, ...route })
          : resumeDrivenSession({
              ...base,
              skipInterruptionNotice: true,
              previous: {
                ...route,
                localId: "prior",
                harnessSessionId: "saved",
                startedAt: new Date().toISOString(),
                driverGeneration: 1,
                taskId: null,
                minskySessionId: null,
              },
            });
      const exit = new Promise<void>((resolve) => record.proc.on("exit", () => resolve()));
      try {
        const ready = await record.transport.readyForReplay?.(record.proc);
        expect(existsSync(outcome) ? readFileSync(outcome, "utf8") : "absent").toBe(
          `verified initialize authentication/status session/${operation}`
        );
        expect(ready).toBe(true);
        expect(record.harnessSessionId).toBe("saved");
        expect(record.authMode).toBe("api-key");
      } finally {
        if (record.transport.isAlive(record.proc)) {
          stopDrivenSession(record, { graceMs: 200 });
          await exit;
        }
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
);
