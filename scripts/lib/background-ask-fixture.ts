/** Offline assertions for the two synthetic Ask examples. No live client or stored answers. */
import { LABEL, OWNER_LABEL, type Docker, type Handle } from "./throwaway-postgres";

interface ExpectedAnswer {
  id: string;
  approved: boolean;
  payload: { chosen: string };
  note: string;
}

export interface FixtureResult {
  id: string;
  status: string;
  approved: boolean;
  mayAct?: string;
  response?: { responder?: string; payload: unknown; note?: string };
  reason?: string;
}

export function tookAnswer(result: FixtureResult | undefined, expected: ExpectedAnswer): boolean {
  return (
    result?.id === expected.id &&
    result.status === "answered" &&
    result.approved === expected.approved &&
    result.response?.responder === "operator" &&
    Bun.deepEquals(result.response.payload, expected.payload) &&
    result.response.note === expected.note &&
    result.mayAct?.includes("payload and note together") === true
  );
}

export function withheldAnswer(
  result: FixtureResult | undefined,
  expected: ExpectedAnswer
): boolean {
  if (!result || result.id !== expected.id || result.approved !== false || "response" in result)
    return false;
  if (!["ready", "pending", "unarmed"].includes(result.status)) return false;
  const output = JSON.stringify(result);
  const note = JSON.stringify(expected.note).slice(1, -1);
  return !output.includes(JSON.stringify(expected.payload.chosen)) && !output.includes(note);
}

/** Resolve the cached tag before create. Pass the immutable ID through to the helper. */
export function fixtureImage(run: Docker, tag: string, args: string[]): string {
  const image = run(["image", "inspect", "--format", "{{.Id}}", tag]);
  if (!image.ok || !/^sha256:[a-f0-9]{64}$/.test(image.stdout))
    throw new Error("Cannot identify the cached fixture image");
  if (args.length && (args.length !== 1 || args[0] !== `--expected-image-id=${image.stdout}`))
    throw new Error("Expected --expected-image-id matching the full cached image ID");
  return image.stdout;
}

interface DatabaseFixture {
  handle: Handle;
  id: string;
  image: string;
  port: number;
  purpose: string;
}

// Select only what the isolated run must prove. Never read container environments.
const INSPECT = `{
  "id":{{json .Id}},
  "name":{{json .Name}},
  "owner":{{json (index .Config.Labels "${OWNER_LABEL}")}},
  "purpose":{{json (index .Config.Labels "${LABEL}")}},
  "image":{{json .Image}},
  "running":{{json .State.Running}},
  "memory":{{json .HostConfig.Memory}},
  "nanoCpus":{{json .HostConfig.NanoCpus}},
  "binds":{{if .HostConfig.Binds}}{{len .HostConfig.Binds}}{{else}}0{{end}},
  "tmpfs":{{json .HostConfig.Tmpfs}},
  "ports":{{json .NetworkSettings.Ports}}
}`;

export function verifyContainer(fixture: DatabaseFixture, run: Docker): void {
  const { id, handle, image, port, purpose } = fixture;
  if (!/^[a-f0-9]{64}$/.test(id) || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("Missing fixture identity");
  const observed = run(["inspect", "--type", "container", "--format", INSPECT, id]);
  const expected = {
    id,
    name: `/${handle.name}`,
    owner: handle.owner,
    purpose,
    image,
    running: true,
    memory: 1024 ** 3,
    nanoCpus: 2_000_000_000,
    binds: 0,
    tmpfs: { "/var/lib/postgresql/data": "" },
    ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(port) }] },
  };
  if (!observed.ok || !Bun.deepEquals(JSON.parse(observed.stdout), expected))
    throw new Error("Could not confirm background wait database isolation");
}

export function verifyRemoved(handle: Handle, id: string | undefined, run: Docker): void {
  const filters = [`name=^/${handle.name}$`, `label=${OWNER_LABEL}=${handle.owner}`];
  if (id) filters.push(`id=${id}`);
  for (const filter of filters) {
    const found = run(["ps", "--all", "--quiet", "--no-trunc", "--filter", filter]);
    if (!found.ok || found.stdout.trim())
      throw new Error("Could not confirm background wait database cleanup");
  }
}
