/**
 * Shared Principal Commands (mt#3228)
 *
 * `principal.notify` — reach the principal on their phone.
 *
 * Before this command the Telegram capability existed but nothing could invoke
 * it: it fired only on the reviewer's circuit-breaker seam. This is the
 * outbound half of the bidirectional principal channel — the surface an agent
 * calls when something crosses the threshold of "the principal should know this
 * now, wherever they are".
 *
 * ## What belongs here, and what belongs in Asks
 *
 * This is a NOTIFICATION, not a decision request. Anything that needs an answer
 * goes through `asks.create` — which owns routing, attention accounting, and
 * the wake-bridge that resumes the waiting agent on a response. Sending a
 * question here instead would strand it outside the attention substrate, with
 * no record that a decision is pending.
 *
 * `principal.compose` (mt#6125) — writes the closing message for the principal
 * from the calling agent's sheet of facts. It sends nothing: the agent posts the
 * returned text in its own chat. Design and limits: `docs/architecture/principal-compose.md`.
 */

import { z } from "zod";
import {
  sharedCommandRegistry,
  CommandCategory,
  type CommandExecutionContext,
  type CommandParameterMap,
  type SharedCommandRegistry,
} from "../command-registry";
import { CommonParameters } from "../common-parameters";
import { log } from "@minsky/shared/logger";
import {
  findTelegramTopicForTask,
  markTelegramChannelTopicDead,
  notifyPrincipal,
  type PrincipalChannelDeps,
  type TelegramTopicDb,
} from "@minsky/domain/notify/principal-channel";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { trySqlDatabase } from "./resolve-sql-database";
import { createStoredVisibleChatReader } from "@minsky/domain/principal/visible-transcript";
import {
  COMPOSE_TIMEOUT_MS,
  composeMessage,
  type ComposeDeps,
} from "@minsky/domain/principal/compose-message";
import {
  COMPOSE_LAST_MESSAGES_LIMIT,
  COMPOSE_SHEET_PARTS,
  type ComposeSheet,
  type ComposeSheetKey,
} from "@minsky/domain/principal/compose-instructions";

const principalNotifyParams = {
  message: {
    schema: z.string().min(1),
    description: "Message body to deliver to the principal. Plain text.",
    required: true,
  },
  title: {
    schema: z.string().optional(),
    description: "Optional leading line rendered above the body (e.g. a task id).",
    required: false,
  },
  taskId: {
    schema: z.string().optional(),
    description:
      "Post into the Telegram topic bound to this task, if one exists (mt#3507); otherwise " +
      "the standing conversation. Never creates a topic.",
    required: false,
  },
  json: CommonParameters.json,
} satisfies CommandParameterMap;

/** The parameter for one part of the sheet, found by its key so that the order cannot mix them up. */
function sheetPart(key: ComposeSheetKey) {
  const index = COMPOSE_SHEET_PARTS.findIndex((part) => part.key === key);
  const part = COMPOSE_SHEET_PARTS[index];
  if (!part) throw new Error(`principal.compose: the sheet has no part "${key}"`);
  return {
    schema: z.string().trim().min(1),
    description: `Sheet part ${index + 1}: ${part.heading} Short lines. Write "None" if empty.`,
    required: true,
  } as const;
}

/** The six parts out of the call's parameters, by the keys the sheet itself defines. */
function sheetOf(params: ComposeSheet): ComposeSheet {
  return Object.fromEntries(
    COMPOSE_SHEET_PARTS.map(({ key }) => [key, params[key]])
  ) as ComposeSheet;
}

const COMPOSE_TIMEOUT_SECONDS = COMPOSE_TIMEOUT_MS / 1000;

const principalComposeParams = {
  asked: sheetPart("asked"),
  trueNow: sheetPart("trueNow"),
  decisions: sheetPart("decisions"),
  needed: sheetPart("needed"),
  problems: sheetPart("problems"),
  words: sheetPart("words"),
  lastMessages: {
    schema: z.string().trim().min(1),
    description:
      "The last messages between the principal and you, word for word, oldest first. Label each " +
      "turn with Person, User, Eugene, Assistant, Agent or Claude, optionally with a timestamp " +
      "or markdown. Unlabelled text and other speaker labels are checked as assistant lines. " +
      `Only the last ${COMPOSE_LAST_MESSAGES_LIMIT} characters are used.`,
    required: true,
  },
  conversationId: {
    schema: z.string().optional(),
    description:
      "Id of the chat the message is for. Used to check assistant lines in lastMessages " +
      "against visible transcript text, and written to the log.",
    required: false,
  },
  json: CommonParameters.json,
} satisfies CommandParameterMap;

/**
 * Resolve a SQL connection through the command's DI container, for the
 * `taskId` topic lookup/drift-reconciliation (mt#3507).
 *
 * Mirrors `asks.ts`'s own `container.get("persistence")` pattern rather than
 * reaching into the cockpit daemon's `db-providers.ts`: this command can run
 * in a bare MCP-server process with no cockpit daemon at all, and importing
 * from `src/cockpit/` here would invert the Domain -> Adapters ->
 * Infrastructure layering (cockpit already depends on this adapter layer).
 * Returns undefined (never throws) when no persistence is reachable — the
 * caller then simply omits `taskId` routing and posts to the standing
 * conversation, which is the correct degrade for an unbound/unreachable case.
 */
function getDbFromContainer(
  ctx?: CommandExecutionContext
): (() => Promise<TelegramTopicDb | null>) | undefined {
  const persistenceProvider = ctx?.container?.get("persistence") as
    | SqlCapablePersistenceProvider
    | undefined;
  if (!persistenceProvider?.getDatabaseConnection) return undefined;
  return async () => (await persistenceProvider.getDatabaseConnection?.()) ?? null;
}

/**
 * Registry parameter mirrors the `registerAuthorshipCommands` pattern
 * (`./authorship.ts`): optional, defaulting to the module-level singleton,
 * so a test can register into an isolated `createSharedCommandRegistry()`
 * instance instead of the shared one every other test file also touches.
 *
 * `channelDeps` is REQUIRED (mt#3609). It arrived as an optional seam in
 * mt#3557, when a test asserting the "not configured" branch could not
 * guarantee that branch: `resolvePrincipalChannel` read the real environment,
 * and when that was empty it fell through to spawning the `pulumi` CLI, so on
 * any machine with Pulumi config the resolution SUCCEEDED and
 * `notifyPrincipal` sent over the real global `fetch`. That was not
 * hypothetical — it is what this file's own tests were doing: every
 * full-suite run on the principal's machine delivered two live Telegram
 * messages, and the two tests asserting `delivered: false` failed with
 * `delivered: true`.
 *
 * mt#3609 removed the fallbacks that made it possible, so the seam is no
 * longer an affordance a caller may decline — every caller states its
 * dependencies, production included. `./index.ts` passes
 * `createRealPrincipalChannelDeps()`; tests pass fakes. Because the parameter
 * is required it comes FIRST, ahead of the optional registry.
 *
 * `composeDeps` is required for the same reason: it is what `principal.compose`
 * runs its writer with, and the real one starts the `claude` CLI on the
 * machine's subscription. `./index.ts` passes `createRealComposeDeps()`.
 *
 * The deps are MERGED under the taskId-derived `lookupTaskTopic` /
 * `markTopicDead` rather than replacing them, so injecting credential readers
 * does not silently disable topic routing.
 */
export function registerPrincipalCommands(
  channelDeps: PrincipalChannelDeps,
  composeDeps: ComposeDeps,
  registry?: SharedCommandRegistry
): void {
  const targetRegistry = registry ?? sharedCommandRegistry;
  targetRegistry.registerCommand({
    id: "principal.notify",
    name: "notify",
    description:
      "Send the principal a message on their configured channel (Telegram). For notifications " +
      "only — anything needing an answer belongs in asks.create.",
    category: CommandCategory.PRINCIPAL,
    parameters: principalNotifyParams,
    execute: async (params, ctx?: CommandExecutionContext) => {
      // Only build the DB-backed deps when a taskId was actually supplied —
      // a call with no taskId (every caller before this parameter existed,
      // and any caller with nothing to name) needs none of this and reaches
      // notifyPrincipal exactly as it always did.
      let deps: PrincipalChannelDeps = channelDeps;
      if (params.taskId !== undefined) {
        const getDb = getDbFromContainer(ctx);
        if (getDb) {
          deps = {
            // `channelDeps` is REQUIRED as of mt#3609, so this spread no longer
            // needs the `?? {}` guard PR #2566 R1 asked about — there is no
            // `undefined` case left to spread. The topic hooks are ADDED to the
            // caller's deps rather than replacing them, so injecting credential
            // readers does not silently disable topic routing.
            ...channelDeps,
            lookupTaskTopic: (taskId, chatId) =>
              findTelegramTopicForTask(taskId, chatId, { getDb }),
            markTopicDead: (chatId, messageThreadId) =>
              markTelegramChannelTopicDead(chatId, messageThreadId, { getDb }),
          };
        }
      }

      const result = await notifyPrincipal({
        message: params.message,
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
        deps,
      });

      const human = !params.json && ctx?.format !== "json";

      if (result.delivered) {
        if (human) {
          log.cli(
            result.fellBackFromDeadTopic
              ? `Delivered to the principal (chat ${result.chatId}) — the task's topic was gone, so this fell back to the standing conversation.`
              : `Delivered to the principal (chat ${result.chatId}).`
          );
        }
        return {
          // In human mode the line above already reported delivery (chat id
          // included), so `printed` stops the CLI formatter appending a bare
          // "✅ Success" under it (mt#3961). Gated on the same condition that
          // decides whether anything was printed at all — flagging the json
          // path would suppress output nobody produced.
          ...(human ? { printed: true } : {}),
          success: true,
          delivered: true,
          messageId: result.messageId,
          chatId: result.chatId,
          configSource: result.source,
          ...(result.fellBackFromDeadTopic ? { fellBackFromDeadTopic: true } : {}),
        };
      }

      // An unconfigured channel is a benign absence, not a failure: an agent
      // running on a machine with no channel set up should report "there is no
      // channel" and carry on. A send that was attempted and failed IS a
      // failure — the channel exists and is broken, which the principal needs
      // to hear about from whoever notices first.
      const succeeded = result.reason === "not-configured";
      if (human) log.cli(`Not delivered (${result.reason}): ${result.detail}`);
      return {
        // Same gate as the delivered branch: the line above carries the reason
        // and the detail, so the formatter has nothing to add (mt#3961).
        ...(human ? { printed: true } : {}),
        success: succeeded,
        delivered: false,
        reason: result.reason,
        detail: result.detail,
        ...(succeeded ? {} : { error: result.detail }),
      };
    },
  });

  targetRegistry.registerCommand({
    id: "principal.compose",
    name: "compose",
    description:
      "Write your closing message for the principal after a longer piece of work. You pass a " +
      "sheet of facts in six parts and the last messages; a writer that did not do the work " +
      "returns the message. Post `message` unchanged as your closing message. If the result " +
      "says it was not composed, post your own message. Sends nothing by itself and can take " +
      `up to ${COMPOSE_TIMEOUT_SECONDS} seconds. Not for a direct question that needs a direct ` +
      "answer, and not while you go on working in the same turn. A turn that ends while " +
      "workers or background jobs still run ends with a closing message: compose it.",
    category: CommandCategory.PRINCIPAL,
    parameters: principalComposeParams,
    execute: async (params, ctx?: CommandExecutionContext) => {
      const readVisibleChat = ctx?.container
        ? async (conversationId: string) => {
            if (ctx.callSignal?.aborted) {
              return { status: "unavailable" as const, reason: "cancelled" };
            }
            const db = await trySqlDatabase(ctx.container, "principal.compose");
            if (!db) return { status: "unavailable" as const, reason: "no database" };
            return createStoredVisibleChatReader(db)(conversationId);
          }
        : undefined;

      const result = await composeMessage(
        {
          sheet: sheetOf(params),
          lastMessages: params.lastMessages,
          ...(params.conversationId === undefined ? {} : { conversationId: params.conversationId }),
          ...(ctx?.callSignal ? { signal: ctx.callSignal } : {}),
        },
        {
          ...composeDeps,
          ...(readVisibleChat ? { readVisibleChat } : {}),
        }
      );
      const human = !params.json && ctx?.format !== "json";

      if (result.composed) {
        if (human) {
          const withheld = result.lastMessagesCheck?.withheldAssistantPositions ?? [];
          if (withheld.length > 0) {
            log.cli(
              `Some assistant lines in lastMessages were withheld from the writer (positions ${withheld.join(", ")}); only verified visible chat text was used.`
            );
          }
          log.cli(result.message);
        }
        return {
          ...(human ? { printed: true } : {}),
          success: true,
          composed: true,
          message: result.message,
          seconds: result.seconds,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          model: result.model,
          ...(result.lastMessagesCheck ? { lastMessagesCheck: result.lastMessagesCheck } : {}),
        };
      }

      // A failed writer is not a reason to stop: the agent's own message is the fallback, and
      // the sentence that says so is the error text, so it is read wherever the failure is shown.
      const error = `Not composed (${result.reason}: ${result.detail}). Post your own message.`;
      if (human) log.cli(error);
      return {
        ...(human ? { printed: true } : {}),
        success: false,
        composed: false,
        reason: result.reason,
        detail: result.detail,
        seconds: result.seconds,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        model: result.model,
        ...(result.lastMessagesCheck ? { lastMessagesCheck: result.lastMessagesCheck } : {}),
        error,
      };
    },
  });
}
