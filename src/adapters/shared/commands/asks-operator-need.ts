import { z } from "zod";
import type { AskRepository } from "@minsky/domain/ask/repository";
import { sameReceiptScope } from "@minsky/domain/ask/receipt-digest";
import { ValidationError } from "@minsky/domain/errors/index";
import {
  OPERATOR_NEED_KEY,
  type OperatorNeed,
  readOperatorNeed,
} from "@minsky/shared/ask-operator-need";
import type { CreateAskParams } from "./asks";
import { ASK_REASON_PLACEHOLDER, isEmptyDownside, reservedSubjects } from "./asks-downside-check";

const WHY_OPERATOR =
  "For direction.decide and authorization.approve, say what only the operator can decide or authorize. Handle ordinary work such as filing a task, scheduling disposable checks and cleaning up your own fixtures within existing limits. Explain any material downside. Incidents are exempt.";
const WHY_NOW =
  "For the same decisions, state what current work changes or waits for this answer. Check the source first. Leave future questions and missing evidence with the owner.";

export const operatorNeedParams = {
  whyOperator: {
    schema: z.string().optional().describe(WHY_OPERATOR),
    description: WHY_OPERATOR,
    required: false,
  },
  whyNow: {
    schema: z.string().optional().describe(WHY_NOW),
    description: WHY_NOW,
    required: false,
  },
} as const;

type Filing = Partial<OperatorNeed> & {
  kind?: string;
  severity?: string;
  title?: string;
  question?: string;
  options?: readonly { label: string; description?: string }[];
  downsideIfWrong?: string;
};

// Recognize an action paired only with waiting or keeping a note. A real
// alternative, an uncertain target or a stated consequence stays with the operator.
const FILE_TASK =
  /^(?:file|create|open|track|log)(?: and link)? (?:[\w-]+ ){0,6}(?:tasks?|tickets?)(?: only)?$/i;
const KEEP_NOTE =
  /^(?:keep|leave|retain) (?:only )?(?:the )?(?:research |existing )?(?:notes?|research|write-up)(?: only| as is)?$/i;
const WAIT =
  /^(?:no|not now|do nothing|wait|hold off|cancel|decline|leave it|skip it|defer|wait until later)$/i;
const RUN_CHECK =
  /^(?:start|run|try|repeat|rerun|launch) (?:the |a |one )?(?:disposable|throwaway|scratch|temporary) (?:[\w-]+ ){0,3}(?:checks?|tests?|trials?|probes?|experiments?|benchmarks?)(?: now)?$/i;
const OWN_FIXTURE =
  /\b(?:remove|clean up|delete) (?:my (?:disposable|temporary|throwaway) (?:test )?fixture|the (?:disposable|temporary|throwaway) (?:test )?fixture I (?:created|made))\b/gi;
const RUN_FROM_QUESTION = /^(?:may i|should i|can i|shall i) (.+?)(?: or wait)?\??$/i;
// Only a complete statement about a brief slowdown is routine. Even a
// second clause about missing a deadline makes the cost worth considering.
const CONTENTION =
  /^(?:it (?:may|might|can|could|would) cause )?(?:temporary|brief|transient|short-lived) (?:resource |cpu |host |test )?contention(?: (?:may|might|can|could|would) slow (?:the )?other (?:checks|tests|jobs))?\.?$/i;
const SLOWDOWN =
  /^other (?:checks|tests|jobs) (?:may|might|can|could|would) slow down (?:briefly|temporarily)\.?$/i;
const USER_LIMIT =
  /\b(?:quota reset|limits?|one[- ]use|on hold|paused|prohibited|forbidden|refused|denied|protection exception)\b/i;
const TARGET_AT_RISK =
  /\b(?:uncertain|unknown|unsure|ownership|another owner|someone else's|shared (?:data|fixture)|irreversible|cannot be undone|permanent)\b/i;

function ordinaryOperation(params: Filing, need: OperatorNeed): boolean {
  const options = params.options ?? [];
  if (options.length !== 2) return false;
  const labels = options.map(({ label }) => label.trim().replace(/[.!]+$/, ""));
  const [action, alternative] =
    WAIT.test(labels[0] ?? "") || KEEP_NOTE.test(labels[0] ?? "") ? [labels[1], labels[0]] : labels;
  if (!action || !alternative) return false;
  const wait = WAIT.test(alternative);
  if (!wait && !KEEP_NOTE.test(alternative)) return false;

  const downside = params.downsideIfWrong?.trim();
  if (
    downside &&
    !isEmptyDownside(downside) &&
    !CONTENTION.test(downside) &&
    !SLOWDOWN.test(downside) &&
    !/^i can recreate it\.?$/i.test(downside)
  )
    return false;
  const proposed = /^(?:yes|approve|run it|go ahead|do it)$/i.test(action)
    ? RUN_FROM_QUESTION.exec(params.question?.trim() ?? "")?.[1]
    : action;
  if (
    !proposed ||
    /\b(?:and|or|instead|plus|also)\b/i.test(proposed.replace(/^file and link /i, "file "))
  )
    return false;
  const cleanup = proposed.replace(OWN_FIXTURE, "") === "";
  if (!FILE_TASK.test(proposed) && !(wait && (RUN_CHECK.test(proposed) || cleanup))) return false;

  // Never take general deletion, account, payment or other authority from a
  // routine label. Omit only the exact owned fixture when checking for harm.
  const all = [
    params.title,
    params.question,
    need.whyOperator,
    need.whyNow,
    downside,
    ...options.flatMap(({ label, description }) => [label, description]),
  ].join("\n");
  const remainder = cleanup ? all.replace(OWN_FIXTURE, "") : all;
  return (
    !USER_LIMIT.test(remainder) &&
    !TARGET_AT_RISK.test(remainder) &&
    reservedSubjects(remainder).length === 0
  );
}

export function operatorNeedFor(params: Filing): OperatorNeed | undefined {
  if (params.severity === "incident") return;
  if (params.kind !== "direction.decide" && params.kind !== "authorization.approve") return;
  const need = readOperatorNeed({ [OPERATOR_NEED_KEY]: params });
  const missing = (reason: string) =>
    ASK_REASON_PLACEHOLDER.test(reason) ||
    reason === params.title?.trim() ||
    reason === params.question?.trim();
  if (
    !need ||
    need.whyOperator === need.whyNow ||
    missing(need.whyOperator) ||
    missing(need.whyNow)
  ) {
    throw new ValidationError(
      "Before filing, give two distinct reasons. In whyOperator, name the decision only the operator can make. " +
        "In whyNow, name the current work the answer changes. Check the source and existing asks first. " +
        "Do routine work yourself and leave future questions or missing evidence with the work owner."
    );
  }
  if (ordinaryOperation(params, need)) {
    throw new ValidationError(
      "This looks like routine work for the work owner. Filing a task, scheduling a disposable check " +
        "and cleaning up your own disposable fixture need no decision by themselves. " +
        "Respect existing limits, permissions and scheduling. This response grants no authority. " +
        "If there is a material consequence, state it in downsideIfWrong. If there is a real " +
        "choice, describe the distinct alternatives. No ask or wait was created."
    );
  }
  return need;
}

/** Do not replay an existing decision or transfer an outstanding wait to another caller. */
export async function checkOpenDecision(
  repo: AskRepository,
  params: CreateAskParams,
  need: OperatorNeed | undefined
): Promise<void> {
  if (!need || params.kind !== "direction.decide" || params.blocking || params.waiterId) return;
  if (!params.callerActorId || !params.parentTaskId) return;
  const current = await repo.findOpenByTaskIds([params.parentTaskId]);
  const existing = current.find((ask) => {
    if (ask.routingTarget !== "operator" || ask.severity === "incident") return false;
    if (ask.state !== "routed" && ask.state !== "suspended") return false;
    const previous = readOperatorNeed(ask.metadata);
    return (
      ask.filedByAgentId === params.callerActorId &&
      ask.projectId === params.projectId &&
      previous?.whyOperator === need.whyOperator &&
      previous.whyNow === need.whyNow &&
      sameReceiptScope(ask, params)
    );
  });
  if (existing) {
    throw new ValidationError(
      `This decision is already open (${existing.id}). Read it with asks_get. ` +
        "Update that question if the facts changed. This request has not created a new ask or wait."
    );
  }
}
