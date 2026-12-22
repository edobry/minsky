/** Moves a database into the cluster and out again, starts its backup, and takes it all away. */
import {
  DATABASE_HOST,
  LOGINS,
  inspect,
  installed,
  randomHex,
  toolbox,
  type Settings,
  type Step,
} from "./install-steps";
import { jobRemovalSteps } from "./jobs";
import type { Mac } from "./mac";

export interface Plan {
  /** Reasons to stop before the first step. */
  obstacles: string[];
  steps: Step[];
}

/** Where the cluster keeps the claim `postgres-data`, seen from the volume of its node. */
const CLAIM = "hostpath-provisioner/local-minsky/postgres-data";
const DATA = "/var/lib/postgresql/data";
/** Free space to leave on Docker's own disk, which every other container uses too. */
const DOCKER_FLOOR_GIB = 20;
const BACKUP_FOLDERS = ["archive", "state", "client"];
const LOGINS_FILE = `${import.meta.dir}/logins.sql`;
const COMPOSE_FILE = `${import.meta.dir}/backup.compose.yaml`;

/** What backup.ts writes, as far as it is read here. */
interface Report {
  backups: { name: string }[];
  tests: Record<string, { ok: boolean }>;
}
interface Status {
  at: number;
  warnings: string[];
}

/** The old container, noted before anything changes, because the way back needs it. */
interface Old {
  container: string;
  retired: string;
  volume: string;
  port: string;
  image: string;
  /** Set after the way back. Then the cluster is free for another move. */
  handedTo?: string;
}

/**
 * Copies a stopped data directory and proves the copy: every byte, and every name, owner,
 * mode and size. Only then does it get the name that PostgreSQL starts from.
 */
export const COPY = `set -euo pipefail
from=$1 to=$2 name=$3
fail() { echo "$1" >&2; exit 1; }
[ -f "$from/PG_VERSION" ] || from=$from/pgdata
[ "$(cat "$from/PG_VERSION")" = 17 ] || fail "The source is not a PostgreSQL 17 database."
[ ! -e "$from/postmaster.pid" ] || fail "The source was not stopped cleanly."
pg_controldata "$from" | grep -q '^Database cluster state: *shut down$' ||
  fail "The source was not stopped cleanly."
[ ! -e "$to/$name" ] || fail "The target already holds a database."
size=$(du -sk "$from" | cut -f1)
free=$(df -Pk "$to" | awk 'NR==2 {print $4}')
[ $((free - size)) -ge $((${DOCKER_FLOOR_GIB} * 1024 * 1024)) ] ||
  fail "Docker's disk has $((free / 1048576)) GiB free. The copy needs $((size / 1048576)), and ${DOCKER_FLOOR_GIB} must stay free."
rm -rf "$to/$name.partial"
cp -a "$from" "$to/$name.partial"
sync
diff -r --no-dereference "$from" "$to/$name.partial"
list() {
  (cd "$1" && find . -type d -printf '%P d %m %U:%G\\n' -o -printf '%P %y %m %U:%G %s %l\\n' | LC_ALL=C sort)
}
cmp <(list "$from") <(list "$to/$name.partial")
[ "$(stat -c '%u:%g:%a' "$to/$name.partial")" = 999:999:700 ] || fail "Wrong owner or mode."
files=$(list "$from" | wc -l)
mv -T "$to/$name.partial" "$to/$name"
sync
echo "$files entries, $((size / 1024)) MiB, identical"
`;

/** Both sides are on Docker's disk, so the copy never passes through the Mac. */
const copy = (from: string, to: string, folders: [string, string], image: string) => [
  ...["docker", "run", "--rm", "--network=none", "--user=0", "--cpus=4", "--memory=1g"],
  ...[`--volume=${from}:/from:ro`, `--volume=${to}:/to`, "--entrypoint=bash", image],
  ...["-c", COPY, "copy", `/from${folders[0]}`, `/to${folders[1]}`, "pgdata"],
];

/** Programs that still use the database. The backup is stopped by the command itself. */
const CONNECTED = `SELECT string_agg(DISTINCT usename, ', ') FROM pg_stat_activity
WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND usename <> 'minsky_backup'`;

const oldPath = (home: string) => `${home}/old-database.json`;
const oldDatabase = (mac: Mac, home: string): Old | undefined => {
  const text = mac.file(oldPath(home));
  return text === undefined ? undefined : (JSON.parse(text) as Old);
};

function lookAt(mac: Mac, container: string): Old | undefined {
  const volume = mac.read(
    inspect(container, `{{range .Mounts}}{{if eq .Destination "${DATA}"}}{{.Name}}{{end}}{{end}}`)
  );
  const port = mac.read(
    inspect(container, `{{range (index .HostConfig.PortBindings "5432/tcp")}}{{.HostPort}}{{end}}`)
  );
  const image = mac.read(inspect(container, "{{.Image}}"));
  if (!volume || !port || !image) return undefined;
  return { container, retired: `${container}-before-minikube`, volume, port, image };
}

const users = (mac: Mac, volume: string) =>
  mac.read(["docker", "ps", `--filter=volume=${volume}`, "--format={{.Names}}"]);
const running = (mac: Mac, container: string) =>
  mac.read(inspect(container, "{{.State.Running}}")) === "true";
const dockerHas = (mac: Mac, kind: string, name: string) =>
  mac.read(["docker", kind, "inspect", "--format=yes", name]) !== undefined;

function shared(mac: Mac, settings: Settings) {
  const { home, profile } = settings;
  const tool = toolbox(mac, settings);
  const { inside, place } = tool;
  return {
    ...tool,
    replicas: (kind: string, name: string) =>
      mac.read(inside("get", kind, name, "--output=jsonpath={.spec.replicas}")),
    missingCluster: tool.ours() ? [] : [`${profile} is not a cluster of ${home}.`],
    /** Whether PostgreSQL would find a database there. Undefined when it cannot be seen. */
    holdsData: () =>
      mac.read([
        ...["docker", "exec", profile, "sh", "-c"],
        `if [ -e /var/${CLAIM}/pgdata ]; then echo yes; else echo no; fi`,
      ]),
    ready: () =>
      mac.read(
        inside(
          ...["get", "pod", "postgres-0"],
          `--output=jsonpath={.status.conditions[?(@.type=="Ready")].status}`
        )
      ) === "True",
    backup: (...args: string[]) => [
      ...["/usr/bin/env", `BACKUP_HOME=${place.backup}`, `BACKUP_KEY=${place.backupKey}`],
      ...["docker", "compose", `--project-name=${profile}-backup`],
      `--file=${COMPOSE_FILE}`,
      ...[`--file=${place.backup}/compose.yaml`, ...args],
    ],
    backupContainers: () =>
      mac.read([
        ...["docker", "ps", "--all", "--format={{.Names}}"],
        `--filter=label=com.docker.compose.project=${profile}-backup`,
      ]) ?? "",
  };
}

export function databasePlan(mac: Mac, settings: Settings, container: string): Plan {
  const { home, profile, images } = settings;
  const { missingCluster, replicas, holdsData, ready, inside, ask, tell, place } = shared(
    mac,
    settings
  );
  const taken = () => {
    const record = oldDatabase(mac, home);
    return record?.handedTo ? undefined : record;
  };
  const known = taken();
  const old = known ?? lookAt(mac, container);
  const found = [...missingCluster];
  if (!old) found.push(`${container} is not a PostgreSQL container with a volume and a port.`);
  else if (old.container !== container)
    found.push(`This cluster already took over ${old.container}.`);
  else if (!known) {
    if (running(mac, container)) found.push(`${container} is still running. Stop it first.`);
    else if (users(mac, old.volume)) found.push(`The data of ${container} is in use.`);
    if (old.image !== mac.read(["docker", "image", "inspect", "--format={{.Id}}", images.db]))
      found.push(`${container} runs another image than ${images.db}.`);
    if (holdsData() === "yes") found.push("The cluster already holds a database.");
  }
  const rights = mac.file(LOGINS_FILE);
  if (!rights) found.push(`${LOGINS_FILE} is missing.`);
  if (found.length || !old) return { obstacles: found, steps: [] };

  const passwords = () =>
    LOGINS.map((login) => [login, mac.file(`${place.client(login)}/pass`) ?? ""]);
  /** Changes with the rights and with every password, and gives none of them away. */
  const mark = () =>
    new Bun.CryptoHasher("sha256").update(JSON.stringify([rights, passwords()])).digest("hex");
  const closed = `${old.container}-closed`;
  return {
    obstacles: [],
    steps: [
      {
        name: `Copy the database of ${container} into the cluster and compare every byte`,
        done: () => taken() !== undefined && holdsData() === "yes",
        run: () => {
          mac.write(oldPath(home), JSON.stringify(old));
          mac.act(copy(old.volume, profile, ["", `/${CLAIM}`], old.image));
        },
      },
      {
        name: `Retire ${container}: new name ${old.retired}, no automatic start, port ${old.port} taken`,
        done: () => running(mac, closed) && !dockerHas(mac, "container", old.container),
        run: () => {
          if (dockerHas(mac, "container", old.container)) {
            mac.act(["docker", "update", "--restart=no", old.container]);
            mac.act(["docker", "rename", old.container, old.retired]);
          }
          if (dockerHas(mac, "container", closed)) mac.act(["docker", "rm", "--force", closed]);
          // Docker refuses to start the old container while another one has its port.
          mac.act([
            ...["docker", "run", "--detach", `--name=${closed}`, "--restart=unless-stopped"],
            ...["--memory=16m", "--cpus=0.1", "--read-only", "--cap-drop=ALL"],
            ...[`--publish=127.0.0.1:${old.port}:5432`, "--entrypoint=sleep", old.image],
            "infinity",
          ]);
        },
      },
      {
        name: "Start the database in the cluster",
        done: () => replicas("statefulset", "postgres") === "1" && ready(),
        run: () => {
          mac.act(inside("scale", "statefulset/postgres", "--replicas=1"));
          mac.act(inside("wait", "--for=create", "pod/postgres-0", "--timeout=120s"));
          mac.act(inside("wait", "--for=condition=Ready", "pod/postgres-0", "--timeout=600s"));
        },
      },
      {
        name: `Give ${LOGINS.length} logins their rights and passwords`,
        done: () =>
          ask(
            "SELECT shobj_description(oid, 'pg_authid') FROM pg_roles WHERE rolname = 'minsky_clients'"
          ) === mark(),
        run: () => {
          const set = passwords().map(([login, password]) => {
            if (!/^[0-9a-f]{48}$/.test(password)) throw Error(`The password of ${login} is bad.`);
            return `ALTER ROLE ${login} PASSWORD '${password}';`;
          });
          const note = `COMMENT ON ROLE minsky_clients IS '${mark()}';`;
          // The file has its own transaction. The mark comes last, so a cut-off run repeats.
          tell(rights ?? "");
          tell(["BEGIN;", ...set, note, "COMMIT;"].join("\n"));
        },
      },
    ],
  };
}

/** A 16 GiB database takes about 5 minutes, and up to 25 on a busy Mac. */
const PROTECTED_MS = 40 * 60_000;
const FRESH_MS = 2 * 60_000;

/**
 * Whether a restore would work right now. Two running containers do not show that: the
 * status has no warnings during its first minutes, when there is no backup at all.
 */
export function isProtected(mac: Mac, folder: string, now = Date.now()): boolean {
  const load = <T>(name: string) =>
    JSON.parse(mac.file(`${folder}/state/${name}.json`) ?? "null") as T | null;
  const report = load<Report>("report");
  const status = load<Status>("status");
  const newest = report?.backups.at(-1);
  return (
    newest !== undefined &&
    report?.tests[newest.name]?.ok === true &&
    status?.warnings.length === 0 &&
    now - status.at < FRESH_MS
  );
}

export function backupPlan(mac: Mac, settings: Settings): Plan {
  const { port } = settings;
  const { missingCluster, ready, place, backup, backupContainers } = shared(mac, settings);
  const login = "minsky_backup";
  const client = place.client(login);
  const pass = () => `${DATABASE_HOST}:${port}:*:${login}:${mac.file(`${client}/pass`) ?? ""}\n`;
  const found = [...missingCluster];
  if (!found.length && !ready()) found.push("The database in the cluster is not running.");
  if (mac.file(COMPOSE_FILE) === undefined) found.push(`${COMPOSE_FILE} is missing.`);
  return {
    obstacles: found,
    steps: [
      {
        name: `Key of the backups in ${place.backupKey}. Keep a second copy of it`,
        done: () => mac.file(place.backupKey) !== undefined,
        run: () => mac.write(place.backupKey, randomHex(32)),
      },
      {
        name: `Folder and login of the backup in ${place.backup}`,
        done: () =>
          mac.file(`${place.backup}/client/pass`) === pass() &&
          mac.file(`${place.backup}/client/tls.crt`) === mac.file(`${client}/tls.crt`) &&
          mac.file(`${place.backup}/compose.yaml`) !== undefined,
        run: () => {
          const folders = BACKUP_FOLDERS.map((name) => `${place.backup}/${name}`);
          mac.act(["mkdir", "-p", "-m", "700", place.backup, ...folders]);
          for (const file of ["ca.crt", "tls.crt", "tls.key"])
            mac.write(`${place.backup}/client/${file}`, mac.file(`${client}/${file}`) ?? "");
          mac.write(`${place.backup}/client/pass`, pass());
          const service = `{ environment: { PGPORT: "${port}" } }`;
          mac.write(
            `${place.backup}/compose.yaml`,
            `services:\n  backup: ${service}\n  watch: ${service}\n`
          );
        },
      },
      {
        name: "Start the backup and its check",
        done: () =>
          backupContainers()
            .split("\n")
            .filter((name) => name && running(mac, name)).length === 2,
        run: () => {
          mac.act(backup("build", "backup"));
          mac.act(backup("up", "--detach"));
        },
      },
      {
        name: "Wait until a full backup has passed its restore test and nothing is wrong",
        done: () => isProtected(mac, place.backup),
        run: () => {
          const deadline = Date.now() + PROTECTED_MS;
          while (!isProtected(mac, place.backup)) {
            if (Date.now() > deadline)
              throw Error(`No tested backup yet. See ${place.backup}/state/status.json.`);
            Bun.sleepSync(5000);
          }
        },
      },
    ],
  };
}

const stopBackup = (mac: Mac, settings: Settings): Step => {
  const { backup, backupContainers } = shared(mac, settings);
  return {
    name: "Stop the backup. What it saved stays",
    done: () => backupContainers() === "",
    run: () => {
      mac.act(backup("down", "--volumes"));
    },
  };
};

export function handbackPlan(mac: Mac, settings: Settings, container: string): Plan {
  const { home, profile } = settings;
  const { missingCluster, inside, holdsData, replicas, ready, ask, tell } = shared(mac, settings);
  const old = oldDatabase(mac, home);
  const found = [...missingCluster];
  if (!old) found.push("This cluster has not taken over a database.");
  else if (old.handedTo && old.handedTo !== container)
    found.push(`This cluster already handed its database to ${old.handedTo}.`);
  const label = mac.read(inspect(container, `{{index .Config.Labels "minsky.handback"}}`));
  const begun = mac.read([
    ...["docker", "volume", "inspect"],
    ...[`--format={{index .Labels "minsky.handback"}}`, container],
  ]);
  for (const [kind, owner] of [
    ["container", label],
    ["volume", begun],
  ])
    if (owner !== undefined && owner !== profile)
      found.push(`A Docker ${kind} named ${container} exists already.`);
  if (!found.length)
    for (const app of ["reviewer", "ops"])
      if (replicas("deployment", app) !== "0")
        found.push(`${app} still runs in the cluster. Stop it first.`);
  // Looked at before anything stops, so that a refusal leaves the backup running.
  const busy = !found.length && ready() ? ask(CONNECTED) : undefined;
  if (busy) found.push(`Still connected: ${busy}. Stop these programs first.`);
  if (found.length || !old) return { obstacles: found, steps: [] };

  return {
    obstacles: [],
    steps: [
      stopBackup(mac, settings),
      {
        name: "Stop the database in the cluster",
        done: () => replicas("statefulset", "postgres") === "0" && !ready(),
        run: () => {
          // A slot travels with the copy and would make the next server keep all its changes.
          tell("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots");
          mac.act(inside("scale", "statefulset/postgres", "--replicas=0"));
          mac.act(inside("wait", "--for=delete", "pod/postgres-0", "--timeout=300s"));
        },
      },
      {
        name: `Copy the database into the new volume ${container} and compare every byte`,
        done: () => holdsData() === "no",
        run: () => {
          const created = `--label=minsky.handback=${profile}`;
          mac.act(["docker", "volume", "create", created, container]);
          mac.act(copy(profile, container, [`/${CLAIM}/pgdata`, ""], old.image));
          // Without its usual name the cluster cannot start this copy beside the new server.
          const away = `/var/${CLAIM}/handed-back-${new Date().toISOString().replaceAll(":", "")}`;
          mac.act(["docker", "exec", profile, "mv", "-T", `/var/${CLAIM}/pgdata`, away]);
        },
      },
      {
        name: `Start ${container} on port ${old.port}`,
        done: () => running(mac, container),
        run: () => {
          const closed = `${old.container}-closed`;
          if (dockerHas(mac, "container", closed)) mac.act(["docker", "rm", "--force", closed]);
          mac.act([
            ...["docker", "run", "--detach", `--name=${container}`, "--restart=unless-stopped"],
            ...[`--label=minsky.handback=${profile}`, `--publish=127.0.0.1:${old.port}:5432`],
            ...[`--volume=${container}:${DATA}`, `--env=PGDATA=${DATA}/pgdata`, old.image],
          ]);
          mac.write(oldPath(home), JSON.stringify({ ...old, handedTo: container }));
        },
      },
    ],
  };
}

export function removePlan(mac: Mac, settings: Settings, withDatabase: boolean): Plan {
  const { home, profile } = settings;
  const { ours, holdsData, minikube, place, node } = shared(mac, settings);
  const record = installed(mac, home);
  const there = node() !== undefined;
  const found: string[] = [];
  if (record && record.profile !== profile)
    found.push(`${home} belongs to the cluster ${record.profile}.`);
  else if (there && !ours()) found.push(`${profile} was not created from ${home}. It stays.`);
  else if (there && !withDatabase && holdsData() !== "no")
    found.push(
      "The cluster holds a database, or it cannot be looked at. Hand it back first, or add --with-database to delete it."
    );
  const rest = () =>
    (mac.read(["ls", "-A", home]) ?? "")
      .split("\n")
      .filter((name) => name && !["backup", "backup.key"].includes(name));
  const names = () =>
    (mac.file(place.images)?.split("\n") ?? []).filter((name) => dockerHas(mac, "image", name));
  const saved = () => mac.read(["ls", "-A", `${place.backup}/archive`]);
  return {
    obstacles: found,
    steps: [
      ...jobRemovalSteps(mac, settings),
      stopBackup(mac, settings),
      {
        name: `Delete the cluster ${profile} and everything in it`,
        done: () =>
          !["container", "volume", "network"].some((kind) => dockerHas(mac, kind, profile)),
        run: () => {
          mac.act(minikube("delete"));
        },
      },
      {
        name: "Remove the names it gave to images",
        done: () => names().length === 0,
        run: () => {
          mac.act(["docker", "image", "rm", ...names()]);
        },
      },
      {
        name: `Delete keys and settings in ${home}. Backups and their key stay`,
        done: () => rest().length === 0,
        run: () => {
          for (const name of rest()) mac.erase(`${home}/${name}`);
          if (!saved()) mac.erase(home);
        },
      },
    ],
  };
}
