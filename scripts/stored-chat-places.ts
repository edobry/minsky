/**
 * Every place in the Minsky database where the words of a chat are stored (mt#5945).
 *
 * `classify-empty-half-postgres-urls.ts` counts and cleans the columns under
 * `clean` and prints all others as not covered, with the reason given here.
 *
 * The list is checked against the schema in both directions, by a test against the
 * Drizzle tables and by the script against the database it runs on. A new table, or
 * a new text or JSON column in a chat table, therefore fails that test until somebody
 * decides here whether it holds words of a chat. `auditPlaces` names what is missing.
 */

/** Why a column of a chat table is not covered. */
const ID = "ids, hashes and links to pull requests";
const NAME = "fixed labels and short names, such as a tool or a model";
const FOLDER = "folder and file paths";
const NUMBERS = "token counts per model";
const REASON_CODE = "a reason written by Minsky's own code";
const COMMAND =
  "the start command of a process, which must stay as it is to recognize that process";
const SEARCH_TEXT = "search text that Postgres rebuilds from the cleaned text by itself";
const EMBEDDING =
  "embeddings: numbers computed from the text, not words. They stay as they are, so a search by " +
  "meaning still reflects the old text until somebody computes them again";

/** Why a table does not count as a chat table. */
const RECORD =
  "records of their own, such as tasks, asks, memories and hand-offs. Somebody wrote the text " +
  "there on purpose, it is not a copy of a chat. An address in one of them stays";
const INDEX = "search indexes of those records";
const ACCOUNT = "accounts, logins, usage counters and bookkeeping";
const REVIEW = "the reviewer's records of pull requests";

/** How the script reads and writes one table. `t` is the table in the expressions. */
export interface CleanedTable {
  /** The primary key, in order, with the type of each column. */
  key: Record<string, "text" | "integer" | "uuid">;
  columns: Record<string, "text" | "json">;
  /** SQL: which chat a row belongs to. */
  chat: string;
  /** SQL: the date that `--exclude-after` compares. */
  date: string;
  /** How many rows one statement goes through. Lower where a single row is large. */
  rowsPerPage?: number;
}

export interface ChatTable {
  clean?: CleanedTable;
  /** Every other column that can hold words, with the reason why it is not covered. */
  leave: Record<string, string>;
}

const CHAT_ID = "t.agent_session_id";
const CHAT_START = `(SELECT s.started_at FROM agent_transcripts s WHERE s.agent_session_id = ${CHAT_ID})`;

export const CHAT_TABLES: Record<string, ChatTable> = {
  agent_transcripts: {
    clean: {
      key: { agent_session_id: "text" },
      // An error message can quote the chat line that could not be stored.
      columns: { transcript: "json", summary: "text", title: "text", ingest_last_error: "text" },
      chat: CHAT_ID,
      date: "t.started_at",
      rowsPerPage: 50,
    },
    leave: {
      agent_session_id: ID,
      divergent_tip_leaves: ID,
      related_task_ids: ID,
      related_pr_numbers: ID,
      harness: NAME,
      model: NAME,
      title_skip_reason: NAME,
      cwd: FOLDER,
      project_dir: FOLDER,
      summary_embedding: EMBEDDING,
    },
  },
  agent_transcript_turns: {
    clean: {
      key: { agent_session_id: "text", turn_index: "integer" },
      columns: { user_text: "text", assistant_text: "text", tool_calls: "json" },
      chat: CHAT_ID,
      date: "t.started_at",
    },
    leave: {
      agent_session_id: ID,
      user_origin: NAME,
      fts_text: SEARCH_TEXT,
      embedding: EMBEDDING,
    },
  },
  transcript_lines: {
    clean: {
      key: { agent_session_id: "text", line_ordinal: "integer" },
      columns: { line: "json" },
      chat: CHAT_ID,
      date: CHAT_START,
    },
    leave: { agent_session_id: ID, line_type: NAME },
  },
  agent_transcript_attachments: {
    clean: {
      key: { agent_session_id: "text", line_index: "integer" },
      columns: { content: "json" },
      chat: CHAT_ID,
      date: CHAT_START,
    },
    leave: {
      agent_session_id: ID,
      parent_uuid: ID,
      raw_jsonl_type: NAME,
      attachment_type: NAME,
      hook_event: NAME,
      hook_name: NAME,
    },
  },
  // The chat about an ask, a task or a memory on its Cockpit page.
  entity_thread_turns: {
    clean: {
      key: { id: "text" },
      columns: { content: "text" },
      chat: "t.local_id",
      date: "t.created_at",
    },
    leave: { id: ID, local_id: ID, recovered_from_conversation_id: ID, role: NAME },
  },
  conversation_run_state: {
    clean: {
      key: { conversation_id: "text" },
      columns: { last_error_message: "text" },
      chat: "t.conversation_id",
      date: "t.last_event_at",
    },
    leave: {
      conversation_id: ID,
      prompt_id: ID,
      last_event_name: NAME,
      activity: NAME,
      tool_name: NAME,
      needs_input_reason: NAME,
      needs_input_tool: NAME,
      last_error_type: NAME,
      last_compaction_trigger: NAME,
      ended_hint_reason: NAME,
      cwd: FOLDER,
    },
  },
  subagent_invocations: {
    clean: {
      key: { id: "uuid" },
      columns: { summary: "text", error_summary: "text" },
      chat: "coalesce(t.agent_session_id, t.id::text)",
      date: "t.started_at",
    },
    leave: {
      task_id: ID,
      session_id: ID,
      agent_session_id: ID,
      parent_session_id: ID,
      parent_task_id: ID,
      subagent_session_id: ID,
      parent_agent_session_id: ID,
      parent_tool_use_id: ID,
      pr_url: ID,
      last_commit_hash: ID,
      agent_type: NAME,
      suggested_model: NAME,
      actual_model: NAME,
    },
  },
  // The records of the hooks. Many quote the message or command they fired on.
  guard_events: {
    clean: {
      key: { id: "uuid" },
      columns: { payload: "json" },
      chat: "coalesce(t.session_id, t.id::text)",
      date: "coalesce(t.occurred_at, t.ingested_at)",
    },
    leave: {
      session_id: ID,
      dedupe_key: ID,
      stream: NAME,
      family: NAME,
      guard_name: NAME,
      decision: NAME,
      event: NAME,
      source_path: FOLDER,
    },
  },
  // Holds the text of the messages that the operator sends to a chat by phone.
  system_events: {
    clean: {
      key: { id: "uuid" },
      columns: { payload: "json" },
      chat: "coalesce(t.related_session_id, t.id::text)",
      date: "t.created_at",
    },
    leave: { actor: ID, related_task_id: ID, related_session_id: ID },
  },
  // A model reads the chat and describes what the human contributed.
  provenance: {
    clean: {
      key: { id: "uuid" },
      columns: {
        substantive_human_input: "text",
        trajectory_changes: "json",
        tier_rationale: "text",
      },
      chat: "coalesce(t.transcript_id, t.id::text)",
      date: "t.created_at",
    },
    leave: {
      artifact_id: ID,
      task_id: ID,
      session_id: ID,
      transcript_id: ID,
      artifact_type: NAME,
      task_origin: NAME,
      spec_authorship: NAME,
      initiation_mode: NAME,
      participants: NAME,
      policy_version: NAME,
      judging_model: NAME,
    },
  },

  // Derived from chats or about them, without any of their words.
  agent_tool_call_projection: {
    leave: { agent_session_id: ID, arg_fingerprint: ID, tool_name: NAME, server: NAME },
  },
  agent_spawns: {
    leave: {
      parent_agent_session_id: ID,
      parent_tool_use_id: ID,
      child_agent_session_id: ID,
      spawn_type: NAME,
      agent_kind: NAME,
    },
  },
  // The sender writes this record directly. Rewriting its body would break
  // the comparison against the original note when a send is repeated.
  mailbox_messages: {
    leave: { sender: NAME, recipient: NAME, body: RECORD },
  },
  peer_messages: {
    leave: {
      id: ID,
      source: NAME,
      sender_app: NAME,
      sender_id: ID,
      sender_evidence: NAME,
      recipient_app: NAME,
      recipient_id: ID,
    },
  },
  peer_message_delivery_attempts: {
    leave: {
      message_id: ID,
      id: ID,
      target_app: NAME,
      target_id: ID,
      outcome: NAME,
      receipt_id: ID,
    },
  },
  minsky_session_links: {
    leave: { agent_session_id: ID, minsky_session_id: ID, link_type: NAME },
  },
  entity_threads: {
    leave: { local_id: ID, entity_id: ID, replaced_conversation_id: ID, entity_type: NAME },
  },
  cockpit_conversation_shares: {
    leave: { token_hash: ID, conversation_id: ID, label: NAME },
  },
  driven_sessions: {
    leave: {
      local_id: ID,
      harness_session_id: ID,
      harness_conversation_id: ID,
      task_id: ID,
      minsky_session_id: ID,
      harness_kind: NAME,
      transport_id: NAME,
      auth_mode: NAME,
      permission_mode: NAME,
      model: NAME,
      status: NAME,
      cwd: FOLDER,
      unrecoverable_reason: REASON_CODE,
      pid_cmdline: COMMAND,
    },
  },
  driven_session_conversations: {
    leave: { local_id: ID, harness_session_id: ID, harness: NAME, adoption_reason: NAME },
  },
  driven_session_cost: {
    leave: {
      local_id: ID,
      harness_session_id: ID,
      task_id: ID,
      minsky_session_id: ID,
      subtype: NAME,
      model_usage: NUMBERS,
    },
  },
};

const tables = (reason: string, names: string): Record<string, string> =>
  Object.fromEntries(names.split(" ").map((name) => [name, reason]));

/** Tables that are not chats, with the reason. The script does not read them. */
export const OTHER_TABLES: Record<string, string> = {
  ...tables(
    "Conductor scheduling IDs, times, outcomes and evidence references. Message text stays in Interchat.",
    "conductor_decisions conductor_work_events conductor_message_refs"
  ),
  ...tables(
    RECORD,
    "asks memories tasks task_specs task_relationships deleted_task_ids work_package_members " +
      "work_package_transfers pointings scheduled_follow_ups wake_pending detector_dismissals " +
      "engprod_miner_runs engprod_proposal_ledger projects sessions pr_watches " +
      "task_supervisions task_supervision_dispatches"
  ),
  ...tables(
    INDEX,
    "tasks_embeddings memories_embeddings rules_embeddings tool_embeddings knowledge_embeddings " +
      "principal_corpus_embeddings"
  ),
  ...tables(
    ACCOUNT,
    "capacity_accounts capacity_account_aliases capacity_claude_consumption " +
      "capacity_quota_history capacity_sessions capacity_subscriptions cockpit_auth_sessions " +
      "cockpit_passkeys oauth_clients oauth_authorization_codes oauth_access_tokens " +
      "oauth_refresh_tokens presence_claims telegram_channel_topics guard_canary_runs " +
      "guard_event_fire_log_rollup drizzle.__drizzle_migrations " +
      "drizzle.__drizzle_migrations_reviewer"
  ),
  ...tables(
    REVIEW,
    "review_timing reviewer_convergence_metrics reviewer_findings reviewer_inflight_reviews " +
      "reviewer_submission_failures reviewer_webhook_events"
  ),
};

/** One column of the database. `table` carries its schema unless that is `public`. */
export interface StoredColumn {
  table: string;
  column: string;
  type: string;
}

/** Every column of every table, except those with a fixed set of values. */
export const STORED_COLUMNS_QUERY = `
  SELECT CASE n.nspname WHEN 'public' THEN '' ELSE n.nspname || '.' END || c.relname AS "table",
         a.attname AS "column",
         format_type(a.atttypid, a.atttypmod) AS "type"
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_type y ON y.oid = a.atttypid
  WHERE c.relkind IN ('r', 'p', 'm') AND a.attnum > 0 AND NOT a.attisdropped
    AND y.typtype <> 'e'
    AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  ORDER BY 1, a.attnum`;

/** An unfamiliar type counts as one that can hold words. */
const WITHOUT_WORDS =
  /^(?:uuid|smallint|integer|bigint|boolean|real|double precision|numeric|timestamp|date|time|interval)\b/;

export interface PlaceAudit {
  /** Tables and columns that can hold words and stand in no list above. */
  unknown: string[];
  /** Listed columns that this database does not have. */
  absent: string[];
}

export function auditPlaces(stored: readonly StoredColumn[]): PlaceAudit {
  const unknown = new Set<string>();
  const present = new Set<string>();
  for (const { table, column, type } of stored) {
    present.add(`${table}.${column}`);
    const chat = CHAT_TABLES[table];
    if (WITHOUT_WORDS.test(type) || table in OTHER_TABLES) continue;
    if (!chat) unknown.add(table);
    else if (!chat.clean?.columns[column] && !chat.leave[column]) unknown.add(`${table}.${column}`);
  }
  const listed = Object.entries(CHAT_TABLES).flatMap(([table, { clean, leave }]) =>
    Object.keys({ ...clean?.key, ...clean?.columns, ...leave }).map((name) => `${table}.${name}`)
  );
  return { unknown: [...unknown], absent: listed.filter((place) => !present.has(place)) };
}
