import { ChevronRight, GitBranch, MessageSquare } from "lucide-react";
import { Link } from "react-router-dom";
import type { ConversationTaskOwner } from "../../session-detail";
import { entityToPath } from "../lib/entity-codec";
import { relativeTime, shortenId } from "../lib/format";
import { cn } from "../lib/utils";

interface HeaderWorkspace {
  sessionId: string;
  shortId: string | null;
  branch: string | null;
  taskId: string | null;
  taskTitle: string | null;
  taskOwner?: ConversationTaskOwner;
}

interface Reader {
  agentSessionId: string;
  harness?: string | null;
}

const labelStyle = "font-mono text-eyebrow uppercase text-muted-foreground";
const linkStyle =
  "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-sm hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const muted = "text-xs text-muted-foreground";
const detailStyle = "min-w-0 line-clamp-2 [overflow-wrap:anywhere] leading-snug font-medium";

function providerName(harness: string | null | undefined) {
  switch (harness) {
    case "claude-code":
    case "claude_code":
      return "Claude Code";
    case "codex":
    case "codex_cli":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    default:
      return harness;
  }
}

/** Keep the native address available separately from the owning conversation. */
export function ConversationAddressLink({
  reader,
  compact,
}: {
  reader: Reader;
  compact?: boolean;
}) {
  const { agentSessionId, harness } = reader;
  const provider = providerName(harness);
  return (
    <Link
      className={cn(linkStyle, muted)}
      to={entityToPath("conversation", agentSessionId)}
      aria-label={`Current conversation ${provider ?? ""} ${agentSessionId}`}
      title={agentSessionId}
    >
      {compact && <MessageSquare aria-hidden="true" className="size-3.5 shrink-0" />}
      {provider && <span className="shrink-0">{provider}</span>}
      <span className="truncate font-mono">
        {compact ? shortenId(agentSessionId) : agentSessionId}
      </span>
    </Link>
  );
}

function Owner({
  owner,
  reader,
  candidates,
}: {
  owner?: ConversationTaskOwner;
  reader: Reader;
  candidates: readonly Reader[];
}) {
  if (owner?.state === "unclaimed") return <span className={muted}>Unclaimed</span>;
  if (owner?.state === "unattributed") {
    return (
      <span className={muted}>
        Claimed · owner unknown
        {owner.claimedAt && (
          <time dateTime={owner.claimedAt} title={owner.claimedAt}>
            {" "}
            · {relativeTime(owner.claimedAt)}
          </time>
        )}
      </span>
    );
  }
  if (owner?.state !== "claimed" || !owner.conversationId?.trim()) {
    return <span className={muted}>Unavailable</span>;
  }
  const target = owner.address;
  if (!target?.agentSessionId?.trim() || !target.harness?.trim()) {
    return <span className={muted}>Claimed · address unavailable</span>;
  }
  // The workspace and task reads can refresh independently. Never follow an
  // address that contradicts the transcript already visible in this workspace.
  if (
    candidates.some(
      (candidate) =>
        candidate.agentSessionId === target.agentSessionId &&
        candidate.harness &&
        providerName(candidate.harness) !== providerName(target.harness)
    )
  )
    return <span className={muted}>Claimed · address unavailable</span>;
  const sameId = target.agentSessionId === reader.agentSessionId;
  if (sameId && providerName(target.harness) === providerName(reader.harness)) {
    return <span>This conversation</span>;
  }
  // A provider collision cannot be disambiguated by the native-id-only route.
  if (sameId) return <span className={muted}>Claimed · address unavailable</span>;
  const name = target.label?.trim() || shortenId(target.agentSessionId);
  return (
    <Link
      to={entityToPath("conversation", target.agentSessionId)}
      className={linkStyle}
      title={`${name} · ${target.agentSessionId}`}
    >
      <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className={detailStyle}>{name}</span>
      <span className={cn(muted, "max-w-[42%] shrink-0 truncate")}>
        {providerName(target.harness)}
      </span>
    </Link>
  );
}

export function ConversationContextHeader({
  workspace,
  reader,
  showAddress,
  candidates,
  unavailable,
}: {
  workspace: HeaderWorkspace | null;
  reader: Reader;
  showAddress: boolean;
  candidates: readonly Reader[];
  unavailable: boolean;
}) {
  const task = workspace?.taskId?.trim();
  const workspaceName = workspace?.branch?.trim() || workspace?.shortId;
  return (
    <section aria-label="Conversation context" className="min-w-0 text-sm">
      {showAddress && <ConversationAddressLink reader={reader} compact />}
      <dl className="grid min-w-0 grid-cols-2 gap-y-1 sm:grid-cols-[1.4fr_1fr_1.1fr]">
        <div className="col-span-2 flex min-w-0 items-baseline gap-2 sm:col-span-1 sm:block sm:pr-3">
          <dt className={labelStyle}>Task</dt>
          <dd className="min-w-0">
            {task ? (
              <Link
                className={linkStyle}
                to={entityToPath("task", task)}
                title={workspace?.taskTitle || task}
              >
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{task}</span>
                <span className={detailStyle}>{workspace?.taskTitle || "Title unavailable"}</span>
                <ChevronRight
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              </Link>
            ) : (
              <span className={muted}>
                {workspace?.taskId === null ? "No task linked" : "Task unavailable"}
              </span>
            )}
          </dd>
        </div>
        <div className="min-w-0 pr-3 sm:border-l sm:border-border sm:pl-3">
          <dt className={labelStyle}>Owner</dt>
          <dd className="min-w-0">
            {task ? (
              <Owner
                owner={unavailable ? undefined : workspace?.taskOwner}
                reader={reader}
                candidates={candidates}
              />
            ) : (
              <span className={muted}>
                {workspace?.taskId === null ? "No task" : "Unavailable"}
              </span>
            )}
          </dd>
        </div>
        <div className="min-w-0 border-l border-border pl-3">
          <dt className={labelStyle}>Workspace</dt>
          <dd className="min-w-0">
            {workspace?.sessionId ? (
              <Link
                className={linkStyle}
                to={entityToPath("session", workspace.sessionId)}
                title={`${workspaceName ?? "Workspace"} · ${workspace.sessionId}`}
              >
                {workspace.shortId && workspace.branch?.trim() ? (
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">
                    {workspace.shortId}
                  </span>
                ) : (
                  <GitBranch
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                )}
                <span className={detailStyle}>
                  {workspaceName || shortenId(workspace.sessionId)}
                </span>
              </Link>
            ) : (
              <span className={muted}>{unavailable ? "Unavailable" : "No workspace found"}</span>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}
