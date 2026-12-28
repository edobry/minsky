import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { entityToPath } from "../lib/entity-codec";
import { classifyRefClick, rememberPeekOpener, usePeek } from "../lib/peek";
import { ENTITY_REF_ATTR } from "../lib/peek-dismiss";

// The queue and history already carry the scoped id and visible label. Avoid
// looking up every entity again just to open the same Cockpit side panel.
export function ReviewerChangesetLink({
  change,
  id,
  className,
  children,
}: {
  change: string;
  id?: string;
  className: string;
  children: ReactNode;
}) {
  const { openPeek, openPeekHolding } = usePeek();
  return (
    <Link
      id={id}
      to={entityToPath("changeset", change)}
      className={className}
      {...{ [ENTITY_REF_ATTR]: "true" }}
      onClick={(event) => {
        const intent = classifyRefClick(event);
        if (intent === "navigate") return;
        event.preventDefault();
        rememberPeekOpener(event.currentTarget);
        const open = intent === "peek-holding" ? openPeekHolding : openPeek;
        open({ type: "changeset", id: change });
      }}
    >
      {children}
    </Link>
  );
}
