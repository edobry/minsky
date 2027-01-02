/** Docker is replaced by a recording fake: these run where there is no Docker. */
/* eslint-disable custom/no-real-fs-in-tests -- the shell wrapper's effect on disk is the subject */
import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { THROWAWAY_SERVER_ARGS } from "@minsky/domain/persistence/live-database";
import {
  createArgs,
  preflight,
  publishedPort,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
  type Docker,
  type DockerResult,
} from "./throwaway-postgres";

const ok = (stdout = ""): DockerResult => ({ ok: true, stdout, stderr: "" });
const no = (stderr: string): DockerResult => ({ ok: false, stdout: "", stderr });

function fake(answer: (args: string[]) => DockerResult = () => ok()) {
  const calls: string[][] = [];
  const run: Docker = (args) => {
    calls.push(args);
    return answer(args);
  };
  return { calls, run, commands: () => calls.map((c) => c[0]) };
}

describe("throwaway Postgres", () => {
  test("creates a capped, labelled container with no volume and no fixed port", () => {
    const args = createArgs(newHandle("smoke"), "smoke", "u").join(" ");
    expect(args).toContain("--pull never --name minsky-throwaway-pg-smoke-");
    expect(args).toContain("--label minsky.throwaway-postgres=smoke");
    expect(args).toContain("--memory 1g --cpus 2 --tmpfs /var/lib/postgresql/data");
    expect(args).toContain("--publish 127.0.0.1::5432 postgres:17");
  });

  test("limits storage and supplies a password only to the create process in authenticated mode", async () => {
    const handle = newHandle("private");
    const secret = "synthetic-test-value";
    const options = { password: secret, image: "pinned" };
    const args = createArgs(handle, "private", "runner", options).join(" ");
    expect(args).toContain(
      "--env POSTGRES_HOST_AUTH_METHOD=scram-sha-256 --env POSTGRES_PASSWORD "
    );
    expect(args).not.toContain(secret);
    expect(args).not.toContain("=trust");
    expect(args).toContain("--memory-swap 1g");
    expect(args).toContain("--tmpfs /var/lib/postgresql/data:size=512m");
    expect(args).toContain("--log-driver none");
    expect(args).toContain("--publish 127.0.0.1::5432 pinned");
    expect(() => createArgs(handle, "private", "runner", { password: "" })).toThrow("empty");

    const supplied: string[] = [];
    const run: Docker = (command, password) => {
      if (!command[0]) throw new Error("Expected a Docker subcommand");
      if (password === secret) supplied.push(command[0]);
      if (command.includes(secret)) throw new Error("credential in arguments");
      if (command[0] === "create") return no("fixture stopped before starting");
      if (command[0] === "container") return no("No such container");
      return ok();
    };
    await expect(startThrowawayPostgres(handle, "private", "runner", run, options)).rejects.toThrow(
      "fixture stopped before starting"
    );
    expect(supplied).toEqual(["create"]);
  });

  test("marks its server as a throwaway unless told not to", () => {
    const tail = (options: { image: string; marked?: boolean }) =>
      createArgs(newHandle("p"), "p", "u", options).slice(-3);
    expect(tail({ image: "x" })).toEqual(["x", ...THROWAWAY_SERVER_ARGS]);
    expect(tail({ image: "x", marked: false }).at(-1)).toBe("x");
  });

  test.each([
    ["version", "missing or not running"],
    ["image", "docker pull postgres:17"],
  ])("fails clearly, creating nothing, when `docker %s` fails", async (command, message) => {
    const docker = fake((args) => (args[0] === command ? no("boom") : ok()));
    expect(() => preflight(docker.run)).toThrow(message);
    await expect(startThrowawayPostgres(newHandle("p"), "p", "u", docker.run)).rejects.toThrow(
      message
    );
    expect(docker.commands()).not.toContain("create");
  });

  test("refuses the live port and any address other than 127.0.0.1", () => {
    expect(publishedPort("127.0.0.1:40000")).toBe(40000);
    expect(() => publishedPort("127.0.0.1:55432")).toThrow("live database");
    expect(() => publishedPort("0.0.0.0:40000")).toThrow("no 127.0.0.1 port");
  });

  test("refuses to remove the live container or another name without asking Docker", () => {
    const docker = fake();
    for (const name of ["minsky-audit-pg", "something-else"]) {
      expect(() => removeThrowawayPostgres({ name, owner: "o" }, docker.run)).toThrow("Refusing");
    }
    expect(docker.calls).toEqual([]);
  });

  test("removes by id, only the container this run created", () => {
    const handle = newHandle("t");
    const mine = fake((args) => (args[0] === "inspect" ? ok(`abc123 ${handle.owner}`) : ok()));
    removeThrowawayPostgres(handle, mine.run);
    expect(mine.calls.at(-1)).toEqual(["rm", "--force", "--volumes", "abc123"]);

    for (const label of ["", "someone-else"]) {
      const theirs = fake((args) => (args[0] === "inspect" ? ok(`abc123 ${label}`) : ok()));
      expect(() => removeThrowawayPostgres(handle, theirs.run)).toThrow("did not create it");
      expect(theirs.commands()).toEqual(["inspect"]);
    }
  });

  test("an absent container is nothing to do; an unreadable one is an error", () => {
    const handle = newHandle("t");
    const absent = fake(() => no("Error: No such container: x"));
    removeThrowawayPostgres(handle, absent.run);
    expect(absent.commands()).toEqual(["inspect"]);
    // A stopped daemon also says "no such", about its socket: that is not an absent container.
    const broken = fake(() => no("dial unix /x/docker.sock: connect: no such file or directory"));
    expect(() => removeThrowawayPostgres(handle, broken.run)).toThrow("remove it by hand");
  });

  test("leaves a pre-existing container alone when creation collides with it", async () => {
    const docker = fake((args) => {
      if (args[0] === "create") return no("Conflict. The container name is already in use");
      return args[0] === "inspect" ? ok("abc123 another-owner") : ok();
    });
    await expect(startThrowawayPostgres(newHandle("p"), "p", "u", docker.run)).rejects.toThrow(
      "already in use"
    );
    expect(docker.commands()).not.toContain("rm");
  });

  test("removes its container when start-up fails after creation", async () => {
    const handle = newHandle("p");
    const docker = fake((args) => {
      if (args[0] === "create") return ok("abc123");
      if (args[0] === "start") return no("cannot start");
      return args[0] === "inspect" ? ok(`abc123 ${handle.owner}`) : ok();
    });
    await expect(startThrowawayPostgres(handle, "p", "u", docker.run)).rejects.toThrow(
      "cannot start"
    );
    expect(docker.calls.at(-1)).toEqual(["rm", "--force", "--volumes", "abc123"]);
  });

  test("the shell wrapper keeps the handle when removal fails", () => {
    // A bad handle makes the real `stop` fail without reaching Docker.
    const script = [
      "set -euo pipefail",
      "root=$(mktemp -d /tmp/throwaway-wrapper.XXXXXXXX)",
      ". scripts/lib/throwaway-postgres.sh",
      `printf '{"name":"not-ours","owner":"o"}' > "$root/container"`,
      'echo "$root"',
    ].join("\n");
    const run = Bun.spawnSync(["bash", "-c", script], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const root = run.stdout.toString().trim();
    try {
      expect(run.exitCode).toBe(0);
      expect(existsSync(`${root}/container`)).toBe(true);
      expect(run.stderr.toString()).toContain(`stop ${root}/container`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
