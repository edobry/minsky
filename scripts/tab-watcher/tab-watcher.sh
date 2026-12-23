#!/usr/bin/env bash
# Tab-watcher daemon: poll running `claude` CLI processes, correlate to iTerm
# tabs, write atomic snapshot to ~/.claude/tab-state/snapshot.json. Intended to
# be invoked every 30s by launchd; safe to run by hand for diagnostics.
#
# Discovery strategy (revised 2026-05-10 during mt#1702 implementation): claude
# 2.1.138 does NOT hold its jsonl open between writes, so `lsof -c claude |
# grep jsonl$` is empty most of the time. Instead we enumerate claude CLI
# processes by checking the `txt` (executable) FD against the versioned
# binary path.
#
# Session id (mt#3748): asked of Claude Code itself, once per cycle, via
# `claude agents --json` — the vendor's documented way to read session state
# from outside (code.claude.com/docs/en/agent-view). It maps pid -> the session
# that process holds NOW, so it follows a `/clear`. `--resume <UUID>` in argv is
# only a fallback (it records what the tab was LAUNCHED with), and when neither
# answers the id is left EMPTY. The old last resort — the newest jsonl in the
# project dir — gave every un-resumed tab in a project the same id (65 of 72
# rows in one real snapshot), which is worse than no id: the consumer resumes it.
set -euo pipefail

STATE_DIR="${TAB_WATCHER_STATE_DIR:-$HOME/.claude/tab-state}"
# Where transcripts live, following Claude Code's own CLAUDE_CONFIG_DIR override.
PROJECTS_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
SNAPSHOT="$STATE_DIR/snapshot.json"
# At the 30s cadence this is ~1h of rolling history (~35KB/file). The old
# default of 10 was five minutes, which could not survive a reboot.
HISTORY_KEEP="${TAB_WATCHER_HISTORY_KEEP:-120}"
CLAUDE_BIN_PATTERN="${CLAUDE_BIN_PATTERN:-/\\.local/share/claude/versions/}"

mkdir -p "$STATE_DIR"

# Enumerate likely claude CLI PIDs by argv pattern. We over-collect here and
# verify each candidate against its txt file path in the python parser.
discover_candidate_pids() {
  ps -axww -o pid=,command= 2>/dev/null | awk '
    {
      pid = $1
      $1 = ""
      sub(/^ /, "", $0)
      argv = $0
      if (argv ~ /^claude($| )/) { print pid; next }
      if (argv ~ /^\/[^ ]*\/claude($| )/) { print pid; next }
      # Bun rewrites kernel comm to its version string; some configurations
      # also rewrite argv[0]. Accept the "N.N.N ..." pattern as a candidate.
      if (argv ~ /^[0-9]+\.[0-9]+\.[0-9]+([ \t]|$)/) { print pid; next }
    }
  '
}

# Single osascript call to enumerate iTerm window+tab+tty triples. Fails
# silently and returns empty if iTerm isn't running, if automation perms aren't
# granted yet, or — the case mt#4080 is about — if iTerm is wedged and never
# answers the AppleEvent. The caller cannot tell those apart from the return
# value alone, which is why build_snapshot records the EMPTINESS separately
# rather than letting it masquerade as an observed layout.
dump_iterm_tabs() {
  # Test seam: lets the suite exercise the unresponsive-iTerm path without
  # wedging a real iTerm. Never set in production; mirrors the
  # TAB_WATCHER_SKIP_LAUNCHCTL seam install.sh already uses.
  if [ "${TAB_WATCHER_FORCE_EMPTY_DUMP:-0}" = "1" ]; then
    return 0
  fi
  /usr/bin/osascript 2>/dev/null <<'AS' || true
tell application "System Events"
  if not (exists process "iTerm2") then return ""
end tell
tell application "iTerm"
  set output to ""
  repeat with w in windows
    set winId to id of w as string
    repeat with t in tabs of w
      repeat with s in sessions of t
        set ttyValue to ""
        set sessionName to ""
        try
          set ttyValue to tty of s
        end try
        try
          set sessionName to name of s
        end try
        if ttyValue is not "" then
          set output to output & winId & "|||" & ttyValue & "|||" & sessionName & linefeed
        end if
      end repeat
    end repeat
  end repeat
  return output
end tell
AS
}

build_snapshot() {
  local timestamp pids_csv pids_list lsof_out ps_out iterm_dump
  timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  iterm_dump=$(dump_iterm_tabs)

  pids_list=$(discover_candidate_pids | tr '\n' ' ')
  # With no claude CLI running the list is empty, and that is a valid observation (zero
  # sessions) that must yield an empty snapshot, not a failed run. `grep -v '^$'` exits 1 on an
  # empty list, which under `set -o pipefail` + `set -e` killed the run before any snapshot was
  # written — the launchd job failed every cycle whenever the last claude session closed.
  # `sed '/^$/d'` exits 0 on empty input, so the empty case needs no exemption and a genuine
  # failure of any stage (e.g. `paste` missing) still aborts the run instead of publishing an
  # empty snapshot over a good one. Same hazard class as the two sites below.
  pids_csv=$(echo "$pids_list" | tr ' ' '\n' | sed '/^$/d' | paste -sd, -)

  if [ -n "$pids_csv" ]; then
    # One multi-PID lsof call gets cwd + txt for every candidate.
    lsof_out=$(/usr/sbin/lsof -nP -p "$pids_csv" -a -d cwd,txt -Ffpn 2>/dev/null || true)
    # One multi-PID ps call gets argv + tty + started for every candidate.
    # macOS ps accepts both space- and comma-separated PIDs; using the comma
    # form here mirrors lsof above and matches the BSD ps(1) documented form.
    ps_out=$(ps -o pid=,tty=,lstart=,command= -p "$pids_csv" 2>/dev/null || true)
  else
    lsof_out=""
    ps_out=""
  fi

  TS="$timestamp" ITERM="$iterm_dump" LSOF="$lsof_out" PS="$ps_out" \
  PIDS_LIST="$pids_list" CLAUDE_BIN_PATTERN="$CLAUDE_BIN_PATTERN" HOME_DIR="$HOME" \
  SNAP_STATE_DIR="$STATE_DIR" SNAP_PROJECTS_DIR="$PROJECTS_DIR" \
  SNAP_CLAUDE_BIN="${TAB_WATCHER_CLAUDE_BIN:-}" \
  /usr/bin/python3 <<'PY'
import collections, glob, json, os, re, subprocess, time
from datetime import datetime
from pathlib import Path

timestamp = os.environ["TS"]
iterm_raw = os.environ["ITERM"]
home = os.environ["HOME_DIR"]
claude_bin_pat = re.compile(os.environ["CLAUDE_BIN_PATTERN"])

# Build tty -> (window_id, tab_title). iTerm reports tty as /dev/ttysNNN;
# `ps -o tty=` reports ttysNNN — index both forms so the join works either way.
iterm_by_tty = {}
for line in iterm_raw.splitlines():
    line = line.strip()
    if not line: continue
    parts = line.split("|||", 2)
    if len(parts) != 3: continue
    win_id, tty_path, tab_title = parts
    iterm_by_tty[tty_path] = (win_id, tab_title)
    if tty_path.startswith("/dev/"):
        iterm_by_tty[tty_path[len("/dev/"):]] = (win_id, tab_title)

# mt#4080. An empty dump is an OBSERVATION FAILURE, not an observed absence of
# windows, and the two used to be written identically: every session got
# iterm_window_id "" via the .get default below, indistinguishable from a real
# single-window state. Record the distinction, then try to recover the grouping.
#
# Recovery joins on TTY, which is the whole reason it can work: the tty comes
# from ps/lsof, which do not depend on iTerm answering. So a session that is
# still running still has the tty it was recorded under, and a grouping from
# before the wedge re-attaches to exactly the sessions it described. Sessions
# started since the last good dump simply do not match, and stay ungrouped —
# the join is self-limiting, which is why it needs no age cutoff.
iterm_dump_status = "ok" if iterm_by_tty else "unavailable"
grouping_source = "live" if iterm_by_tty else "none"
grouping_from = ""


def _recover_grouping(state_dir):
    """Newest OBSERVED grouping from snapshot history, as (map, its timestamp).

    Only snapshots whose own grouping was observed live are eligible: chaining
    recovery onto a recovered snapshot would keep re-dating a stale layout and
    make grouping_from meaningless. Legacy snapshots predate these fields, so
    absence of the marker plus a populated window id counts as live.
    """
    try:
        candidates = [Path(state_dir) / "snapshot.json"]
        candidates += sorted(
            Path(state_dir).glob("snapshot-*.json"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
    except OSError:
        return {}, ""

    for path in candidates:
        try:
            with open(path) as fh:
                prior = json.load(fh)
        except (OSError, ValueError):
            continue
        if prior.get("iterm_grouping_source", "live") != "live":
            continue
        recovered = {}
        for sess in prior.get("sessions", []):
            tty, win = sess.get("tty", ""), sess.get("iterm_window_id", "")
            if tty and win:
                recovered[tty] = (win, sess.get("iterm_tab_title", ""))
        if recovered:
            return recovered, prior.get("timestamp", "")
    return {}, ""


if not iterm_by_tty:
    _recovered, _from = _recover_grouping(os.environ["SNAP_STATE_DIR"])
    if _recovered:
        iterm_by_tty = _recovered
        grouping_source = "history"
        grouping_from = _from

# Parse lsof -Ffpn: each PID has one fcwd record (with its n<path>) and many
# ftxt records (binary + every loaded library). Capture the first cwd and set
# is_cli=True if any txt path matches the claude binary pattern.
lsof_info = {}
cur_pid = None
cur_fd = None
for line in os.environ["LSOF"].splitlines():
    if not line: continue
    tag, val = line[0], line[1:]
    if tag == "p":
        cur_pid = int(val)
        cur_fd = None
        lsof_info.setdefault(cur_pid, {"cwd": "", "is_cli": False, "bin": ""})
    elif tag == "f":
        cur_fd = val
    elif tag == "n" and cur_pid is not None:
        if cur_fd == "cwd" and not lsof_info[cur_pid]["cwd"]:
            lsof_info[cur_pid]["cwd"] = val
        # Match the binary path regardless of cur_fd value. We already filtered
        # via `-d cwd,txt`, so any path that matches the versioned-binary
        # pattern is the executable for this PID — robust against lsof
        # versions that emit numeric FDs instead of the literal "txt" string.
        if not lsof_info[cur_pid]["is_cli"] and claude_bin_pat.search(val):
            lsof_info[cur_pid]["is_cli"] = True
            lsof_info[cur_pid]["bin"] = val

# Parse ps output. Format: "pid tty lstart command...". lstart is 5
# whitespace-separated tokens ("Sun May 10 19:30:00 2026"); everything
# after is command.
ps_info = {}
ps_line_re = re.compile(r"^\s*(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$")
for line in os.environ["PS"].splitlines():
    m = ps_line_re.match(line)
    if not m: continue
    pid_s, tty, lstart, argv = m.groups()
    ps_info[int(pid_s)] = (tty.strip(), lstart.strip(), argv.strip())

resume_re = re.compile(r"--resume[ =]+([0-9a-f-]{36})")
uuid_re = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
projects_dir = os.environ["SNAP_PROJECTS_DIR"]
now_epoch = int(time.time())

# How far a listing row's `startedAt` may sit from the start time `ps` reports for the same pid
# and still be the same process. Same value as PROC_START_TOLERANCE_MS in
# packages/domain/src/conversation-run-state/claude-code-session-roster.ts, for the same job.
START_TOLERANCE_SEC = 5
# The listing answers in ~0.05s on a healthy machine. This daemon also runs on a machine that
# is close to hanging, which is when its snapshot matters most, so the bound is generous —
# and a miss costs only this cycle's ids, never the snapshot.
LISTING_TIMEOUT_SEC = 10


def _start_epoch(lstart):
    """`ps -o lstart=` (local time) as an epoch, or None when it will not parse."""
    try:
        return int(datetime.strptime(lstart, "%a %b %d %H:%M:%S %Y").timestamp())
    except ValueError:
        return None


def _session_listing(binary):
    """pid -> (sessionId, startedAt ms) from `claude agents --json`; None when unavailable.

    None and {} are different answers. {} is Claude Code saying no listed process holds a
    session; None is this watcher failing to ask, and is recorded as such in the snapshot.
    """
    if not binary:
        return None
    # Bytes, not text: with text=True the decode of stdout AND stderr happens inside run(), and
    # one non-UTF-8 byte on either raises past this function and ends the whole cycle with no
    # snapshot written. stderr is never read, so it is discarded instead of captured.
    try:
        done = subprocess.run([binary, "agents", "--json"], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              timeout=LISTING_TIMEOUT_SEC)
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    # ValueError covers a bad decode and bad JSON; RecursionError is what the parser raises on
    # input nested past its depth limit, and is not a ValueError.
    try:
        entries = json.loads(done.stdout.decode("utf-8"))
    except (ValueError, RecursionError):
        return None
    if not isinstance(entries, list):
        return None
    by_pid = {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        pid, sid, started_ms = entry.get("pid"), entry.get("sessionId"), entry.get("startedAt")
        # The id ends up inside a shell command the consumer types into a terminal, so only a
        # well-formed uuid is accepted from a source this script does not control.
        # bool is an int subclass in Python, so `true` would otherwise pass as pid 1 or 1 ms.
        if (isinstance(pid, int) and not isinstance(pid, bool)
                and isinstance(sid, str) and uuid_re.fullmatch(sid)
                and isinstance(started_ms, (int, float)) and not isinstance(started_ms, bool)):
            by_pid[pid] = (sid, started_ms)
    return by_pid


def _transcript(cwd, sid):
    """The transcript for a session id, or "" — never the nearest one that happens to exist."""
    if not sid:
        return ""
    if cwd:
        # Claude Code names the project dir by replacing every non-alphanumeric character of
        # the cwd with "-" (code.claude.com/docs/en/sessions). Replacing only "/" missed every
        # cwd containing a dot, an underscore or a space.
        direct = os.path.join(projects_dir, re.sub(r"[^A-Za-z0-9]", "-", cwd), sid + ".jsonl")
        if os.path.isfile(direct):
            return direct
    # A name over 200 characters is truncated and hashed, and the hash is undocumented. The id
    # is unique, so one hit anywhere under the projects dir is that session's transcript.
    hits = glob.glob(os.path.join(glob.escape(projects_dir), "*", sid + ".jsonl"))
    return hits[0] if len(hits) == 1 else ""


# First pass: the CLI processes, with the facts ps and lsof give us about each.
cli = []
for pid in [int(p) for p in os.environ["PIDS_LIST"].split() if p]:
    li = lsof_info.get(pid)
    pi = ps_info.get(pid)
    if not pi or not li or not li["is_cli"]:
        continue
    tty, started, argv = pi
    cli.append({"pid": pid, "tty": tty, "argv": argv, "cwd": li["cwd"], "bin": li["bin"],
                "start_epoch": _start_epoch(started) if started else None})

# Ask Claude Code which session each process holds. The binary is one we already know is a
# claude CLI — the newest running one, since its listing format is the most current — unless
# TAB_WATCHER_CLAUDE_BIN names another. launchd's PATH has no `claude` on it, so a bare name
# would not resolve here.
listing = None
listing_status = "skipped"  # no CLI process, so nothing to ask about
if cli:
    newest = max(cli, key=lambda c: c["start_epoch"] or 0)
    listing = _session_listing(os.environ.get("SNAP_CLAUDE_BIN") or newest["bin"])
    listing_status = "ok" if listing is not None else "unavailable"

sessions = []
for proc in cli:
    session_id, source = "", ""
    listed = (listing or {}).get(proc["pid"])
    # The start-time match is the pid-reuse guard: a listing row for this pid number that was
    # started at another moment describes a different process.
    if (listed and proc["start_epoch"] is not None
            and abs(listed[1] / 1000.0 - proc["start_epoch"]) <= START_TOLERANCE_SEC):
        session_id, source = listed[0], "claude-agents"
    else:
        # What the tab was LAUNCHED with. Correct until the first /clear, then stale — which
        # is why it is the fallback, and why its source is recorded.
        m = resume_re.search(proc["argv"])
        if m:
            session_id, source = m.group(1), "argv"

    win_id, tab_title = iterm_by_tty.get(proc["tty"], ("", ""))
    uptime_sec = 0
    if proc["start_epoch"] is not None:
        uptime_sec = max(0, now_epoch - proc["start_epoch"])
    sessions.append({
        "pid": proc["pid"],
        "session_id": session_id,
        "session_id_source": source,
        "cwd": proc["cwd"],
        "jsonl": "",
        "tty": proc["tty"],
        "iterm_window_id": win_id,
        "iterm_tab_title": tab_title,
        "uptime_sec": uptime_sec,
    })

# One id, one process — enforced here, because the consumer turns every row into a
# `claude --resume`, and two of those on one id are two writers on one transcript. When exactly
# one claimant got the id from the listing it is the holder and keeps it; every other
# combination is a contradiction this script cannot settle, so nobody keeps it.
claims = collections.defaultdict(list)
for sess in sessions:
    if sess["session_id"]:
        claims[sess["session_id"]].append(sess)
for claimants in claims.values():
    if len(claimants) < 2:
        continue
    holders = [s for s in claimants if s["session_id_source"] == "claude-agents"]
    for sess in claimants:
        if len(holders) == 1 and sess is holders[0]:
            continue
        sess["session_id"], sess["session_id_source"] = "", ""

for sess in sessions:
    sess["jsonl"] = _transcript(sess["cwd"], sess["session_id"])

# `iterm_dump` and `iterm_grouping_source` are always emitted so a consumer can
# branch on them without guessing; `iterm_grouping_from` only when it means
# something. Additive — every snapshot already on disk predates all three, so
# consumers must treat their ABSENCE as the legacy "assume observed" case.
snapshot = {"timestamp": timestamp, "iterm_dump": iterm_dump_status,
            "iterm_grouping_source": grouping_source}
if grouping_from:
    snapshot["iterm_grouping_from"] = grouping_from
# mt#3748. Whether Claude Code's own listing answered this cycle: "ok", "unavailable" (asked
# and got nothing usable — every id below is then argv-derived or empty), or "skipped" (no
# CLI process to ask about). Additive, like the iterm_* markers above: a snapshot without it
# predates the listing, and its session ids came from the old newest-transcript guess.
snapshot["session_listing"] = listing_status
snapshot["sessions"] = sessions
print(json.dumps(snapshot, indent=2))
PY
}

# Preserve the last snapshot taken before the current boot. Rolling retention
# alone is a self-defeating design for a crash-recovery tool: at a 30s cadence
# HISTORY_KEEP=10 is five minutes of history, so the watcher restarting after an
# unclean reboot deletes the pre-crash inventory — the only thing anyone wants —
# before a human can get to it. Observed 2026-08-05: every pre-crash snapshot
# was gone ~18 min after reboot. The archive is written once per boot and is
# never a pruning candidate.
archive_pre_boot_snapshot() {
  local boot_epoch marker newest newest_epoch
  # Anchor the match. `.*sec = ` is greedy and binds to the `usec = ` field,
  # yielding the microseconds (6 digits) instead of the epoch — which makes
  # `newest_epoch -lt boot_epoch` permanently false, so nothing is ever
  # archived, while the marker below is still written so it never retries.
  # Observed 2026-08-05 after the 14:19 panic: marker `.preboot-archived-478607`
  # (a usec value), no preboot-*.json, pre-crash inventory saved only by the
  # raised HISTORY_KEEP.
  boot_epoch=$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^{ *sec = \([0-9]*\).*/\1/p')
  [ -n "$boot_epoch" ] || return 0
  marker="$STATE_DIR/.preboot-archived-$boot_epoch"
  [ -e "$marker" ] && return 0

  # `|| true` is load-bearing under `set -o pipefail`: with no snapshot-*.json yet,
  # `ls` exits 1, the pipeline inherits it, and `set -e` kills the whole run BEFORE
  # any snapshot is written. That is invisible on a populated state dir — which is
  # every run of an already-installed watcher — and fires on exactly one case: the
  # FIRST run after install, or after the state dir is cleared. Found by running the
  # merged script against an empty TAB_WATCHER_STATE_DIR (mt#3873).
  newest=$(ls -1t "$STATE_DIR"/snapshot-*.json 2>/dev/null | head -1 || true)
  if [ -n "$newest" ]; then
    newest_epoch=$(stat -f %m "$newest" 2>/dev/null || echo 0)
    if [ "$newest_epoch" -lt "$boot_epoch" ]; then
      cp "$newest" "$STATE_DIR/preboot-$(date -u -r "$boot_epoch" +"%Y%m%dT%H%M%SZ").json"
      echo "archived pre-boot snapshot: $newest" >&2
    fi
  fi
  : > "$marker"
}

main() {
  local tmp hist
  archive_pre_boot_snapshot

  tmp="$SNAPSHOT.tmp"
  build_snapshot > "$tmp"
  mv "$tmp" "$SNAPSHOT"

  hist="$STATE_DIR/snapshot-$(date -u +"%Y%m%dT%H%M%SZ").json"
  cp "$SNAPSHOT" "$hist"

  prune_history
}

# Prune historical snapshots beyond HISTORY_KEEP. Anchored to the rolling
# snapshot-*.json series, so preboot-*.json is never a pruning candidate (one
# small file per boot, retained indefinitely).
#
# Uses a shell glob into an array rather than a pipeline so a zero-match case
# can't trip `set -o pipefail`. The live copy had drifted to an
# `ls | tail | xargs` pipeline guarded by a trailing `|| true`; that does work,
# but it is the same pipefail hazard class archive_pre_boot_snapshot above was
# just fixed for, so the repo's pipefail-immune form is kept rather than
# overwritten during the reconciliation (mt#3873).
prune_history() {
  local files=("$STATE_DIR"/snapshot-*.json)
  # If the glob didn't match anything, bash leaves the literal pattern as the
  # single array element — detect and skip.
  if [ "${#files[@]}" -le "$HISTORY_KEEP" ] || [ ! -e "${files[0]}" ]; then
    return 0
  fi
  # Sort by mtime desc, keep newest $HISTORY_KEEP, remove the rest.
  while IFS= read -r f; do
    rm -f -- "$f"
  done < <(stat -f '%m %N' "${files[@]}" 2>/dev/null \
    | sort -rn \
    | tail -n +$((HISTORY_KEEP + 1)) \
    | awk '{ $1=""; sub(/^ /, ""); print }')
}

main
