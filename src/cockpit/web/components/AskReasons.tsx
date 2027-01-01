import { readOperatorNeed } from "@minsky/shared/ask-operator-need";
import type { EntityIndex } from "../lib/entity-linkifier";
import { LinkifiedText } from "./LinkifiedText";

export function AskReasons({ metadata, index }: { metadata: unknown; index: EntityIndex }) {
  const need = readOperatorNeed(metadata);
  if (!need) return null;
  return (
    <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <dt className="text-muted-foreground">Why you</dt>
      <dd className="text-foreground [overflow-wrap:anywhere]">
        <LinkifiedText text={need.whyOperator} index={index} />
      </dd>
      <dt className="text-muted-foreground">Why now</dt>
      <dd className="text-foreground [overflow-wrap:anywhere]">
        <LinkifiedText text={need.whyNow} index={index} />
      </dd>
    </dl>
  );
}
