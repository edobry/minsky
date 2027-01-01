/** Narrow Docker projections for the disposable working-memory proof. Never log inspect data. */
import { isDeepStrictEqual } from "node:util";
import { IMAGE, LABEL, OWNER_LABEL, type Docker, type Handle } from "./throwaway-postgres";

export const PURPOSE = "working-memory";
const containerId = /^[a-f0-9]{64}$/;

/** Capture the create receipt before readiness so even a failed start can be reconciled.
 * The shared helper independently checks the random owner label before removal. */
export function trackedDocker(docker: Docker) {
  let id: string | undefined;
  const run: Docker = (args) => {
    if (args[0] === "rm" && (!id || !isDeepStrictEqual(args, ["rm", "--force", "--volumes", id]))) {
      throw new Error("Unexpected cleanup target");
    }
    const result = docker(args);
    if (args[0] === "create" && result.ok) {
      if (!containerId.test(result.stdout)) throw new Error("Incomplete fixture receipt");
      id = result.stdout;
    }
    return result;
  };
  return { run, container: () => id };
}

const projection = [
  '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}}',
  `"owner":{{json (index .Config.Labels "${OWNER_LABEL}")}}`,
  `"purpose":{{json (index .Config.Labels "${LABEL}")}}`,
  '"running":{{json .State.Running}},"restarts":{{json .RestartCount}}',
  '"cpus":{{json .HostConfig.NanoCpus}},"memory":{{json .HostConfig.Memory}}',
  '"tmpfs":{{json .HostConfig.Tmpfs}},"ports":{{json .NetworkSettings.Ports}}}',
].join(",");

function inspect(run: Docker, args: string[]): string {
  const { ok, stdout, stderr } = run(args);
  if (!ok || stderr) throw new Error("Fixture inventory unavailable");
  return stdout;
}

export function verifyImage(run: Docker, image: string): void {
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Expected a full image ID");
  const found = inspect(run, [
    "image",
    "inspect",
    "--format",
    "{{.Id}} {{.Os}} {{.Architecture}}",
    IMAGE,
  ]);
  if (found !== `${image} linux arm64`) throw new Error("Fixture image changed");
}

export function verifyContainer(
  run: Docker,
  box: Handle & { id: string; image: string; port: number }
): void {
  const { id, name, image, owner, port } = box;
  if (!containerId.test(id)) throw new Error("Expected a full container ID");
  const actual: unknown = JSON.parse(
    inspect(run, ["inspect", "--type", "container", "--format", projection, id])
  );
  const expected = {
    id,
    name: `/${name}`,
    image,
    owner,
    purpose: PURPOSE,
    running: true,
    restarts: 0,
    cpus: 2_000_000_000,
    memory: 1_073_741_824,
    tmpfs: { "/var/lib/postgresql/data": "" },
    ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(port) }] },
  };
  if (!isDeepStrictEqual(actual, expected))
    throw new Error("Unexpected fixture or resource limits");
}

export function verifyAbsent(run: Docker, handle: Handle, id?: string): void {
  const filters = [
    ...(id ? [`id=${id}`] : []),
    `name=^/${handle.name}$`,
    `label=${OWNER_LABEL}=${handle.owner}`,
  ];
  for (const filter of filters) {
    if (inspect(run, ["ps", "--all", "--quiet", "--no-trunc", "--filter", filter])) {
      throw new Error("Fixture cleanup unconfirmed");
    }
  }
}
