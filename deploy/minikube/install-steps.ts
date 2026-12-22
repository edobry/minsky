/** What `install.ts install` sets up, step by step. Each step first looks whether it is done. */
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
const NODE_PORT = 31497;
const API_PORT = 8443;
/** Nobody watches these certificates, so they must not run out one day and stop everything. */
const CERTIFICATE_DAYS = 3650;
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
const APPS = { reviewer: "minsky_reviewer", ops: "minsky_ops" } as const;
const REVIEWER_ENV = "reviewer-env";
const URL_KEY = "MINSKY_PERSISTENCE_POSTGRES_URL";
const TLS_FILES = ["ca.crt", "tls.crt", "tls.key"];

export type Role = "db" | "reviewer" | "ops";
export interface Settings {
  home: string;
  profile: string;
  /** The database on the Mac's loopback address. The cluster's own API gets the next port. */
  port: number;
  cpus: number;
  memoryMib: number;
  images: Record<Role, string>;
  /** A private folder with one file for each secret of the Reviewer, named like its variable. */
  reviewerSecrets?: string;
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

export const paths = (home: string) => ({
  record: `${home}/install.json`,
  minikube: `${home}/minikube`,
  kubeconfig: `${home}/kubeconfig`,
  keys: `${home}/keys`,
  client: (login: Login) => `${home}/clients/${login}`,
  /** The names that this command gave to images, one per line. */
  images: `${home}/images`,
  backup: `${home}/backup`,
  backupKey: `${home}/backup.key`,
});

export function installed(mac: Mac, home: string): Installed | undefined {
  const text = mac.file(paths(home).record);
  return text === undefined ? undefined : (JSON.parse(text) as Installed);
}

export const randomHex = (length: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(length))).toString("hex");

export const inspect = (container: string, format: string) => [
  ...["docker", "container", "inspect", `--format=${format}`, container],
];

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
  const node = () => mac.read(inspect(profile, "{{.Id}}"));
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

/** Named after what is in the image, so a tag that moves later cannot change what runs. */
export function imageName(mac: Mac, role: Role, image: string): string | undefined {
  const id = mac.read(["docker", "image", "inspect", "--format={{.Id}}", image]);
  const short = /[0-9a-f]{12}/.exec(id ?? "")?.[0];
  return short && `docker.io/library/minsky-${role}:${short}`;
}

const UNITS: Record<string, number> = { B: 1, KiB: 1024, MiB: MIB, GiB: GIB, TiB: 1024 * GIB };
/** Reads what `docker stats` prints, such as 1.234GiB. */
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
  if (record)
    return tool.node() === undefined || tool.ours()
      ? []
      : [`The cluster ${profile} is not the one that was created from ${home}.`];
  const found: string[] = [];
  for (const kind of ["container", "volume", "network"])
    if (mac.read(["docker", kind, "inspect", "--format={{.Name}}", profile]) !== undefined)
      found.push(`A Docker ${kind} named ${profile} exists that this command did not create.`);
  for (const [role, image] of Object.entries(images) as [Role, string][])
    if (!imageName(mac, role, image)) found.push(`The image ${image} is not on this Mac.`);
  for (const wanted of [port, port + 1])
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
        mac.act(["mkdir", "-p", "-m", "700", home, place.keys]);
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
            `--ports=127.0.0.1:${port}:${NODE_PORT},127.0.0.1:${port + 1}:${API_PORT}`,
            ...[`--cni=${home}/cilium.yaml`, `--kubernetes-version=${KUBERNETES}`],
            ...[`--cpus=${cpus}`, `--memory=${memoryMib}mb`, "--wait=apiserver"]
          )
        );
        // Docker gives the cluster's API a new port at every start. This second one stays.
        mac.act(
          kubectl("config", "set-cluster", profile, `--server=https://127.0.0.1:${port + 1}`)
        );
        mac.write(place.record, JSON.stringify({ ...record, node: tool.node() }));
      },
    },
    {
      name: "The cluster runs, and starts again by itself with Docker",
      done: () =>
        mac.read(inspect(profile, "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}")) ===
        "true unless-stopped",
      run: () => {
        mac.act(["docker", "update", "--restart=unless-stopped", profile]);
        mac.act(["docker", "start", profile]);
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

export function installSteps(mac: Mac, settings: Settings): Step[] {
  const { profile, port, images, reviewerSecrets } = settings;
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
    "reviewer-db-tls": () => tls("reviewer-db-tls", place.client(APPS.reviewer)),
    "ops-db-tls": () => tls("ops-db-tls", place.client(APPS.ops)),
    "ops-env": () => secret("ops-env", access(APPS.ops)),
  };
  const open = () => Object.keys(secrets).filter((name) => !has("Secret", name));

  const steps: Step[] = [
    certificates(mac, settings),
    ...cluster(mac, settings),
    {
      name: "Images of the database, the Reviewer and Ops",
      done: () =>
        names().every(
          ({ name }) =>
            mac.read(["docker", "exec", profile, "crictl", "inspecti", "--quiet", name]) !==
            undefined
        ),
      run: () => {
        for (const { image, name } of names()) {
          if (image !== name) {
            const known = new Set(mac.file(place.images)?.split("\n") ?? []);
            mac.write(place.images, [...known.add(name)].join("\n"));
            mac.act(["docker", "tag", image, name]);
          }
          mac.act([
            ...["/bin/bash", "-c"],
            'set -o pipefail; docker image save "$1" | docker exec -i "$2" ctr --namespace=k8s.io images import --platform linux/arm64 -',
            ...["images", name, profile],
          ]);
        }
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
