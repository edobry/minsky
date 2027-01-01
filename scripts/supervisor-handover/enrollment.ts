import { z } from "zod";
import { UUID_RE } from "@minsky/shared/constants";
import { APP, type Area } from "@minsky/domain/watch/supervisor-register";

const areaName = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
  .refine((name) => name !== "prototype" && !Object.hasOwn(Object.prototype, name));

export const enrollment = z.strictObject({
  command: z.literal("enroll"),
  area: areaName,
  app: APP,
  to: z.string().regex(UUID_RE),
  by: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  direction: z.string().regex(/^(?:mem|ask|mt)#[1-9][0-9]*$/),
  confirm: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  execute: z.boolean().optional(),
});

export const enrollmentHelp =
  "Preview with enroll AREA --app claude|antigravity|codex|grok --to UUID --by ID " +
  "--direction mem#N. Supply the reference to an independently approved appointment. " +
  "Repeat the reviewed command with --confirm TOKEN --execute to add one absent area. " +
  "The cooperative register records a decision. It does not authenticate or authorize it.";

// readRegister has already validated the JSON. JSON.parse retains only the last value
// of a repeated name. Check each object's original member names, including escapes.
function requireUniqueKeys(source: string): void {
  const frames: Set<string>[] = [];
  for (let i = 0; i < source.length; i++) {
    const token = source[i];
    if (token === "{") frames.push(new Set<string>());
    if (token === "}") frames.pop();
    if (token !== '"') continue;
    const start = i;
    for (i++; i < source.length && source[i] !== '"'; i++) {
      if (source[i] === "\\") i++;
    }
    let after = i + 1;
    while (after < source.length && /\s/.test(source.charAt(after))) after++;
    if (source[after] !== ":") continue;
    const name: string = JSON.parse(source.slice(start, i + 1));
    const frame = frames.at(-1);
    if (!frame || frame.has(name)) throw new Error("Ambiguous ownership register member.");
    frame.add(name);
  }
}

export function firstAppointment(
  input: z.infer<typeof enrollment>,
  source: string,
  all: Record<string, Area>,
  nowMs: number
) {
  if (!source.isWellFormed() || source.includes("\uFFFD")) {
    throw new Error("Cannot preserve the original register encoding.");
  }
  requireUniqueKeys(source);
  const { area, app, to, by, direction, confirm, execute } = input;
  if (Object.hasOwn(all, area)) throw new Error("Area already exists. Check status.");
  for (const [key, row] of Object.entries(all)) {
    if (!areaName.safeParse(key).success) throw new Error("Ambiguous registered area.");
    if ([row.holder, row.next?.id].some((id) => id?.toLowerCase() === to.toLowerCase())) {
      throw new Error("The proposed holder already holds an area or is a named successor.");
    }
  }
  // The confirmation detects a changed proposal or a concurrent edit. Anyone who
  // can read the register can compute it. Permission is checked independently.
  const token = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(["enroll", area, app, to, by, direction, source]))
    .digest("hex");
  const line = `first appointment of ${to} (${app}) for ${area} by ${by} under ${direction}`;
  const notice = "Cooperative record only. Verify the appointment independently.";
  if (!execute) {
    if (confirm) throw new Error(enrollmentHelp);
    const next = `Repeat unchanged with --confirm ${token} --execute.`;
    return {
      summary: `Preview only. ${line}. ${notice} ${next}`,
    };
  }
  if (confirm !== token) throw new Error("Missing or stale confirmation. Preview again.");

  const since = new Date(nowMs).toISOString();
  const row: Area = { holder: to, app, phase: "active", since, log: [`${since} ${line}`] };
  // Preserve extra fields, original number spellings and whitespace in all prior rows.
  // The validated input is a nonempty object and ends with its closing brace.
  const end = source.lastIndexOf("}");
  const member = `,\n  ${JSON.stringify(area)}: ${JSON.stringify(row)}\n`;
  return {
    summary: `Recorded ${line}. ${notice}`,
    updated: `${source.slice(0, end)}${member}${source.slice(end)}`,
  };
}
