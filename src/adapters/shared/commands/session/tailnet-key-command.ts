/**
 * `session.tailnet_key` (mt#7061): a one-time Tailnet key for a Claude cloud machine that
 * calls Minsky's server itself, through the connector that its user is signed in with. The
 * answer is the join message, which a hook on the machine takes out before the model sees it
 * (`.minsky/hooks/cloud-key-tool.ts`).
 *
 * The tool does not look at who calls: a client's name is its own word, and whoever the server
 * admits can make such a key with a command anyway. Keeping a key out of a chat on this
 * machine is the hook's part.
 *
 * The ceilings are counted in this process's memory, so a restart counts from zero.
 */
import { z } from "zod";
import { type Configuration, CustomConfigFactory } from "@minsky/domain/configuration";
import { isClaudeSessionId } from "@minsky/domain/session/cloud/claude-session";
import { writeJoinMessage } from "@minsky/domain/session/cloud/join-message";
import { deviceSuffix } from "@minsky/domain/session/cloud/key-handover";
import {
  createWorkerKey,
  type FetchLike,
  storedClientSecret,
  WorkerKeyError,
} from "@minsky/domain/tailscale/worker-keys";
import { regionRelayHosts } from "@minsky/domain/tailscale/relays";
import {
  CommandCategory,
  type CommandDefinition,
  type CommandExecutionContext,
} from "../../command-registry";

const PER_SESSION_PER_HOUR = 6;
const TOTAL_PER_HOUR = 30;
const HOUR_MS = 3_600_000;

const DESCRIPTION =
  "For a Claude cloud machine, when a hook there asks for this tool: a single-use key for " +
  "the private network, which a hook on that machine takes out of the answer. Do not call it " +
  "anywhere else.";

const NOT_A_SESSION = "This is no id of a Claude cloud session. No key was made.";
const NOT_HERE = "This tool is only for a Claude cloud machine that calls Minsky's server.";
const NO_TAG = "No worker tag is set (claudeCloud.workerTag). No key was made.";
const NOT_CREATED = "The key could not be created.";

const parameters = {
  // Not `session` or `sessionId`: the server reads those as Minsky's own workspaces.
  cloudSession: {
    schema: z.string(),
    description: "The cloud session's own id, session_... or cse_...",
    required: true,
  },
};

/** What a call takes from the world. */
export interface TailnetKeyEnvironment {
  /** The configuration as its files say now. */
  loadConfig(): Promise<Pick<Configuration, "claudeCloud" | "tailscale" | "mcp">>;
  /** Of this machine's region, none when they cannot be read. Each call has a time limit. */
  relayHosts(): Promise<string[]>;
  /** Each request made with it has its own time limit (`worker-keys.ts`). */
  fetch: FetchLike;
  now(): number;
}

function realTailnetKeyEnvironment(): TailnetKeyEnvironment {
  return {
    // Read at every call, so a tag or a credential added later is found without a restart.
    loadConfig: async () => {
      const provider = await new CustomConfigFactory().createProvider({
        workingDirectory: process.cwd(),
      });
      return provider.getConfig();
    },
    fetch: (url, init) => fetch(url, init),
    now: Date.now,
    relayHosts: () => regionRelayHosts(),
  };
}

/** A fixed text, safe to answer with. */
class Refusal extends Error {}

interface Place {
  session: string;
  at: number;
}

export function createSessionTailnetKeyCommand(
  environment: TailnetKeyEnvironment = realTailnetKeyEnvironment()
): CommandDefinition<typeof parameters> {
  let issued: Place[] = [];

  /** Take a place under both ceilings, or refuse. */
  function take(session: string): Place {
    const at = environment.now();
    issued = issued.filter((place) => at - place.at < HOUR_MS);
    if (issued.filter((place) => place.session === session).length >= PER_SESSION_PER_HOUR) {
      throw new Refusal(
        `This session got ${PER_SESSION_PER_HOUR} keys within the last hour, which is the most. ` +
          "No key was made."
      );
    }
    if (issued.length >= TOTAL_PER_HOUR) {
      throw new Refusal(
        `${TOTAL_PER_HOUR} keys were made within the last hour, which is the most. No key was made.`
      );
    }
    const place = { session, at };
    issued.push(place);
    return place;
  }

  async function answer(cloudSession: unknown, context: CommandExecutionContext): Promise<string> {
    if (context.interface !== "mcp") throw new Refusal(NOT_HERE);
    // The machine knows its id as `cse_...`, this Minsky as `session_...`.
    const session =
      typeof cloudSession === "string" ? cloudSession.replace(/^cse_/, "session_") : "";
    if (!isClaudeSessionId(session)) throw new Refusal(NOT_A_SESSION);

    const config = await environment.loadConfig();
    const tag = config.claudeCloud?.workerTag;
    if (!tag) throw new Refusal(NO_TAG);
    const clientSecret = storedClientSecret(config);
    // Before the key is made, so that none of its life goes into it.
    const relays = await environment.relayHosts();
    const cockpitUrl = config.mcp?.entityLinks?.cockpitUrl;

    const place = take(session);
    let authKey: string;
    let expires: string;
    try {
      ({ authKey, expiresAt: expires } = await createWorkerKey(
        { clientSecret, tag },
        environment.fetch
      ));
    } catch (error) {
      // The place is given back only if surely no key was made.
      if (error instanceof WorkerKeyError && !error.keyMayExist) {
        issued = issued.filter((other) => other !== place);
      } else {
        place.at = environment.now();
      }
      throw error;
    }
    // The hour counts from here, where the key exists, not from when the call began.
    place.at = environment.now();
    const request = { key: authKey, suffix: deviceSuffix(session), relays, cockpitUrl, expires };
    return writeJoinMessage(request, "tool-answer");
  }

  return {
    id: "session.tailnet_key",
    category: CommandCategory.SESSION,
    name: "tailnet_key",
    description: DESCRIPTION,
    parameters,
    // Not `mutating`, though it makes a key: a stale server refuses such calls, and the machine
    // that asks would stay without live Minsky until its next start (mt#7137).
    execute: async (params, context) => {
      try {
        return await answer(params.cloudSession, context);
      } catch (error) {
        if (error instanceof Refusal || error instanceof WorkerKeyError) {
          // A plain error, so that nothing but the fixed text goes on.
          throw new Error(error.message);
        }
        // intentional-swallow: any other error may quote a credential or a key.
        throw new Error(NOT_CREATED);
      }
    },
  };
}
