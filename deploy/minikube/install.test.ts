import { describe, expect, test } from "bun:test";
import { COPY, isProtected } from "./install-data";
import { LOGINS, bytes, imageName, secretKeys } from "./install-steps";
import { main, parse } from "./install";
import { jobRemovalSteps, jobSteps, plist, type Describe } from "./jobs";
import type { Mac } from "./mac";

const HOME = "/private/cluster";
const PROFILE = "test-move";
const OLD = "old-pg";
const IMAGE_ID = `sha256:${"ab12".repeat(16)}`;
const DEPLOYMENT = "Deployment";
const REVIEWER_ENV = "reviewer-env";
const IMAGE_INSPECT = "docker image inspect";
const POD_READY = "status.conditions";
const HOLDS_DATA = "pgdata ]; then echo yes";

type Answer = string | undefined | ((argv: string[]) => string | undefined);

/** A Mac that only remembers. Commands are matched by a part of their text. */
function fakeMac(answers: [string, Answer][] = [], files: Record<string, string> = {}) {
  const store = new Map(Object.entries(files));
  const acts: { command: string; input?: string }[] = [];
  const answer = (argv: string[]) => {
    const text = argv.join(" ");
    const found = answers.find(([part]) => text.includes(part))?.[1];
    return typeof found === "function" ? found(argv) : found;
  };
  const mac: Mac = {
    read: answer,
    file: (path) => store.get(path),
    act: (argv, input) => {
      acts.push({ command: argv.join(" "), input });
      return "";
    },
    write: (path, text) => {
      store.set(path, text);
    },
    erase: (path) => {
      for (const key of store.keys())
        if (key === path || key.startsWith(`${path}/`)) store.delete(key);
    },
  };
  return { mac, acts, store };
}

const options = ["--home", HOME, "--profile", PROFILE, "--port", "51382"];
function run(argv: string[], mac: Mac) {
  const lines: string[] = [];
  const code = main(
    [...argv, ...options],
    (line) => lines.push(line),
    () => mac
  );
  return { code, text: lines.join("\n") };
}

const RECORD = {
  [`${HOME}/install.json`]: JSON.stringify({ profile: PROFILE, port: 51382, node: "node-1" }),
};
const LOGIN_FILES = Object.fromEntries(
  LOGINS.map((login, i) => [
    `${HOME}/clients/${login}/pass`,
    i.toString(16).padStart(2, "0").repeat(24),
  ])
);
const RIGHTS = { [`${import.meta.dir}/logins.sql`]: "SELECT 'rights';" };
const COMPOSE = { [`${import.meta.dir}/backup.compose.yaml`]: "services: {}" };
const CLUSTER: [string, Answer] = [`{{.Id}} ${PROFILE}`, "node-1"];
const NO_DATA: [string, Answer] = [HOLDS_DATA, "no"];
const WITH_DATA: [string, Answer] = [HOLDS_DATA, "yes"];
const oldContainer = (isRunning: boolean): [string, Answer][] => [
  [`{{.State.Running}} ${OLD}`, String(isRunning)],
  [".Mounts", "old-volume"],
  ["PortBindings", "55432"],
  [`{{.Image}} ${OLD}`, IMAGE_ID],
  [IMAGE_INSPECT, IMAGE_ID],
];

describe("command line", () => {
  test("uses the agreed profile, port and folder", () => {
    const { settings, execute } = parse(["install"], "/Users/someone");
    expect(execute).toBe(false);
    expect(settings.home).toBe("/Users/someone/.local/share/minsky/cluster");
    expect(settings.profile).toBe("local-minsky");
    expect(settings.port).toBe(51282);
  });

  test.each([
    [["install", "--profile", "minikube"], "not allowed"],
    [["install", "--profile", "minsky-audit-pg"], "not allowed"],
    [["install", "--home", "relative"], "absolute path"],
    [["install", "--port", "80"], "--port must be"],
    [["database"], "database needs --from"],
    [["handback", "--from", "x1"], "handback needs --to"],
    [["everything"], "Usage:"],
  ])("refuses %p", (argv, reason) => {
    expect(() => parse(argv)).toThrow(reason);
  });
});

describe("preview", () => {
  /** What a preview may call. Anything else has to be looked at before it is added. */
  const LOOKING =
    /^(docker (info|stats|ps|exec \S+ (crictl inspecti|sh -c if))|docker \w+ inspect|lsof|ls|launchctl print|shasum|kubectl \S+ \S+ (\S+ )?(get|exec))/;

  test.each([
    ["install", "Nothing was changed."],
    ["remove", "Nothing to do."],
  ])("%s on an empty Mac only looks", (command, last) => {
    const looked: string[] = [];
    const { mac, acts, store } = fakeMac([
      ["MemTotal", String(20 * 1024 ** 3)],
      [IMAGE_INSPECT, IMAGE_ID],
    ]);
    const watched: Mac = {
      ...mac,
      read: (argv, input) => {
        looked.push(argv.join(" "));
        return mac.read(argv, input);
      },
    };
    const { code, text } = run([command], watched);
    expect(code).toBe(0);
    expect(text).toContain(last);
    expect(acts).toEqual([]);
    expect(store.size).toBe(0);
    expect(looked.filter((line) => !LOOKING.test(line))).toEqual([]);
  });
});

describe("install refuses", () => {
  const roomy: [string, Answer][] = [
    ["MemTotal", String(20 * 1024 ** 3)],
    [IMAGE_INSPECT, IMAGE_ID],
  ];
  test.each([
    ["Docker is not running", []],
    [`A Docker volume named ${PROFILE} exists`, [...roomy, ["docker volume inspect", PROFILE]]],
    ["Port 51383 is in use", [...roomy, ["-iTCP:51383", "4711"]]],
    [
      "The cluster needs 8.0",
      [...roomy, ["docker stats", "10GiB / 20GiB\n2.5GiB / 20GiB\n16MiB / 1GiB"]],
    ],
    ["The image pgvector/pgvector:pg17 is not on this Mac", [["MemTotal", "99999999999"]]],
  ] as [string, [string, Answer][]][])("%s", (reason, answers) => {
    const { mac, acts } = fakeMac(answers);
    const { code, text } = run(["install", "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain(reason);
    expect(acts).toEqual([]);
  });
});

test("install never touches a cluster that replaced its own", () => {
  const { mac, acts } = fakeMac(
    [
      ["MemTotal", "99999999999"],
      [`{{.Id}} ${PROFILE}`, "another-node"],
    ],
    RECORD
  );
  const { code, text } = run(["install", "--execute"], mac);
  expect(code).toBe(1);
  expect(text).toContain(`The cluster ${PROFILE} is not the one that was created from ${HOME}.`);
  expect(acts).toEqual([]);
});

describe("database", () => {
  test("never copies a database that is still running", () => {
    const { mac, acts } = fakeMac([CLUSTER, NO_DATA, ...oldContainer(true)], {
      ...RECORD,
      ...RIGHTS,
    });
    const { code, text } = run(["database", "--from", OLD, "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain(`${OLD} is still running. Stop it first.`);
    expect(acts).toEqual([]);
  });

  test("never writes over a database in the cluster", () => {
    const { mac, acts } = fakeMac([CLUSTER, WITH_DATA, ...oldContainer(false)], {
      ...RECORD,
      ...RIGHTS,
    });
    const { code, text } = run(["database", "--from", OLD, "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain("The cluster already holds a database.");
    expect(acts).toEqual([]);
  });

  test("copies, retires the old container, starts and then sets the passwords", () => {
    let copied = false;
    let renamed = false;
    let closed = false;
    let started = false;
    let mark = "";
    const { mac, acts, store } = fakeMac(
      [
        CLUSTER,
        [HOLDS_DATA, () => (copied ? "yes" : "no")],
        [`{{.State.Running}} ${OLD}-closed`, () => (closed ? "true" : undefined)],
        [`--format=yes ${OLD}-closed`, undefined],
        [`--format=yes ${OLD}`, () => (renamed ? undefined : OLD)],
        ...oldContainer(false),
        [".spec.replicas", () => (started ? "1" : "0")],
        [POD_READY, "True"],
        ["psql", () => mark],
      ],
      { ...RECORD, ...RIGHTS, ...LOGIN_FILES }
    );
    const act = mac.act;
    mac.act = (argv, input) => {
      const text = argv.join(" ");
      copied ||= text.includes("cp -a");
      renamed ||= text.includes("docker rename");
      closed ||= text.includes(`--name=${OLD}-closed`);
      started ||= text.includes("--replicas=1");
      mark = /IS '([0-9a-f]{64})'/.exec(input ?? "")?.[1] ?? mark;
      return act(argv, input);
    };
    expect(run(["database", "--from", OLD, "--execute"], mac).code).toBe(0);

    const order = acts.map(({ command }) => command);
    const at = (part: string) => order.findIndex((command) => command.includes(part));
    expect(at("cp -a")).toBe(0);
    expect(at(`docker rename ${OLD} ${OLD}-before-minikube`)).toBeGreaterThan(0);
    expect(at("--publish=127.0.0.1:55432:5432")).toBeLessThan(at("--replicas=1"));
    expect(order[0]).toContain("--volume=old-volume:/from:ro");
    expect(order[0]).toContain("--network=none");

    const [rights, passwords] = acts.filter(({ command }) => command.includes("psql"));
    expect(rights.input).toBe("SELECT 'rights';");
    for (const login of LOGINS)
      expect(passwords.input).toContain(
        `ALTER ROLE ${login} PASSWORD '${store.get(`${HOME}/clients/${login}/pass`)}'`
      );
    // Everyone on this Mac can list processes with their arguments.
    const secrets = LOGINS.map((login) => store.get(`${HOME}/clients/${login}/pass`) ?? "");
    expect(order.filter((command) => secrets.some((s) => command.includes(s)))).toEqual([]);

    const again = run(["database", "--from", OLD, "--execute"], mac);
    expect(again.text).toContain("Nothing to do.");
  });

  test("proves the copy before PostgreSQL can find it", () => {
    const at = (part: string) => COPY.indexOf(part);
    expect(at("shut down")).toBeLessThan(at("cp -a"));
    expect(at("diff -r")).toBeGreaterThan(at("cp -a"));
    expect(at("cmp <(")).toBeGreaterThan(at("cp -a"));
    expect(at("mv -T")).toBeGreaterThan(at("cmp <("));
    expect(Bun.spawnSync(["bash", "-n", "-c", COPY]).exitCode).toBe(0);
  });
});

describe("backup", () => {
  const state = (at: number, ok = true, warnings: string[] = []) => ({
    [`${HOME}/backup/state/report.json`]: JSON.stringify({
      backups: [{ name: "old" }, { name: "new" }],
      tests: { old: { ok: true }, new: { ok } },
    }),
    [`${HOME}/backup/state/status.json`]: JSON.stringify({ at, warnings }),
  });

  test("counts as protected only with a tested backup, no warning and a fresh status", () => {
    const now = 1_000_000_000;
    const check = (files: Record<string, string>) =>
      isProtected(fakeMac([], files).mac, `${HOME}/backup`, now);
    expect(check(state(now))).toBe(true);
    expect(check({})).toBe(false);
    expect(check(state(now, false))).toBe(false);
    expect(check(state(now, true, ["The backup is behind."]))).toBe(false);
    expect(check(state(now - 3 * 60_000))).toBe(false);
    const { [`${HOME}/backup/state/report.json`]: _, ...onlyStatus } = state(now);
    expect(check(onlyStatus)).toBe(false);
  });

  test("writes a password file that libpq reads, and keeps an existing key", () => {
    const key = "c".repeat(64);
    const { mac, store } = fakeMac(
      [
        CLUSTER,
        [POD_READY, "True"],
        ["com.docker.compose", "a\nb"],
        ["{{.State.Running}}", "true"],
      ],
      {
        ...RECORD,
        ...COMPOSE,
        ...LOGIN_FILES,
        [`${HOME}/backup.key`]: key,
        [`${HOME}/clients/minsky_backup/tls.crt`]: "certificate",
        ...state(Date.now()),
      }
    );
    expect(run(["backup", "--execute"], mac).code).toBe(0);
    const password = store.get(`${HOME}/clients/minsky_backup/pass`);
    expect(store.get(`${HOME}/backup/client/pass`)).toBe(
      `postgres.local-minsky.svc.cluster.local:51382:*:minsky_backup:${password}\n`
    );
    expect(store.get(`${HOME}/backup/compose.yaml`)).toContain('PGPORT: "51382"');
    expect(store.get(`${HOME}/backup.key`)).toBe(key);
  });
});

describe("handback", () => {
  const OLD_FILE = {
    [`${HOME}/old-database.json`]: JSON.stringify({
      ...{ container: OLD, retired: `${OLD}-before-minikube` },
      ...{ volume: "old-volume", port: "55432", image: IMAGE_ID },
    }),
  };
  test("refuses while a service in the cluster still runs, and never reuses a container", () => {
    const { mac, acts } = fakeMac(
      [
        CLUSTER,
        WITH_DATA,
        ["docker container inspect --format={{index .Config.Labels", ""],
        [".spec.replicas", "1"],
      ],
      { ...RECORD, ...OLD_FILE }
    );
    const { code, text } = run(["handback", "--to", "other-pg", "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain("A Docker container named other-pg exists already.");
    const free = fakeMac([CLUSTER, WITH_DATA, [".spec.replicas", "1"]], { ...RECORD, ...OLD_FILE });
    expect(run(["handback", "--to", "new-pg", "--execute"], free.mac).text).toContain(
      "reviewer still runs in the cluster."
    );
    expect([...acts, ...free.acts]).toEqual([]);
  });

  test("notices a connected program before it stops anything", () => {
    const { mac, acts } = fakeMac(
      [CLUSTER, WITH_DATA, [".spec.replicas", "0"], [POD_READY, "True"], ["psql", "minsky_cli"]],
      { ...RECORD, ...OLD_FILE }
    );
    const { code, text } = run(["handback", "--to", "new-pg", "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain("Still connected: minsky_cli.");
    expect(acts).toEqual([]);
  });

  test("leaves the cluster free for another move", () => {
    const handed = { ...JSON.parse(Object.values(OLD_FILE)[0]), handedTo: "new-pg" };
    const files = { ...RECORD, ...RIGHTS, [`${HOME}/old-database.json`]: JSON.stringify(handed) };
    const { mac } = fakeMac([CLUSTER, NO_DATA, ...oldContainer(false)], files);
    const { code, text } = run(["database", "--from", OLD], mac);
    expect(code).toBe(0);
    expect(text).toContain(`to do         Copy the database of ${OLD}`);
    expect(run(["handback", "--to", "third-pg"], mac).text).toContain(
      "already handed its database to new-pg"
    );
  });
});

describe("remove", () => {
  test("leaves a cluster alone that it did not create", () => {
    const { mac, acts } = fakeMac([CLUSTER]);
    const { code, text } = run(["remove", "--with-database", "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain(`${PROFILE} was not created from ${HOME}. It stays.`);
    expect(acts).toEqual([]);
  });

  test("keeps a database unless told otherwise, also when it cannot look", () => {
    for (const answer of [WITH_DATA, ["nothing", undefined] as [string, Answer]]) {
      const { mac, acts } = fakeMac([CLUSTER, answer], RECORD);
      const { code, text } = run(["remove", "--execute"], mac);
      expect(code).toBe(1);
      expect(text).toContain("add --with-database to delete it");
      expect(acts).toEqual([]);
    }
  });

  test("keeps the backups and their key", () => {
    let there = true;
    let named = true;
    const { mac, acts, store } = fakeMac(
      [
        [`{{.Id}} ${PROFILE}`, () => (there ? "node-1" : undefined)],
        [`--format=yes ${PROFILE}`, () => (there ? "yes" : undefined)],
        ["image inspect --format=yes", () => (named ? "yes" : undefined)],
        ["backup/archive", "7412345"],
        ["ls -A", () => [...new Set([...store.keys()].map((k) => k.split("/")[3]))].join("\n")],
      ],
      {
        ...RECORD,
        ...LOGIN_FILES,
        [`${HOME}/images`]: "minsky-ops:ab12\nminsky-db:cd34",
        [`${HOME}/backup.key`]: "key",
        [`${HOME}/backup/archive/x`]: "saved",
      }
    );
    const act = mac.act;
    mac.act = (argv, input) => {
      if (argv.includes("delete")) there = false;
      if (argv.includes("rm")) named = false;
      return act(argv, input);
    };
    expect(run(["remove", "--with-database", "--execute"], mac).code).toBe(0);
    expect(acts.map(({ command }) => command)).toEqual([
      expect.stringContaining(`MINIKUBE_HOME=${HOME}/minikube`),
      "docker image rm minsky-ops:ab12 minsky-db:cd34",
    ]);
    expect([...store.keys()]).toEqual([`${HOME}/backup.key`, `${HOME}/backup/archive/x`]);
  });
});

describe("Mac jobs", () => {
  const { settings } = parse(["jobs", ...options]);
  const bridge: Describe = () => ({
    label: "dev.minsky.bridge",
    program: ["/opt/bun", "/repo/bridge.ts", "a<b & c"],
    keepAlive: true,
  });

  test("run at normal speed, take their children with them and survive a login", () => {
    const text = plist("dev.minsky.bridge.x", bridge(settings), HOME);
    expect(text).toContain("<key>ProcessType</key><string>Interactive</string>");
    expect(text).toContain("<key>AbandonProcessGroup</key><false/>");
    expect(text).toContain("<key>RunAtLoad</key><true/>");
    expect(text).toContain("<key>KeepAlive</key><true/>");
    expect(text).toContain("<string>a&lt;b &amp; c</string>");
    expect(text).not.toContain("StartInterval");
  });

  test("are installed once and removed completely", () => {
    let loaded = false;
    const { mac, acts, store } = fakeMac([["launchctl print", () => (loaded ? "ok" : undefined)]]);
    const act = mac.act;
    mac.act = (argv, input) => {
      if (argv.includes("bootstrap")) loaded = true;
      if (argv.includes("bootout")) loaded = false;
      return act(argv, input);
    };
    const [install] = jobSteps(mac, settings, [bridge], "/agents");
    install.run();
    expect(install.done()).toBe(true);
    const path = `/agents/dev.minsky.bridge.${PROFILE}.plist`;
    expect([...store.keys()]).toEqual([path]);
    const [remove] = jobRemovalSteps(mac, settings, [bridge], "/agents");
    expect(remove.done()).toBe(false);
    remove.run();
    expect(remove.done()).toBe(true);
    expect(store.size).toBe(0);
    expect(acts.at(-1)?.command).toContain(`dev.minsky.bridge.${PROFILE}`);
  });
});

describe("details", () => {
  test("names an image after its content", () => {
    const { mac } = fakeMac([[IMAGE_INSPECT, IMAGE_ID]]);
    expect(imageName(mac, "ops", "x:y")).toBe("docker.io/library/minsky-ops:ab12ab12ab12");
    expect(imageName(fakeMac().mac, "ops", "x:y")).toBeUndefined();
  });

  test("reads the sizes that Docker prints", () => {
    expect(bytes("1.5GiB")).toBe(1.5 * 1024 ** 3);
    expect(bytes(" 12.21MiB ")).toBeCloseTo(12.21 * 1024 ** 2);
    expect(bytes("")).toBe(0);
  });

  test("finds every secret that the Reviewer's deployment reads", () => {
    const variable = (key: string, optional?: boolean, name = REVIEWER_ENV) => ({
      name: key,
      valueFrom: { secretKeyRef: { name, key, optional } },
    });
    const env = [
      { name: "PORT", value: "1" },
      variable("A"),
      variable("B", true),
      variable("C", false, "other"),
    ];
    const items = [
      { kind: "Service", metadata: { name: "x" } },
      {
        kind: DEPLOYMENT,
        metadata: { name: "reviewer" },
        spec: { template: { spec: { containers: [{ env }] } } },
      },
    ];
    expect(secretKeys(items, REVIEWER_ENV)).toEqual([
      { key: "A", optional: false },
      { key: "B", optional: true },
    ]);
  });
});
