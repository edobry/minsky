/**
 * credential-scrubber — shape-based credential redaction for the transcript
 * ingest pipeline (mt#2763, Surface B of the "secrets reach the persisted
 * transcript" family, root memory `82fac2c8`).
 *
 * ## Enforcement-point decision (investigated per mt#2763's open question)
 *
 * The spec asked whether a Claude Code PostToolUse hook could rewrite/redact
 * a tool result before it is stored or displayed. Investigated against this
 * repo's own hook contract (`.claude/hooks/types.ts`, `HookOutput` /
 * `hookSpecificOutput`): the ONLY fields a hook's stdout JSON can set are
 * `additionalContext` (appends a NEW context block; does not alter the
 * original tool_result), `permissionDecision` (PreToolUse-only allow/deny/
 * ask — the tool never runs when denied, so there is no result to redact),
 * and `sessionTitle` (UserPromptSubmit-only). There is no field, in this
 * contract or in Claude Code's documented hook schema more broadly, that
 * rewrites or replaces `tool_result` content in place. A PostToolUse hook
 * therefore CANNOT scrub a tool result before it is shown to the model or
 * written to the on-disk JSONL transcript — confirming the spec's stated
 * hypothesis ("likely they cannot rewrite, only inject context").
 *
 * Given that, this scrubber runs at the transcript-INGEST layer instead —
 * the point where a raw JSONL line is read off disk and about to become a
 * DURABLE, DB-backed copy (`agent_transcripts.transcript` JSONB +
 * `agent_transcript_attachments.content`). Wired into
 * `AgentTranscriptIngestService.ingestSession()` (see that file), scrubbing
 * runs once per raw line, before either destination table is written, and
 * before per-turn extraction (`turn-writer.ts`) re-reads the now-scrubbed
 * stored transcript to build FTS rows — so the redaction propagates to every
 * DB-backed read path with a single interception point.
 *
 * ## What this does NOT cover (Recovery-layer spec discipline)
 *
 * - The harness's OWN on-disk JSONL copy (`~/.claude/projects/<proj>/<id>.jsonl`)
 *   is untouched — this module never writes back to that file. A credential
 *   that reached the harness transcript before ingest still exists there in
 *   plaintext; only the Minsky-owned DB copy is scrubbed. Live display /
 *   context-window copy inside the running conversation is likewise
 *   untouched (the model has already seen the tool result by the time
 *   ingest runs).
 * - Retroactive scrubbing of ALREADY-ingested rows is out of scope for this
 *   module — it only guards the forward (capture-time) path. A backfill
 *   sweep over existing `agent_transcripts` rows is a separate concern (see
 *   mt#2833, the sibling remediation task for the originating incident).
 * - Compose-time discipline (never construct a leaking shell interpolation
 *   in the first place) is the companion, NOT a substitute — see the
 *   `.minsky/rules/terminal-command-best-practices.mdc` §Secret handling
 *   subsection (mt#2763 deliverable 1). This scrubber is defense-in-depth
 *   for when that discipline slips, not the primary control.
 *
 * ## Precision (mt#2864 false-positive concern)
 *
 * Each shape below is anchored on a structure rather than a loose substring:
 * mostly a distinctive prefix plus a minimum-length, fixed-charset body, taken
 * from a provider's documentation or a secret scanner's rule. A Railway token
 * has no structure of its own, so it is matched only by the name written in
 * front of it. A short or loosely-shaped match (e.g. a variable merely named
 * `sk-thing`) will NOT match. Each entry documents its own precision basis
 * inline, including where a length floor is this file's own choice.
 *
 * @see mt#2763 — this file
 * @see mt#2864 — sweep that raised the false-positive precision concern
 * @see .minsky/rules/terminal-command-best-practices.mdc §Secret handling — companion compose-time rule
 * @see ./agent-transcript-ingest-service.ts — the ingest-layer call site
 * @see ./credential-scrub-log.ts — the counted-signal observability sink
 */

/** One credential shape the scrubber matches and redacts. */
export interface CredentialShape {
  /** Stable, lowercase-hyphenated identifier used in the redaction marker and the log. */
  name: string;
  /** Global regex — MUST carry the `g` flag so `String.replace` redacts every occurrence. */
  regex: RegExp;
  /** Why this shape is precise enough to redact without excessive false positives. */
  precisionBasis: string;
}

// ── The parts of the database URL shape (mt#5981) ──────────────────────────
//
// The host used to be `[^\s/]+`, which ran over a quote or comma into the NEXT
// address and swallowed its scheme, so that address kept its password.

/** Where another database address begins. */
const DB_NEXT = String.raw`(?:postgresql|postgres|mysql|mariadb|mongodb|mongodb\+srv|redis|rediss|amqp):\/\/`;
/**
 * Another address with a password of its own. It is redacted by itself, so whatever stands
 * before it can end here without leaving a password behind, however the two are separated.
 */
const withPassword = (scheme: string) => String.raw`${scheme}[^:\s\/@]*:[^@\s]{0,500}@`;
/** Behind a line break or tab that is written as two characters, as in JSON inside JSON. */
const AFTER_ESCAPED_BREAK = String.raw`(?<=\\[nrt])`;
const JSON_BOUNDARY = String.raw`["'][,}\]:]`;
// In JSON the closing quote has the same number of backslashes as the opening
// quote, even when the JSON is itself a string. A quote inside the password has
// more. Match both ends instead of guessing what kind of JSON value follows.
// The opening quote must belong to an object or array. Two adjacent raw URLs
// can be separated by quotes and commas without belonging to any container.
// The address can follow prose. Walk back over escaped quotes to the value's opener.
// Only double quotes delimit JSON strings. An apostrophe can be literal userinfo.
// Whitespace can itself be escaped when the document is a string in another one.
// A comma can start another key or element in a container opened on an earlier line.
const JSON_SPACE = String.raw`(?:\s|\\+[nrt])*`;
const JSON_POSITION = String.raw`(?:"${JSON_SPACE}:|[\[{](?:[\s\S]*?,)?)`;
const JSON_OPEN = String.raw`(?<=${JSON_POSITION}${JSON_SPACE}(\\*)"(?:[^"\\]|\\.)*?)`;
const JSON_CLOSE = String.raw`(?<!\\)\1"${JSON_SPACE}[,}\]:]`;
// Without an @ before the end of this string there is no inline password.
// Counting hosts or parsing ports here would miss replica sets and IPv6.
// Only search backwards for an opener at a possible closing quote.
const BARE_JSON_URL = String.raw`(?:[^@\s"\\]|\\[^@\s])*?(?=["\\])${JSON_OPEN}${JSON_CLOSE}`;
/**
 * The username, which may be empty. It ends before another address, so an address with neither
 * password nor port keeps its text and the text after it. Names such as `postgres` and
 * `my-postgres`, with a password that starts with two slashes, look like another address too.
 * So one without a password of its own counts only behind a character that no name holds.
 */
const DB_USERNAME =
  String.raw`(?!${BARE_JSON_URL})` +
  String.raw`(?:(?!"[,}\]:]|${withPassword(DB_NEXT)})` +
  String.raw`(?!(?:(?<![\w\/.~%+-])|${AFTER_ESCAPED_BREAK})${DB_NEXT})[^:\s\/@])*:`;
/**
 * A port before another address is not a password.
 * Else keep reading until @, even across a scheme inside the password.
 */
// A number, a list separator and a new scheme are read as two URLs even if the
// second has only a username. A raw password with that exact prefix is ambiguous:
// encode the separator. A hyphen, slash or dot alone is never a list separator.
const AFTER_PORT = String.raw`(?:[,;|&"']|<br>|\)\(|\\r\\n|\\[rnt])`;
const portGuards = (next: string) =>
  // A path, query or fragment can stand between the port and a list separator.
  String.raw`(?!\d+[\/?#][^@\s]*${AFTER_PORT}${withPassword(next)})` +
  String.raw`(?!\d+(?:${AFTER_PORT}|["'],["'][^@\s]*)${next})`;

// A Postgres password can contain what looks exactly like a port, path, comma
// and a second URL. Keep the old Postgres-only boundary in that ambiguous case:
// recognizing a new scheme must never expose the beginning of an old password.
const POSTGRES = String.raw`postgres(?:ql)?:\/\/`;
const AFTER_PG_USER = String.raw`(?<=${POSTGRES}[^:\s\/@]*:)`;
const DB_PASSWORD = String.raw`(?:${AFTER_PG_USER}${portGuards(POSTGRES)}|${portGuards(DB_NEXT)})[^@\s]*@`;
/**
 * More of a password that holds a literal `@`. It stops at a slash, at a space, and at `",`
 * `"}` `"]` `":` (and the single-quoted forms), where a JSON value ends and a later `@`
 * belongs to something else.
 */
const DB_PASSWORD_REST = String.raw`(?:(?:(?!${JSON_BOUNDARY})[^\s\/@])*@)*`;
/**
 * The host list: ends at a space, slash, quote, backslash or closing bracket, and
 * before another address. `[IPv6]`, `<placeholder>` and `${VARIABLE}` pairs are
 * kept whole. It may be empty: userinfo alone already holds the password.
 */
const DB_HOSTS =
  String.raw`(?:(?![,;|&]?${DB_NEXT})` +
  String.raw`(?:[^\s\/"'\x60\\<>(){}\[\]?]|\[[^\s\/"'\[\]]*\]|<[^\s\/"'<>]*>|\{[^\s\/"'{}]*\}))*`;
/** A query directly after the host (no path), which may carry `password=`. */
const DB_QUERY = String.raw`(?:\?(?:(?!${DB_NEXT})[^\s\/"'\x60\\<>])*)?`;

// ── Where the `sk-` prefix may begin (mt#6224) ─────────────────────────────
//
// The shape had nothing in front of `sk-`, so it matched from the middle of any hyphenated word
// that holds those three characters: `ask-routing-deferral-detector`, `task-status-workflow-…`.

//
// "No letter or digit in front" alone would lose a key behind an escape, because an escape is
// written with letters and digits and stands for a quote, a separator or a line break. The
// families below are the ones whose last character is a letter or digit. `\n`, `\r` and `\t`
// are AFTER_ESCAPED_BREAK above.

/**
 * A backslash escape: `\x22`, `\u0022`, `\U00000022`, octal `\042` or `\0`, and `\b` `\f` `\v`.
 * `\a` is left out on purpose: in a path written with backslashes `\ask-routing-…` is a word,
 * and that is exactly the fault. A lone `\e` is no separator; it counts only where it starts a
 * terminal sequence, below.
 */
const AFTER_BACKSLASH_ESCAPE = String.raw`(?<=\\(?:[bfv]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[0-7]{1,3}))`;
/** A percent escape, also encoded twice (`%2522`), and the older `%u0022`. */
const AFTER_PERCENT_ESCAPE = String.raw`(?<=%(?:(?:25)*[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}))`;
/** A quoted-printable escape as mail bodies carry it (`=3D`). Its hex digits are upper case. */
const AFTER_QUOTED_PRINTABLE = String.raw`(?<==[0-9A-F]{2})`;
/** The ESC character, or one of the ways it is written out. */
const ESC = String.raw`(?:\x1b|\\u001[bB]|\\x1[bB]|\\033|\\e|\^\[)`;
/** A terminal control sequence: a colour or cursor code (`ESC[0m`), or a character-set choice (`ESC(B`). */
const AFTER_TERMINAL_SEQUENCE = String.raw`(?<=${ESC}(?:\[[0-9;?]*[A-Za-z]|[()*+][0-9A-Za-z]))`;
/**
 * The start of a word in front of `sigil`: no ASCII letter or digit directly in front, or one of
 * the escapes above. The lookahead comes first so that the rest is only tried where the sigil
 * stands. Every shape that starts with letters uses it (mt#6406).
 */
const wordStart = (sigil: string): string =>
  String.raw`(?=${sigil})(?:(?<![A-Za-z0-9])|${AFTER_ESCAPED_BREAK}|${AFTER_BACKSLASH_ESCAPE}` +
  String.raw`|${AFTER_PERCENT_ESCAPE}|${AFTER_QUOTED_PRINTABLE}|${AFTER_TERMINAL_SEQUENCE})`;

const SK_WORD_START = wordStart("sk-");

/** A shape made of `sigil` at the start of a word, then `rest`. Both are regex source. */
const sigilRegex = (sigil: string, rest: string): RegExp =>
  new RegExp(`${wordStart(sigil)}${sigil}${rest}`, "g");

// ── Railway tokens (mt#6406) ───────────────────────────────────────────────
//
// A Railway token is a bare UUID, the same shape as every task, ask and conversation id. It is
// matched only as the value of one of the two variables, or of the project-token header
// `Project-Access-Token`. An account token sent as `Authorization: Bearer` is matched by the
// bearer-token shape.

/** A quote, also written with a backslash as in JSON inside JSON. */
const OPTIONAL_QUOTE = String.raw`(?:\\?["'])?`;
/** Header names are case-insensitive. These are the three spellings in use. */
const RAILWAY_TOKEN_HEADER = `(?:Project-Access-Token|project-access-token|PROJECT-ACCESS-TOKEN)`;
const AFTER_RAILWAY_TOKEN_NAME =
  String.raw`(?<=(?:RAILWAY_(?:API_)?TOKEN|${RAILWAY_TOKEN_HEADER})${OPTIONAL_QUOTE}` +
  String.raw`[ \t]{0,3}[=:][ \t]{0,3}${OPTIONAL_QUOTE})`;
const UUID = String.raw`[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}`;

/**
 * Credential shapes, ordered so more-specific patterns are tried before any
 * that might otherwise overlap. Each maps to the spec's (mt#2763 SC 2) enumerated
 * list plus the DB-URL-with-credentials shape.
 */
export const CREDENTIAL_SHAPES: readonly CredentialShape[] = [
  {
    name: "pulumi-token",
    regex: /pul-[a-f0-9]{40}/g,
    precisionBasis:
      "Pulumi access tokens are exactly `pul-` + 40 lowercase-hex chars (the originating " +
      "2026-07-13 mt#2738 incident's leaked shape, given verbatim in the mt#2763 spec). " +
      "Fixed prefix + fixed length + fixed charset — near-zero collision with ordinary text.",
  },
  {
    name: "openai-style-secret-key",
    regex: new RegExp(String.raw`${SK_WORD_START}sk-[A-Za-z0-9_-]{20,}`, "g"),
    precisionBasis:
      "OpenAI (`sk-` + 48 chars, or `sk-proj-...`) and Anthropic (`sk-ant-api03-...`) keys " +
      "are both far longer than 20 chars after the `sk-` sigil. A 20-char length floor " +
      "excludes short non-credential identifiers that happen to start with `sk-` while " +
      "covering every real vendor format sharing this prefix. " +
      "mt#6224: `sk-` must start a word, that is, have no ASCII letter or digit directly in " +
      "front. The body admits hyphens, so without that rule every hyphenated word holding " +
      "`sk-` and 20 more characters matched from its middle (`ask-routing-deferral-detector`, " +
      "`task-status-workflow-protocol`): 261 of the 285 matches in this repository's own text. " +
      "mem#634 had measured 60 false matches among 66 distinct values in stored transcripts " +
      "for the pattern as a whole, without counting this cause separately. " +
      "`-` and `_` in front do NOT exclude a match, so `my-sk-...` and `KEY_sk-...` are still " +
      "redacted: both are separators in real text (`${OPENAI_API_KEY:-sk-...}` as a shell " +
      "default, `_sk-..._` as Markdown emphasis), every observed false match had a letter in " +
      "front, and a missed key costs more than a redacted slug. For the same reason a key " +
      "behind an escape that only ends in a letter or digit still matches. Covered: the " +
      "backslash escapes `\\n` `\\r` `\\t` `\\b` `\\f` `\\v`, `\\xNN`, `\\uXXXX`, `\\UXXXXXXXX` " +
      "and octal; percent escapes, also encoded twice, and `%uXXXX`; quoted-printable `=XX`; " +
      "terminal colour, cursor and character-set codes. Not covered, so a key directly behind " +
      "one is NOT redacted: `\\a` (it would match `\\ask-...` in a path written with " +
      "backslashes), an HTML entity written without its semicolon, and a short " +
      "command-line option with the value attached (`-usk-...`). " +
      "Still matched, and not a key: a slug that begins with `sk-` at the start of a " +
      "word (mem#634's `sk-string-triage-...`). Masked forms cannot match (the check mem#972 " +
      "asks for): `sk-***`, `sk-...`, `sk-<redacted>`, `sk-$KEY` and this scrubber's own " +
      "`[REDACTED:openai-style-secret-key:sk-xxxxx…]` all break the body before 20 characters.",
  },
  {
    name: "github-token",
    regex: /gh[oprsu]_[A-Za-z0-9]{36}/g,
    precisionBasis:
      "GitHub's documented token format is always the 4-char prefix + EXACTLY 36 alphanumeric " +
      "chars — a fixed-length vendor spec, not a heuristic. Covers all five documented " +
      "prefixes: ghp_ (personal-access), gho_ (OAuth), ghu_ (user-to-server), ghs_ " +
      "(server-to-server / App installation), ghr_ (refresh). mt#2763 scoped this to ghp_/gho_ " +
      "because those were the two its spec named; mt#4159 widened it after finding the other " +
      "three unscrubbed. The gap was not hypothetical — `gh auth token` returns ghs_ under a " +
      "GitHub App install, and `terminal-command-best-practices.mdc`'s own leak-verification " +
      "recipe already grepped for gh[opsu]_, so the rule and the scrubber disagreed about " +
      "which GitHub tokens counted as credentials.",
  },
  {
    name: "github-fine-grained-token",
    // Source: gitleaks rule `github-fine-grained-pat` (`github_pat_\w{82}`). A longer body is
    // taken whole, so no tail is left behind.
    regex: sigilRegex("github_pat_", String.raw`\w{82,}`),
    precisionBasis:
      "A fixed prefix and at least 82 word characters, the length gitleaks' rule names. GitHub " +
      "documents the `github_pat_` prefix for fine-grained personal access tokens.",
  },
  {
    name: "google-api-key",
    // Source: gitleaks rule `gcp-api-key` (`AIza[\w-]{35}`). Its end-of-token condition is left
    // out: a key with text glued to it would otherwise stay.
    regex: sigilRegex("AIza", String.raw`[A-Za-z0-9_-]{35}`),
    precisionBasis:
      "`AIza` at the start of a word and 35 more characters, gitleaks' shape for a Google API key.",
  },
  {
    name: "google-auth-key",
    // Source: Google's scanner Veles (google/osv-scalibr, `veles/secrets/gcpexpressmode`:
    // `AQ\.Ab8R[a-zA-Z0-9_-]{46}`). A longer body is taken whole. That AI Studio's newer "auth
    // keys" are this same format is inferred, not verified.
    regex: sigilRegex(String.raw`AQ\.Ab8R`, String.raw`[A-Za-z0-9_-]{46,}`),
    precisionBasis:
      "The `AQ.Ab8R` prefix and at least 46 key characters, the shape of Google's own scanner.",
  },
  {
    name: "google-oauth-access-token",
    // Source: Veles, `veles/secrets/gcpoauth2access`: `\bya29\.[a-zA-Z0-9_-]{10,500}`. The upper
    // bound is left out, so that no tail stays behind.
    regex: sigilRegex(String.raw`ya29\.`, String.raw`[A-Za-z0-9_-]{10,}`),
    precisionBasis: "`ya29.` at the start of a word and at least 10 token characters.",
  },
  {
    name: "atlassian-api-token",
    // Source: gitleaks rule generator `atlassian.go` (`ATATT3[A-Za-z0-9_\-=]{186}`). Confluence
    // knowledge bases can hold one. The older 24-character tokens have no prefix and are not found.
    regex: sigilRegex("ATATT3", String.raw`[A-Za-z0-9_\-=]{186,}`),
    precisionBasis: "A fixed prefix and at least 186 token characters.",
  },
  {
    name: "gitlab-token",
    // Source: gitleaks rule generator `gitlab.go`, rules `gitlab-pat` (`glpat-[\w-]{20}`) and
    // `gitlab-pat-routable`, which ends in `.` and nine lower-case letters or digits.
    regex: sigilRegex("glpat-", String.raw`[A-Za-z0-9_-]{20,}(?:\.[0-9a-z]{9})?`),
    precisionBasis: "`glpat-` at the start of a word and at least 20 token characters.",
  },
  {
    name: "bitbucket-app-password",
    // Source for the prefix and characters: TruffleHog `bitbucketapppassword` (`ATBB...`, only
    // beside a user name). The 20-character floor, in place of the user name, is this file's own.
    regex: sigilRegex("ATBB", String.raw`[A-Za-z0-9_=.-]{20,}`),
    precisionBasis: "`ATBB` at the start of a word and at least 20 further characters.",
  },
  {
    name: "supabase-access-token",
    // Sources: the Supabase CLI's `AccessTokenPattern` (`^sbp_(oauth_|v0_)?[a-f0-9]{40}$`, commit
    // e4cc29c) and TruffleHog's `supabasetoken` (`sbp_[a-z0-9]{40}`). Supabase's access-token page
    // says a scoped token starts `sbp_fc` and gives no format, so the body is wider than both.
    regex: sigilRegex("sbp_", String.raw`(?:oauth_|v0_)?[A-Za-z0-9]{32,}`),
    precisionBasis:
      "`sbp_` at the start of a word and at least 32 letters and digits with no `_` between " +
      "them, so a snake_case name does not match.",
  },
  {
    name: "supabase-secret-key",
    // Source for the prefix: Supabase's API-keys documentation (`sb_secret_...`), which gives no
    // length. The 20-character floor is this file's own choice. `sb_publishable_` keys are meant
    // to be public and are not listed.
    regex: sigilRegex("sb_secret_", String.raw`[A-Za-z0-9_-]{20,}`),
    precisionBasis: "A documented prefix for secret keys and at least 20 key characters.",
  },
  {
    name: "notion-token",
    // Sources: gitleaks rule `notion-api-token` (`ntn_`, 11 digits, 35 letters and digits) and,
    // for the older form, TruffleHog's `notion` detector (`\bsecret_[A-Za-z0-9]{43}\b`).
    // A letter or digit then `_` in front excludes the older form, so that `client_secret_…` and
    // `sb_secret_…` are not read as one. A longer body is taken whole, so glued text cannot hide it.
    regex: new RegExp(
      `${wordStart("ntn_")}ntn_[0-9]{11}[A-Za-z0-9]{35}|` +
        `(?<![A-Za-z0-9]_)${wordStart("secret_")}secret_[A-Za-z0-9]{43,}`,
      "g"
    ),
    precisionBasis:
      "Both Notion token forms have a fixed prefix and at least a fixed length, from scanner rules.",
  },
  {
    name: "braintrust-service-token",
    // Source for the prefix: Braintrust's documentation on organizations ("Service tokens use the
    // `bt-st-` prefix"). The 20-character floor is this file's own choice. Personal Braintrust keys
    // are not covered here; that they start `sk-` is from memory, not verified.
    regex: sigilRegex("bt-st-", String.raw`[A-Za-z0-9_-]{20,}`),
    precisionBasis: "A documented prefix and at least 20 key characters.",
  },
  {
    name: "telegram-bot-token",
    // Source: gitleaks rule generator `telegram.go` (`[0-9]{5,16}:(?-i:A)[a-z0-9_\-]{34}`,
    // case-insensitive). gitleaks also asks for "telegr" nearby; a stored transcript need not
    // hold that word. No word start: in the API address the number follows `bot`. No end
    // condition: text glued to a token is taken with it rather than hiding it.
    regex: /(?<![0-9])[0-9]{5,16}:A[A-Za-z0-9_-]{34,}/g,
    precisionBasis:
      "A number, a colon, then at least 35 unbroken key characters of which the first is `A`. A " +
      "time stamp or a port before a short word does not have that form. A hyphenated name of 35 " +
      "or more characters starting `A`, written directly after `<5+ digits>:`, would match.",
  },
  {
    name: "railway-token",
    // No scanner or provider rule: the value has no shape of its own, so this rule is this file's
    // own. The two variable names are the ones this repository uses
    // (`docs/deploy-minsky-railway.md`, the isolated test environment). The header name is from
    // Railway's API documentation.
    // The lookahead comes first so that the lookbehind is only tried where a UUID stands.
    regex: new RegExp(`(?=${UUID})${AFTER_RAILWAY_TOKEN_NAME}${UUID}`, "g"),
    precisionBasis:
      "A UUID only as the value of `RAILWAY_TOKEN`, `RAILWAY_API_TOKEN` or the " +
      "`Project-Access-Token` header. A UUID anywhere else is an ordinary id and is left alone. " +
      "A Railway token written alone or under another name (a YAML `apiToken:`) is NOT found; " +
      "after `Bearer` it is the bearer-token shape that finds it.",
  },
  {
    name: "tailscale-key",
    // Source for the prefix: Tailscale's documentation on key prefixes (`tskey-auth-`,
    // `tskey-client-`, `tskey-api-` and others). Older keys have no kind in them. The
    // 20-character floor is this file's own choice.
    regex: sigilRegex("tskey-", String.raw`[A-Za-z0-9_-]{20,}`),
    precisionBasis:
      "`tskey-` at the start of a word and at least 20 key characters. A made-up key or a long " +
      "placeholder of that form is redacted too; `tskey-auth-...` and `tskey-auth-<key>` are not.",
  },
  {
    name: "slack-token",
    regex: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
    precisionBasis:
      "Slack's `xox[baprs]-` sigil (bot/app/legacy/refresh/user-scoped token classes) is " +
      "vendor-documented and does not occur in ordinary prose. A 10-char minimum body " +
      "excludes a bare mention of the sigil with no attached token.",
  },
  {
    name: "aws-access-key-id",
    regex: /AKIA[0-9A-Z]{16}/g,
    precisionBasis:
      "AWS access key IDs are always `AKIA` + exactly 16 uppercase-alphanumeric chars (20 " +
      "chars total) — a fixed-length vendor spec. This is the same pattern used by " +
      "gitleaks/TruffleHog/GitHub secret scanning as their AWS-key rule.",
  },
  {
    name: "pem-private-key",
    regex: /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g,
    precisionBasis:
      "PEM header/footer markers are a fixed structural format defined by RFC 7468 " +
      "(`-----BEGIN ... PRIVATE KEY-----` / `-----END ... PRIVATE KEY-----`). Matching the " +
      "full BEGIN...END block (not just the header) redacts the entire key body while the " +
      "unambiguous marker text anchors the match.",
  },
  {
    name: "jwt",
    regex: /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
    precisionBasis:
      "A JWT is structurally three dot-separated base64url segments; the header segment " +
      'always starts with `eyJ` (base64 of `{"`). Requiring all THREE segments each with a ' +
      "5-char floor is far more precise than matching a bare `eyJ...` substring, which would " +
      "false-positive on any base64 blob that happens to start the same way.",
  },
  {
    name: "postgres-url-credentials",
    // Both userinfo halves are `*`, NOT `+` (mt#4963). Postgres accepts a URL with
    // an empty half, and `+` made the shape match nothing on one — so
    // `postgresql://:realpassword@host/db` passed through this scrubber verbatim, // gitleaks:allow
    // with the password fully exposed. The `@` anchor, not the quantifiers, is
    // what keeps a credential-less `host:port/db` from matching; widening to `*`
    // leaves that anchor untouched. Measured before the change: 7 turns since the
    // 2026-07-18 scrub cutoff carried an empty-half URL this shape did not see,
    // against 0 unredacted both-halves-non-empty URLs in the same window.
    regex: new RegExp(
      DB_NEXT + DB_USERNAME + DB_PASSWORD + DB_PASSWORD_REST + DB_HOSTS + DB_QUERY,
      "g"
    ),
    precisionBasis:
      "Mirrors this repo's existing `.gitleaks.toml` `database-url-credentials` custom rule " +
      "for database schemes. The historical shape name stays stable for existing callers. " +
      "mt#4963 widened BOTH layers together, on the same axis, so they stay aligned: the " +
      "shared ancestor required a non-empty username AND password, which is a false negative " +
      "on a URL Postgres itself accepts. Note the two layers had been hardened twice before " +
      "(mem#808 scheme spelling, mem#972 masked-form collision) and neither pass touched the " +
      "quantifiers — 'already-vetted' names the axes actually checked, not the whole regex. " +
      "mt#5981 ends the host where a host can end, so that two neighbouring addresses are two " +
      "matches. A password that holds a literal `@` is redacted only up to the last `@` before the " +
      "first of these: a slash, a space, or a quote (double or single) followed by `,` `}` `]` or " +
      "`:`. The rest of it stays, so that a path and the surrounding JSON stay as they are.",
  },
  {
    // LAST deliberately: each shape above is narrower than this one and must win first. A GitHub or
    // OpenAI token presented as a bearer is redacted by its own shape, leaving
    // `Bearer [REDACTED:...]` — which this regex then cannot match, because `[` is outside
    // RFC 6750's charset. That is the same single-pass property the file docblock above
    // describes, and it is why this entry does not double-redact.
    name: "bearer-token",
    // The hyphen leads the class (PR #3016 R1). It was previously last (`...+/-]`), which is
    // identical to the engine — a `-` immediately before `]` is always literal, and a range
    // would need `+-/` — but it was read as a `+`-to-`/` range admitting a comma. Leading is
    // the unambiguous position; escaping it instead is what `no-useless-escape` rejects,
    // which is ESLint independently confirming the hyphen was never a range. The comma
    // exclusion the range reading would have broken is pinned by a test.
    regex: /\bBearer[ \t]+[-A-Za-z0-9._~+/]{20,}={0,2}/gi,
    precisionBasis:
      "Case-INSENSITIVE on the scheme: RFC 7235 §2.1 (and RFC 9110 §11.1) define the auth-scheme " +
      "token as case-insensitive, so `BEARER` and mixed-case variants are real emitter output and " +
      "must redact. The `i` flag does not widen the body, whose class already spans both cases. " +
      "The anchor is the `Bearer` auth-scheme keyword and the body is RFC 6750 §2.1's " +
      "`b64token` charset (ALPHA / DIGIT / '-' / '.' / '_' / '~' / '+' / '/' with optional " +
      "'=' padding) — a spec-documented format, an anchor from outside this file, rather than " +
      "an entropy or length heuristic over free text. The " +
      "20-char floor mirrors the openai-style-secret-key entry's and excludes a bare mention " +
      "of the scheme with no token attached. Deliberately NOT a general high-entropy matcher: " +
      "mem#634 measured a 91% value-grain false-positive rate for the unanchored `sk-` " +
      "pattern, and an entropy threshold would redact commit SHAs, UUIDs and hashes " +
      "throughout the corpus. " +
      "Masked forms cannot match, which is the property mem#972 says to check explicitly " +
      "rather than assume: `Bearer ***`, `Bearer <redacted>`, `Bearer $TOKEN`, " +
      "`Bearer ${VAR}` and `Bearer [REDACTED:...]` all put a character outside the charset " +
      "immediately after the scheme, so a correctly-redacting or variable-interpolating " +
      "command is never reported as a leak. " +
      "Residual over-redaction: an all-caps placeholder of 20+ chars (`Bearer " +
      "YOUR_ACCESS_TOKEN_HERE`) matches. Accepted — redacting a placeholder in a stored " +
      "transcript costs nothing, and narrowing by case-mix would reintroduce exactly the " +
      "heuristic this basis rejects.",
  },
];

/** One redaction that fired: which shape matched, and the retained identifying prefix. */
export interface RedactionHit {
  /** `CredentialShape.name` of the pattern that matched. */
  shape: string;
  /** First up-to-8 chars of the ORIGINAL matched text, retained for identifiability. */
  prefix8: string;
}

const PREFIX_LENGTH = 8;

/**
 * Scan a single string for every configured credential shape and redact each
 * match with a marker retaining an 8-char prefix for identifiability:
 * `[REDACTED:<shape>:<prefix8>…]`.
 *
 * Shapes are applied sequentially; once a shape's matches are replaced with
 * `[REDACTED:...]` markers, that text cannot spuriously match a LATER shape's
 * regex (none of the shapes above match `[REDACTED:` output), so a single
 * left-to-right pass over the shape list is sufficient — no fixed point
 * iteration needed.
 */
export function scrubText(text: string): { text: string; redactions: RedactionHit[] } {
  if (typeof text !== "string" || text.length === 0) {
    return { text, redactions: [] };
  }

  const redactions: RedactionHit[] = [];
  let result = text;

  for (const shape of CREDENTIAL_SHAPES) {
    result = result.replace(shape.regex, (match: string) => {
      const prefix8 = match.slice(0, Math.min(PREFIX_LENGTH, match.length));
      redactions.push({ shape: shape.name, prefix8 });
      return `[REDACTED:${shape.name}:${prefix8}…]`;
    });
  }

  return { text: result, redactions };
}

/**
 * Recursively walk an arbitrary JSON-like value (as produced by parsing a
 * transcript JSONL line) and scrub every string leaf via {@link scrubText}.
 * Non-string leaves (numbers, booleans, null/undefined) pass through
 * unchanged. Cycle-safe (a `WeakSet` on the active recursion path) though
 * JSON-parsed transcript lines never actually cycle — defensive parity with
 * `src/utils/redaction.ts`'s `redact()`, which guards the same way.
 *
 * Does NOT mutate the input; returns a new structure plus the aggregated
 * list of redactions that fired, so the caller can log a counted signal.
 */
export function scrubValueDeep<T>(value: T): { value: T; redactions: RedactionHit[] } {
  const redactions: RedactionHit[] = [];
  const scrubbed = scrubUnknown(value, new WeakSet<object>(), redactions);
  return { value: scrubbed as T, redactions };
}

function scrubUnknown(value: unknown, stack: WeakSet<object>, redactions: RedactionHit[]): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    const { text, redactions: hits } = scrubText(value);
    if (hits.length > 0) {
      redactions.push(...hits);
    }
    return text;
  }

  if (Array.isArray(value)) {
    if (stack.has(value)) {
      return value;
    }
    stack.add(value);
    try {
      return value.map((item: unknown) => scrubUnknown(item, stack, redactions));
    } finally {
      stack.delete(value);
    }
  }

  if (typeof value === "object") {
    const obj = value as object;
    if (stack.has(obj)) {
      return value;
    }
    stack.add(obj);
    try {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        result[k] = scrubUnknown(v, stack, redactions);
      }
      return result;
    } finally {
      stack.delete(obj);
    }
  }

  return value;
}
