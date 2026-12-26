#!/usr/bin/env bun
import {
  BoundPorts,
  getContainerRuntimeClient,
  ImageName,
  type WaitStrategy,
} from "testcontainers";

const POSTGRES_PORT = 5432;
const TCP_PORT = `${POSTGRES_PORT}/tcp`;
const LOOPBACK = "127.0.0.1";
const FIXTURE_LABEL = "minsky.integration-postgres";
const OWNER_LABEL = `${FIXTURE_LABEL}.owner`;
const DONE = "done";

interface PostgresOptions {
  image: string;
  environment: Record<string, string>;
  command?: string[];
  waitStrategy?: WaitStrategy;
  startupTimeout?: number;
}

export interface StartedPostgres {
  getHost(): string;
  getMappedPort(port: number): number;
  stop(): Promise<void>;
}

export type PublishedPorts = Record<string, { HostIp?: string; HostPort: string }[] | null>;

function localPublication() {
  return {
    ExposedPorts: { [TCP_PORT]: {} },
    HostConfig: {
      AutoRemove: true,
      PortBindings: { [TCP_PORT]: [{ HostIp: LOOPBACK, HostPort: "0" }] },
    },
  };
}

function createOptions({ image, environment, command }: PostgresOptions) {
  return {
    Image: image,
    Env: Object.entries(environment).map(([key, value]) => `${key}=${value}`),
    ...(command && { Cmd: command }),
    ...localPublication(),
  };
}

export type CreatePostgresContainer = (options: ReturnType<typeof createOptions>) => Promise<{
  start(): Promise<void>;
  inspectPorts(): Promise<PublishedPorts>;
  wait(strategy: WaitStrategy, port: number): Promise<void>;
  remove(): Promise<void>;
}>;

async function localDocker() {
  const client = await getContainerRuntimeClient();
  const { modem } = client.container.dockerode;
  if (
    !["localhost", LOOPBACK].includes(client.info.containerRuntime.host) ||
    !("socketPath" in modem) ||
    typeof modem.socketPath !== "string" ||
    !modem.socketPath
  ) {
    throw new Error("Integration Postgres requires a local Docker host");
  }
  return client;
}

type ContainerClient = Awaited<ReturnType<typeof localDocker>>["container"];

async function removeFixture(container: ReturnType<ContainerClient["getById"]>): Promise<void> {
  try {
    await container.remove({ force: true, v: true });
  } catch (error) {
    // Docker's AutoRemove can win the race when Postgres exits on its own.
    if (!(error instanceof Error && "statusCode" in error && error.statusCode === 404)) {
      throw error;
    }
  }
}

interface OwnedFixture {
  id: string;
  owner?: string;
  remove(): Promise<void>;
}

async function findFixture(id: string): Promise<OwnedFixture | undefined> {
  const { container } = await localDocker();
  const [match] = await container.dockerode.listContainers({
    all: true,
    filters: { id: [id], label: [`${FIXTURE_LABEL}=true`] },
  });
  if (!match) return undefined;
  return {
    id: match.Id,
    owner: match.Labels[OWNER_LABEL],
    remove: () => removeFixture(container.getById(id)),
  };
}

/** The parent's IPC connection closes without DONE on an unexpected exit. */
export async function cleanupAfterExit(
  receipt: string,
  lookup: (id: string) => Promise<OwnedFixture | undefined>
): Promise<void> {
  const match = /^([a-f0-9]{64}) ([a-f0-9-]{36})\n(.*)$/.exec(receipt);
  if (!match) throw new Error("Invalid Postgres fixture cleanup receipt");
  const [, id = "", owner, state] = match;
  if (state === DONE) return;
  const fixture = await lookup(id);
  if (!fixture) return;
  if (fixture.id !== id || fixture.owner !== owner) {
    throw new Error("Postgres fixture ownership mismatch");
  }
  await fixture.remove();
}

// The cleanup process owns the create request. Even if its parent vanishes
// while Docker is allocating the fixture, it can still collect the returned ID.
export async function createForOwner(
  owner: string,
  create: () => Promise<string>,
  announce: (id: string) => boolean,
  closed: Promise<string>,
  lookup: (id: string) => Promise<OwnedFixture | undefined>
): Promise<void> {
  const id = await create();
  let state = "";
  try {
    if (announce(id)) state = await closed;
  } finally {
    await cleanupAfterExit(`${id} ${owner}\n${state}`, lookup);
  }
}

type DockerOptions = ReturnType<typeof createOptions>;

async function ownFixture(): Promise<void> {
  if (!process.send) throw new Error("Postgres fixture requires a parent connection");
  const request = Promise.withResolvers<DockerOptions | undefined>();
  const closed = Promise.withResolvers<string>();
  process.on("message", (message: DockerOptions | string) => {
    if (message === DONE) closed.resolve(DONE);
    else if (typeof message === "object") request.resolve(message);
  });
  process.once("disconnect", () => {
    request.resolve(undefined);
    closed.resolve("");
  });
  const options = await request.promise;
  if (!options) return;
  const { container } = await localDocker();
  const owner = crypto.randomUUID();
  await createForOwner(
    owner,
    async () => {
      // The private request supplies only the fixture inputs. Never accept
      // host bindings, mounts or ownership labels from another process.
      const created = await container.create({
        Image: options.Image,
        Env: options.Env,
        Cmd: options.Cmd,
        ...localPublication(),
        Labels: { [FIXTURE_LABEL]: "true", [OWNER_LABEL]: owner },
      });
      return created.id;
    },
    (id) => Boolean(process.connected && process.send?.(id)),
    closed.promise,
    findFixture
  );
}

if (import.meta.main && process.argv[2] === "--cleanup") {
  await ownFixture();
}

// No socket mount, network listener or global change to Testcontainers. Use a
// separate process group so closing the runner's group leaves cleanup running.
async function createGuarded(options: DockerOptions) {
  const created = Promise.withResolvers<string>();
  const command = {
    cmd: [process.execPath, "--no-env-file", import.meta.path, "--cleanup"],
    detached: true,
    stdin: "ignore" as const,
    stdout: "ignore" as const,
    stderr: "inherit" as const,
    ipc(message: unknown) {
      if (typeof message === "string" && /^[a-f0-9]{64}$/.test(message)) {
        created.resolve(message);
      } else {
        created.reject(new Error("Invalid Postgres fixture ID"));
      }
    },
    onExit() {
      created.reject(new Error("Postgres fixture creator exited before reporting its ID"));
    },
  };
  const child = Bun.spawn(command);
  try {
    child.send(options);
    const id = await created.promise;
    child.unref();
    return {
      id,
      async disarm() {
        child.ref();
        child.send(DONE);
        child.disconnect();
        if ((await child.exited) !== 0) throw new Error("Postgres fixture cleanup process failed");
      },
    };
  } catch (error) {
    child.disconnect();
    throw error;
  }
}

// GenericContainer.start() would also launch Ryuk with an unqualified host port
// and a Docker socket mount. Use the existing runtime directly instead.
const createWithDocker: CreatePostgresContainer = async (options) => {
  const client = await localDocker();
  await client.image.pull(ImageName.fromString(options.Image), {
    force: false,
    platform: undefined,
  });
  const { id, disarm } = await createGuarded(options);
  const container = client.container.getById(id);
  return {
    start: () => client.container.start(container),
    inspectPorts: async () => (await client.container.inspect(container)).NetworkSettings.Ports,
    wait: async (strategy, port) => {
      const bound = new BoundPorts();
      bound.setBinding(POSTGRES_PORT, port);
      await strategy.waitUntilReady(container, bound);
    },
    remove: async () => {
      await removeFixture(container);
      await disarm();
    },
  };
};

function loopbackPort(ports: PublishedPorts): number {
  const bindings = ports[TCP_PORT];
  const binding = bindings?.[0];
  const port = Number(binding?.HostPort);
  if (
    Object.keys(ports).length !== 1 ||
    bindings?.length !== 1 ||
    binding?.HostIp !== LOOPBACK ||
    !Number.isInteger(port) ||
    String(port) !== binding.HostPort ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("Expected a single Postgres port published on IPv4 loopback");
  }
  return port;
}

/** No default port probe. Most suites wait for their own SQL query after startup. */
export async function startPostgresContainer(
  options: PostgresOptions,
  create: CreatePostgresContainer = createWithDocker
): Promise<StartedPostgres> {
  const container = await create(createOptions(options));
  try {
    await container.start();
    const port = loopbackPort(await container.inspectPorts());
    const { waitStrategy, startupTimeout } = options;
    if (waitStrategy) {
      if (startupTimeout !== undefined) waitStrategy.withStartupTimeout(startupTimeout);
      await container.wait(waitStrategy, port);
    }
    let stopping: Promise<void> | undefined;
    return {
      getHost: () => LOOPBACK,
      getMappedPort(requested) {
        if (requested !== POSTGRES_PORT) throw new Error(`Only ${POSTGRES_PORT} is mapped`);
        return port;
      },
      stop() {
        stopping ??= container.remove().catch((error: unknown) => {
          stopping = undefined;
          throw error;
        });
        return stopping;
      },
    };
  } catch (error) {
    try {
      await container.remove();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Postgres startup and removal failed");
    }
    throw error;
  }
}
