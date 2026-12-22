/** Docker is replaced by a recording fake: these run where there is no Docker. */
import { describe, expect, test } from "bun:test";
import {
  createArgs,
  preflight,
  publishedPort,
  removeThrowawayPostgres,
  startThrowawayPostgres,
  throwawayName,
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
    const args = createArgs(throwawayName("smoke"), "smoke", "u").join(" ");
    expect(args).toContain("--pull never --name minsky-throwaway-pg-smoke-");
    expect(args).toContain("--label minsky.throwaway-postgres=smoke");
    expect(args).toContain("--memory 1g --cpus 2 --tmpfs /var/lib/postgresql/data");
    expect(args).toContain("--publish 127.0.0.1::5432 postgres:17");
  });

  test.each([
    ["version", "missing or not running"],
    ["image", "docker pull postgres:17"],
  ])("fails clearly, creating nothing, when `docker %s` fails", async (command, message) => {
    const docker = fake((args) => (args[0] === command ? no("boom") : ok()));
    expect(() => preflight(docker.run)).toThrow(message);
    await expect(startThrowawayPostgres("n", "p", "u", docker.run)).rejects.toThrow(message);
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
      expect(() => removeThrowawayPostgres(name, docker.run)).toThrow("Refusing");
    }
    expect(docker.calls).toEqual([]);
  });

  test("removes by id, only a labelled container", () => {
    const name = throwawayName("t");
    const labelled = fake((args) => (args[0] === "inspect" ? ok("abc123 t") : ok()));
    removeThrowawayPostgres(name, labelled.run);
    expect(labelled.calls.at(-1)).toEqual(["rm", "--force", "--volumes", "abc123"]);

    const unlabelled = fake((args) => (args[0] === "inspect" ? ok("abc123 ") : ok()));
    expect(() => removeThrowawayPostgres(name, unlabelled.run)).toThrow("no minsky.throwaway");
    expect(unlabelled.commands()).toEqual(["inspect"]);
  });

  test("an absent container is nothing to do; an unreadable one is an error", () => {
    const name = throwawayName("t");
    const absent = fake(() => no("Error: No such container: x"));
    removeThrowawayPostgres(name, absent.run);
    expect(absent.commands()).toEqual(["inspect"]);
    // A stopped daemon also says "no such", about its socket: that is not an absent container.
    const broken = fake(() => no("dial unix /x/docker.sock: connect: no such file or directory"));
    expect(() => removeThrowawayPostgres(name, broken.run)).toThrow("remove it by hand");
  });

  test("removes the container when start-up fails after creation", async () => {
    const docker = fake((args) => {
      if (args[0] === "create") return ok("abc123");
      if (args[0] === "start") return no("cannot start");
      return args[0] === "inspect" ? ok("abc123 p") : ok();
    });
    const name = throwawayName("p");
    await expect(startThrowawayPostgres(name, "p", "u", docker.run)).rejects.toThrow(
      "cannot start"
    );
    expect(docker.calls.at(-1)).toEqual(["rm", "--force", "--volumes", "abc123"]);
  });
});
