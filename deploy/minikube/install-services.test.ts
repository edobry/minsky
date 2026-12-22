import { describe, expect, test } from "bun:test";
import { finishedRecord, settledRecord } from "./install-services";
import { main } from "./install";
import type { Mac } from "./mac";

const HOME = "/private/cluster";
const PROFILE = "test-move";
const RECORD = "/mac/ops-loops.json";
const OUT = "/mac/from-cluster.json";
const JOB = "package-lifecycle";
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
  /** Lets one test answer some commands itself. */
  special: (text: string, input?: string) => string | undefined = () => "not special";

  #read(argv: string[]): string | undefined {
    const text = argv.join(" ");
    const service = text.includes("reviewer") ? "reviewer" : "ops";
    const own = this.special(text);
    if (own !== "not special") return own;
    if (text.includes("docker container ls")) return PROFILE;
    if (text.includes("docker container inspect")) return "node-1";
    if (text.includes("curl")) {
      if (this.port) return this.port.answer;
      const loops = [
        { name: "capacity-sampler", enabled: true },
        { name: JOB, enabled: this.mac.opsJob },
      ];
      if (text.includes(":53000/"))
        return this.mac.reviewer ? JSON.stringify({ service: "minsky-reviewer" }) : "";
      return this.mac.ops ? JSON.stringify({ service: "minsky-ops", loops }) : "";
    }
    if (text.includes(" cat ")) return this.state[service];
    if (text.includes("postgres-0")) return this.database;
    if (text.includes("secret")) return this.secret ? "secret/reviewer-env" : undefined;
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
          if (replicas) this.replicas[service] = Number(replicas);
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
  /** Answers like a cluster in which the person signs in, or does not. */
  function signIn(signsIn: boolean) {
    const both = new TwoSides();
    both.state.reviewer = undefined;
    const created: { kind: string; metadata: { name: string; labels?: object } }[] = [];
    let pod = false;
    both.special = (text, input) => {
      if (text.includes("get deployment")) return "docker.io/library/minsky-reviewer:ab12ab12ab12";
      if (text.includes("get pod/subscription-link --output=name")) return pod ? "pod" : undefined;
      if (text.includes("jsonpath={.metadata.uid}")) return "uid-1";
      if (text.includes("create --filename=-")) {
        created.push(...JSON.parse(input ?? "").items);
        pod = true;
      }
      if (text.includes("delete pod/subscription-link")) pod = false;
      if (text.includes("phase}=Succeeded")) {
        if (!signsIn) throw Error("timed out waiting for the condition");
        both.state.reviewer = "signed in";
      }
      return "not special";
    };
    return { both, created, podLeft: () => pod };
  }

  test("runs one pod with its own network rule, and removes both", () => {
    const { both, created, podLeft } = signIn(true);
    expect(both.run("sign-in").code).toBe(0);
    expect(created.map(({ kind }) => kind)).toEqual(["CiliumNetworkPolicy", "Pod"]);
    expect(created[1].metadata.labels).toEqual({ app: "subscription-link" });
    const page = both.changes.find((change) => change.includes("reviewer-link.ts")) ?? "";
    expect(page).toContain("--pod subscription-link --uid uid-1 --execute");
    expect(podLeft()).toBe(false);
    expect(both.run("sign-in").text).toContain("Nothing to do.");
  });

  test("can be repeated after nobody signed in", () => {
    const { both } = signIn(false);
    expect(() => both.run("sign-in")).toThrow("timed out");
    const again = signIn(true);
    again.both.state = both.state;
    expect(again.both.run("sign-in").code).toBe(0);
  });

  test("refuses while the Reviewer in the cluster runs", () => {
    const { both } = signIn(true);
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
