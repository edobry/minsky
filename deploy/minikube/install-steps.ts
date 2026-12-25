/** What `install.ts install` sets up, step by step. Each step first looks whether it is done. */
import { keepLiveData } from "./keep-live-data";
import { migration } from "./migration";
import type { Mac } from "./mac";

export const NAMESPACE = "local-minsky";
export const DATABASE_HOST = `postgres.${NAMESPACE}.svc.cluster.local`;
const KUBERNETES = "v1.35.0";
const CILIUM = {
  url: "https://helm.cilium.io/cilium-1.20.6.tgz",
  sha256: "f7039072dc5b78e038aa6327deb37f6e74f9a0a659b9a2113e9616aab750d46a",
  values: [
    "operator.replicas=1",
    "ipam.mode=kubernetes",
    "l7Proxy=true",
    "envoy.enabled=true",
    "kubeProxyReplacement=false",
  ],
  parts: [
    "daemonset/cilium",
    "daemonset/cilium-envoy",
    "deployment/cilium-operator",
    "deployment/coredns",
  ],
};
/** Inside the cluster: the database, the cluster's API and the Reviewer. */
const NODE_PORTS = [31497, 8443, 31498];
/**
 * What `minikube start` does at every start and Docker does not. Docker writes the node's
 * /etc/hosts anew each time, without the name under which the pods find the cluster's API, and
 * Minikube leaves the kubelet switched off. Without both, the container comes back after a
 * restart of Docker or the Mac, but no pod does.
 */
export const AFTER_DOCKER = {
  path: "/etc/systemd/system/kubelet.service.d/20-after-docker.conf",
  text: `[Service]
ExecStartPre=/bin/sh -c 'grep -q " control-plane.minikube.internal$" /etc/hosts || echo "$(hostname -i) control-plane.minikube.internal" >> /etc/hosts'`,
};
/**
 * The names that this command gives to images. They exist only on this Mac: a pod whose image is
 * gone from the node cannot fetch it from anywhere.
 */
const OWN_IMAGES = "docker.io/library/minsky-";
/** Docker prints a name of this registry without it. */
const LIBRARY = "docker.io/library/";
/** A mark is a second name of an image, the first one with this and a random ending behind it. */
const MARK = "-by-";
/** The kubelet removes no image with this mark, whatever its age and however full the disk. */
const PIN = "io.cri-containerd.pinned=pinned";
/**
 * How long an image stays that no pod uses. The kubelet has to run that long without a break. The
 * numbers behind the choice are in INSTALL.md, "Old images in the cluster". After a change, a
 * cluster that exists takes it over with `install --remove-old-images`.
 */
export const OLD_IMAGE_HOURS = 24;
/**
 * Minikube tells the kubelet never to remove an image, so every version of a service would stay.
 * With this, an image that no pod uses goes after {@link OLD_IMAGE_HOURS}. The kubelet forgets
 * the ages when it restarts, so a long time would hardly ever pass on a Mac. Minikube has no
 * option for it, and the file is Minikube's own, so the line is set again before each start of the
 * kubelet. The `-` lets the kubelet start also when that fails.
 */
export const OLD_IMAGES = {
  path: "/etc/systemd/system/kubelet.service.d/30-old-images.conf",
  text: `[Service]
ExecStartPre=-/bin/sed -i "s/^imageMaximumGCAge: .*/imageMaximumGCAge: ${OLD_IMAGE_HOURS}h/" /var/lib/kubelet/config.yaml`,
  /** How the kubelet reports it. */
  age: `${OLD_IMAGE_HOURS}h0m0s`,
};
/** Nobody watches these certificates, so they must not run out one day and stop everything. */
const CERTIFICATE_DAYS = 3650;
const KUBELET_MS = 120_000;
const PIN_MS = 10_000;
const MIB = 1024 ** 2;
export const GIB = 1024 ** 3;

/** Every program has its own login. `logins.sql` creates them and says what each may do. */
export const LOGINS = [
  "minsky_cockpit",
  "minsky_mcp",
  "minsky_native_ops",
  "minsky_native_reviewer",
  "minsky_cli",
  "minsky_reviewer",
  "minsky_ops",
  "minsky_migrate",
  "minsky_backup",
] as const;
export type Login = (typeof LOGINS)[number];
/** `migrate` belongs to the Reviewer's first container, which applies its migrations. */
const APPS = { reviewer: "minsky_reviewer", ops: "minsky_ops", migrate: "minsky_migrate" } as const;
const REVIEWER_ENV = "reviewer-env";
const URL_KEY = "MINSKY_PERSISTENCE_POSTGRES_URL";
const TLS_FILES = ["ca.crt", "tls.crt", "tls.key"];

export type Role = "db" | "reviewer" | "ops";
export interface Settings {
  home: string;
  profile: string;
  /** The database on the Mac's loopback address. The cluster's API and the Reviewer follow. */
  port: number;
  cpus: number;
  memoryMib: number;
  images: Record<Role, string>;
  /** A private folder with one file for each secret of the Reviewer, named like its variable. */
  reviewerSecrets?: string;
  /** Turn on {@link OLD_IMAGES} in a cluster that exists. A new one gets it at its creation. */
  removeOldImages?: boolean;
}
/** What this command created. It never changes or removes anything else. */
export interface Installed {
  profile: string;
  port: number;
  /** The id of its container. Not known yet while the cluster is being created. */
  node?: string;
}
export interface Step {
  name: string;
  done(): boolean;
  run(): void;
}

export interface Plan {
  /** Reasons to stop before the first step. */
  obstacles: string[];
  steps: Step[];
}

export const paths = (home: string) => ({
  record: `${home}/install.json`,
  minikube: `${home}/minikube`,
  kubeconfig: `${home}/kubeconfig`,
  keys: `${home}/keys`,
  client: (login: Login) => `${home}/clients/${login}`,
  /** The names that this command gave to images, and its marks on them, one per line. */
  images: `${home}/images`,
  /** The names it wanted to give that images had already. Somebody else made them. */
  foundImages: `${home}/images-found`,
  backup: `${home}/backup`,
  backupKey: `${home}/backup.key`,
});

/** They outlive the cluster. */
export const BACKUPS = ["backup", "backup.key"];
/**
 * Every other name that the commands in this folder write into the private folder. `remove`
 * deletes these and nothing else. The record is last, so that a cut-off removal can be repeated.
 */
export const OWN_NAMES = [
  ...["alarm", "cilium.tgz", "cilium.yaml", "clients", "deploy-ops.json", "deploy-reviewer.json"],
  ...["helm", "images", "images-found", "keys", "kubeconfig", "logs", "minikube"],
  "old-database.json",
  "install.json",
];

/**
 * What an installation leaves that stopped before it wrote its record. A test compares it with
 * what `install` writes up to that point.
 */
export const BEFORE_RECORD = [
  ...BACKUPS,
  "cilium.tgz",
  "cilium.yaml",
  "clients",
  "helm",
  "keys",
  ".DS_Store",
];

export function installed(mac: Mac, home: string): Installed | undefined {
  const text = mac.file(paths(home).record);
  return text === undefined ? undefined : (JSON.parse(text) as Installed);
}

export const randomHex = (length: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(length))).toString("hex");

export const inspect = (container: string, format: string) => [
  ...["docker", "container", "inspect", `--format=${format}`, container],
];

/** What Minikube creates in Docker for a cluster, all under the cluster's name. */
export const KINDS = ["container", "volume", "network"] as const;

/**
 * Whether Docker has something of this name. A list is empty when there is nothing, and fails
 * when Docker does not answer. Then this throws, because "no" would only be a guess.
 */
export function dockerHas(mac: Mac, kind: (typeof KINDS)[number], name: string) {
  const all = kind === "container" ? ["--all", "--format={{.Names}}"] : ["--format={{.Name}}"];
  const names = mac.read(["docker", kind, "ls", ...all]);
  if (names === undefined) throw Error("Docker does not answer. Is Docker Desktop running?");
  return names.split("\n").includes(name);
}

export function toolbox(mac: Mac, { home, profile }: Pick<Settings, "home" | "profile">) {
  const place = paths(home);
  // A private home and kubeconfig, so the user's own clusters are never read or changed.
  const environment = [
    "/usr/bin/env",
    `MINIKUBE_HOME=${place.minikube}`,
    `KUBECONFIG=${place.kubeconfig}`,
    "MINIKUBE_WANTUPDATENOTIFICATION=false",
    `HELM_CACHE_HOME=${home}/helm`,
    `HELM_CONFIG_HOME=${home}/helm`,
    `HELM_DATA_HOME=${home}/helm`,
  ];
  const kubectl = (...args: string[]) => [
    "kubectl",
    `--kubeconfig=${place.kubeconfig}`,
    `--context=${profile}`,
    ...args,
  ];
  const inside = (...args: string[]) => kubectl(`--namespace=${NAMESPACE}`, ...args);
  const psql = inside(
    ...["exec", "-i", "postgres-0", "-c", "postgres", "--"],
    ...["psql", "-XwAtq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "minsky"]
  );
  const node = () =>
    dockerHas(mac, "container", profile) ? mac.read(inspect(profile, "{{.Id}}")) : undefined;
  return {
    place,
    kubectl,
    inside,
    node,
    /** Whether the cluster of this name is the one that was created from this folder. */
    ours: () => {
      const record = installed(mac, home);
      const id = node();
      return id !== undefined && record?.profile === profile && (record.node ?? id) === id;
    },
    minikube: (...args: string[]) => [...environment, "minikube", ...args, `--profile=${profile}`],
    helm: (...args: string[]) => [...environment, "helm", ...args],
    /** The text goes in through standard input, so no password shows in a list of processes. */
    ask: (sql: string) => mac.read(psql, sql),
    tell: (sql: string) => mac.act(psql, sql),
  };
}

/** Containerd and the kubelet take a moment until they report a change. */
function settles(check: () => boolean, limitMs: number) {
  const deadline = Date.now() + limitMs;
  while (!check() && Date.now() < deadline) Bun.sleepSync(500);
}

/** Puts a file with settings of the kubelet's service into the node. Its next start reads it. */
const kubeletSetting = (
  mac: Mac,
  profile: string,
  { path, text }: { path: string; text: string }
) =>
  mac.act(
    [
      ...["docker", "exec", "-i", profile, "sh", "-ec"],
      ...['mkdir -p "$(dirname "$0")"; cat > "$0"; systemctl daemon-reload', path],
    ],
    text
  );

/** Restarts the kubelet. That restarts no pod. */
function oldImages(mac: Mac, settings: Settings): Step {
  const { profile } = settings;
  const { kubectl } = toolbox(mac, settings);
  /** Asked from the kubelet itself, because a line that is not in its file changes nothing. */
  const live = () => {
    const text = mac.read(kubectl("get", "--raw", `/api/v1/nodes/${profile}/proxy/configz`));
    type Answer = { kubeletconfig?: { imageMaximumGCAge?: string } };
    return text ? (JSON.parse(text) as Answer).kubeletconfig?.imageMaximumGCAge : undefined;
  };
  return {
    name: `Images that no pod has used for ${OLD_IMAGE_HOURS} hours leave the node. This restarts the kubelet, not the pods`,
    done: () =>
      mac.read(["docker", "exec", profile, "cat", OLD_IMAGES.path]) === OLD_IMAGES.text &&
      live() === OLD_IMAGES.age,
    run: () => {
      kubeletSetting(mac, profile, OLD_IMAGES);
      mac.act(["docker", "exec", profile, "systemctl", "restart", "kubelet"]);
      settles(() => live() === OLD_IMAGES.age, KUBELET_MS);
    },
  };
}

export const listed = (mac: Mac, path: string) => mac.file(path)?.split("\n").filter(Boolean) ?? [];

/**
 * Every image name on this Mac, in the long form. The whole list is read, because a question for
 * one name may not find it by its long form. No answer is not "none": a guess here would decide
 * what is deleted.
 */
function imageNames(mac: Mac): string[] {
  const answer = mac.read(["docker", "image", "ls", "--format={{.Repository}}:{{.Tag}}"]);
  if (answer === undefined) throw Error("Docker does not answer. Is Docker Desktop running?");
  return answer.split("\n").map((line) => (line.startsWith(LIBRARY) ? line : `${LIBRARY}${line}`));
}
const hasName = (mac: Mac, name: string) => imageNames(mac).includes(name);

/** Every installation's marks on this name. */
const marksOn = (mac: Mac, name: string) =>
  imageNames(mac).filter((line) => line.startsWith(`${name}${MARK}`));

/**
 * Whether a name that the record lists as made is still the one that was made then. The content
 * cannot show that, because the name is derived from it. But whoever makes a name that is not
 * there takes the marks of others away and leaves its own. A name noted without a mark therefore
 * counts as made only while nobody's mark is on it.
 */
function stillOwn(mac: Mac, noted: string[], name: string) {
  const there = marksOn(mac, name);
  const own = noted.filter((line) => line.startsWith(`${name}${MARK}`));
  return own.length ? own.some((mark) => there.includes(mark)) : there.length === 0;
}

/** What the record of the names says today: what `remove` deletes and what it keeps. */
export function notedNames(mac: Mac, { images, foundImages }: ReturnType<typeof paths>) {
  const noted = listed(mac, images);
  const names = noted.filter((line) => !line.includes(MARK) && hasName(mac, line));
  const made = names.filter((name) => stillOwn(mac, noted, name));
  return {
    made,
    marks: noted.filter((line) => line.includes(MARK) && hasName(mac, line)),
    madeAgain: names.filter((name) => !made.includes(name)),
    found: listed(mac, foundImages).filter((name) => !noted.includes(name) && hasName(mac, name)),
  };
}

/**
 * Writes down, before the tag, whose a name is, so that `remove` leaves alone what somebody
 * else made. Installations on one Mac share names, because the names come from the content.
 */
function noteName(
  mac: Mac,
  { images, foundImages }: ReturnType<typeof paths>,
  name: string,
  image: string
) {
  const noted = listed(mac, images);
  if (hasName(mac, name)) {
    // A name that is there on a repeated run can be the one that this installation made.
    if (noted.includes(name) && stillOwn(mac, noted, name)) return;
    mac.write(foundImages, [...new Set([...listed(mac, foundImages), name])].join("\n"));
    return;
  }
  const mark = `${name}${MARK}${randomHex(6)}`;
  const others = noted.filter((line) => line !== name && !line.startsWith(`${name}${MARK}`));
  mac.write(images, [...others, name, mark].join("\n"));
  // Before the name itself, so that a command that is cut off leaves no name without its mark.
  mac.act(["docker", "tag", image, mark]);
  const stale = marksOn(mac, name).filter((other) => other !== mark);
  if (stale.length) mac.act(["docker", "image", "rm", ...stale]);
}

/** A removal by a checkout that did not know `images-found` leaves that file behind. */
function leftFoundNames(mac: Mac, home: string): boolean {
  if (installed(mac, home)) return false;
  const lines = listed(mac, paths(home).foundImages);
  return lines.length > 0 && lines.every((line) => line.startsWith(OWN_IMAGES));
}

/** Named after what is in the image, so a tag that moves later cannot change what runs. */
export function imageName(mac: Mac, role: Role, image: string): string | undefined {
  const id = mac.read(["docker", "image", "inspect", "--format={{.Id}}", image]);
  const short = /[0-9a-f]{12}/.exec(id ?? "")?.[0];
  return short && `${OWN_IMAGES}${role}:${short}`;
}

const UNITS: Record<string, number> = {
  ...{ B: 1, KiB: 1024, MiB: MIB, GiB: GIB, TiB: 1024 * GIB },
  ...{ kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 },
};
/** Reads the sizes that Docker prints, such as 1.234GiB for memory and 16.4GB for a volume. */
export function bytes(text: string): number {
  const [, amount, unit] = /^\s*([\d.]+)\s*([A-Za-z]+)\s*$/.exec(text) ?? [];
  return Number(amount ?? 0) * (UNITS[unit ?? ""] ?? 0);
}
export const gib = (size: number) => (size / GIB).toFixed(1);

/** Reasons not to create the cluster. Empty once it exists or when nothing is in the way. */
export function obstacles(mac: Mac, settings: Settings): string[] {
  const { home, profile, port, memoryMib, images } = settings;
  const memory = Number(mac.read(["docker", "info", "--format={{.MemTotal}}"]));
  if (!memory) return ["Docker is not running."];
  const record = installed(mac, home);
  if (record && record.profile !== profile)
    return [`${home} belongs to the cluster ${record.profile}.`];
  const tool = toolbox(mac, settings);
  if (record && tool.node() !== undefined)
    return tool.ours()
      ? []
      : [`The cluster ${profile} is not the one that was created from ${home}.`];
  // Creating the container again could clear the volume, and the database is in there.
  if (record?.node && dockerHas(mac, "volume", profile))
    return [
      `The container of ${profile} is gone, but its volume is still there and may hold the database. See INSTALL.md.`,
    ];
  if (record) return [];
  const found: string[] = [];
  const names = mac.read(["sh", "-c", 'if [ -e "$0" ]; then ls -A "$0"; fi', home]);
  if (names === undefined) found.push(`${home} cannot be read.`);
  // A write that was cut off leaves the name with a number behind it (mac.ts), the record's too.
  const ours = (name: string) =>
    BEFORE_RECORD.includes(name.replace(/\.\d+$/, "")) ||
    /^install\.json\.\d+$/.test(name) ||
    (name === "images-found" && leftFoundNames(mac, home));
  const foreign = names?.split("\n").filter((name) => name && !ours(name)) ?? [];
  if (foreign.length)
    found.push(`${home} already holds other files, such as ${foreign[0]}. Choose an empty folder.`);
  for (const kind of KINDS)
    if (dockerHas(mac, kind, profile))
      found.push(`A Docker ${kind} named ${profile} exists that this command did not create.`);
  for (const [role, image] of Object.entries(images) as [Role, string][])
    if (!imageName(mac, role, image)) found.push(`The image ${image} is not on this Mac.`);
  for (const wanted of NODE_PORTS.map((_, i) => port + i))
    if (mac.read(["lsof", "-nP", `-iTCP:${wanted}`, "-sTCP:LISTEN", "-t"]))
      found.push(`Port ${wanted} is in use.`);
  const used = (mac.read(["docker", "stats", "--no-stream", "--format={{.MemUsage}}"]) ?? "")
    .split("\n")
    .reduce((sum, line) => sum + bytes(line.split(" / ")[0]), 0);
  if (used + memoryMib * MIB > memory)
    found.push(
      `Docker has ${gib(memory)} GiB of memory and uses ${gib(used)}. The cluster needs ${gib(memoryMib * MIB)}.`
    );
  return found;
}

export interface Manifest {
  kind: string;
  metadata: { name: string };
  [key: string]: unknown;
}

interface Variable {
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}
/** Every key that a program in these manifests reads from the secret `name`. */
export function secretKeys(items: Manifest[], name: string) {
  type Pod = { spec?: { template?: { spec?: { containers?: { env?: Variable[] }[] } } } };
  return items
    .flatMap((item) => (item as Pod).spec?.template?.spec?.containers ?? [])
    .flatMap(({ env }) => env ?? [])
    .flatMap(({ valueFrom }) => valueFrom?.secretKeyRef ?? [])
    .filter((reference) => reference.name === name)
    .map(({ key, optional = false }) => ({ key, optional }));
}

function certificates(mac: Mac, { home, profile }: Settings): Step {
  const place = paths(home);
  const folders: [string, string][] = [
    ["server", `${place.keys}/server`],
    ...LOGINS.map((login): [string, string] => [login, place.client(login)]),
  ];
  const lacking = () =>
    folders.filter(([, folder]) => TLS_FILES.some((file) => !mac.file(`${folder}/${file}`)));
  const open = () => LOGINS.filter((login) => !mac.file(`${place.client(login)}/pass`));
  const request = [
    ...["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
    ...["-noenc", "-days", String(CERTIFICATE_DAYS)],
  ];
  const ca = `${place.keys}/ca`;
  return {
    name: `Certificates and passwords for ${LOGINS.length} logins in ${home}`,
    done: () => lacking().length === 0 && open().length === 0,
    run: () => {
      if (!mac.file(`${ca}.crt`)) {
        mac.act(["mkdir", "-p", "-m", "700", home, place.keys, `${home}/clients`]);
        mac.act([
          ...[...request, "-subj", `/CN=${profile} database`],
          ...["-addext", "keyUsage=critical,keyCertSign"],
          ...["-keyout", `${ca}.key`, "-out", `${ca}.crt`],
        ]);
      }
      for (const [name, folder] of lacking()) {
        const server = name === "server";
        mac.act(["mkdir", "-p", "-m", "700", folder]);
        mac.act([
          ...[...request, "-CA", `${ca}.crt`, "-CAkey", `${ca}.key`],
          ...["-subj", `/CN=${server ? "postgres" : name}`],
          ...["-addext", "basicConstraints=critical,CA:FALSE"],
          ...["-addext", `extendedKeyUsage=${server ? "serverAuth" : "clientAuth"}`],
          ...(server
            ? ["-addext", `subjectAltName=DNS:${DATABASE_HOST},DNS:localhost,IP:127.0.0.1`]
            : []),
          ...["-keyout", `${folder}/tls.key`, "-out", `${folder}/tls.crt`],
        ]);
        mac.act(["cp", `${ca}.crt`, `${folder}/ca.crt`]);
        // The tray and the command line refuse files that others may read, certificates too.
        mac.act(["chmod", "600", ...TLS_FILES.map((file) => `${folder}/${file}`)]);
      }
      for (const login of open()) mac.write(`${place.client(login)}/pass`, randomHex(24));
    },
  };
}

function cluster(mac: Mac, settings: Settings): Step[] {
  const { home, profile, port, cpus, memoryMib } = settings;
  const tool = toolbox(mac, settings);
  const { place, kubectl } = tool;
  const system = (...args: string[]) => kubectl("--namespace=kube-system", ...args);
  const ready = (part: string) => {
    const counts = mac.read(
      system(
        ...["get", part, "--request-timeout=20s"],
        "--output=jsonpath={.status.numberReady}{.status.readyReplicas}/{.status.desiredNumberScheduled}{.status.replicas}"
      )
    );
    const [now, wanted] = counts?.split("/") ?? [];
    return Boolean(now) && now === wanted;
  };
  return [
    {
      name: `Cluster ${profile} with ${cpus} CPUs and ${gib(memoryMib * MIB)} GiB, reachable only from this Mac`,
      done: () => tool.ours() && installed(mac, home)?.node !== undefined,
      run: () => {
        const chart = `${home}/cilium.tgz`;
        mac.act(["curl", "-fsSL", "--max-time", "120", "--output", chart, CILIUM.url]);
        if (!mac.read(["shasum", "-a", "256", chart])?.startsWith(CILIUM.sha256))
          throw Error("The Cilium download does not have the expected checksum.");
        const manifest = mac.act(
          tool.helm(
            ...["template", "cilium", chart, "--namespace=kube-system", "--include-crds"],
            ...[`--kube-version=${KUBERNETES}`, ...CILIUM.values.map((v) => `--set=${v}`)]
          )
        );
        mac.write(`${home}/cilium.yaml`, manifest);
        // Written first, so that a start that is cut off can be continued or removed.
        const record: Installed = { profile, port };
        mac.write(place.record, JSON.stringify(record));
        mac.act(
          tool.minikube(
            ...[
              "start",
              "--driver=docker",
              "--container-runtime=containerd",
              "--interactive=false",
            ],
            ...["--listen-address=127.0.0.1", "--disable-driver-mounts", "--keep-context"],
            `--ports=${NODE_PORTS.map((inner, i) => `127.0.0.1:${port + i}:${inner}`).join(",")}`,
            ...[`--cni=${home}/cilium.yaml`, `--kubernetes-version=${KUBERNETES}`],
            ...[`--cpus=${cpus}`, `--memory=${memoryMib}mb`, "--wait=apiserver"]
          )
        );
        // Docker gives the cluster's API a new port at every start. This second one stays.
        mac.act(
          kubectl("config", "set-cluster", profile, `--server=https://127.0.0.1:${port + 1}`)
        );
        // Only here, while nothing runs yet. A cluster that exists needs --remove-old-images.
        const rule = oldImages(mac, settings);
        rule.run();
        if (!rule.done()) throw Error("The kubelet did not take over the age for old images.");
        mac.write(place.record, JSON.stringify({ ...record, node: tool.node() }));
      },
    },
    {
      name: "The cluster runs, and starts again by itself with Docker",
      done: () =>
        mac.read(inspect(profile, "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}")) ===
          "true unless-stopped" &&
        mac.read(["docker", "exec", profile, "systemctl", "is-enabled", "kubelet"]) === "enabled" &&
        mac.read(["docker", "exec", profile, "cat", AFTER_DOCKER.path]) === AFTER_DOCKER.text,
      run: () => {
        mac.act(["docker", "update", "--restart=unless-stopped", profile]);
        mac.act(["docker", "start", profile]);
        kubeletSetting(mac, profile, AFTER_DOCKER);
        mac.act(["docker", "exec", profile, "systemctl", "enable", "kubelet"]);
      },
    },
    {
      name: "Network of the cluster is ready",
      done: () => tool.ours() && CILIUM.parts.every(ready),
      run: () => {
        for (const part of CILIUM.parts)
          mac.act(system("rollout", "status", part, "--timeout=600s"));
      },
    },
  ];
}

const BACKUP_IMAGE = "minsky-backup:local";
/**
 * Not with Compose: it writes its project's name into the image, and then every container that
 * anybody starts from the image looks like a part of this backup.
 */
export const buildBackup = (mac: Mac) =>
  mac.act([
    ...["docker", "build", `--tag=${BACKUP_IMAGE}`],
    ...[`--file=${import.meta.dir}/backup.Dockerfile`, import.meta.dir],
  ]);

/** Made at installation, so that its second copy exists before the first backup. */
export function backupKey(mac: Mac, { home }: Settings): Step {
  const path = paths(home).backupKey;
  return {
    name: `Key of the backups in ${path}. Keep a second copy of it`,
    done: () => mac.file(path) !== undefined,
    run: () => mac.write(path, randomHex(32)),
  };
}

interface PodTemplate {
  metadata: { labels: Record<string, string> };
  spec: {
    initContainers: { name: string; volumeMounts: { name: string }[] }[];
    volumes: { name: string }[];
  };
}
/** Waits until a pod has ended, well or not. Returns whether it ended well in time. */
export function untilOver(
  mac: Mac,
  inside: (...args: string[]) => string[],
  pod: string,
  limitMs: number
): boolean {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const phase = mac.read(inside("get", `pod/${pod}`, "--output=jsonpath={.status.phase}"));
    if (phase === "Succeeded" || phase === "Failed") return phase === "Succeeded";
    if (Date.now() >= deadline) return false;
    Bun.sleepSync(1000);
  }
}

const FETCH = "claude-program";
/** The download may take 5 minutes, and waiting for the network half a minute. */
const FETCH_MS = 420_000;

/**
 * The Reviewer's pod fetches the program before its first start, 350 MB. Done here, that does
 * not happen in the middle of the move. The pod runs the same container under the same network
 * rules, and it gets no secret. Last, so that a failed download holds nothing else up. It looks
 * only whether a program is there: another image may want another version, and then the pod
 * fetches that at its next start.
 */
function claudeProgram(mac: Mac, settings: Settings, rendered: () => Manifest[]): Step {
  const { inside } = toolbox(mac, settings);
  const program = `/var/hostpath-provisioner/${NAMESPACE}/reviewer-claude/claude`;
  const there = () =>
    mac.read(["docker", "exec", settings.profile, "test", "-f", program]) !== undefined;
  const clear = () =>
    mac.act(inside("delete", `pod/${FETCH}`, "--ignore-not-found", "--grace-period=1"));
  return {
    name: "The Claude program for the Reviewer, 350 MB, so that the evening of the move does not wait for it",
    // An installation that was cut off in between leaves the pod. It has the Reviewer's label, and
    // `sign-in` would take it for one. Only an empty answer means that it is gone.
    done: () =>
      there() &&
      mac.read(inside("get", "pod", FETCH, "--ignore-not-found", "--output=name")) === "",
    run: () => {
      if (there()) {
        clear();
        return;
      }
      const reviewer = rendered().find(
        ({ kind, metadata }) => kind === "Deployment" && metadata.name === "reviewer"
      );
      const { metadata, spec } = (reviewer?.spec as { template: PodTemplate }).template;
      // Never ready: the Service behind the public address chooses by the same label, and would send
      // webhooks here while the Reviewer runs too.
      const readinessProbe = { exec: { command: ["false"] } };
      const containers = spec.initContainers
        .filter(({ name }) => name === "prepare")
        .map((container) => ({ ...container, readinessProbe }));
      const used = new Set(containers.flatMap((one) => one.volumeMounts.map(({ name }) => name)));
      const pod = {
        ...{ apiVersion: "v1", kind: "Pod", metadata: { name: FETCH, labels: metadata.labels } },
        spec: {
          ...{ ...spec, initContainers: undefined, containers, restartPolicy: "Never" },
          volumes: spec.volumes.filter(({ name }) => used.has(name)),
        },
      };
      clear();
      let said = "";
      let ended = false;
      try {
        mac.act(inside("create", "--filename=-"), JSON.stringify(pod));
        ended = untilOver(mac, inside, FETCH, FETCH_MS);
        said = mac.read(inside("logs", FETCH, "--tail=1")) ?? "";
      } finally {
        // In every case: the pod has the Reviewer's label, and `sign-in` would take it for one.
        clear();
      }
      // The container always ends well, because the Reviewer also starts without the program.
      if (!said.includes("claude_program.installed") && !said.includes("claude_program.present"))
        throw Error(
          `${ended ? "The download failed" : "The pod for the download failed, or did not finish in 7 minutes"}. Repeat this command. The pod said: ${said || "nothing"}`
        );
    },
  };
}

export function installSteps(mac: Mac, settings: Settings): Step[] {
  const { profile, port, images, reviewerSecrets, removeOldImages } = settings;
  const { place, inside, kubectl } = toolbox(mac, settings);
  const scope = ["--profile", NAMESPACE, "--namespace", NAMESPACE];
  const has = (kind: string, name: string) =>
    mac.read(inside("get", kind, name, "--output=name", "--request-timeout=20s")) !== undefined;
  const lacks = (item: Manifest) => !has(item.kind, item.metadata.name);
  const create = (items: Manifest[]) => {
    const list = { apiVersion: "v1", kind: "List", items };
    if (items.length) mac.act(inside("create", "--filename=-"), JSON.stringify(list));
  };
  const names = () =>
    (Object.entries(images) as [Role, string][]).map(([role, image]) => {
      const name = imageName(mac, role, image);
      if (!name) throw Error(`The image ${image} is not on this Mac.`);
      return { role, image, name };
    });
  const rendered = () => {
    const tags = names().flatMap(({ role, name }) => [`--${role}-image`, name]);
    return migration([...scope, "--mode", "prepare", ...tags]).items as Manifest[];
  };
  const route = () => {
    const gateway = mac.read(
      inspect(profile, "{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}")
    );
    return migration([...scope, "--mode", "route", "--gateway", gateway ?? ""]).items as Manifest[];
  };

  const need = (path: string) => {
    const text = mac.file(path);
    if (!text) throw Error(`${path} is missing or empty.`);
    return text;
  };
  const secret = (name: string, stringData: Record<string, string>): Manifest => ({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name },
    stringData,
  });
  const tls = (name: string, folder: string) =>
    secret(name, Object.fromEntries(TLS_FILES.map((file) => [file, need(`${folder}/${file}`)])));
  const access = (login: Login) => {
    const url = new URL(`postgres://${DATABASE_HOST}:5432/minsky?sslmode=verify-full`);
    url.username = login;
    url.password = need(`${place.client(login)}/pass`);
    return { [URL_KEY]: url.href };
  };
  const secrets: Record<string, () => Manifest> = {
    "db-tls": () => tls("db-tls", `${place.keys}/server`),
    ...Object.fromEntries(
      Object.entries(APPS).map(([app, login]) => [
        `${app}-db-tls`,
        () => tls(`${app}-db-tls`, place.client(login)),
      ])
    ),
    "ops-env": () => secret("ops-env", access(APPS.ops)),
    "migrate-env": () => secret("migrate-env", access(APPS.migrate)),
  };
  const open = () => Object.keys(secrets).filter((name) => !has("Secret", name));

  const inNode = (...args: string[]) => ["docker", "exec", profile, ...args];
  const pinned = (name: string) =>
    mac.read(
      inNode("crictl", "inspecti", "--output=go-template", "--template={{.status.pinned}}", name)
    ) === "true";
  const allPinned = () => names().every(({ name }) => pinned(name));

  // Its lines would count for this installation, which has not looked at any name yet.
  const leftover: Step = {
    name: "Delete images-found, left by a removal with an older checkout",
    done: () => mac.file(place.foundImages) === undefined,
    run: () => mac.erase(place.foundImages),
  };
  const steps: Step[] = [
    ...(leftFoundNames(mac, settings.home) ? [leftover] : []),
    certificates(mac, settings),
    backupKey(mac, settings),
    ...cluster(mac, settings),
    keepLiveData(mac, kubectl, NAMESPACE),
    {
      name: "Images of the database, the Reviewer and Ops, marked so that the node keeps them",
      done: allPinned,
      run: () => {
        for (const { image, name } of names()) {
          if (image !== name) {
            noteName(mac, place, name, image);
            mac.act(["docker", "tag", image, name]);
          }
          if (mac.read(inNode("crictl", "inspecti", "--quiet", name)) !== undefined) continue;
          mac.act([
            ...["/bin/bash", "-c"],
            'set -o pipefail; docker image save "$1" | docker exec -i "$2" ctr --namespace=k8s.io images import --platform linux/arm64 -',
            ...["images", name, profile],
          ]);
        }
        // Also those of an earlier installation: a pod may still name them.
        mac.act([
          ...inNode("sh", "-ec"),
          'ctr --namespace=k8s.io images ls --quiet "name~=^$0" | while read -r name; do ctr --namespace=k8s.io images label "$name" "$1"; done',
          ...[OWN_IMAGES, PIN],
        ]);
        settles(allPinned, PIN_MS);
      },
    },
    ...(removeOldImages ? [oldImages(mac, settings)] : []),
    {
      name: "Image of the backup, so that nothing has to be downloaded on the evening of the move",
      done: () =>
        mac.read(["docker", "image", "inspect", "--format={{.Id}}", BACKUP_IMAGE]) !== undefined,
      run: () => {
        buildBackup(mac);
      },
    },
    {
      name: "Network rules, storage and services, with everything still switched off",
      done: () => !rendered().some(lacks),
      run: () => {
        const [namespace, ...rest] = rendered();
        if (lacks(namespace)) mac.act(kubectl("create", "--filename=-"), JSON.stringify(namespace));
        // The rules come first, so that nothing ever runs without them.
        const rule = ({ kind }: Manifest) => kind.endsWith("NetworkPolicy");
        create(rest.filter((item) => rule(item) && lacks(item)));
        create(rest.filter((item) => !rule(item) && lacks(item)));
      },
    },
    {
      name: "Certificates and logins for the pods",
      done: () => open().length === 0,
      run: () => create(open().map((name) => secrets[name]())),
    },
    {
      name: `The database on 127.0.0.1:${port} for programs on this Mac`,
      done: () => !route().some(lacks),
      run: () => create(route().filter(lacks)),
    },
  ];
  if (reviewerSecrets)
    steps.push({
      name: `The Reviewer's own secrets from ${reviewerSecrets}`,
      done: () => has("Secret", REVIEWER_ENV),
      run: () => {
        const values: Record<string, string> = access(APPS.reviewer);
        // The names come from the deployment that reads them, so the two cannot drift apart.
        for (const { key, optional } of secretKeys(rendered(), REVIEWER_ENV)) {
          if (key === URL_KEY) continue;
          const path = `${reviewerSecrets}/${key}`;
          if (!optional || mac.file(path)) values[key] = need(path);
        }
        create([secret(REVIEWER_ENV, values)]);
      },
    });
  steps.push(claudeProgram(mac, settings, rendered));
  return steps;
}

/**
 * Shows what is still to do, or does it. A step that needs an earlier one which is not done
 * yet cannot look, so after the first open step a preview lists the rest as open too.
 */
export function perform(steps: Step[], execute: boolean, say: (line: string) => void): number {
  let open = 0;
  for (const { name, done, run } of steps) {
    if (!(open && !execute) && done()) {
      say(`  already done  ${name}`);
      continue;
    }
    open++;
    if (!execute) {
      say(`  to do         ${name}`);
      continue;
    }
    const start = performance.now();
    run();
    if (!done()) throw Error(`This step ran, but its result is not there: ${name}`);
    say(`  done          ${name} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
  }
  return open;
}
