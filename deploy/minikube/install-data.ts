/** Moves a database into the cluster and out again, starts its backup, and takes it all away. */
import {
  BACKUPS,
  DATABASE_HOST,
  GIB,
  LOGINS,
  OWN_NAMES,
  backupKey,
  buildBackup,
  bytes,
  gib,
  KINDS,
  dockerHas,
  inspect,
  installed,
  notedNames,
  toolbox,
  type Plan,
  type Settings,
  type Step,
} from "./install-steps";
import { RESTORE_TEST_SPARE } from "./backup";
import { jobRemovalSteps } from "./jobs";
import type { Mac } from "./mac";

/** Where the cluster keeps the claim `postgres-data`, seen from the volume of its node. */
const CLAIM = "hostpath-provisioner/local-minsky/postgres-data";
const DATA = "/var/lib/postgresql/data";
/**
 * Free space to leave on Docker's own disk, which every other container uses too: what a restore
 * test of the backup needs beside the database, and 2 GiB for what is written meanwhile.
 */
export const DOCKER_SPARE_GIB = RESTORE_TEST_SPARE / GIB + 2;
/**
 * What a copy alone must leave free. Less than the above, because the way back needs no restore
 * test, and it must not fail where the way in was possible.
 */
export const COPY_SPARE_GIB = 15;
const BACKUP_FOLDERS = ["archive", "state", "client"];
/** The container that copies. Its name is the lock. */
const COPYING = "minsky-database-copy";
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

/** The old container, noted before anything changes, because every way back needs it. */
interface Old {
  container: string;
  retired: string;
  volume: string;
  port: string;
  image: string;
  /** How Docker started it. */
  restart: string;
  /** Set before the copy starts for the first time. From then on it goes its own way. */
  started?: true;
  /** Set after the way back. Then the cluster is free for another move. */
  handedTo?: string;
}

/**
 * Copies a stopped data directory and proves the copy: every byte, and every name, owner,
 * mode and size. Only then does it get the name that PostgreSQL starts from. A finished copy
 * is compared again, so that a command that was cut off after it can go on.
 */
export const COPY = `set -euo pipefail
from=$1 to=$2 name=$3
fail() { echo "$1" >&2; exit 1; }
[ -f "$from/PG_VERSION" ] || from=$from/pgdata
[ "$(cat "$from/PG_VERSION")" = 17 ] || fail "The source is not a PostgreSQL 17 database."
[ ! -e "$from/postmaster.pid" ] || fail "The source was not stopped cleanly."
pg_controldata "$from" | grep -q '^Database cluster state: *shut down$' ||
  fail "The source was not stopped cleanly."
list() {
  (cd "$1" && find . -type d -printf '%P d %m %U:%G\\n' -o -printf '%P %y %m %U:%G %s %l\\n' | LC_ALL=C sort)
}
same() {
  diff -r --no-dereference "$from" "$1" && cmp <(list "$from") <(list "$1") &&
    [ "$(stat -c '%u:%g:%a' "$1")" = 999:999:700 ]
}
if [ -e "$to/$name" ]; then
  same "$to/$name" || fail "The target already holds another database."
  echo "Already copied, identical"
  exit 0
fi
size=$(du -sk "$from" | cut -f1)
free=$(df -Pk "$to" | awk 'NR==2 {print $4}')
[ $((free - size)) -ge $((${COPY_SPARE_GIB} * 1024 * 1024)) ] ||
  fail "Docker's disk has $((free / 1048576)) GiB free. The copy needs $((size / 1048576)), and ${COPY_SPARE_GIB} must stay free."
# An unfinished copy of an earlier run. The shell stops here if a name is ever empty.
rm -rf "\${to:?}/\${name:?}.partial"
cp -a "$from" "$to/$name.partial"
sync
same "$to/$name.partial" || fail "The copy differs from the original."
files=$(list "$from" | wc -l)
mv -T "$to/$name.partial" "$to/$name"
sync
echo "$files entries, $((size / 1024)) MiB, identical"
`;

/**
 * Both sides are on Docker's disk, so the copy never passes through the Mac. Docker allows a
 * name only once. So a repeated command cannot start a second copy while the first one, whose
 * command was cut off, is still running.
 */
const copy = (from: string, to: string, folders: [string, string], image: string) => [
  ...[
    "docker",
    "run",
    "--rm",
    `--name=${COPYING}`,
    "--network=none",
    "--user=0",
    "--cpus=4",
    "--memory=1g",
  ],
  ...[`--volume=${from}:/from:ro`, `--volume=${to}:/to`, "--entrypoint=bash", image],
  ...["-c", COPY, "copy", `/from${folders[0]}`, `/to${folders[1]}`, "pgdata"],
];

/** Programs that still use the database. The backup is stopped by the command itself. */
const CONNECTED = `SELECT string_agg(DISTINCT usename, ', ') FROM pg_stat_activity
WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND usename <> 'minsky_backup'`;

/**
 * PostgreSQL writes this file at every start and stop. While it is the same on both sides,
 * neither the original nor the copy was started since the copy was made.
 */
const unchanged = (old: Old, profile: string) => [
  ...["docker", "run", "--rm", "--network=none", "--user=0", `--volume=${old.volume}:/from:ro`],
  ...[`--volume=${profile}:/to:ro`, "--entrypoint=bash", old.image, "-c"],
  `from=/from; [ -f $from/PG_VERSION ] || from=/from/pgdata; cmp $from/global/pg_control /to/${CLAIM}/pgdata/global/pg_control`,
];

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
  const restart = mac.read(inspect(container, "{{.HostConfig.RestartPolicy.Name}}"));
  if (!volume || !port || !image || !restart) return undefined;
  return { container, retired: `${container}-before-minikube`, volume, port, image, restart };
}

const users = (mac: Mac, volume: string) =>
  mac.read(["docker", "ps", `--filter=volume=${volume}`, "--format={{.Names}}"]);
const running = (mac: Mac, container: string) =>
  mac.read(inspect(container, "{{.State.Running}}")) === "true";
const closedName = ({ container }: Old) => `${container}-closed`;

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
    /** By name. A label would also match every container that anybody starts from the image. */
    backupContainers: () =>
      ["backup", "watch"]
        .map((service) => `${profile}-backup-${service}-1`)
        .filter((name) => dockerHas(mac, "container", name)),
  };
}

/**
 * What is missing on Docker's disk for a move, looked at before anything is stopped. The
 * database is needed there twice: as the copy, and once more while a backup is being tested.
 */
export function lackingSpace(mac: Mac, profile: string, volume: string): string | undefined {
  const listed = mac.read(["docker", "system", "df", "--verbose", "--format={{json .Volumes}}"]);
  const volumes = JSON.parse(listed ?? "[]") as { Name: string; Size: string }[];
  const size = bytes(volumes.find(({ Name }) => Name === volume)?.Size ?? "");
  const free = Number(
    mac.read(["docker", "exec", profile, "df", "--output=avail", "-B1", "/var"])?.split("\n")[1]
  );
  if (!size || !free) return "The free space on Docker's disk cannot be read.";
  const wanted = 2 * size + DOCKER_SPARE_GIB * GIB;
  return free < wanted
    ? `Docker's disk has ${gib(free)} GiB free. This move needs ${gib(wanted)}: twice the database (${gib(size)}) and ${DOCKER_SPARE_GIB} to spare.`
    : undefined;
}

/** Whether the way back has room, asked while everything still runs. */
function lackingWayBack(mac: Mac, profile: string): string | undefined {
  const look =
    'du -s --block-size=1 "$0" 2>/dev/null | cut -f1; df --output=avail -B1 /var | tail -n 1';
  const answer = mac.read(["docker", "exec", profile, "sh", "-c", look, `/var/${CLAIM}/pgdata`]);
  const [size, free] = (answer ?? "").split("\n").map(Number);
  if (!size || !free) return "The free space on Docker's disk cannot be read.";
  const wanted = size + COPY_SPARE_GIB * GIB;
  return free < wanted
    ? `Docker's disk has ${gib(free)} GiB free. The way back needs ${gib(wanted)}: the database (${gib(size)}) and ${COPY_SPARE_GIB} to spare. Nothing was stopped.`
    : undefined;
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
  else if (running(mac, COPYING))
    found.push(
      "The copy of an earlier run is still going. Wait until it is done, then repeat this."
    );
  // Also on a repeated run: until the copy has started, the original must not change.
  else if (!old.started && users(mac, old.volume) !== "")
    found.push(`${container} is still running, or its data is in use. Stop it first.`);
  if (old && !known) {
    if (old.image !== mac.read(["docker", "image", "inspect", "--format={{.Id}}", images.db]))
      found.push(`${container} runs another image than ${images.db}.`);
    if (!missingCluster.length && holdsData() !== "no")
      found.push("The cluster already holds a database, or it cannot be looked at.");
    const space = missingCluster.length ? undefined : lackingSpace(mac, profile, old.volume);
    if (space) found.push(space);
  }
  const rights = mac.file(LOGINS_FILE);
  if (!rights) found.push(`${LOGINS_FILE} is missing.`);
  if (found.length || !old) return { obstacles: found, steps: [] };

  const passwords = () =>
    LOGINS.map((login) => [login, mac.file(`${place.client(login)}/pass`) ?? ""]);
  /** Changes with the rights and with every password, and gives none of them away. */
  const mark = () =>
    new Bun.CryptoHasher("sha256").update(JSON.stringify([rights, passwords()])).digest("hex");
  const closed = closedName(old);
  return {
    obstacles: [],
    steps: [
      {
        name: `Retire ${container}: new name ${old.retired}, no automatic start, port ${old.port} taken`,
        done: () => running(mac, closed) && !dockerHas(mac, "container", old.container),
        run: () => {
          mac.write(oldPath(home), JSON.stringify(old));
          if (dockerHas(mac, "container", old.container)) {
            mac.act(["docker", "update", "--restart=no", old.container]);
            mac.act(["docker", "rename", old.container, old.retired]);
          }
          if (dockerHas(mac, "container", closed)) mac.act(["docker", "rm", "--force", closed]);
          // Docker refuses to start the old container while another one has its port. This
          // comes before the copy, so that the original cannot move on unnoticed.
          mac.act([
            ...["docker", "run", "--detach", `--name=${closed}`, "--restart=unless-stopped"],
            ...["--memory=16m", "--cpus=0.1", "--read-only", "--cap-drop=ALL"],
            ...[`--publish=127.0.0.1:${old.port}:5432`, "--entrypoint=sleep", old.image],
            "infinity",
          ]);
        },
      },
      {
        name: `Copy the database of ${container} into the cluster and compare every byte`,
        done: () => taken() !== undefined && holdsData() === "yes",
        run: () => {
          mac.act(copy(old.volume, profile, ["", `/${CLAIM}`], old.image));
        },
      },
      {
        name: "Start the database in the cluster",
        done: () => replicas("statefulset", "postgres") === "1" && ready(),
        run: () => {
          if (!taken()?.started) {
            if (mac.read(unchanged(old, profile)) === undefined)
              throw Error(`${old.retired} was started again after it was copied. See INSTALL.md.`);
            mac.write(oldPath(home), JSON.stringify({ ...old, started: true }));
          }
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
  if (mac.file(place.backupKey) === undefined && mac.read(["ls", "-A", `${place.backup}/archive`]))
    found.push(`There are backups in ${place.backup}, but their key ${place.backupKey} is gone.`);
  return {
    obstacles: found,
    steps: [
      backupKey(mac, settings),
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
        done: () => backupContainers().filter((name) => running(mac, name)).length === 2,
        run: () => {
          // Again, because the program in it may have changed since the installation.
          buildBackup(mac);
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
    done: () => backupContainers().length === 0,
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
  if (!old?.started)
    found.push(
      "No database was started in this cluster. Finish `database`, or go back with `remove`."
    );
  else if (old.handedTo && old.handedTo !== container)
    found.push(`This cluster already handed its database to ${old.handedTo}.`);
  // Something of this name is fine if an earlier run of this command made it.
  const labels = { container: ".Config.Labels", volume: ".Labels" };
  for (const kind of ["container", "volume"] as const) {
    const owner = [`--format={{index ${labels[kind]} "minsky.handback"}}`, container];
    if (dockerHas(mac, kind, container))
      if (mac.read(["docker", kind, "inspect", ...owner]) !== profile)
        found.push(`A Docker ${kind} named ${container} exists already.`);
  }
  if (!found.length)
    for (const app of ["reviewer", "ops"])
      if (replicas("deployment", app) !== "0")
        found.push(`${app} still runs in the cluster. Stop it first.`);
  // Looked at before anything stops, so that a refusal leaves the backup running.
  if (!found.length && replicas("statefulset", "postgres") !== "0") {
    const busy = ready() ? ask(CONNECTED) : undefined;
    if (busy === undefined) found.push("The database in the cluster does not answer.");
    else if (busy) found.push(`Still connected: ${busy}. Stop these programs first.`);
    const lacking = lackingWayBack(mac, profile);
    if (lacking) found.push(lacking);
  }
  if (found.length || !old) return { obstacles: found, steps: [] };

  return {
    obstacles: [],
    steps: [
      // First, or it would report the stopped backup to the phone as a fault.
      ...jobRemovalSteps(mac, settings),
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
        done: () => holdsData() === "no" && dockerHas(mac, "volume", container),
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
        done: () => running(mac, container) && oldDatabase(mac, home)?.handedTo === container,
        run: () => {
          if (!running(mac, container)) {
            // A container that an earlier run made, but could not start. Its data is a volume.
            for (const name of [closedName(old), container])
              if (dockerHas(mac, "container", name)) mac.act(["docker", "rm", "--force", name]);
            mac.act([
              ...["docker", "run", "--detach", `--name=${container}`, `--restart=${old.restart}`],
              ...[`--label=minsky.handback=${profile}`, `--publish=127.0.0.1:${old.port}:5432`],
              ...[`--volume=${container}:${DATA}`, `--env=PGDATA=${DATA}/pgdata`, old.image],
            ]);
          }
          mac.write(oldPath(home), JSON.stringify({ ...old, handedTo: container }));
        },
      },
    ],
  };
}

/** Without the cluster the old container is the only database left. It stays stopped. */
const reopen = (mac: Mac, old: Old): Step => ({
  name: `Free port ${old.port} and give ${old.retired} its name ${old.container} back`,
  done: () =>
    !dockerHas(mac, "container", closedName(old)) && !dockerHas(mac, "container", old.retired),
  run: () => {
    if (dockerHas(mac, "container", closedName(old)))
      mac.act(["docker", "rm", "--force", closedName(old)]);
    if (!dockerHas(mac, "container", old.retired)) return;
    // The name comes last. It is what shows that this step is done.
    mac.act(["docker", "update", `--restart=${old.restart}`, old.retired]);
    mac.act(["docker", "rename", old.retired, old.container]);
  },
});

export function removePlan(mac: Mac, settings: Settings, withDatabase: boolean): Plan {
  const { home, profile } = settings;
  const { ours, holdsData, minikube, place, node } = shared(mac, settings);
  const record = installed(mac, home);
  // The volume holds the database and outlives its container, so all three count.
  const left = KINDS.filter((kind) => dockerHas(mac, kind, profile));
  const mine = record?.profile === profile && (node() === undefined || ours());
  const found: string[] = [];
  if (record && record.profile !== profile)
    found.push(`${home} belongs to the cluster ${record.profile}.`);
  else if (left.length && !mine)
    found.push(`The Docker ${left[0]} ${profile} was not created from ${home}. It stays.`);
  else if (left.includes("volume") && !withDatabase && holdsData() !== "no")
    found.push(
      "The cluster holds a database, or it cannot be looked at. Hand it back first, or add --with-database to delete it."
    );
  // An empty answer also stands for a folder that is not there. No answer is no permission.
  const inside = () => {
    const names = mac.read(["sh", "-c", 'if [ -e "$0" ]; then ls -A "$0"; fi', home]);
    if (names === undefined) throw Error(`${home} cannot be read. Nothing in it is deleted.`);
    return names.split("\n").filter(Boolean);
  };
  // Looked at before anything stops, with a record as well.
  const strange = found.length ? [] : inside().filter((name) => !BACKUPS.includes(name));
  if (!record && strange.length)
    found.push(
      `${home} has no install.json. Either this command did not make it, or an installation stopped before its cluster existed. Then repeat \`install\`, or look into the folder and delete it yourself.`
    );
  /** A write that was cut off leaves the name with a number behind it (mac.ts). */
  const nameOf = (entry: string) => entry.replace(/\.\d+$/, "");
  const rank = (entry: string) => OWN_NAMES.indexOf(nameOf(entry));
  const rest = () =>
    inside()
      .filter(
        (entry) => rank(entry) >= 0 || (nameOf(entry) !== entry && nameOf(entry) === "backup.key")
      )
      // The rest of a cut-off write goes before the file itself, so that the record is last.
      .sort((a, b) => rank(a) - rank(b) || b.length - a.length);
  const names = () => notedNames(mac, place);
  const { made, marks, madeAgain, found: there } = names();
  const keeping = [
    there.length ? ` Keeps, as they were there before it: ${there.join(", ")}.` : "",
    madeAgain.length ? ` Keeps, as they were made again since: ${madeAgain.join(", ")}.` : "",
    marks.length ? " With them go the marks that say who made them." : "",
  ].join("");
  const old = oldDatabase(mac, home);
  return {
    obstacles: found,
    steps: [
      ...jobRemovalSteps(mac, settings),
      stopBackup(mac, settings),
      {
        name: `Delete the cluster ${profile} and everything in it`,
        done: () => !KINDS.some((kind) => dockerHas(mac, kind, profile)),
        run: () => {
          mac.act(minikube("delete"));
        },
      },
      ...(old && !old.handedTo ? [reopen(mac, old)] : []),
      {
        name: `Remove the names it gave to images. Deletes: ${made.join(", ") || "none"}.${keeping}`,
        done: () => names().made.length + names().marks.length === 0,
        run: () => {
          // The marks last: a name whose mark went first would count as somebody else's.
          const { made, marks } = names();
          mac.act(["docker", "image", "rm", ...made, ...marks]);
        },
      },
      {
        name: `Delete keys and settings in ${home}. Backups and their key stay`,
        done: () => rest().length === 0,
        run: () => {
          // Only an answer that says "empty" may cost a backup folder. No answer keeps it. And
          // without our record a folder of that name can be anybody's.
          if (record && mac.read(["ls", "-A", `${place.backup}/archive`]) === "")
            // The folder last: it is what tells a repeated command that the key may go.
            for (const name of [place.backupKey, place.backup]) mac.erase(name);
          for (const name of rest()) mac.erase(`${home}/${name}`);
          // Anything else in the folder is not ours, and keeps it.
          if (inside().length === 0) mac.erase(home);
        },
      },
    ],
  };
}
