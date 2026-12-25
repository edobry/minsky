import { describe, expect, test } from "bun:test";
import {
  AFTER_DOCKER,
  BACKUPS,
  BEFORE_RECORD,
  LOGINS,
  OLD_IMAGES,
  OWN_NAMES,
  bytes,
  imageName,
  installSteps,
  secretKeys,
} from "./install-steps";
import { main, parse } from "./install";
import { jobRemovalSteps, jobSteps, plist, type Describe } from "./jobs";
import type { Mac } from "./mac";

const HOME = "/private/cluster";
const PROFILE = "test-move";
const IMAGE_ID = `sha256:${"ab12".repeat(16)}`;
const DEPLOYMENT = "Deployment";
const REVIEWER_ENV = "reviewer-env";
const IMAGE_INSPECT = "docker image inspect";
const POLICY = "RestartPolicy.Name";
const KUBELET = "is-enabled kubelet";
const UNIT = "kubelet.service.d";
const POD_READY = "status.conditions";
const CILIUM_SHA = "f7039072dc5b78e038aa6327deb37f6e74f9a0a659b9a2113e9616aab750d46a";

type Answer = string | undefined | ((argv: string[]) => string | undefined);

/** A Mac that only remembers. Commands are matched by a part of their text. */
function fakeMac(answers: [string, Answer][] = [], files: Record<string, string> = {}) {
  const store = new Map(Object.entries(files));
  const acts: { command: string; input?: string }[] = [];
  const answer = (argv: string[]) => {
    const text = argv.join(" ");
    const found = [...answers, ...EMPTY].find(([part]) => text.includes(part))?.[1];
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
const COMPOSE = { [`${import.meta.dir}/backup.compose.yaml`]: "services: {}" };
/** Docker answers with an empty list when there is nothing. */
const EMPTY: [string, Answer][] = [
  ["container ls", ""],
  ["volume ls", ""],
  ["network ls", ""],
  ["docker ps", ""],
  // The private folder is not there yet.
  ["ls -A", ""],
];
const CLUSTER: [string, Answer][] = [
  ["container ls", PROFILE],
  [`{{.Id}} ${PROFILE}`, "node-1"],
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
    [["jobs", "--remove-old-images"], "belongs to install"],
    [["everything"], "Usage:"],
  ])("refuses %p", (argv, reason) => {
    expect(() => parse(argv)).toThrow(reason);
  });
});

describe("preview", () => {
  /** What a preview may call. Anything else has to be looked at before it is added. */
  const LOOKING =
    /^(sh -c if \[ -e "\$0" \]; then ls -A "\$0"; fi|docker (info|stats|ps|exec \S+ (crictl inspecti|sh -c if))|docker \w+ (inspect|ls)|lsof|ls|launchctl print|shasum|kubectl \S+ \S+ (\S+ )?(get|exec))/;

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
    [`A Docker volume named ${PROFILE} exists`, [...roomy, ["docker volume ls", PROFILE]]],
    ["Port 51384 is in use", [...roomy, ["-iTCP:51384", "4711"]]],
    [
      "The cluster needs 8.0",
      [...roomy, ["docker stats", "10GiB / 20GiB\n2.5GiB / 20GiB\n16MiB / 1GiB"]],
    ],
    ["The image pgvector/pgvector:pg17 is not on this Mac", [["MemTotal", "99999999999"]]],
    // A later `remove` could take a folder of the same name for its own.
    ["already holds other files, such as logs", [...roomy, ["ls -A", ".DS_Store\nkeys\nlogs"]]],
  ] as [string, [string, Answer][]][])("%s", (reason, answers) => {
    const { mac, acts } = fakeMac(answers);
    const { code, text } = run(["install", "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain(reason);
    expect(acts).toEqual([]);
  });
});

test("the cluster comes back with Docker only if the node can start its pods by itself", () => {
  const { settings } = parse(["install", ...options]);
  const good = {
    [POLICY]: "true unless-stopped",
    [KUBELET]: "enabled",
    [UNIT]: AFTER_DOCKER.text,
  };
  const done = (change: Partial<typeof good>) =>
    installSteps(fakeMac(Object.entries({ ...good, ...change })).mac, settings)
      .find(({ name }) => name.includes("starts again by itself"))
      ?.done();
  expect(done({})).toBe(true);
  expect(done({ [POLICY]: "true no" })).toBe(false);
  expect(done({ [POLICY]: "false unless-stopped" })).toBe(false);
  expect(done({ [KUBELET]: "disabled" })).toBe(false);
  expect(done({ [UNIT]: "" })).toBe(false);
  // The line must name what the pods look up, and must not grow with every start.
  expect(AFTER_DOCKER.text).toContain("control-plane.minikube.internal");
  expect(AFTER_DOCKER.text).toContain("grep -q");
});

describe("images in the node", () => {
  const { settings } = parse(["install", ...options]);
  const KEPT = "marked so that the node keeps them";
  const RULE = "This restarts the kubelet";
  const CONFIGZ = "proxy/configz";
  const configz = (imageMaximumGCAge: string) =>
    JSON.stringify({ kubeletconfig: { imageMaximumGCAge } });
  const find = (mac: Mac, part: string, removeOldImages = false) =>
    installSteps(mac, { ...settings, removeOldImages }).find(({ name }) => name.includes(part));

  test("a cluster that exists gets the age only when somebody asks for it", () => {
    const { mac } = fakeMac([...CLUSTER, [IMAGE_INSPECT, IMAGE_ID]], RECORD);
    const names = (removeOldImages: boolean) =>
      installSteps(mac, { ...settings, removeOldImages }).map(({ name }) => name);
    const added = names(true).filter((name) => !names(false).includes(name));
    expect(added).toEqual([expect.stringContaining(RULE)]);
    // The images are marked first, and creating the cluster is over.
    expect(names(true).findIndex((name) => name.includes(KEPT))).toBe(
      names(true).indexOf(added[0]) - 1
    );
    expect(find(mac, "reachable only from this Mac")?.done()).toBe(true);
    // A repeated install writes this file again when its text changes, so the age must stay out.
    expect(AFTER_DOCKER.text).not.toContain("GCAge");
    expect(AFTER_DOCKER.path).not.toBe(OLD_IMAGES.path);
  });

  test("a new cluster gets the age before it counts as created", () => {
    const { mac, acts, store } = fakeMac([
      ["shasum", CILIUM_SHA],
      [UNIT, OLD_IMAGES.text],
      [CONFIGZ, configz(OLD_IMAGES.age)],
      ...CLUSTER,
    ]);
    const { act } = mac;
    let recordAtRestart = "";
    mac.act = (argv, input) => {
      if (argv.includes("restart")) recordAtRestart = store.get(`${HOME}/install.json`) ?? "";
      return act(argv, input);
    };
    find(mac, "reachable only from this Mac")?.run();
    const at = (part: string) => acts.findIndex(({ command }) => command.includes(part));
    expect(at("minikube start")).toBeGreaterThan(-1);
    expect(at(OLD_IMAGES.path)).toBeGreaterThan(at("minikube start"));
    expect(at("systemctl restart kubelet")).toBeGreaterThan(at(OLD_IMAGES.path));
    expect(JSON.parse(recordAtRestart).node).toBeUndefined();
    expect(JSON.parse(store.get(`${HOME}/install.json`) ?? "").node).toBe("node-1");
  });

  test("the age counts only when the kubelet itself reports it", () => {
    const done = (unit: Answer, live: Answer) =>
      find(
        fakeMac([
          [UNIT, unit],
          [CONFIGZ, live],
        ]).mac,
        RULE,
        true
      )?.done();
    expect(done(OLD_IMAGES.text, configz(OLD_IMAGES.age))).toBe(true);
    expect(done(OLD_IMAGES.text, configz("0s"))).toBe(false);
    expect(done(OLD_IMAGES.text, undefined)).toBe(false);
    expect(done(undefined, configz(OLD_IMAGES.age))).toBe(false);
  });

  test("an imported image is marked, and one that is there is not loaded again", () => {
    const inNode = new Map([[`docker.io/library/minsky-db:ab12ab12ab12`, false]]);
    const { mac, acts } = fakeMac([
      [IMAGE_INSPECT, IMAGE_ID],
      ["docker image ls", ""],
      ["crictl inspecti", (argv) => inNode.get(argv.at(-1) ?? "")?.toString()],
    ]);
    const { act } = mac;
    mac.act = (argv, input) => {
      if (argv[0] === "/bin/bash") inNode.set(argv.at(-2) ?? "", false);
      if (argv.includes("io.cri-containerd.pinned=pinned"))
        for (const name of inNode.keys()) inNode.set(name, true);
      return act(argv, input);
    };
    const step = find(mac, KEPT);
    expect(step?.done()).toBe(false);
    step?.run();
    expect(step?.done()).toBe(true);
    const loaded = acts.filter(({ command }) => command.startsWith("/bin/bash"));
    expect(loaded.map(({ command }) => /minsky-\w+/.exec(command)?.[0])).toEqual([
      "minsky-reviewer",
      "minsky-ops",
    ]);
    expect(acts.some(({ command }) => command.includes("kubelet"))).toBe(false);
  });
});

test("install never touches a cluster that replaced its own", () => {
  const { mac, acts } = fakeMac(
    [
      ["MemTotal", "99999999999"],
      ["container ls", PROFILE],
      [`{{.Id}} ${PROFILE}`, "another-node"],
    ],
    RECORD
  );
  const { code, text } = run(["install", "--execute"], mac);
  expect(code).toBe(1);
  expect(text).toContain(`The cluster ${PROFILE} is not the one that was created from ${HOME}.`);
  expect(acts).toEqual([]);
});

describe("backup", () => {
  test("never makes a new key beside backups that need the old one", () => {
    const { mac, acts, store } = fakeMac(
      [...CLUSTER, [POD_READY, "True"], ["backup/archive", "7412345"]],
      { ...RECORD, ...COMPOSE, ...LOGIN_FILES }
    );
    const { code, text } = run(["backup", "--execute"], mac);
    expect(code).toBe(1);
    expect(text).toContain("but their key /private/cluster/backup.key is gone");
    expect(acts).toEqual([]);
    expect(store.has(`${HOME}/backup.key`)).toBe(false);
  });

  test("writes a password file that libpq reads, and keeps an existing key", () => {
    const key = "c".repeat(64);
    const { mac, store } = fakeMac(
      [
        ["container ls", `${PROFILE}\n${PROFILE}-backup-backup-1\n${PROFILE}-backup-watch-1`],
        ...CLUSTER,
        [POD_READY, "True"],
        ["{{.State.Running}}", "true"],
      ],
      {
        ...RECORD,
        ...COMPOSE,
        ...LOGIN_FILES,
        [`${HOME}/backup.key`]: key,
        [`${HOME}/clients/minsky_backup/tls.crt`]: "certificate",
        [`${HOME}/backup/state/report.json`]: JSON.stringify({
          backups: [{ name: "a" }],
          tests: { a: { ok: true } },
        }),
        [`${HOME}/backup/state/status.json`]: JSON.stringify({ at: Date.now(), warnings: [] }),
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

test("install can be repeated beside its own cut-off writes", () => {
  const left = "keys\nbackup.key.4711\ncilium.yaml.12\ninstall.json.4711";
  const { mac } = fakeMac([
    ["MemTotal", String(20 * 1024 ** 3)],
    [IMAGE_INSPECT, IMAGE_ID],
    ["ls -A", left],
  ]);
  expect(run(["install"], mac).code).toBe(0);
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

describe("files for the programs on this Mac", () => {
  test("nobody else may read any file of a login", () => {
    const { mac, acts } = fakeMac();
    const [certificates] = installSteps(mac, parse(["install", ...options]).settings);
    certificates.run();
    const folder = `${HOME}/clients/minsky_mcp`;
    const modes = acts.map(({ command }) => command).filter((c) => c.startsWith("chmod 600"));
    expect(modes).toContain(`chmod 600 ${folder}/ca.crt ${folder}/tls.crt ${folder}/tls.key`);
    expect(modes).toHaveLength(LOGINS.length + 1);
  });
});

describe("the private folder", () => {
  test("may hold, before the record, exactly what install writes by then", () => {
    const written = new Set<string>();
    const note = (text: string) => {
      for (const [, name] of text.matchAll(new RegExp(`${HOME}/([\\w.-]+)`, "g")))
        written.add(name);
    };
    const { mac } = fakeMac([["shasum", CILIUM_SHA]]);
    const recorded = new Error("the record is written");
    const watched: Mac = {
      ...mac,
      act: (argv) => {
        // Helm gets these two with its environment, and writes to neither.
        note(argv.filter((part) => !/^(MINIKUBE_HOME|KUBECONFIG)=/.test(part)).join(" "));
        return "";
      },
      write: (path, text) => {
        if (path === `${HOME}/install.json`) throw recorded;
        note(path);
        mac.write(path, text);
      },
    };
    const steps = installSteps(watched, parse(["install", ...options]).settings);
    expect(() => steps.forEach((step) => step.run())).toThrow(recorded);
    // Backups of an earlier installation stay, and the Finder adds its own file.
    expect([...BEFORE_RECORD].sort()).toEqual(
      [...new Set([...written, ...BACKUPS, ".DS_Store"])].sort()
    );
  });

  test("is never the user's home folder or one that contains it", () => {
    const home = "/Users/somebody";
    for (const command of [["remove"], ["install"], ["database", "--from", "old-db"]])
      for (const folder of [home, `${home}/`, `${home}/a/..`, "/Users", "/"])
        expect(() => parse([...command, "--home", folder], home)).toThrow("holds your own files");
    expect(parse(["remove", "--home", `${home}/cluster`], home).settings.home).toEndWith("cluster");
  });

  test("every name that any of these commands writes into it is on the list", async () => {
    // From the source itself: a new name that is missing on the list would stay behind.
    const files = [
      "install-steps",
      "install-data",
      "jobs",
      "backup-alarm",
      "gitops-alarm",
      "disk-alarm",
      "deploy",
    ];
    const read = (name: string) => Bun.file(`${import.meta.dir}/${name}.ts`).text();
    const source = (await Promise.all(files.map(read))).join("\n");
    const written = [
      ...source.matchAll(/\$\{(?:target\.)?home\}\/([\w.-]+)/g),
      ...source.matchAll(/join\(home, "([\w.-]+)"/g),
    ].map(([, name]) => name);
    for (const name of ["alarm", "helm", "logs", "deploy-", "old-database.json"])
      expect(written).toContain(name);
    const known = [...OWN_NAMES, ...BACKUPS];
    for (const name of new Set(written))
      expect([
        name,
        known.some((one) => one === name || (/-$/.test(name) && one.startsWith(name))),
      ]).toEqual([name, true]);
    expect(OWN_NAMES.at(-1)).toBe("install.json");
  });
});

describe("the Claude program", () => {
  function fetching(said: string, phase = "Succeeded") {
    const { mac, acts } = fakeMac([
      [IMAGE_INSPECT, IMAGE_ID],
      ["logs claude-program", said],
      ["get pod/claude-program", phase],
    ]);
    const step = installSteps(mac, parse(["install", ...options]).settings).at(-1);
    return { step, mac, acts };
  }
  const gone = "delete pod/claude-program";

  test("is fetched by the Reviewer's own first container, without any secret", () => {
    const { step, acts } = fetching('{"event":"claude_program.installed"}');
    expect(step?.name).toContain("Claude program");
    step?.run();
    const pod = JSON.parse(acts.find(({ command }) => command.includes("create"))?.input ?? "");
    // The network rules choose pods by this label.
    expect(pod.metadata.labels).toEqual({ app: "reviewer" });
    expect(pod.spec.initContainers).toBeUndefined();
    expect(pod.spec.containers.map(({ name }: { name: string }) => name)).toEqual(["prepare"]);
    expect(pod.spec.restartPolicy).toBe("Never");
    // The Service of the public address chooses by that label too, but only among ready pods.
    expect(pod.spec.containers[0].readinessProbe).toEqual({ exec: { command: ["false"] } });
    const volumes = pod.spec.volumes.map(({ name }: { name: string }) => name).sort();
    expect(volumes).toEqual(["claude", "tmp"]);
    expect(JSON.stringify(pod)).not.toMatch(/secret/i);
    // Its label is the Reviewer's, so it must not stay.
    expect(acts.at(-1)?.command).toContain(gone);
  });

  test.each([
    ["The download failed.", '{"event":"claude_program.failed"}', "Succeeded"],
    ["The pod for the download failed,", "", "Failed"],
  ])("says at once: %s And leaves no pod", (message, said, phase) => {
    const { step, acts } = fetching(said, phase);
    expect(() => step?.run()).toThrow(message);
    expect(() => step?.run()).toThrow("Repeat this command.");
    expect(acts.at(-1)?.command).toContain(gone);
  });

  test("is not fetched again, and is looked for on the volume that the pod uses", () => {
    const paths: string[] = [];
    const look = (there: string | undefined) => {
      const { mac } = fakeMac([
        [IMAGE_INSPECT, IMAGE_ID],
        ["test -f", (argv) => (paths.push(argv.at(-1) ?? ""), there)],
        ["get pod claude-program", ""],
      ]);
      return installSteps(mac, parse(["install", ...options]).settings).at(-1);
    };
    expect(look("")?.done()).toBe(true);
    expect(look(undefined)?.done()).toBe(false);
    const { step, acts } = fetching('{"event":"claude_program.installed"}');
    step?.run();
    const pod = JSON.parse(acts.find(({ command }) => command.includes("create"))?.input ?? "");
    const claude = pod.spec.volumes.find(({ name }: { name: string }) => name === "claude");
    expect(paths[0]).toEndWith(`/${claude.persistentVolumeClaim.claimName}/claude`);
  });

  test("removes the pod of an installation that was cut off, without a second download", () => {
    let pod: string | undefined = "pod/claude-program";
    const { mac, acts } = fakeMac([
      [IMAGE_INSPECT, IMAGE_ID],
      ["test -f", ""],
      ["get pod claude-program", () => pod],
    ]);
    const step = installSteps(mac, parse(["install", ...options]).settings).at(-1);
    expect(step?.done()).toBe(false);
    step?.run();
    expect(acts.map(({ command }) => command.includes(gone))).toEqual([true]);
    pod = "";
    expect(step?.done()).toBe(true);
    // No answer does not mean that it is gone.
    pod = undefined;
    expect(step?.done()).toBe(false);
  });

  test("leaves no pod when something breaks in between", () => {
    const { step, mac, acts } = fetching("");
    const { act } = mac;
    mac.act = (argv, input) => {
      act(argv, input);
      if (argv.includes("create")) throw Error("kubectl failed");
      return "";
    };
    expect(() => step?.run()).toThrow("kubectl failed");
    expect(acts.at(-1)?.command).toContain(gone);
  });
});

describe("options of a rehearsal", () => {
  const start = (...more: string[]) => parse(["start", "reviewer", "--home", HOME, ...more]);
  const other = ["--profile", PROFILE, "--state", "/private/state"];

  test("a wrong port cannot switch off the look at this Mac", () => {
    for (const port of ["3000x", "", "0", "70000"])
      expect(() => start(...other, "--mac-port", port)).toThrow("--mac-port must be");
    expect(start(...other, "--mac-port", "53000").macPort).toBe(53000);
  });

  test("the live cluster takes none of them, a rehearsal needs both", () => {
    expect(() => start("--mac-port", "53000")).toThrow("are for rehearsals");
    expect(() => start("--state", "/private/state")).toThrow("are for rehearsals");
    expect(() => start(...other)).toThrow("needs --state and --mac-port");
    expect(() => start("--profile", PROFILE, "--mac-port", "53000")).toThrow("needs --state");
    const live = start();
    expect(live.macPort).toBeUndefined();
    expect(live.state).toEndWith("/.local/state/minsky");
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
    expect(bytes("16.4GB")).toBeCloseTo(16.4e9);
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
