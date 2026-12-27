#!/usr/bin/env bun
/** Independent, deliberately narrow parser for the two agy command forms exercised offline.
 * Never imports the generator, a model client or the parent's launch instructions. */
import { z } from "zod";

export type FixtureChannel = "project" | "project-read-only" | "public-synthetic";
export type FixtureInput = { args: string[]; stdin?: string };

const syntheticSettings = z
  .object({
    useG1Credits: z.literal(false),
    permissions: z
      .object({
        deny: z.tuple([
          z.literal("read_file(*)"),
          z.literal("write_file(*)"),
          z.literal("read_url(*)"),
          z.literal("execute_url(*)"),
          z.literal("download_url(*)"),
          z.literal("command(*)"),
          z.literal("mcp(*)"),
        ]),
      })
      .strict(),
  })
  .strict();
const projectSettings = z.object({ useG1Credits: z.literal(false) }).strict();
const userEvent = z
  .object({
    event: z.literal("user"),
    message: z.object({ content: z.string().min(1) }).strict(),
  })
  .strict();

export function decodeAgyInput(input: FixtureInput, channel: FixtureChannel): string {
  const args = [...input.args];
  const synthetic = channel === "public-synthetic";
  const take = (option: string) => {
    if (args.shift() !== option) throw new Error("Unexpected agy argument");
  };
  take("--no-server");
  take("--model");
  if (!/^gemini-[a-z0-9._-]+$/.test(args.shift() ?? "")) throw new Error("Expected Gemini");
  if (synthetic || channel === "project-read-only") {
    take("--mode");
    take("plan");
    take("--sandbox");
  }
  if (synthetic) take("--disable-slash-commands");
  take("--settings");
  const settings = synthetic ? syntheticSettings : projectSettings;
  settings.parse(JSON.parse(args.shift() ?? "{}"));
  take("--output-format");
  take("stream-json");
  if (synthetic) {
    take("--print");
    const value = args.shift();
    if (!value?.trim() || args.length || input.stdin !== undefined) {
      throw new Error("Expected only the separate --print value");
    }
    return value;
  }
  take("--input-format");
  take("stream-json");
  if (
    args.length ||
    !input.stdin?.endsWith("\n") ||
    input.stdin.indexOf("\n") !== input.stdin.length - 1
  ) {
    throw new Error("Expected one complete line on stdin");
  }
  return userEvent.parse(JSON.parse(input.stdin)).message.content;
}

if (import.meta.main) {
  try {
    const [channel, ...args] = Bun.argv.slice(2);
    if (channel !== "project" && channel !== "project-read-only" && channel !== "public-synthetic")
      throw new Error("Expected fixture channel");
    const stdin = await Bun.stdin.text();
    const prompt = decodeAgyInput({ args, stdin: stdin || undefined }, channel);
    process.stdout.write(new Bun.CryptoHasher("sha256").update(prompt).digest("hex"));
  } catch {
    // intentional-swallow: the exit code is the only diagnostic. Never echo a payload or parser input.
    process.exitCode = 2;
  }
}
