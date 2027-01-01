/**
 * Before a question goes to the operator: does what they already asked for include the step?
 *
 * The other checks of a filing look at the question alone: is there a downside, is there a reason.
 * A question can have both and still be needless, because the operator asked for the very step. So
 * the agent quotes the request that started the work and says why the step is not part of it. The
 * tool cannot tell whether the quotation is real or the reason good. It makes the agent look, and
 * keeps the text with the ask, so that a review can read what was claimed.
 */
import { z } from "zod";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { ValidationError } from "@minsky/domain/errors/index";
import {
  directionsField,
  renderDirectionsField,
  type DirectionFieldDeps,
} from "./tasks/direction-field";

export type OwnRequestDeps = DirectionFieldDeps;

const WHAT_TO_GIVE =
  "quote the operator's own words that started this work, and say why they do not already " +
  "include this step. No such words: name the places you searched.";
const FORM =
  "Accepted: a quotation in double quotation marks, at least three words long, with the reason " +
  "beside it; or the places searched (the task, its parent, the chat, memory) and that they hold " +
  "no such words.";
const WHEN_INCLUDED =
  "If the request includes the step, there is nothing to ask: do it and report it in one line.";
const WHOSE_LIMIT =
  "A limit that an agent wrote in a task, a brief or a memory is not the operator's: look for " +
  "their words behind it.";

const DESCRIPTION =
  `Required for direction.decide and authorization.approve: ${WHAT_TO_GIVE} ${WHEN_INCLUDED} ` +
  `${WHOSE_LIMIT} Incidents are exempt.`;

export const ownRequestParams = {
  whyNotCovered: {
    schema: z.string().optional().describe(DESCRIPTION),
    description: DESCRIPTION,
    required: false,
  },
} as const;

interface Filing {
  kind?: string;
  severity?: string;
  parentTaskId?: string;
  callerActorId?: string;
  whyNotCovered?: string;
}

const QUOTATION = /["“„«]([^"“”„«»]+)["”“»]/g;
/** Fewer words than this quote nothing that could be found again, and give no reason. */
const LEAST_WORDS = 3;

/** `The task says "…"`: a quotation, but of an agent's text. */
const QUOTES_AN_AGENT =
  /\b(?:task|spec|specification|brief|plan|criterion|memory|handoff|assignment)(?: \w+)? (?:says|reads|states|requires|allows)[\s:,(]*$/i;

const SEARCHED = /\b(?:searched|checked|read|looked|went through|grepped)\b/i;
const PLACE =
  /\b(?:mt|ask|mem|ws)#\d+|\bPR #?\d+|\b(?:tasks?|parent|umbrella|spec|chats?|conversations?|transcripts?|memory|memories|asks?|inbox|messages|direction lines|script|file)\b/i;
const NOTHING_THERE = /\b(?:no|none|nothing|not|never|without)\b/i;

const wordCount = (text: string): number => text.split(/\s+/).filter((w) => /\w/.test(w)).length;

/** A quotation of the operator with a reason beside it, or the places where none was found. */
function saysWhy(text: string): boolean {
  const rest = text.replace(QUOTATION, " ");
  const quotesTheOperator = [...text.matchAll(QUOTATION)].some(
    ({ 1: quoted = "", index }) =>
      wordCount(quoted) >= LEAST_WORDS &&
      // eslint-disable-next-line custom/no-unsafe-string-truncation -- cut at a quotation mark
      !QUOTES_AN_AGENT.test(text.slice(0, index))
  );
  if (quotesTheOperator) return wordCount(rest) >= LEAST_WORDS;
  return SEARCHED.test(rest) && PLACE.test(rest) && NOTHING_THERE.test(rest);
}

/**
 * The text to keep with the ask, or `undefined` for a kind that decides nothing and for an
 * incident. Reads nothing, so an agent can run it before filing.
 *
 * @throws {ValidationError} that says what to give
 */
export function validateWhyNotCovered(params: Filing): string | undefined {
  const { kind, severity } = params;
  if (severity === "incident") return undefined;
  if (kind !== "direction.decide" && kind !== "authorization.approve") return undefined;
  const text = params.whyNotCovered?.trim() ?? "";
  if (saysWhy(text)) return text;
  throw new ValidationError(
    `Before filing, look at what the operator already asked for. In whyNotCovered, ${WHAT_TO_GIVE} ` +
      `${FORM} ${WHEN_INCLUDED} ${WHOSE_LIMIT} This lifts no refusal of a tool or a guard. ` +
      "No ask was created."
  );
}

/** The operator's words that the task serves, or why none can be shown. */
async function wordsFor(params: Filing, getDeps: () => OwnRequestDeps): Promise<string> {
  const { parentTaskId, callerActorId } = params;
  if (!parentTaskId) return "There is no parentTaskId, so no recorded direction can be shown.";
  const found = await directionsField(parentTaskId, getDeps, {
    conversation: callerActorId,
    when: "always",
  });
  return found ? renderDirectionsField(found) : `${parentTaskId} serves no recorded direction.`;
}

/**
 * {@link validateWhyNotCovered} for a filing. A refusal carries the operator's recorded words;
 * they are looked up only then.
 *
 * @throws {ValidationError} before anything is stored
 */
export async function ownRequestFor(
  params: Filing,
  getDeps: () => OwnRequestDeps
): Promise<string | undefined> {
  try {
    return validateWhyNotCovered(params);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    throw new ValidationError(`${error.message}\n\n${await wordsFor(params, getDeps)}`);
  }
}

export const ownRequestDeps =
  (container: AppContainerInterface | undefined): (() => OwnRequestDeps) =>
  () => {
    if (!container?.has("taskService") || !container.has("taskGraphService"))
      throw new Error("the task services are not available");
    return { taskService: container.get("taskService"), graph: container.get("taskGraphService") };
  };
