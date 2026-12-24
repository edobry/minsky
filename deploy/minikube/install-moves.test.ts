/**
 * Moves a pretend database in and out on a pretend Docker that keeps state. Each command is
 * also cut off before and after every single change and then repeated.
 */
import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { COPY, COPY_SPARE_GIB, DOCKER_SPARE_GIB, isProtected } from "./install-data";
import { RESTORE_TEST_SPARE } from "./backup";
import { GIB, LOGINS, installSteps, perform } from "./install-steps";
import { main, parse } from "./install";
import type { Mac } from "./mac";

const HOME = "/private/cluster";
const PROFILE = "test-move";
const OLD = "old-pg";
const RETIRED = `${OLD}-before-minikube`;
const CLOSED = `${OLD}-closed`;
const NEW = "new-pg";
const IMAGE_ID = `sha256:${"ab12".repeat(16)}`;
const OTHER_IMAGE_ID = `sha256:${"cd34".repeat(16)}`;
const PORT = "55432";
const BACKUP = [`${PROFILE}-backup-backup-1`, `${PROFILE}-backup-watch-1`];
const ALARM = `${homedir()}/Library/LaunchAgents/dev.minsky.backup-alarm.${PROFILE}.plist`;
const OLD_RECORD = `${HOME}/old-database.json`;
const LIBRARY = "docker.io/library/";

interface Container {
  running: boolean;
  restart: string;
  volume?: string;
  port?: string;
  label?: string;
}
/** `rows` stands for the contents, `control` for the file that every start and stop changes. */
interface Data {
  rows: string;
  control: number;
}

class PretendDocker {
  answers = true;
  containers = new Map<string, Container>();
  volumes = new Map<string, { data?: Data; label?: string }>();
  files = new Map<string, string>();
  cluster?: { data?: Data; replicas: number; away: Data[] };
  apps = "0";
  backup = false;
  /** Whether macOS runs the job that reports trouble with the backup. */
  alarm = false;
  connected = "";
  mark = "";
  freeGib = 100;
  unreadable = "";
  /** Names that images have on the Mac. All installations share them. */
  tags = new Set<string>();
  /** Images in the nodes, as "node name", and whether the node must keep them. */
  loaded = new Map<string, boolean>();
  /** Everything that was changed, and after how many changes the command is cut off. */
  changes: string[] = [];
  cut?: { at: number; before: boolean };

  constructor() {
    this.volumes.set("old-volume", { data: { rows: "before the move", control: 1 } });
    this.containers.set(OLD, {
      ...{ running: false, restart: "always", volume: "old-volume", port: PORT },
    });
    this.containers.set(PROFILE, { running: true, restart: "unless-stopped" });
    this.volumes.set(PROFILE, {});
    this.cluster = { replicas: 0, away: [] };
    this.files.set(
      `${HOME}/install.json`,
      JSON.stringify({ profile: PROFILE, port: 51382, node: `id of ${PROFILE}` })
    );
    this.files.set(`${import.meta.dir}/logins.sql`, "SELECT 'rights';");
    for (const [i, login] of LOGINS.entries())
      this.files.set(`${HOME}/clients/${login}/pass`, String(i % 10).repeat(48));
  }

  start(name: string) {
    const container = this.containers.get(name);
    if (!container) throw Error(`No such container: ${name}`);
    for (const [other, { running, port }] of this.containers)
      if (other !== name && running && port && port === container.port)
        throw Error("port is already allocated");
    container.running = true;
    const data = this.volumes.get(container.volume ?? "")?.data;
    if (data) data.control += 1;
  }

  #look(argv: string[], input = ""): string | undefined {
    const text = argv.join(" ");
    const name = argv.at(-1) ?? "";
    const container = this.containers.get(name);
    const names = (map: Map<string, unknown>) => [...map.keys()].join("\n");
    const has = (part: string) => text.includes(part);
    if (has("launchctl print")) return this.alarm ? "running" : undefined;
    if (argv[0] === "docker" && !this.answers) return undefined;
    if (has("docker container ls"))
      return [
        names(this.containers),
        ...(this.backup ? BACKUP : []),
        // Another container of the same image. It is not part of this backup.
        "somebody-elses-backup-1",
      ].join("\n");
    if (has("docker volume ls")) return names(this.volumes);
    if (has("docker network ls")) return this.cluster ? PROFILE : "";
    if (has("docker info")) return "20000000000";
    if (has("--filter=volume="))
      return [...this.containers]
        .filter(([, c]) => c.running && c.volume && has(`volume=${c.volume}`))
        .map(([n]) => n)
        .join("\n");
    if (has("docker container inspect")) {
      if (!container) return undefined;
      if (has(".State.Running")) return String(container.running);
      if (has(".Mounts")) return container.volume;
      if (has("PortBindings")) return container.port;
      if (has("RestartPolicy")) return container.restart;
      if (has("minsky.handback")) return container.label ?? "";
      if (has(".Image")) return IMAGE_ID;
      return `id of ${name}`;
    }
    if (has("docker volume inspect")) return this.volumes.get(name)?.label ?? "";
    if (has("docker image inspect")) return name.includes("other") ? OTHER_IMAGE_ID : IMAGE_ID;
    // Names as Docker prints them: without the registry of the library. A filter may compare with
    // that form only, so a question for one name by its long form finds nothing here.
    if (has("docker image ls")) {
      const short = [...this.tags].map((tag) => tag.replace(LIBRARY, ""));
      if (has("--format")) return short.join("\n");
      return short.includes(name) ? "an id" : "";
    }
    if (has("crictl inspecti")) return this.loaded.get(`${argv[2]} ${name}`)?.toString();
    if (has("docker system df")) return JSON.stringify([{ Name: "old-volume", Size: "16GB" }]);
    if (has("du -s --block-size=1")) return `${16e9}\n${this.freeGib * 1024 ** 3}`;
    if (has("df --output=avail")) return `Avail\n${this.freeGib * 1024 ** 3}`;
    if (has("docker exec") && !this.containers.has(PROFILE)) return undefined;
    if (has("then echo yes")) return this.cluster?.data ? "yes" : "no";
    if (has("pg_control "))
      return this.volumes.get("old-volume")?.data?.control === this.cluster?.data?.control
        ? ""
        : undefined;
    if (has("ls -A")) {
      if (name === this.unreadable) return undefined;
      // A path that ends with "/" stands for an empty folder.
      const inside = [...this.files.keys()].filter((path) => path.startsWith(`${name}/`));
      // The real `ls` fails when there is no such folder, unless somebody asks for that first.
      if (!inside.length && argv[0] === "ls") return undefined;
      const names = inside.map((path) => path.slice(name.length + 1).split("/")[0]);
      return [...new Set(names)].filter(Boolean).join("\n");
    }
    if (!this.cluster) return undefined;
    if (has("get statefulset postgres")) return String(this.cluster.replicas);
    if (has("get deployment")) return this.apps;
    if (has("get pod postgres-0")) return this.cluster.replicas ? "True" : undefined;
    if (has("psql")) return input.includes("shobj_description") ? this.mark : this.connected;
    return undefined;
  }

  #change(argv: string[], input = "") {
    const text = argv.join(" ");
    const name = argv.at(-1) ?? "";
    const has = (part: string) => text.includes(part);
    const option = (key: string) =>
      argv.find((part) => part.startsWith(`--${key}=`))?.slice(key.length + 3);
    const cluster = this.cluster;
    if (has("docker tag")) this.tags.add(name);
    else if (has("docker image rm"))
      for (const tag of argv.slice(3))
        this.tags.delete(tag.startsWith(LIBRARY) ? tag : `${LIBRARY}${tag}`);
    // Loading an image into a cluster.
    else if (argv[0] === "/bin/bash") this.loaded.set(`${name} ${argv.at(-2)}`, false);
    else if (has("images label"))
      for (const image of this.loaded.keys()) this.loaded.set(image, true);
    else if (has("launchctl bootout")) this.alarm = false;
    else if (has("docker rename")) {
      const container = this.containers.get(argv[2]);
      if (!container || this.containers.has(name)) throw Error("rename failed");
      this.containers.delete(argv[2]);
      this.containers.set(name, container);
    } else if (has("docker update")) {
      const container = this.containers.get(name);
      if (!container) throw Error("no such container");
      container.restart = option("restart") ?? "";
    } else if (has("docker rm")) this.containers.delete(name);
    else if (has("cp -a")) {
      const [from, to] = [cluster?.data, this.volumes.get(NEW)];
      const incoming = has("old-volume:/from");
      const source = incoming ? this.volumes.get("old-volume")?.data : from;
      const target = incoming ? cluster : to;
      if (!source || !target) throw Error("nothing to copy");
      if (target.data && target.data.rows !== source.rows) throw Error("holds another database");
      target.data ??= { ...source };
    } else if (has("docker run --detach")) {
      const created = option("name") ?? "";
      if (this.containers.has(created)) throw Error("name is already in use");
      this.containers.set(created, {
        ...{
          running: false,
          restart: option("restart") ?? "",
          label: option("label")?.split("=")[1],
        },
        ...{ volume: option("volume")?.split(":")[0], port: option("publish")?.split(":")[1] },
      });
      this.start(created);
    } else if (has("docker volume create"))
      this.volumes.set(name, { data: this.volumes.get(name)?.data, label: PROFILE });
    else if (has("mv -T") && cluster?.data) {
      cluster.away.push(cluster.data);
      cluster.data = undefined;
    } else if (has("scale statefulset/postgres") && cluster) {
      cluster.replicas = Number(option("replicas"));
      if (cluster.replicas && cluster.data) cluster.data.control += 1;
    } else if (has("psql")) this.mark = /IS '([0-9a-f]{64})'/.exec(input)?.[1] ?? this.mark;
    else if (has("compose") && has("down")) this.backup = false;
    else if (has("minikube delete")) {
      this.cluster = undefined;
      this.containers.delete(PROFILE);
      this.volumes.delete(PROFILE);
    } else if (!has("wait")) throw Error(`Unknown command: ${text}`);
  }

  mac(): Mac {
    const step = (what: string, change: () => void) => {
      const count = this.changes.length + 1;
      if (this.cut?.before && this.cut.at === count) throw Error("cut off");
      change();
      this.changes.push(what);
      if (this.cut && !this.cut.before && this.cut.at === count) throw Error("cut off");
    };
    return {
      read: (argv, input) => this.#look(argv, input),
      file: (path) => this.files.get(path),
      act: (argv, input) => {
        step(argv.join(" "), () => this.#change(argv, input));
        return "";
      },
      write: (path, text) => step(`write ${path}`, () => this.files.set(path, text)),
      erase: (path) =>
        step(`erase ${path}`, () => {
          for (const key of [...this.files.keys()])
            if (key === path || key.startsWith(`${path}/`)) this.files.delete(key);
        }),
    };
  }

  run(...argv: string[]) {
    const lines: string[] = [];
    this.changes = [];
    const options = ["--home", HOME, "--profile", PROFILE, "--port", "51382"];
    const code = main(
      [...argv, ...options],
      (line) => lines.push(line),
      () => this.mac()
    );
    return { code, text: lines.join("\n") };
  }

  /** The state that counts in the end, without the counters. */
  picture() {
    return {
      containers: Object.fromEntries([...this.containers].sort()),
      volumes: [...this.volumes].map(([name, { data }]) => [name, data?.rows]).sort(),
      cluster: this.cluster && {
        ...{ replicas: this.cluster.replicas, rows: this.cluster.data?.rows },
        away: this.cluster.away.map(({ rows }) => rows),
      },
      files: [...this.files.keys()].sort(),
      record: this.files.get(OLD_RECORD),
    };
  }
}

const moveIn = ["database", "--from", OLD, "--execute"];
const moveOut = ["handback", "--to", NEW, "--execute"];
/** A cluster that took the database over and wrote to it. */
function moved() {
  const docker = new PretendDocker();
  expect(docker.run(...moveIn).code).toBe(0);
  if (docker.cluster?.data) docker.cluster.data.rows = "written in the cluster";
  docker.backup = true;
  docker.alarm = true;
  docker.files.set(ALARM, "a job");
  return docker;
}

/** Cuts the command off at every point, repeats it, and expects the same end every time. */
function survivesEveryCut(prepare: () => PretendDocker, command: string[]) {
  const whole = prepare();
  expect(whole.run(...command).code).toBe(0);
  const count = whole.changes.length;
  expect(count).toBeGreaterThan(3);
  for (let at = 1; at <= count; at++)
    for (const before of [true, false]) {
      const docker = prepare();
      docker.cut = { at, before };
      expect(() => docker.run(...command)).toThrow("cut off");
      docker.cut = undefined;
      const where = `${before ? "before" : "after"} ${whole.changes[at - 1].slice(0, 80)}`;
      expect({ where, code: docker.run(...command).code }).toEqual({ where, code: 0 });
      expect({ where, ...docker.picture() }).toEqual({ where, ...whole.picture() });
    }
}

describe("a command that was cut off can be repeated", () => {
  test("moving in", () => survivesEveryCut(() => new PretendDocker(), moveIn));
  test("moving out", () => survivesEveryCut(moved, moveOut));
  test("removing", () => survivesEveryCut(moved, ["remove", "--with-database", "--execute"]));
  test("removing what cut-off writes and an unused backup left", () =>
    survivesEveryCut(() => {
      const docker = moved();
      for (const name of ["install.json.4711", "backup.key", "backup/compose.yaml"])
        docker.files.set(`${HOME}/${name}`, "x");
      docker.files.set(`${HOME}/backup/archive/`, "");
      return docker;
    }, ["remove", "--with-database", "--execute"]));
});

describe("database", () => {
  test("retires the old container first, then copies, then starts", () => {
    const docker = new PretendDocker();
    expect(docker.run(...moveIn).code).toBe(0);
    const at = (part: string) => docker.changes.findIndex((change) => change.includes(part));
    expect(at(`docker rename ${OLD} ${RETIRED}`)).toBeGreaterThan(at(`write ${OLD_RECORD}`));
    expect(at(`--name=${CLOSED}`)).toBeLessThan(at("cp -a"));
    expect(at("cp -a")).toBeLessThan(at("--replicas=1"));
    expect(docker.changes[at("cp -a")]).toContain("--volume=old-volume:/from:ro");
    expect(docker.changes[at("cp -a")]).toContain("--network=none");
    expect(() => docker.start(RETIRED)).toThrow("port is already allocated");
    expect(docker.run(...moveIn).text).toContain("Nothing to do.");
  });

  test("gives the passwords through standard input only", () => {
    const docker = new PretendDocker();
    const inputs: string[] = [];
    const mac = docker.mac();
    const watched: Mac = {
      ...mac,
      act: (argv, input) => {
        if (input) inputs.push(input);
        return mac.act(argv, input);
      },
    };
    main(
      [...moveIn, "--home", HOME, "--profile", PROFILE],
      () => {},
      () => watched
    );
    const pass = (login: string) => docker.files.get(`${HOME}/clients/${login}/pass`) ?? "";
    expect(inputs[0]).toBe("SELECT 'rights';");
    for (const login of LOGINS)
      expect(inputs[1]).toContain(`ALTER ROLE ${login} PASSWORD '${pass(login)}'`);
    expect(docker.changes.filter((change) => LOGINS.some((l) => change.includes(pass(l))))).toEqual(
      []
    );
  });

  test("never copies a database that is still running", () => {
    const docker = new PretendDocker();
    docker.start(OLD);
    const { code, text } = docker.run(...moveIn);
    expect(code).toBe(1);
    expect(text).toContain(`${OLD} is still running, or its data is in use.`);
    expect(docker.changes).toEqual([]);
  });

  test("refuses on a repeated run too, if the old database was started in between", () => {
    const docker = new PretendDocker();
    docker.cut = { at: 1, before: false };
    expect(() => docker.run(...moveIn)).toThrow("cut off");
    docker.cut = undefined;
    docker.start(OLD);
    expect(docker.run(...moveIn).code).toBe(1);
    expect(docker.changes).toEqual([]);
    expect(docker.containers.get(OLD)?.running).toBe(true);
  });

  test("never starts a copy whose original went on", () => {
    const docker = new PretendDocker();
    const whole = new PretendDocker();
    whole.run(...moveIn);
    docker.cut = { at: whole.changes.findIndex((c) => c.includes("cp -a")) + 1, before: false };
    expect(() => docker.run(...moveIn)).toThrow("cut off");
    docker.cut = undefined;
    // Somebody removes the container that holds the port and uses the old database again.
    docker.containers.delete(CLOSED);
    docker.start(RETIRED);
    const retired = docker.containers.get(RETIRED);
    if (retired) retired.running = false;
    expect(() => docker.run(...moveIn)).toThrow("was started again after it was copied");
    expect(docker.cluster?.replicas).toBe(0);
  });

  test("never writes over a database in the cluster", () => {
    const docker = new PretendDocker();
    if (docker.cluster) docker.cluster.data = { rows: "another", control: 9 };
    const { code, text } = docker.run(...moveIn);
    expect(code).toBe(1);
    expect(text).toContain("The cluster already holds a database");
    expect(docker.changes).toEqual([]);
  });

  test("needs room for the copy, and for the restore test of a backup beside it", () => {
    const docker = new PretendDocker();
    // After the copy the restore test must still pass its own check (backup.ts).
    expect(DOCKER_SPARE_GIB * GIB).toBeGreaterThanOrEqual(RESTORE_TEST_SPARE);
    // Twice 16 GB are 29.8 GiB.
    docker.freeGib = 53;
    const { code, text } = docker.run("database", "--from", OLD);
    expect(code).toBe(1);
    expect(text).toContain("53.0 GiB free. This move needs 53.8");
    docker.freeGib = 54;
    expect(docker.run("database", "--from", OLD).code).toBe(0);
  });

  test("needs the file with the rights", () => {
    const docker = new PretendDocker();
    docker.files.delete(`${import.meta.dir}/logins.sql`);
    expect(docker.run(...moveIn)).toMatchObject({ code: 1 });
    expect(docker.changes).toEqual([]);
  });

  test("proves the copy before PostgreSQL can find it", () => {
    const steps = ["shut down", "rm -rf", "cp -a", 'same "$to/$name.partial"', "mv -T"];
    const at = steps.map((part) => COPY.lastIndexOf(part));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[0]).toBeGreaterThan(0);
    for (const check of ["diff -r", "cmp <(", "999:999:700"]) expect(COPY).toContain(check);
    expect(Bun.spawnSync(["bash", "-n", "-c", COPY]).exitCode).toBe(0);
  });
});

describe("handback", () => {
  test("brings along what was written in the cluster and closes the copy there", () => {
    const docker = moved();
    expect(docker.run(...moveOut).code).toBe(0);
    expect(docker.volumes.get(NEW)?.data?.rows).toBe("written in the cluster");
    expect(docker.containers.get(NEW)).toMatchObject({ running: true, port: PORT });
    expect(docker.containers.get(NEW)?.restart).toBe("always");
    expect(docker.cluster?.data).toBeUndefined();
    expect(docker.changes.some((change) => change.includes("psql"))).toBe(true);
    expect(docker.run("handback", "--to", "third-pg").text).toContain(
      `already handed its database to ${NEW}`
    );
  });

  test("refuses after a move that never got as far as the copy", () => {
    const docker = new PretendDocker();
    docker.cut = { at: 4, before: false };
    expect(() => docker.run(...moveIn)).toThrow("cut off");
    docker.cut = undefined;
    const { code, text } = docker.run(...moveOut);
    expect(code).toBe(1);
    expect(text).toContain("No database was started in this cluster.");
    expect(docker.changes).toEqual([]);
  });

  test("changes nothing while something still uses the database", () => {
    const cases: [string, (docker: PretendDocker) => void][] = [
      ["reviewer still runs in the cluster.", (docker) => (docker.apps = "1")],
      ["Still connected: minsky_cli.", (docker) => (docker.connected = "minsky_cli")],
      [
        `A Docker container named ${NEW} exists`,
        (d) => d.containers.set(NEW, { running: false, restart: "no" }),
      ],
      [`A Docker volume named ${NEW} exists`, (docker) => docker.volumes.set(NEW, {})],
    ];
    for (const [reason, arrange] of cases) {
      const docker = moved();
      arrange(docker);
      const { code, text } = docker.run(...moveOut);
      expect(code).toBe(1);
      expect(text).toContain(reason);
      expect(docker.changes).toEqual([]);
      expect(docker.backup).toBe(true);
    }
  });
});

describe("room for the way back", () => {
  test("is asked for before anything stops", () => {
    const docker = moved();
    docker.freeGib = 29;
    const { code, text } = docker.run(...moveOut);
    expect(code).toBe(1);
    expect(text).toContain("The way back needs 29.9: the database (14.9) and 15 to spare");
    expect(docker.changes).toEqual([]);
  });

  test("is there wherever the way in was possible, without what a restore test needs", () => {
    const docker = moved();
    // More than the way back needs, less than the database and the spare part of the way in.
    docker.freeGib = 35;
    expect(35).toBeLessThan(14.9 + DOCKER_SPARE_GIB);
    expect(docker.run(...moveOut).code).toBe(0);
    // The copy itself asks once more, and must not ask for more than that.
    expect(COPY).toContain(`-ge $((${COPY_SPARE_GIB} * 1024 * 1024))`);
    expect(COPY_SPARE_GIB).toBeLessThan(DOCKER_SPARE_GIB);
  });
});

test("nobody hears an alarm when the backup is stopped on purpose", () => {
  for (const command of [moveOut, ["remove", "--with-database", "--execute"]]) {
    const docker = moved();
    expect(docker.run(...command).code).toBe(0);
    const at = (part: string) => docker.changes.findIndex((change) => change.includes(part));
    expect(at("launchctl bootout")).toBe(0);
    expect(at("compose")).toBeGreaterThan(at(`erase ${ALARM}`));
    expect(docker.files.has(ALARM)).toBe(false);
  }
});

describe("remove", () => {
  test("does nothing when Docker does not answer", () => {
    const docker = moved();
    const before = docker.picture();
    docker.answers = false;
    for (const extra of [[], ["--with-database"]])
      expect(() => docker.run("remove", ...extra, "--execute")).toThrow("Docker does not answer");
    expect(docker.changes).toEqual([]);
    expect(docker.picture()).toEqual(before);
  });

  test("keeps a database unless told otherwise", () => {
    const docker = moved();
    const { code, text } = docker.run("remove", "--execute");
    expect(code).toBe(1);
    expect(text).toContain("add --with-database to delete it");
    expect(docker.changes).toEqual([]);
  });

  test("leaves the old container as it was, with its name and port", () => {
    const docker = moved();
    expect(docker.run("remove", "--with-database", "--execute").code).toBe(0);
    expect([...docker.containers.keys()]).toEqual([OLD]);
    expect(docker.containers.get(OLD)).toMatchObject({ running: false, restart: "always" });
    docker.start(OLD);
  });

  test("leaves alone what it did not create, whatever is left of it", () => {
    for (const gone of [[], [PROFILE]]) {
      const docker = new PretendDocker();
      for (const name of gone) docker.containers.delete(name);
      docker.files.delete(`${HOME}/install.json`);
      const { code, text } = docker.run("remove", "--with-database", "--execute");
      expect(code).toBe(1);
      expect(text).toContain(`${PROFILE} was not created from ${HOME}. It stays.`);
      expect(docker.changes).toEqual([]);
    }
  });

  test("keeps a volume whose container is gone, because the database is in it", () => {
    const docker = moved();
    docker.containers.delete(PROFILE);
    const { code, text } = docker.run("remove", "--execute");
    expect(code).toBe(1);
    expect(text).toContain("add --with-database to delete it");
    expect(docker.changes).toEqual([]);
    expect(docker.run("remove", "--with-database", "--execute").code).toBe(0);
  });

  test("install does not create a container again over a volume that may hold the database", () => {
    const docker = moved();
    docker.containers.delete(PROFILE);
    const { code, text } = docker.run("install", "--execute");
    expect(code).toBe(1);
    expect(text).toContain("its volume is still there and may hold the database");
    expect(docker.changes).toEqual([]);
  });

  test("deletes only what this command wrote, with a record and without one", () => {
    const foreign = [`${HOME}/holiday.jpg`, `${HOME}/Documents/letter.txt`];
    const docker = moved();
    // What is left of writes that were cut off is ours too.
    for (const name of ["install.json", "backup.key"])
      docker.files.set(`${HOME}/${name}.4711`, "x");
    for (const path of foreign) docker.files.set(path, "mine");
    expect(docker.run("remove", "--with-database", "--execute").code).toBe(0);
    const left = () => [...docker.files.keys()].filter((path) => path.startsWith(HOME)).sort();
    expect(left()).toEqual([...foreign].sort());

    // Nothing in Docker, and no record: this could be anybody's folder.
    docker.files.set(`${HOME}/keys/house`, "mine");
    const { code, text } = docker.run("remove", "--with-database", "--execute");
    expect(code).toBe(1);
    expect(text).toContain("has no install.json");
    expect(docker.changes).toEqual([]);
    expect(left()).toEqual([...foreign, `${HOME}/keys/house`].sort());
  });

  /** What is there when `install` stops before it has made the cluster. */
  function cutOff() {
    const docker = new PretendDocker();
    docker.containers.delete(PROFILE);
    docker.volumes.delete(PROFILE);
    docker.cluster = undefined;
    docker.files.delete(`${HOME}/install.json`);
    docker.files.set(`${HOME}/backup.key`, "k");
    return docker;
  }

  test("says what to do after an installation that stopped before its cluster existed", () => {
    const docker = cutOff();
    const before = docker.picture();
    const { code, text } = docker.run("remove", "--execute");
    expect(code).toBe(1);
    expect(text).toContain("an installation stopped before its cluster existed. Then repeat");
    expect(docker.changes).toEqual([]);
    expect(docker.picture()).toEqual(before);
  });

  test("leaves a folder named backup alone when there is no record", () => {
    const docker = cutOff();
    for (const path of [...docker.files.keys()])
      if (path.startsWith(`${HOME}/clients`)) docker.files.delete(path);
    docker.files.set(`${HOME}/backup/photos`, "mine");
    expect(docker.run("remove", "--execute").code).toBe(0);
    expect(docker.files.has(`${HOME}/backup/photos`)).toBe(true);
    expect(docker.files.has(`${HOME}/backup.key`)).toBe(true);
  });

  test("refuses when the folder cannot be read", () => {
    const docker = moved();
    docker.unreadable = HOME;
    expect(() => docker.run("remove", "--with-database", "--execute")).toThrow("cannot be read");
    // Before the cluster or anything else was touched.
    expect(docker.changes).toEqual([]);
  });

  test("keeps the backups when their folder cannot be read", () => {
    const docker = moved();
    docker.files.set(`${HOME}/backup/archive/x`, "x");
    docker.unreadable = `${HOME}/backup/archive`;
    expect(docker.run("remove", "--with-database", "--execute").code).toBe(0);
    expect(docker.files.has(`${HOME}/backup/archive/x`)).toBe(true);
  });

  test("keeps the backups and their key", () => {
    const docker = moved();
    for (const path of ["backup.key", "backup/archive/x"]) docker.files.set(`${HOME}/${path}`, "x");
    expect(docker.run("remove", "--with-database", "--execute").code).toBe(0);
    const left = [...docker.files.keys()].filter((path) => path.startsWith(HOME)).sort();
    expect(left).toEqual([`${HOME}/backup.key`, `${HOME}/backup/archive/x`]);
  });
});

describe("image names that installations on one Mac share", () => {
  interface Installation {
    home: string;
    profile: string;
  }
  const first: Installation = { home: "/private/first", profile: "test-first" };
  const second: Installation = { home: "/private/second", profile: "test-second" };
  const named = (role: string, id = "ab12ab12ab12") => `docker.io/library/minsky-${role}:${id}`;
  const shared = [named("db"), named("reviewer")];
  const firstNames = [...shared, named("ops")].sort();
  const ownOfSecond = named("ops", "cd34cd34cd34");
  const at = ({ home, profile }: Installation) => ["--home", home, "--profile", profile];
  /** A mark is a second name that says who made the first. `every` includes the marks. */
  const every = (docker: PretendDocker) => [...docker.tags].sort();
  const names = (docker: PretendDocker) => every(docker).filter((tag) => !tag.includes("-by-"));
  /** The cluster's container was made again, so its node has no images. */
  const loseImages = (docker: PretendDocker, { profile }: Installation) => {
    for (const key of [...docker.loaded.keys()])
      if (key.startsWith(`${profile} `)) docker.loaded.delete(key);
  };
  const imagesStep = (docker: PretendDocker, where: Installation, ...more: string[]) => {
    const { settings } = parse(["install", ...at(where), ...more]);
    const step = installSteps(docker.mac(), settings).find(({ name }) =>
      name.startsWith("Images of")
    );
    if (!step) throw Error("The step for the images is gone.");
    return step;
  };

  /**
   * The step of `install` that names the images and loads them, run as `install --execute` runs
   * it: only when it finds its work not done.
   */
  function install(docker: PretendDocker, where: Installation, ...more: string[]) {
    docker.files.set(`${where.home}/install.json`, JSON.stringify({ profile: where.profile }));
    perform([imagesStep(docker, where, ...more)], true, () => {});
  }
  const installBoth = (docker: PretendDocker) => {
    install(docker, first);
    install(docker, second, "--ops-image", "minsky-ops:other");
  };
  function remove(docker: PretendDocker, where: Installation, ...more: string[]) {
    const lines: string[] = [];
    main(
      ["remove", ...at(where), ...more],
      (line) => lines.push(line),
      () => docker.mac()
    );
    return lines.join("\n");
  }

  test("a removal keeps the names it found, and deletes the ones it made", () => {
    const docker = new PretendDocker();
    installBoth(docker);
    remove(docker, second, "--execute");
    expect(names(docker)).toEqual(firstNames);
  });

  test("the preview lists both groups and changes nothing", () => {
    const docker = new PretendDocker();
    installBoth(docker);
    docker.changes = [];
    const text = remove(docker, second);
    expect(text).toContain(`Deletes: ${ownOfSecond}.`);
    expect(text).toContain(`Keeps, as they were there before it: ${shared.join(", ")}`);
    expect(docker.changes).toEqual([]);
  });

  test("a repeated install that finds its work done changes nothing", () => {
    const docker = new PretendDocker();
    installBoth(docker);
    docker.changes = [];
    installBoth(docker);
    expect(docker.changes).toEqual([]);
  });

  test("a repeated install does not change whose a name is", () => {
    const docker = new PretendDocker();
    installBoth(docker);
    // Only an install that has to load the images again looks at the names again.
    for (const where of [first, second]) loseImages(docker, where);
    installBoth(docker);
    remove(docker, second, "--execute");
    expect(names(docker)).toEqual(firstNames);
    remove(docker, first, "--execute");
    expect(every(docker)).toEqual([]);
  });

  test("a name that had to be made again is the maker's own", () => {
    const docker = new PretendDocker();
    installBoth(docker);
    // The older installation goes first, and takes the shared names with it.
    remove(docker, first, "--execute");
    expect(names(docker)).toEqual([ownOfSecond]);
    loseImages(docker, second);
    install(docker, second, "--ops-image", "minsky-ops:other");
    expect(names(docker)).toEqual([...shared, ownOfSecond].sort());
    remove(docker, second, "--execute");
    expect(every(docker)).toEqual([]);
  });

  test("keeps a name that disappeared and was made again by another installation", () => {
    const docker = new PretendDocker();
    install(docker, first);
    // Somebody removes the names by hand, and a second installation makes them anew.
    for (const name of firstNames) docker.tags.delete(name);
    install(docker, second);
    const inOrder = [...shared, named("ops")].join(", ");
    expect(remove(docker, first)).toContain(`made again since: ${inOrder}.`);
    remove(docker, first, "--execute");
    expect(names(docker)).toEqual(firstNames);
    remove(docker, second, "--execute");
    expect(every(docker)).toEqual([]);
  });

  test("does not take back such a name with a repeated install", () => {
    const docker = new PretendDocker();
    install(docker, first);
    for (const name of firstNames) docker.tags.delete(name);
    install(docker, second);
    loseImages(docker, first);
    install(docker, first);
    remove(docker, first, "--execute");
    expect(names(docker)).toEqual(firstNames);
  });

  test("removes what it made when its installation was cut off and repeated", () => {
    const whole = new PretendDocker();
    install(whole, first);
    for (let at = 1; at <= whole.changes.length; at++)
      for (const before of [true, false]) {
        const docker = new PretendDocker();
        docker.cut = { at, before };
        expect(() => install(docker, first)).toThrow("cut off");
        docker.cut = undefined;
        install(docker, first);
        remove(docker, first, "--execute");
        expect({ at, before, left: every(docker) }).toEqual({ at, before, left: [] });
      }
  });

  /** What an older checkout leaves of an installation that it removed. */
  function leftByOlderRemoval(found: string) {
    const docker = new PretendDocker();
    docker.containers.delete(PROFILE);
    docker.volumes.delete(PROFILE);
    docker.cluster = undefined;
    docker.files.delete(`${HOME}/install.json`);
    for (const path of [...docker.files.keys()])
      if (path.startsWith(HOME)) docker.files.delete(path);
    docker.files.set(`${HOME}/images-found`, found);
    return docker;
  }

  test("installs again into a folder that an older checkout removed", () => {
    const docker = leftByOlderRemoval(shared.join("\n"));
    const { code, text } = docker.run("install");
    expect(code).toBe(0);
    expect(text).toContain("to do         Delete images-found, left by a removal");
    const { settings } = parse(["install", "--home", HOME, "--profile", PROFILE]);
    perform(installSteps(docker.mac(), settings).slice(0, 1), true, () => {});
    expect(docker.files.has(`${HOME}/images-found`)).toBe(false);
  });

  test("leaves a file of that name alone that it did not write", () => {
    const docker = leftByOlderRemoval("holiday photos");
    const { code, text } = docker.run("install", "--execute");
    expect(code).toBe(1);
    expect(text).toContain("already holds other files, such as images-found");
    expect(docker.changes).toEqual([]);
  });

  test("a record without marks keeps a name that carries another installation's mark", () => {
    const docker = new PretendDocker();
    // Written by the older `install`. The names disappeared, and another installation made them.
    docker.files.set(`${first.home}/install.json`, JSON.stringify({ profile: first.profile }));
    docker.files.set(`${first.home}/images`, firstNames.join("\n"));
    install(docker, second);
    remove(docker, first, "--execute");
    expect(names(docker)).toEqual(firstNames);
    remove(docker, second, "--execute");
    expect(every(docker)).toEqual([]);
  });

  test("deletes nothing when Docker does not say which marks there are", () => {
    const docker = new PretendDocker();
    install(docker, first);
    const before = every(docker);
    const mac = docker.mac();
    const silent: Mac = {
      ...mac,
      read: (argv, input) => {
        const text = argv.join(" ");
        const aboutMarks = text.includes("--format={{.Repository}}") || text.includes("-by-");
        return text.startsWith("docker image ls") && aboutMarks ? undefined : mac.read(argv, input);
      },
    };
    const command = ["remove", ...at(first), "--execute"];
    expect(() =>
      main(
        command,
        () => {},
        () => silent
      )
    ).toThrow("Docker does not answer");
    expect(every(docker)).toEqual(before);
  });

  test("a record from before names were marked counts them as its own", () => {
    const docker = new PretendDocker();
    docker.files.set(`${first.home}/install.json`, JSON.stringify({ profile: first.profile }));
    docker.files.set(`${first.home}/images`, firstNames.join("\n"));
    docker.tags = new Set(firstNames);
    // Also after a repeated install that loads the images again.
    install(docker, first);
    remove(docker, first, "--execute");
    expect(every(docker)).toEqual([]);
  });
});

test("a backup counts only when it was tested, nothing is wrong and the check is fresh", () => {
  const now = 1_000_000_000;
  const state = (at: number, ok = true, warnings: string[] = []) =>
    new Map([
      [
        `${HOME}/backup/state/report.json`,
        JSON.stringify({
          backups: [{ name: "old" }, { name: "new" }],
          tests: { old: { ok: true }, new: { ok } },
        }),
      ],
      [`${HOME}/backup/state/status.json`, JSON.stringify({ at, warnings })],
    ]);
  const check = (files: Map<string, string>) => {
    const docker = new PretendDocker();
    docker.files = files;
    return isProtected(docker.mac(), `${HOME}/backup`, now);
  };
  expect(check(state(now))).toBe(true);
  expect(check(new Map())).toBe(false);
  expect(check(state(now, false))).toBe(false);
  expect(check(state(now, true, ["The backup is behind."]))).toBe(false);
  expect(check(state(now - 3 * 60_000))).toBe(false);
  // Its first minutes look fine although there is no backup at all.
  const early = state(now);
  early.delete(`${HOME}/backup/state/report.json`);
  expect(check(early)).toBe(false);
});
