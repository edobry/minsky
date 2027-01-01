/* eslint-disable custom/no-real-fs-in-tests -- Exercise package and executable ownership on private test-only paths. */
import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  chmodSync,
  chownSync,
  readFileSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  codexAdapterArgs,
  createCodexLauncher,
  resolveInstalledAdapter,
  launchPreparedDrive,
  prepareCodexDrive,
} from "./codex-drive-launch";
import {
  DrivenSessionRegistry,
  startDrivenSession,
  resumeDrivenSession,
} from "./driven-session-host";

interface Versions {
  adapter?: string;
  range?: string;
  cli?: string;
}

function candidate(base: string, cliTarget?: string, versions: Versions = {}) {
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
      version: versions.adapter ?? "1.8.0",
      bin: { "codex-acp": "dist/index.js" },
      dependencies: { "@openai/codex": versions.range ?? "^0.152.0" },
    })
  );
  writeFileSync(
    join(cli, "package.json"),
    JSON.stringify({
      name: "@openai/codex",
      version: versions.cli ?? "0.152.1",
      bin: { codex: "bin/codex.js" },
    })
  );
  writeFileSync(entry, "throw Error('unexpected entry')", { mode: 0o700 });
  const native = join(cli, "vendor/test-target/bin/codex");
  mkdirSync(dirname(native), { recursive: true });
  writeFileSync(native, "native program", { mode: 0o700 });
  if (cliTarget) symlinkSync(cliTarget, program);
  else writeFileSync(program, "throw Error('unexpected CLI')", { mode: 0o700 });
  return { entry, program, native };
}

const FOREIGN = /does not belong to Minsky.*PATH/;
const VERSION = /not the supported version.*codex-acp@1\.8\.0/;
const CLI_VERSION = /Codex CLI.*version.*\^0\.152\.0.*Reinstall/;
const WRITABLE = /Other accounts can write.*chmod/;
const INCOMPLETE = /incomplete.*Reinstall/;
type Fixture = ReturnType<typeof candidate>;
/** Each defect with the one message that names its cause. */
const DEFECTS: {
  name: string;
  message: RegExp;
  versions?: Versions;
  spoil?: (f: Fixture) => void;
}[] = [
  { name: "foreign", message: FOREIGN },
  { name: "redirect", message: /Codex CLI.*outside/ },
  { name: "newer adapter", message: VERSION, versions: { adapter: "1.9.0" } },
  { name: "other range", message: VERSION, versions: { range: "^0.153.0" } },
  { name: "other CLI", message: CLI_VERSION, versions: { cli: "0.153.0" } },
  {
    name: "writable file",
    message: WRITABLE,
    spoil: ({ program }) => chmodSync(program, 0o722),
  },
  {
    name: "writable folder",
    message: WRITABLE,
    spoil: ({ entry }) => chmodSync(dirname(entry), 0o775),
  },
  {
    name: "writable native program",
    message: WRITABLE,
    spoil: ({ native }) => chmodSync(native, 0o722),
  },
  { name: "missing native program", message: INCOMPLETE, spoil: ({ native }) => rmSync(native) },
  { name: "missing CLI", message: INCOMPLETE, spoil: ({ program }) => rmSync(program) },
  {
    name: "broken manifest",
    message: INCOMPLETE,
    spoil: ({ entry }) => writeFileSync(join(dirname(dirname(entry)), "package.json"), "{"),
  },
];

test.each(["local", "PATH"] as const)(
  "refuse unsafe %s selections before credentials or spawn, each with its own reason",
  async (source) => {
    for (const { name: defect, message, versions, spoil } of DEFECTS) {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "drive-installation-")));
      try {
        const cwd = join(base, "drive");
        mkdirSync(cwd);
        const service = join(base, "service");
        const other = candidate(join(base, "other-project"));
        const local = candidate(
          service,
          defect === "redirect" ? other.program : undefined,
          versions
        );
        spoil?.(local);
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
            expect({ defect, reason: record.unrecoverableReason }).toEqual({
              defect,
              reason: expect.stringMatching(message),
            });
            expect(record.unrecoverableReason).not.toContain(base);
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

test("files of another account are refused as such", () => {
  const service = realpathSync(mkdtempSync(join(tmpdir(), "drive-owner-")));
  try {
    const { entry } = candidate(service);
    const uid = process.getuid?.() ?? 0;
    const find = () => entry;
    // A file of root is accepted for every account. Run as root, as on a cloud machine, the test
    // first gives the file to an account of its own.
    const owner = uid === 0 ? 4321 : uid;
    if (owner !== uid) chownSync(entry, owner, owner);
    expect(() => resolveInstalledAdapter(false, find, find, [service], owner + 1)).toThrow(
      /belong to another account.*Reinstall/
    );
    expect(resolveInstalledAdapter(false, find, find, [service], owner)?.entry).toBe(entry);
  } finally {
    rmSync(service, { recursive: true, force: true });
  }
});

test("loose permissions inside a private folder give nobody access", () => {
  // mkdtemp makes the root 0700. A permissive umask leaves group access on the files below it.
  const service = realpathSync(mkdtempSync(join(tmpdir(), "drive-private-")));
  try {
    const { entry, program } = candidate(service);
    chmodSync(program, 0o775);
    chmodSync(dirname(entry), 0o775);
    const find = () => entry;
    expect(resolveInstalledAdapter(false, find, find, [service])?.cli).toBe(program);
    chmodSync(service, 0o755);
    expect(() => resolveInstalledAdapter(false, find, find, [service])).toThrow(WRITABLE);
  } finally {
    rmSync(service, { recursive: true, force: true });
  }
});

test("a temporary folder inside the drive is refused as such, before an installation", async () => {
  let installs = 0;
  const none = () => null;
  const { adapter } = await prepareCodexDrive(
    { cwd: tmpdir(), harnessKind: "codex" },
    {
      resolve: none,
      install: async () => {
        installs++;
        return 0;
      },
    }
  );
  expect(adapter).toEqual({ reason: expect.stringMatching(/temporary directory.*TMPDIR/) });
  expect(installs).toBe(0);
});

test("the native program can come from the platform's own package", () => {
  const service = realpathSync(mkdtempSync(join(tmpdir(), "drive-platform-")));
  try {
    const { entry, program, native } = candidate(service);
    chmodSync(service, 0o755);
    const platform = join(
      service,
      `node_modules/@openai/codex-${process.platform}-${process.arch}`
    );
    const program2 = join(platform, "vendor/test-target/bin/codex");
    mkdirSync(dirname(program2), { recursive: true });
    writeFileSync(join(platform, "package.json"), "{}");
    writeFileSync(program2, "native program", { mode: 0o700 });
    rmSync(native);
    const find = () => entry;
    expect(resolveInstalledAdapter(false, find, find, [service])?.cli).toBe(program);
    chmodSync(program2, 0o722);
    expect(() => resolveInstalledAdapter(false, find, find, [service])).toThrow(WRITABLE);
  } finally {
    rmSync(service, { recursive: true, force: true });
  }
});

test("a drive folder that does not exist leaves no private folder behind", () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "drive-leak-")));
  try {
    const script = `
      const { prepareCodexDrive } = await import(${JSON.stringify(join(import.meta.dir, "codex-drive-launch.ts"))});
      const { adapter } = await prepareCodexDrive(
        { cwd: "/no/such/drive", harnessKind: "codex" },
        { resolve: () => null, install: async () => 0 }
      );
      if (!adapter || !("reason" in adapter)) process.exit(1);
    `;
    const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { HOME: temporary, TMPDIR: temporary, PATH: dirname(process.execPath) },
      timeout: 10_000,
    });
    expect(child.exitCode).toBe(0);
    expect(readdirSync(temporary).filter((name) => name.startsWith("minsky-"))).toEqual([]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
