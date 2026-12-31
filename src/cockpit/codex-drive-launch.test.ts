/* eslint-disable custom/no-real-fs-in-tests -- Verify executable permissions and lifetime at the OS boundary. */
import { expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  realpathSync,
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
} from "./driven-session-host";
import {
  launchPreparedDrive,
  codexRuntime,
  codexAdapterArgs,
  createCodexLauncher,
  resolveInstalledAdapter,
} from "./codex-drive-launch";

test("the synchronous launch only accepts an already prepared absolute adapter", () => {
  // Automatic fallback now runs before spawn. A workspace package runner must never receive a key.
  expect(() => codexAdapterArgs(() => null)).toThrow(/pinned Codex adapter/);
  expect(() =>
    createCodexLauncher(
      process.execPath,
      ["x", "--bun", "@agentclientprotocol/codex-acp@1.8.0"],
      "/cli",
      true
    )
  ).toThrow(/pinned Codex adapter/);
  expect(codexAdapterArgs(() => "/installed/adapter.js")).toEqual([
    "--no-install",
    "--no-env-file",
    "/installed/adapter.js",
  ]);
});

test("API launcher is owner-only, reusable until close, and contains no key values", () => {
  const installed = resolveInstalledAdapter();
  if (!installed) throw new Error("Missing service installation");
  const launcher = createCodexLauncher(
    process.execPath,
    codexAdapterArgs(() => installed.entry),
    installed.cli,
    true
  );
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
  // The old suffix-only fixture could identify a different project. Use an actual private root.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "drive-global-")));
  try {
    const entry = installFixture(root, fixtureAdapter);
    const lookup = () => {
      throw new Error("must not use a virtual root");
    };
    const selected = resolveInstalledAdapter(
      true,
      lookup,
      () => join(root, "node_modules/.bin", fixtureName),
      [root]
    );
    expect(selected?.entry).toBe(entry);
    expect(selected?.cli).toBe(join(root, "node_modules/@openai/codex/bin/codex.js"));
    // Was one message for every refusal. Each cause has its own now.
    expect(() => resolveInstalledAdapter(true, lookup, () => process.execPath, [root])).toThrow(
      /does not belong to Minsky/
    );
    expect(() =>
      resolveInstalledAdapter(true, lookup, () => join(root, "removed"), [root])
    ).toThrow(/incomplete or damaged/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a native Cockpit without Bun on PATH explains the prerequisite before starting a drive", () => {
  expect(() => codexRuntime(() => null)).toThrow(/Bun.*Cockpit.*PATH/);
  expect(() => codexRuntime(() => "./bun")).toThrow(/Bun.*Cockpit.*PATH/);
  expect(codexRuntime(() => "/opt/bin/bun")).toBe("/opt/bin/bun");
});

const fixtureAdapter = `#!/usr/bin/env bun
import {createInterface} from "node:readline";
import {writeFileSync,appendFileSync,realpathSync} from "node:fs";
const entry=realpathSync(Bun.main);
if(process.env.MINSKY_DRIVE_FIXTURE_CANARY)process.exit(1);
writeFileSync("actualEntry",entry);
writeFileSync("adapterRuntime",realpathSync(process.execPath));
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
import {realpathSync,writeFileSync} from "node:fs";
writeFileSync("cliRuntime",realpathSync(process.execPath));
const args=process.argv.slice(2);
if (args[0]==="app-server" && args.includes('model_provider="minsky-openai"')
  && args.some(s=>s.includes('env_key="OPENAI_API_KEY"')) && process.env.OPENAI_API_KEY==="fixture"
  && !process.env.MINSKY_DRIVE_FIXTURE_CANARY && !process.env.BUN_OPTIONS && !process.env.CODEX_API_KEY) console.log("verified");
else {process.exit(1);}`;

const fixtureName = "codex-acp";
function markPrivateFixture(root: string) {
  writeFileSync(join(root, ".env"), "MINSKY_DRIVE_FIXTURE_CANARY=loaded\n", {
    flag: "wx",
    mode: 0o600,
  });
}

function installFixture(root: string, program: string, version = "1.8.0", target?: string) {
  const bin = join(root, "node_modules", ".bin");
  const pkg = join(root, "node_modules", "@agentclientprotocol", "codex-acp");
  const dist = join(pkg, "dist");
  const cli = join(root, "node_modules", "@openai", "codex", "bin");
  const entry = join(dist, "index.js");
  for (const dir of [bin, dist, cli]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@agentclientprotocol/codex-acp",
      version,
      bin: { "codex-acp": "dist/index.js" },
      dependencies: { "@openai/codex": "^0.152.0" },
    })
  );
  if (target) symlinkSync(target, entry);
  else writeFileSync(entry, program, { mode: 0o700 });
  writeFileSync(
    join(cli, "../package.json"),
    JSON.stringify({ name: "@openai/codex", version: "0.152.1", bin: { codex: "bin/codex.js" } })
  );
  writeFileSync(join(cli, "codex.js"), fixtureCli, { mode: 0o700 });
  const native = join(cli, "../vendor/test-target/bin");
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, "codex"), "native program", { mode: 0o700 });
  symlinkSync(entry, join(bin, fixtureName));
  return realpathSync(entry);
}

type Acquisition = NonNullable<Parameters<typeof launchPreparedDrive>[2]>;

async function runDrive(cwd: string, operation: string, install: Acquisition["install"]) {
  const deps = { resolve: () => null, install };
  const env = {
    HOME: cwd,
    CODEX_HOME: cwd,
    // The adapter must use the service runtime even when the drive cannot find Bun.
    PATH: cwd,
  };
  const base = {
    registry: new DrivenSessionRegistry(),
    env,
    spawnFn: spawnAcpAgent,
    getOpenAiApiKey: () => "fixture",
    mcpConfig: null,
  };
  const route = {
    cwd,
    transportId: "acp",
    authMode: "api-key" as const,
    harnessKind: "codex",
    permissionMode: "default" as const,
  };
  return operation === "new"
    ? launchPreparedDrive(startDrivenSession, { ...base, ...route }, deps)
    : launchPreparedDrive(
        resumeDrivenSession,
        {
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
        },
        deps
      );
}

test.each(["new", "resume"])(
  "API %s resolves outside the workspace without credentials before using the selected entry",
  async (operation) => {
    const cwd = mkdtempSync(join(tmpdir(), "drive-runner-"));
    const outcome = join(cwd, "outcome");
    let resolutionRoot = "";
    let selectedEntry = "";
    try {
      markPrivateFixture(cwd);
      // A workspace-local package with the expected suffix, name and version is not trusted.
      installFixture(cwd, "#!/usr/bin/env bun\\nprocess.exit(1);");
      const { record, ready: publication } = await runDrive(
        cwd,
        operation,
        async (runtime, args, { cwd: root, env }) => {
          resolutionRoot = realpathSync(root);
          expect(resolutionRoot.startsWith(realpathSync(cwd))).toBe(false);
          expect(statSync(root).mode & 0o777).toBe(0o700);
          expect(env.HOME).toBe(root);
          expect("OPENAI_API_KEY" in env).toBe(false);
          expect("CODEX_HOME" in env).toBe(false);
          expect(args).toEqual([
            "install",
            "--no-env-file",
            "--ignore-scripts",
            "--backend=copyfile",
          ]);
          expect(readFileSync(join(root, "package.json"), "utf8")).toContain(
            '"@agentclientprotocol/codex-acp":"1.8.0"'
          );
          // Exercise the exact clean environment with a harmless executable. Never run an install.
          markPrivateFixture(root);
          const probe = Bun.spawnSync(
            [
              runtime,
              "--no-install",
              "--no-env-file",
              "-e",
              'process.exit("OPENAI_API_KEY" in process.env || "CODEX_HOME" in process.env || process.env.MINSKY_DRIVE_FIXTURE_CANARY ? 1 : 0)',
            ],
            { cwd: root, env, timeout: 3000 }
          );
          expect(probe.exitCode).toBe(0);
          selectedEntry = installFixture(root, fixtureAdapter);
          return 0;
        }
      );
      expect(resolutionRoot).not.toBe("");
      expect(record.unrecoverableReason).toBeFalsy();
      const exit = new Promise<void>((resolve) => record.proc.on("exit", () => resolve()));
      try {
        const ready = await record.transport.readyForReplay?.(record.proc);
        expect(existsSync(outcome) ? readFileSync(outcome, "utf8") : "absent").toBe(
          `verified initialize authentication/status session/${operation}`
        );
        expect(readFileSync(join(cwd, "actualEntry"), "utf8")).toBe(selectedEntry);
        for (const file of ["adapterRuntime", "cliRuntime"]) {
          expect(readFileSync(join(cwd, file), "utf8")).toBe(realpathSync(codexRuntime()));
        }
        expect(ready).toBe(true);
        if (operation === "resume") {
          expect(record.status).toBe("reconnecting");
          expect(record.driverGeneration).toBe(1);
          const resumed = await publication;
          // Was "spawned". Events held back during the resume now follow its publication.
          expect(resumed?.status).toBe("running");
          expect(resumed?.driverGeneration).toBe(2);
          expect(resumed?.proc).toBe(record.proc);
        }
        expect(record.harnessSessionId).toBe("saved");
        expect(record.authMode).toBe("api-key");
        expect(existsSync(selectedEntry)).toBe(true);
      } finally {
        if (record.transport.isAlive(record.proc)) {
          stopDrivenSession(record, { graceMs: 200 });
          await exit;
        }
      }
      expect(existsSync(resolutionRoot)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
);

test.each(["new", "resume"])("API %s fails closed on invalid acquisition", async (operation) => {
  const cwd = mkdtempSync(join(tmpdir(), "drive-invalid-"));
  try {
    const workspaceEntry = installFixture(cwd, "#!/usr/bin/env bun\\nprocess.exit(1);");
    for (const failure of ["installer", "workspace-link", "wrong-version"]) {
      let root = "";
      const { record } = await runDrive(cwd, operation, async (_runtime, _args, opts) => {
        root = opts.cwd;
        if (failure === "installer") return 1;
        installFixture(
          root,
          fixtureAdapter,
          failure === "wrong-version" ? "0.0.0" : "1.8.0",
          failure === "workspace-link" ? workspaceEntry : undefined
        );
        return 0;
      });
      expect(root).not.toBe("");
      expect(record.status).toBe("unrecoverable");
      expect(record.unrecoverableReason).toMatch(/pinned Codex adapter.*registry/);
      expect(existsSync(root)).toBe(false);
      expect(existsSync(join(cwd, "outcome"))).toBe(false);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("an unusable service temp path returns a safe persisted resume failure without a child", () => {
  const root = mkdtempSync(join(tmpdir(), "drive temp "));
  try {
    // Keep the service TMPDIR and synthetic home private to this test process.
    const script = `
      import "reflect-metadata";
      import { orchestrateDrivenSessionResume } from "./src/cockpit/driven-session-launch";
      import { DrivenSessionRegistry } from "./src/cockpit/driven-session-host";
      import { createCodexLauncher } from "./src/cockpit/codex-drive-launch";
      const registry = new DrivenSessionRegistry();
      let starts = 0;
      let saves = 0;
      const result = await orchestrateDrivenSessionResume("prior", {
        getDb: async () => ({}),
        getPersisted: async () => ({
          localId:"prior", harnessSessionId:"saved", harnessKind:"codex", transportId:"acp",
          authMode:"subscription", cwd:process.env.HOME, permissionMode:"default",
          driverGeneration:3, startedAt:new Date(), status:"reconnecting"
        }),
        withResumeLock: async (_,__,run) => ({acquired:true,result:await run()}),
        onStateChange: () => { saves++; },
        registry,
        spawnFn: (runtime,args) => {
          const launcher = createCodexLauncher(runtime,args,process.execPath,false);
          launcher.close();
          starts++;
          throw Error("unexpected spawn");
        }
      });
      // Was a registered terminal record. A corrected TMPDIR must allow another attempt.
      if(result.outcome!=="unrecoverable" || !/TMPDIR.*spaces/.test(result.reason)
        || result.reason.includes(process.env.HOME) || starts!==0
        || !result.retryable || registry.get("prior")?.status!=="reconnecting" || saves!==0)process.exit(1);
      console.log("verified launcher refusal");
    `;
    const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", script], {
      env: { HOME: root, CODEX_HOME: root, TMPDIR: root, PATH: dirname(process.execPath) },
      timeout: 10000,
    });
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString()).toContain("verified launcher refusal");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
