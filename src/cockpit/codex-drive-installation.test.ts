/* eslint-disable custom/no-real-fs-in-tests -- Exercise package and executable ownership on private test-only paths. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  chmodSync,
  readFileSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  codexAdapterArgs,
  createCodexLauncher,
  resolveInstalledAdapter,
  launchPreparedDrive,
} from "./codex-drive-launch";
import {
  DrivenSessionRegistry,
  startDrivenSession,
  resumeDrivenSession,
} from "./driven-session-host";

function candidate(base: string, cliTarget?: string, version = "0.152.1") {
  const pkg = join(base, "node_modules/@agentclientprotocol/codex-acp");
  const cli = join(base, "node_modules/@openai/codex");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  mkdirSync(join(cli, "bin"), { recursive: true });
  const entry = join(pkg, "dist/index.js");
  const program = join(cli, "bin/codex.js");
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@agentclientprotocol/codex-acp",
      version: "1.8.0",
      bin: { "codex-acp": "dist/index.js" },
      dependencies: { "@openai/codex": "^0.152.0" },
    })
  );
  writeFileSync(
    join(cli, "package.json"),
    JSON.stringify({ name: "@openai/codex", version, bin: { codex: "bin/codex.js" } })
  );
  writeFileSync(entry, "throw Error('unexpected entry')", { mode: 0o700 });
  if (cliTarget) symlinkSync(cliTarget, program);
  else writeFileSync(program, "throw Error('unexpected CLI')", { mode: 0o700 });
  return { entry, program };
}

test.each(["local", "PATH"] as const)(
  "refuse unsafe %s selections before credentials or spawn",
  async (source) => {
    for (const defect of ["foreign", "redirect", "incompatible", "writable"]) {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "drive-installation-")));
      try {
        const cwd = join(base, "drive");
        mkdirSync(cwd);
        const service = join(base, "service");
        const other = candidate(join(base, "other-project"));
        const local = candidate(
          service,
          defect === "redirect" ? other.program : undefined,
          defect === "incompatible" ? "0.153.0" : "0.152.1"
        );
        if (defect === "writable") chmodSync(local.program, 0o722);
        const entry = defect === "foreign" ? other.entry : local.entry;
        let reads = 0;
        let starts = 0;
        let installs = 0;
        const deps = {
          resolve: () => entry,
          roots: [service],
          native: source === "PATH",
          install: async () => {
            installs++;
            return 1;
          },
        };
        for (const authMode of ["subscription", "api-key"] as const) {
          for (const operation of ["new", "resume"]) {
            const route = {
              cwd,
              authMode,
              harnessKind: "codex",
              transportId: "acp",
              permissionMode: "default" as const,
            };
            const opts = {
              registry: new DrivenSessionRegistry(),
              env: { HOME: cwd, CODEX_HOME: cwd },
              getOpenAiApiKey: () => {
                reads++;
                return "fixture";
              },
              spawnFn: () => {
                starts++;
                throw Error("unexpected spawn");
              },
              mcpConfig: null,
            };
            const { record } =
              operation === "new"
                ? await launchPreparedDrive(startDrivenSession, { ...opts, ...route }, deps)
                : await launchPreparedDrive(
                    resumeDrivenSession,
                    {
                      ...opts,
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
            expect(record.status).toBe("unrecoverable");
            expect(record.unrecoverableReason).toMatch(/trusted.*Codex/i);
            expect([reads, starts, installs]).toEqual([0, 0, 0]);
          }
        }
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }
  }
);

test.each(["local", "PATH"] as const)(
  "the trusted %s package provides the matching CLI for either billing mode",
  (source) => {
    const service = realpathSync(mkdtempSync(join(tmpdir(), "drive-owned-")));
    try {
      const expected = candidate(service);
      const unexpected = () => {
        throw new Error("unexpected lookup");
      };
      const find = () => expected.entry;
      const native = source === "PATH";
      const selected = resolveInstalledAdapter(
        native,
        native ? unexpected : find,
        native ? find : unexpected,
        [service]
      );
      expect(selected).toEqual({ entry: expected.entry, cli: expected.program });
      if (!selected) throw new Error("missing adapter");
      for (const api of [true, false]) {
        const launch = createCodexLauncher(
          process.execPath,
          codexAdapterArgs(() => selected.entry),
          selected.cli,
          api
        );
        try {
          const program = readFileSync(launch.path, "utf8");
          const interpreter = program.slice(2, program.indexOf("\n"));
          expect(interpreter.startsWith("/")).toBe(true);
          expect(realpathSync(interpreter)).toBe(realpathSync(process.execPath));
          expect(program).toContain(JSON.stringify(expected.program));
          expect(program.includes("OPENAI_API_KEY")).toBe(api);
          expect(program.includes("model_provider=")).toBe(api);
          expect(program).not.toContain("account/login");
        } finally {
          launch.close();
        }
      }
    } finally {
      rmSync(service, { recursive: true, force: true });
    }
  }
);
