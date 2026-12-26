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

function createOptions({ image, environment, command }: PostgresOptions) {
  return {
    Image: image,
    Env: Object.entries(environment).map(([key, value]) => `${key}=${value}`),
    ...(command && { Cmd: command }),
    Labels: { [FIXTURE_LABEL]: "true" },
    ExposedPorts: { [TCP_PORT]: {} },
    HostConfig: {
      AutoRemove: true,
      PortBindings: { [TCP_PORT]: [{ HostIp: LOOPBACK, HostPort: "0" }] },
    },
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

/** The test process owns the write end. An unexpected exit closes it without DONE. */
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

if (import.meta.main && process.argv[2] === "--cleanup") {
  await cleanupAfterExit(await Bun.stdin.text(), findFixture);
}

// Unlike a signal handler, the pipe also closes if the test process crashes.
// No socket mount, network listener or global change to Testcontainers settings.
async function watchOwner(id: string, owner: string) {
  // A test runner can close the entire process group on exit. The cleanup child
  // needs its own group so it can still finish removal when the pipe closes.
  const command = {
    cmd: [process.execPath, "--no-env-file", import.meta.path, "--cleanup"],
    detached: true,
    stdin: "pipe" as const,
    stdout: "ignore" as const,
    stderr: "inherit" as const,
  };
  const child = Bun.spawn(command);
  child.unref();
  child.stdin.write(`${id} ${owner}\n`);
  await child.stdin.flush();
  return async () => {
    child.ref();
    child.stdin.write(DONE);
    await child.stdin.end();
    if ((await child.exited) !== 0) throw new Error("Postgres fixture cleanup process failed");
  };
}

// GenericContainer.start() would also launch Ryuk with an unqualified host port
// and a Docker socket mount. Use the existing runtime directly instead.
const createWithDocker: CreatePostgresContainer = async (options) => {
  const client = await localDocker();
  await client.image.pull(ImageName.fromString(options.Image), {
    force: false,
    platform: undefined,
  });
  const owner = crypto.randomUUID();
  const container = await client.container.create({
    ...options,
    Labels: { ...options.Labels, [OWNER_LABEL]: owner },
  });
  let disarm: (() => Promise<void>) | undefined;
  return {
    start: async () => {
      disarm = await watchOwner(container.id, owner);
      await client.container.start(container);
    },
    inspectPorts: async () => (await client.container.inspect(container)).NetworkSettings.Ports,
    wait: async (strategy, port) => {
      const bound = new BoundPorts();
      bound.setBinding(POSTGRES_PORT, port);
      await strategy.waitUntilReady(container, bound);
    },
    remove: async () => {
      await removeFixture(container);
      await disarm?.();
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
