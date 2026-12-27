import { describe, expect, mock, test } from "bun:test";
import { Wait } from "testcontainers";
import {
  cleanupAfterExit,
  createForOwner,
  startPostgresContainer,
  type CreatePostgresContainer,
  type PublishedPorts,
} from "../integration/postgres-container";

const PORT = "5432/tcp";
const LOOPBACK = "127.0.0.1";
const LOCAL_PORT = { HostIp: LOOPBACK, HostPort: "32451" };
const REQUEST = {
  image: "postgres:16-alpine",
  environment: { POSTGRES_DB: "fixture" },
  command: ["postgres", "-c", "max_connections=10"],
};

describe("owner exit before the suite's teardown", () => {
  const id = "a".repeat(64);
  const owner = "4826528d-adf1-4683-a637-b4bbe42bdfec";
  const receipt = `${id} ${owner}\n`;

  test("a disconnect during create removes the never-started fixture when creation finishes", async () => {
    const pending = Promise.withResolvers<string>();
    const closed = Promise.withResolvers<string>();
    const remove = mock(async () => {});
    const lookup = mock(async () => ({ id, owner, remove }));
    const announce = mock(() => false);

    const guarding = createForOwner(owner, () => pending.promise, announce, closed.promise, lookup);
    closed.resolve("");
    pending.resolve(id);
    await guarding;

    expect(lookup).toHaveBeenCalledWith(id);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test("an undeliverable ID cannot strand an unstarted fixture", async () => {
    const remove = mock(async () => {});
    const announce = () => {
      throw new Error("owner left");
    };

    const guarding = createForOwner(
      owner,
      async () => id,
      announce,
      Promise.resolve(""),
      async () => ({
        id,
        owner,
        remove,
      })
    );

    await expect(guarding).rejects.toThrow("owner left");
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test("EOF removes only the matching test container", async () => {
    const remove = mock(async () => {});
    const lookup = mock(async () => ({ id, owner, remove }));

    await cleanupAfterExit(receipt, lookup);

    expect(lookup).toHaveBeenCalledWith(id);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test("a normal stop disarms cleanup without connecting to Docker", async () => {
    const lookup = mock(async () => undefined);

    await cleanupAfterExit(`${receipt}done`, lookup);

    expect(lookup).not.toHaveBeenCalled();
  });

  test("an incomplete receipt cannot select another container by prefix", async () => {
    const lookup = mock(async () => undefined);

    await expect(cleanupAfterExit(`abcd ${owner}\n`, lookup)).rejects.toThrow("receipt");
    expect(lookup).not.toHaveBeenCalled();
  });

  test("an already removed fixture needs no cleanup", async () => {
    const lookup = mock(async () => undefined);

    await cleanupAfterExit(receipt, lookup);

    expect(lookup).toHaveBeenCalledWith(id);
  });

  for (const mismatch of [
    { id, owner: "different" },
    { id: "b".repeat(64), owner },
  ]) {
    test(`refuses a different ${mismatch.id === id ? "owner" : "container"}`, async () => {
      const remove = mock(async () => {});
      const lookup = async () => ({ ...mismatch, remove });

      await expect(cleanupAfterExit(receipt, lookup)).rejects.toThrow("ownership");
      expect(remove).not.toHaveBeenCalled();
    });
  }
});

function fakeEngine(ports: PublishedPorts = { [PORT]: [LOCAL_PORT] }) {
  const container = {
    start: mock(async () => {}),
    inspectPorts: mock(async () => ports),
    wait: mock(async () => {}),
    remove: mock(async () => {}),
  };
  const create = mock<CreatePostgresContainer>(async () => container);
  return { create, container };
}

describe("disposable Postgres containers", () => {
  test("publishes only the database on an ephemeral IPv4 loopback port", async () => {
    const { create, container } = fakeEngine();

    const db = await startPostgresContainer(REQUEST, create);

    expect(create).toHaveBeenCalledTimes(1);
    const options = create.mock.calls[0]?.[0];
    if (!options) throw new Error("No container request captured");
    expect(options.Image).toBe(REQUEST.image);
    expect(options.Cmd).toEqual(REQUEST.command);
    expect(options.Env).toEqual(["POSTGRES_DB=fixture"]);
    expect(options.ExposedPorts).toEqual({ [PORT]: {} });
    expect(options.HostConfig.PortBindings).toEqual({
      [PORT]: [{ HostIp: LOOPBACK, HostPort: "0" }],
    });
    expect(options.HostConfig).not.toHaveProperty("PublishAllPorts");
    expect(db.getHost()).toBe(LOOPBACK);
    expect(db.getMappedPort(5432)).toBe(32451);
    expect(() => db.getMappedPort(8080)).toThrow("5432");
    expect(container.wait).not.toHaveBeenCalled();
    expect(container.remove).not.toHaveBeenCalled();
    await Promise.all([db.stop(), db.stop()]);
    expect(container.remove).toHaveBeenCalledTimes(1);
  });

  test("passes the suite's wait strategy and timeout through after checking the port", async () => {
    const { create, container } = fakeEngine();
    const waitStrategy = Wait.forLogMessage("fixture ready", 2);
    const order: string[] = [];
    container.inspectPorts.mockImplementationOnce(async () => {
      await Promise.resolve();
      order.push("inspected");
      return { [PORT]: [LOCAL_PORT] };
    });
    container.wait.mockImplementationOnce(async () => {
      order.push("ready");
    });

    const db = await startPostgresContainer(
      { ...REQUEST, waitStrategy, startupTimeout: 120_000 },
      create
    );

    expect(order).toEqual(["inspected", "ready"]);
    expect(container.wait).toHaveBeenCalledWith(waitStrategy, 32451);
    expect(waitStrategy.getStartupTimeout()).toBe(120_000);
    await db.stop();
  });

  const unsafe: Record<string, PublishedPorts> = {
    "no published port": {},
    "unpublished port": { [PORT]: null },
    "no address": { [PORT]: [{ HostPort: "32451" }] },
    "IPv4 wildcard": { [PORT]: [{ ...LOCAL_PORT, HostIp: "0.0.0.0" }] },
    "additional IPv6 wildcard": { [PORT]: [LOCAL_PORT, { ...LOCAL_PORT, HostIp: "::" }] },
    "non-loopback IPv4": { [PORT]: [{ ...LOCAL_PORT, HostIp: "192.0.2.1" }] },
    "extra mapped port": { [PORT]: [LOCAL_PORT], "8080/tcp": [LOCAL_PORT] },
    "zero port": { [PORT]: [{ ...LOCAL_PORT, HostPort: "0" }] },
    "out-of-range port": { [PORT]: [{ ...LOCAL_PORT, HostPort: "65536" }] },
    "malformed port": { [PORT]: [{ ...LOCAL_PORT, HostPort: "123abc" }] },
  };
  for (const [name, ports] of Object.entries(unsafe)) {
    test(`rejects ${name} before readiness and removes the fixture`, async () => {
      const { create, container } = fakeEngine(ports);
      const waitStrategy = Wait.forLogMessage("never reached");

      await expect(startPostgresContainer({ ...REQUEST, waitStrategy }, create)).rejects.toThrow(
        "loopback"
      );
      expect(container.wait).not.toHaveBeenCalled();
      expect(container.remove).toHaveBeenCalledTimes(1);
    });
  }

  for (const step of ["start", "inspectPorts", "wait"] as const) {
    test(`removes the created container when ${step} fails`, async () => {
      const { create, container } = fakeEngine();
      container[step].mockImplementationOnce(() => Promise.reject(new Error("controlled failure")));
      const waitStrategy = Wait.forLogMessage("fixture ready");

      await expect(startPostgresContainer({ ...REQUEST, waitStrategy }, create)).rejects.toThrow(
        "controlled failure"
      );
      expect(container.remove).toHaveBeenCalledTimes(1);
    });
  }

  test("preserves both failures if rollback fails", async () => {
    const { create, container } = fakeEngine();
    const start = new Error("start failed");
    const cleanup = new Error("cleanup failed");
    container.start.mockImplementationOnce(() => Promise.reject(start));
    container.remove.mockImplementationOnce(() => Promise.reject(cleanup));

    const result = await startPostgresContainer(REQUEST, create).catch((error: unknown) => error);

    expect(result).toBeInstanceOf(AggregateError);
    expect((result as AggregateError).errors).toEqual([start, cleanup]);
  });

  test("a failed stop remains retryable", async () => {
    const { create, container } = fakeEngine();
    const db = await startPostgresContainer(REQUEST, create);
    container.remove.mockImplementationOnce(() => Promise.reject(new Error("cleanup failed")));

    await expect(db.stop()).rejects.toThrow("cleanup failed");
    await db.stop();
    expect(container.remove).toHaveBeenCalledTimes(2);
  });
});
