import { describe, expect, test } from "bun:test";
import { WRITE, finishedRecord, settledRecord } from "./install-services";
import { main } from "./install";
import type { Mac } from "./mac";

const HOME = "/private/cluster";
const PROFILE = "test-move";
const RECORD = "/mac/ops-loops.json";
const OUT = "/mac/from-cluster.json";
const JOB = "package-lifecycle";
const NOBODY = "nobody listens";
const PAGE = "reviewer-link.ts";
const SILENT_PAGE = "the private terminal did not report";
const CLOSED = "delete pod/subscription-link";
const OWNERS = "/mac/state/local-service-ownership.json";
const owners = (reviewer: string, packageLifecycle: string) =>
  `${JSON.stringify({ version: 1, reviewer, packageLifecycle })}\n`;
const at = (minute: number) => `2026-12-22T21:${String(minute).padStart(2, "0")}:00.000Z`;
const job = (started: number, finished: number | null = started) => ({
  [JOB]: {
    lastStartedAt: at(started),
    startedByPid: 7,
    lastRunAt: finished === null ? null : at(finished),
    lastErrorAt: null,
  },
});

/** A cluster and a Mac that both could run each service. */
class TwoSides {
  files = new Map<string, string>([
    [`${HOME}/install.json`, JSON.stringify({ profile: PROFILE, port: 51382, node: "node-1" })],
    [
      RECORD,
      JSON.stringify({
        ...job(10),
        "capacity-sampler": { lastStartedAt: at(1) },
      }),
    ],
  ]);
  replicas = { ops: 0, reviewer: 0 };
  state: { ops?: string; reviewer?: string } = { reviewer: "signed in" };
  secret = true;
  database = "Running";
  /** What answers on this Mac. */
  mac = { reviewer: false, ops: true, opsJob: false };
  /** What the Mac's port says instead, or undefined when it is too slow. */
  port: { answer?: string } | undefined;
  changes: string[] = [];
  cut?: number;
  /** Docker or the cluster gives no answer when somebody looks at a state. */
  silent = false;
  /** The next schedule is cut off when half of it is written. */
  cutInside = false;
  /** Names on the Reviewer's volume. */
  volume: string[] = [];
  /** Whether the node still has the images of the services. */
  imageThere = true;
  /** Lets one test answer some commands itself. */
  special: (text: string, input?: string) => string | undefined = () => "not special";

  #read(argv: string[]): string | undefined {
    const text = argv.join(" ");
    const service = text.includes("reviewer") ? "reviewer" : "ops";
    const own = this.special(text);
    if (own !== "not special") return own;
    if (text.includes("crictl inspecti")) return this.imageThere ? "" : undefined;
    if (text.includes("containers[0].image")) return `ghcr.io/edobry/minsky-${service}:main-1`;
    if (text.includes("docker container ls")) return PROFILE;
    if (text.includes("docker container inspect")) return "node-1";
    if (text.includes("curl")) {
      if (this.port) return this.port.answer;
      const loops = [
        { name: "capacity-sampler", enabled: true },
        { name: JOB, enabled: this.mac.opsJob },
      ];
      if (text.includes(":53000/"))
        return this.mac.reviewer ? JSON.stringify({ service: "minsky-reviewer" }) : NOBODY;
      return this.mac.ops ? JSON.stringify({ service: "minsky-ops", loops }) : NOBODY;
    }
    if (text.includes("ls -A")) return this.silent ? undefined : this.volume.join("\n");
    if (text.includes(" cat ")) {
      if (this.silent) return undefined;
      const state = this.state[service];
      return state === undefined ? "none" : `there\n${state}`;
    }
    if (text.includes("postgres-0")) return this.database;
    if (text.includes("secret")) return this.secret ? "secret/reviewer-env" : "";
    if (text.includes("get pods")) return this.replicas[service] ? `pod/${service}-1` : "";
    if (text.endsWith("{.spec.replicas}")) return String(this.replicas[service]);
    if (text.includes("get deployment"))
      return `${this.replicas[service]}/${this.replicas[service] || ""}`;
    return undefined;
  }

  run(...argv: string[]) {
    this.changes = [];
    const step = (what: string, change: () => void) => {
      if (this.cut === this.changes.length) throw Error("cut off");
      change();
      this.changes.push(what);
    };
    const mac: Mac = {
      read: (command) => this.#read(command),
      file: (path) => this.files.get(path),
      act: (command, input) => {
        const text = command.join(" ");
        const service = text.includes("reviewer") ? "reviewer" : "ops";
        step(text, () => {
          this.special(text, input);
          const replicas = /--replicas=(\d)/.exec(text)?.[1];
          if (text.includes("crictl pull")) this.imageThere = true;
          if (replicas) this.replicas[service] = Number(replicas);
          if (text.includes("cat >") && this.cutInside) {
            // What is under the file's own name now is what the next command finds.
            this.state.ops = text.includes('cat > "$0/$1";') ? "{ half" : undefined;
            throw Error("cut off");
          }
          if (text.includes("cat >")) this.state.ops = input;
        });
        return "";
      },
      write: (path, text) => step(`write ${path}`, () => this.files.set(path, text)),
      erase: () => {},
    };
    const lines: string[] = [];
    const port = argv.includes("reviewer") ? "53000" : "53002";
    const options = ["--home", HOME, "--profile", PROFILE, "--port", "51382", "--execute"];
    options.push("--mac-port", port, "--state", "/mac/state");
    const code = main(
      [...argv, ...options],
      (line) => lines.push(line),
      () => mac
    );
    return { code, text: lines.join("\n") };
  }
}

describe("an image that the node has dropped", () => {
  const PULL = `docker exec ${PROFILE} crictl pull`;

  test.each(["ops", "reviewer"] as const)("is fetched before anything of %s changes", (service) => {
    const both = new TwoSides();
    both.imageThere = false;
    const command = service === "ops" ? startOps : ["start", service];
    expect(both.run(...command).code).toBe(0);
    expect(both.changes[0]).toBe(`${PULL} ghcr.io/edobry/minsky-${service}:main-1`);
    expect(both.replicas[service]).toBe(1);
  });

  test("that cannot be fetched stops the start, and nothing was handed over", () => {
    const both = new TwoSides();
    both.imageThere = false;
    both.special = (text) => {
      if (text.includes("crictl pull")) throw Error("not found");
      return "not special";
    };
    expect(() => both.run(...startOps)).toThrow("not found");
    expect(both.changes).toEqual([]);
    expect(both.files.has(OWNERS)).toBe(false);
    expect(both.replicas.ops).toBe(0);
  });

  test("is fetched before the pod of a sign-in, but not when somebody is signed in", () => {
    const both = new TwoSides();
    both.imageThere = false;
    // Nobody signs in here, so the pod ends without one.
    both.special = (text) => {
      if (text.includes("get pod subscription-link")) return "";
      return text.includes("{.status.phase}") ? "Failed" : "not special";
    };
    expect(both.run("sign-in").text).toContain("Nothing to do.");
    both.state.reviewer = undefined;
    expect(() => both.run("sign-in")).toThrow("not signed in");
    const at = (part: string) => both.changes.findIndex((change) => change.includes(part));
    expect(at(PULL)).toBe(0);
    expect(at("create --filename=-")).toBeGreaterThan(0);
  });
});

const startOps = ["start", "ops", "--record", RECORD];
const stopOps = ["stop", "ops", "--record", OUT];

describe("start ops", () => {
  test("takes only its own job along, before it starts", () => {
    const both = new TwoSides();
    expect(both.run(...startOps).code).toBe(0);
    expect(JSON.parse(both.state.ops ?? "")).toEqual(job(10));
    expect(both.changes[0]).toContain("cat >");
    expect(both.changes[1]).toBe(`write ${OWNERS}`);
    expect(both.files.get(OWNERS)).toBe(owners("native", "external"));
    expect(both.changes[2]).toContain("--replicas=1");
    expect(both.run(...startOps).text).toContain("Nothing to do.");
  });

  test.each([
    ["Ops on this Mac still runs", (both: TwoSides) => (both.mac.opsJob = true)],
    ["The database in the cluster is not running", (both: TwoSides) => (both.database = "")],
    ["has no finished", (both: TwoSides) => both.files.set(RECORD, JSON.stringify(job(10, 9)))],
    ["has no finished", (both: TwoSides) => both.files.set(RECORD, JSON.stringify(job(10, null)))],
    ["has no finished", (both: TwoSides) => both.files.set(RECORD, "{ damaged")],
    ["cannot be read", (both: TwoSides) => both.files.set(OWNERS, "{ damaged")],
    [
      "cannot be read",
      (both: TwoSides) =>
        both.files.set(OWNERS, owners("native", "external").replace('"version":1', '"version":2')),
    ],
    ["may be Ops", (both: TwoSides) => (both.port = {})],
    ["may be Ops", (both: TwoSides) => (both.port = { answer: "<html>" })],
    // Something listens and says nothing. That is not the same as nobody.
    ["may be Ops", (both: TwoSides) => (both.port = { answer: "" })],
  ])("refuses: %s", (reason, arrange) => {
    const both = new TwoSides();
    arrange(both);
    const { code, text } = both.run(...startOps);
    expect(code).toBe(1);
    expect(text).toContain(reason);
    expect(both.changes).toEqual([]);
  });

  test("needs a record, because without one the job would run at once", () => {
    const both = new TwoSides();
    expect(both.run("start", "ops").text).toContain("Ops needs --record");
    expect(both.changes).toEqual([]);
  });

  test("stops when the schedule in the cluster cannot be read, and leaves it alone", () => {
    const newer = JSON.stringify(job(40));
    const both = new TwoSides();
    both.state.ops = newer;
    both.silent = true;
    expect(() => both.run(...startOps)).toThrow("cannot be read");
    both.silent = false;
    both.state.ops = "{ damaged";
    expect(() => both.run(...startOps)).toThrow("is damaged");
    expect(both.changes).toEqual([]);
    expect(both.state.ops).toBe("{ damaged");
  });

  test("never goes back in time", () => {
    const both = new TwoSides();
    both.state.ops = JSON.stringify(job(40));
    expect(both.run(...startOps).code).toBe(0);
    expect(JSON.parse(both.state.ops)).toEqual(job(40));
  });

  test("says when both sides ran the job", () => {
    const both = new TwoSides();
    both.state.ops = JSON.stringify(job(5));
    both.replicas.ops = 1;
    const { code, text } = both.run(...startOps);
    expect(code).toBe(1);
    expect(text).toContain("Both sides ran the job.");
  });

  test("goes on after a cut", () => {
    for (const cut of [0, 1, 2, 3]) {
      const both = new TwoSides();
      both.cut = cut;
      expect(() => both.run(...startOps)).toThrow("cut off");
      both.cut = undefined;
      expect(both.run(...startOps).code).toBe(0);
      expect(JSON.parse(both.state.ops ?? "")).toEqual(job(10));
      expect(both.replicas.ops).toBe(1);
    }
  });
});

describe("a schedule that is cut off while it is written", () => {
  test("does not stop the repeat", () => {
    const both = new TwoSides();
    both.cutInside = true;
    expect(() => both.run(...startOps)).toThrow("cut off");
    both.cutInside = false;
    expect(both.run(...startOps).code).toBe(0);
    expect(JSON.parse(both.state.ops ?? "")).toEqual(job(10));
  });

  test("never gets the name of a whole one", () => {
    // The real script, in a shell, with pretend commands instead of files.
    const run = (input: string, length: number) => {
      const pretend = [
        "rm() { :; }; mkdir() { :; }; sync() { :; }; chown() { :; }",
        'mv() { echo "moved"; }',
        `wc() { echo ${input.length}; }`,
      ].join("; ");
      const script = WRITE.replaceAll('"$0/$1.new"', "/dev/null");
      const child = Bun.spawnSync(
        ["sh", "-euc", `${pretend}; ${script}`, "dir", "file", `${length}`],
        {
          stdin: Buffer.from(input),
        }
      );
      return { code: child.exitCode, text: child.stdout.toString().trim() };
    };
    expect(run("whole", 5)).toEqual({ code: 0, text: "moved" });
    expect(run("who", 5)).toEqual({ code: 1, text: "" });
  });
});

describe("start reviewer", () => {
  test.each([
    ["The Reviewer on this Mac still runs", (both: TwoSides) => (both.mac.reviewer = true)],
    ["is not signed in yet", (both: TwoSides) => (both.state.reviewer = undefined)],
    ["has no secrets yet", (both: TwoSides) => (both.secret = false)],
    ["may be the Reviewer", (both: TwoSides) => (both.port = {})],
  ])("refuses: %s", (reason, arrange) => {
    const both = new TwoSides();
    arrange(both);
    const { code, text } = both.run("start", "reviewer");
    expect(code).toBe(1);
    expect(text).toContain(reason);
    expect(both.changes).toEqual([]);
  });

  test("starts when nothing is in the way", () => {
    const both = new TwoSides();
    expect(both.run("start", "reviewer").code).toBe(0);
    expect(both.replicas).toEqual({ ops: 0, reviewer: 1 });
    // `address.ts` writes that down, once the Reviewer answers.
    expect(both.files.has(OWNERS)).toBe(false);
  });
});

describe("sign-in", () => {
  const MARKER = "reviewer-siwc.json.renewing";
  const LOCK = "reviewer-siwc.json.owner.sqlite";
  const REGISTRATION = "reviewer-registration.json";
  const SAVED = "reviewer-siwc.json";
  /**
   * Answers like a cluster in which the person signs in, or does not. A sign-in that breaks off
   * leaves a marker on the volume, and the pod of the next one ends at once beside it.
   */
  function signIn(attempts: ("signed in" | "broken off" | "unconfirmed")[]) {
    const both = new TwoSides();
    both.state.reviewer = undefined;
    const created: { kind: string; metadata: { name: string; labels?: object } }[] = [];
    let pod: string | undefined;
    let log = "";
    both.special = (text, input) => {
      if (text.includes("replicas")) return "not special";
      if (text.includes("get deployment")) return "docker.io/library/minsky-reviewer:ab12ab12ab12";
      if (text.includes("get pod subscription-link")) return pod ? "pod/subscription-link" : "";
      if (text.includes("{.status.phase}")) return pod;
      if (text.includes("jsonpath={.metadata.uid}")) return "uid-1";
      if (text.includes("logs subscription-link")) return log;
      if (text.includes("rm -f")) both.volume = both.volume.filter((name) => !text.includes(name));
      if (text.includes("create --filename=-")) {
        created.push(...JSON.parse(input ?? "").items);
        const result = both.volume.includes(MARKER) ? "refused" : attempts.shift();
        pod = result === "signed in" ? "Succeeded" : "Failed";
        if (result === "signed in") both.state.reviewer = "signed in";
        else both.volume = [LOCK, MARKER, REGISTRATION];
        log = result === "unconfirmed" ? '{"cleanup":"unconfirmed","stage":"storage_publish"}' : "";
      }
      if (text.includes(CLOSED)) pod = undefined;
      return "not special";
    };
    const leavePod = () => (pod = "Running");
    return { both, created, leavePod, podLeft: () => pod !== undefined };
  }

  test("runs one pod with its own network rule, and removes both", () => {
    const { both, created, podLeft } = signIn(["signed in"]);
    expect(both.run("sign-in").code).toBe(0);
    expect(created.map(({ kind }) => kind)).toEqual(["CiliumNetworkPolicy", "Pod"]);
    expect(created[1].metadata.labels).toEqual({ app: "subscription-link" });
    const at = (part: string) => both.changes.findIndex((change) => change.includes(part));
    expect(both.changes[at(PAGE)]).toContain("--pod subscription-link --uid uid-1 --execute");
    // The page's helper refuses while the cluster's settings name no context.
    expect(at(`config use-context ${PROFILE}`)).toBeGreaterThan(-1);
    expect(at("use-context")).toBeLessThan(at(PAGE));
    expect(podLeft()).toBe(false);
    expect(both.run("sign-in").text).toContain("Nothing to do.");
  });

  test("can be repeated after it broke off", () => {
    const { both, podLeft } = signIn(["broken off", "signed in"]);
    expect(() => both.run("sign-in")).toThrow("Run the same command again for a new page.");
    expect(podLeft()).toBe(false);
    expect(both.volume).toContain(MARKER);
    expect(both.run("sign-in").code).toBe(0);
    // The lock is not a leftover.
    expect(both.volume).toEqual([LOCK]);
    expect(both.state.reviewer).toBe("signed in");
  });

  test("says when ChatGPT may still know the try that broke off", () => {
    const { both } = signIn(["unconfirmed"]);
    expect(() => both.run("sign-in")).toThrow("may still list that try");
  });

  test("ends the page of a command that was cut off before it clears anything", () => {
    const { both, leavePod } = signIn(["signed in"]);
    leavePod();
    both.volume = [LOCK, MARKER];
    expect(both.run("sign-in").code).toBe(0);
    const at = (part: string) => both.changes.findIndex((change) => change.includes(part));
    expect(at(CLOSED)).toBe(0);
    expect(at("rm -f")).toBe(1);
  });

  test("keeps a sign-in that finishes while the old page is being closed", () => {
    const { both, created, leavePod } = signIn([]);
    leavePod();
    both.volume = [LOCK, MARKER, REGISTRATION];
    const { special } = both;
    both.special = (text, input) => {
      if (text.includes(CLOSED)) {
        both.state.reviewer = "signed in";
        both.volume = [LOCK, SAVED, REGISTRATION];
      }
      return special(text, input);
    };
    expect(both.run("sign-in").code).toBe(0);
    expect(both.volume).toContain(REGISTRATION);
    expect(both.changes.some((change) => change.includes("rm -f"))).toBe(false);
    expect(created).toEqual([]);
  });

  test("gives the first reason also when the pod cannot be removed", () => {
    const { both } = signIn(["unconfirmed"]);
    const { special } = both;
    let deleted = 0;
    both.special = (text, input) => {
      if (text.includes(CLOSED) && ++deleted === 2) throw Error("gone");
      if (text.includes(PAGE)) throw Error(SILENT_PAGE);
      return special(text, input);
    };
    // The reason, what to do, and what the pod said before it went.
    expect(() => both.run("sign-in")).toThrow(
      /did not report\nThe Reviewer is not signed in\. Run the same .* may still list that try/
    );
    expect(deleted).toBe(2);
  });

  /** The page breaks off, and the pod saves the sign-in while it is being removed. */
  function savedWhileClosing(names: string[]) {
    const fixture = signIn(["broken off"]);
    const { both } = fixture;
    const { special } = both;
    let deleted = 0;
    both.special = (text, input) => {
      if (text.includes(PAGE)) throw Error(SILENT_PAGE);
      if (text.includes(CLOSED) && ++deleted === 2) {
        both.state.reviewer = "signed in";
        both.volume = names;
      }
      return special(text, input);
    };
    return fixture;
  }

  test("does not say 'not signed in' when the sign-in succeeded as the page broke off", () => {
    const { both, podLeft } = savedWhileClosing([LOCK, SAVED, REGISTRATION]);
    expect(both.run("sign-in").code).toBe(0);
    expect(podLeft()).toBe(false);
  });

  test("does not call a sign-in good that was cut off while it was saved", () => {
    const { both } = savedWhileClosing([LOCK, SAVED, MARKER]);
    expect(() => both.run("sign-in")).toThrow("was cut off while it was saved");
  });

  test("says that it does not know when the state cannot be read after a broken-off page", () => {
    const { both } = savedWhileClosing([LOCK, SAVED, REGISTRATION]);
    const { special } = both;
    both.special = (text, input) => {
      const answer = special(text, input);
      // Docker stops answering from the moment the page breaks off and the pod is removed.
      if (text.includes(CLOSED) && both.state.reviewer !== undefined) both.silent = true;
      return answer;
    };
    let message = "";
    try {
      both.run("sign-in");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(SILENT_PAGE);
    expect(message).toContain("could not be checked");
    expect(message).not.toContain("is not signed in");
  });

  test("says before it clears an old try that ChatGPT may still list it", () => {
    const { both } = signIn(["signed in"]);
    both.volume = [LOCK, MARKER];
    expect(both.run("sign-in").text).toContain("may still list that try");
    expect(signIn(["signed in"]).both.run("sign-in").text).not.toContain("may still list");
  });

  test("touches nothing beside a finished sign-in", () => {
    const { both } = signIn([]);
    both.state.reviewer = "signed in";
    both.volume = [LOCK, SAVED, REGISTRATION];
    expect(both.run("sign-in").text).toContain("Nothing to do.");
    expect(both.changes).toEqual([]);
  });

  test("says what to do with a sign-in that was cut off while it was saved", () => {
    const both = new TwoSides();
    both.volume = [LOCK, SAVED, MARKER, REGISTRATION];
    for (const command of ["sign-in", "start"]) {
      const { code, text } = both.run(command, ...(command === "start" ? ["reviewer"] : []));
      expect(code).toBe(1);
      expect(text).toContain(
        `cannot use it. Delete it, then sign in again: docker exec ${PROFILE} rm -f`
      );
      expect(text).not.toContain(LOCK);
      expect(both.changes).toEqual([]);
    }
    // While it runs, the marker is there for a moment at every renewal.
    both.replicas.reviewer = 1;
    expect(both.run("start", "reviewer").text).toContain("Nothing to do.");
  });

  test("leaves no pod when the page cannot be opened", () => {
    // Nobody can sign in without the page. This fake saves a sign-in when its pod is created, so
    // one that succeeds here would now count as signed in.
    const { both, podLeft } = signIn(["broken off"]);
    const { special } = both;
    both.special = (text, input) => {
      if (text.includes(PAGE)) throw Error("bun failed: port 1455 is already in use");
      return special(text, input);
    };
    // The reason, and what to do. One without the other leaves the person alone with it.
    expect(() => both.run("sign-in")).toThrow(
      "port 1455 is already in use\nThe Reviewer is not signed in. Run the same command again"
    );
    expect(podLeft()).toBe(false);
  });

  test("refuses while the Reviewer in the cluster runs", () => {
    const { both } = signIn(["signed in"]);
    both.replicas.reviewer = 1;
    expect(both.run("sign-in").code).toBe(1);
    expect(both.changes).toEqual([]);
  });
});

describe("stop", () => {
  test("writes the latest schedule for the Mac, only after Ops is gone", () => {
    const both = new TwoSides();
    both.run(...startOps);
    both.state.ops = JSON.stringify(job(25));
    expect(both.run(...stopOps).code).toBe(0);
    expect(both.changes.at(-1)).toBe(`write ${OUT}`);
    expect(JSON.parse(both.files.get(OUT) ?? "")).toEqual(job(25));
    expect(both.replicas.ops).toBe(0);
    expect(both.run(...stopOps).text).toContain("Nothing to do.");
  });

  test("never writes over the Mac's own file, which holds the other jobs too", () => {
    const both = new TwoSides();
    both.run(...startOps);
    const before = both.files.get(RECORD);
    for (const pods of [1, 0]) {
      both.replicas.ops = pods;
      const { code, text } = both.run("stop", "ops", "--record", RECORD);
      expect(code).toBe(1);
      expect(text).toContain("exists already");
      expect(both.files.get(RECORD)).toBe(before);
    }
  });

  test("gives the job back to the Mac, and leaves the Reviewer's owner alone", () => {
    const both = new TwoSides();
    both.files.set(OWNERS, owners("external", "native"));
    both.run(...startOps);
    expect(both.files.get(OWNERS)).toBe(owners("external", "external"));
    both.run(...stopOps);
    expect(both.files.get(OWNERS)).toBe(owners("external", "native"));
  });

  test("does not take a schedule that cannot be read for none", () => {
    const both = new TwoSides();
    both.run(...startOps);
    both.silent = true;
    expect(() => both.run(...stopOps)).toThrow("cannot be read");
    expect(both.changes).toEqual([]);
    expect(both.files.get(OWNERS)).toBe(owners("native", "external"));
  });

  test("stops Ops also with a damaged schedule, and says that", () => {
    const both = new TwoSides();
    both.run(...startOps);
    both.state.ops = "{ damaged";
    expect(() => both.run(...stopOps)).toThrow("is damaged, so none was written");
    expect(both.replicas.ops).toBe(0);
    expect(both.files.has(OUT)).toBe(false);
  });

  test("works when Ops never ran in the cluster", () => {
    const both = new TwoSides();
    both.files.set(OWNERS, owners("native", "external"));
    expect(both.run(...stopOps).code).toBe(0);
    expect(both.files.get(OWNERS)).toBe(owners("native", "native"));
    expect(both.files.has(OUT)).toBe(false);
  });

  test("switches off a service whose pod is not there yet", () => {
    const both = new TwoSides();
    both.replicas.reviewer = 1;
    both.special = (text) => (text.includes("get pods") ? "" : "not special");
    expect(both.run("stop", "reviewer").code).toBe(0);
    expect(both.replicas.reviewer).toBe(0);
  });

  test("goes on after a cut", () => {
    for (const cut of [0, 1, 2, 3]) {
      const both = new TwoSides();
      both.run(...startOps);
      both.cut = cut;
      expect(() => both.run(...stopOps)).toThrow("cut off");
      both.cut = undefined;
      expect(both.run(...stopOps).code).toBe(0);
      expect(JSON.parse(both.files.get(OUT) ?? "")).toEqual(job(10));
      expect(both.files.get(OWNERS)).toBe(owners("native", "native"));
    }
  });

  test("does not hand back a job that was cut off in the middle", () => {
    const both = new TwoSides();
    both.run(...startOps);
    both.state.ops = JSON.stringify(job(25, 10));
    expect(() => both.run(...stopOps)).toThrow("in the middle of package-lifecycle");
    expect(both.files.has(OUT)).toBe(false);
  });

  test("lets a running review finish", () => {
    const both = new TwoSides();
    both.run("start", "reviewer");
    expect(both.run("stop", "reviewer").code).toBe(0);
    const seconds = Number(/--timeout=(\d+)s/.exec(both.changes.at(-1) ?? "")?.[1]);
    expect(seconds).toBeGreaterThan(35 * 60);
  });
});

test("the way back names both reasons for which no schedule is written", async () => {
  const guide = await Bun.file(`${import.meta.dir}/MOVE.md`).text();
  const wayBack = guide.slice(guide.indexOf("## The way back"));
  const step = wayBack
    .slice(
      wayBack.indexOf("2. Stop both services"),
      wayBack.indexOf("3. Quit the Minsky Cockpit app")
    )
    .replace(/\s+/g, " ");
  expect(step).toContain("stopped in the middle of its job");
  expect(step).toContain("schedule in the cluster is damaged");
  expect(step).toContain("the Mac goes on with its own");
});

test("the way back takes a job that failed, but not one in the middle", () => {
  const failed = { [JOB]: { ...job(25, 10)[JOB], lastErrorAt: at(25) } };
  expect(finishedRecord(JSON.stringify(failed))).toBe(JSON.stringify(failed));
  expect(finishedRecord(JSON.stringify(job(25)))).toBe(JSON.stringify(job(25)));
  expect(finishedRecord(JSON.stringify(job(25, 10)))).toBeUndefined();
  expect(finishedRecord("{}")).toBeUndefined();
});

test("a record counts only when its last run is finished and was not an error", () => {
  expect(settledRecord(JSON.stringify(job(10)))).toBe(JSON.stringify(job(10)));
  const failed = { [JOB]: { ...job(10)[JOB], lastErrorAt: at(10) } };
  expect(settledRecord(JSON.stringify(failed))).toBeUndefined();
  expect(settledRecord("{}")).toBeUndefined();
  expect(settledRecord(undefined)).toBeUndefined();
});
