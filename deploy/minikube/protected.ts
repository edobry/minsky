import { receiver, supervision } from "./supervision";
import sql from "./protected.sql" with { type: "text" };

export const gateDir = "/gate";
const privateDir = `${gateDir}/private`;
export const gateHba = `${privateDir}/pg_hba.conf`;
const script = "/config/gate.sh";

function guardBody() {
  const body = /\$guard\$([\s\S]*?)\$guard\$/.exec(sql)?.[1];
  if (!body) throw Error("Invalid protected guard SQL");
  return body;
}

// Fails closed on any missing, disabled, retargeted or edited guard, and on drifted settings.
function guardCheck() {
  const hash = new Bun.CryptoHasher("sha256").update(guardBody()).digest("hex");
  return `SELECT NOT pg_is_in_recovery() AND current_setting('ssl')='on'
 AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
 AND current_setting('event_triggers')='on' AND current_setting('synchronous_commit')='on'
 AND current_setting('hba_file')='${gateHba}'
 AND EXISTS (SELECT FROM pg_roles WHERE rolname='minsky_clients' AND NOT rolcanlogin)
 AND EXISTS (SELECT FROM pg_extension WHERE extname='vector')
 AND NOT EXISTS (SELECT FROM pg_hba_file_rules WHERE error IS NOT NULL)
 AND (SELECT count(*) FROM pg_event_trigger WHERE evtevent='login')=1
 AND EXISTS (SELECT FROM pg_event_trigger e
  JOIN pg_proc p ON p.oid=e.evtfoid JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE e.evtname='minsky_login_guard' AND e.evtevent='login' AND e.evtenabled='A'
   AND e.evttags IS NULL AND e.evtowner=(SELECT oid FROM pg_roles WHERE rolname='postgres')
   AND n.nspname='minsky_guard' AND n.nspowner=e.evtowner AND p.proowner=e.evtowner
   AND p.proname='login_guard' AND NOT p.prosecdef
   AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
   AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
   AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='${hash}')
 AND NOT EXISTS (SELECT FROM pg_namespace s,
   aclexplode(coalesce(s.nspacl, acldefault('n', s.nspowner))) a
   WHERE s.nspname='minsky_guard' AND a.grantee<>s.nspowner)
 AND NOT EXISTS (SELECT FROM pg_proc f,
   aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a
   WHERE f.proname='login_guard' AND f.pronamespace='minsky_guard'::regnamespace AND a.grantee<>f.proowner)
 AND EXISTS (SELECT FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase
   WHERE d.datname='minsky' AND s.setrole=0 AND 'synchronous_commit=on'=ANY(s.setconfig))
 AND NOT EXISTS (SELECT FROM pg_db_role_setting s JOIN pg_roles r ON r.oid=s.setrole,
   unnest(s.setconfig) c
   WHERE r.rolname<>'postgres' AND pg_has_role(r.oid,'minsky_clients','member')
   AND c LIKE 'synchronous_commit=%' AND c<>'synchronous_commit=on')
`;
}

type Gate = {
  auth: string;
  data: string;
  run: string;
  uid: number;
  supervised?: boolean;
  options: readonly string[];
};

function gateScript(g: Gate) {
  const options = [
    ...g.options,
    ...(g.supervised ? ["synchronous_standby_names=minsky_receiver"] : []),
  ]
    .map((option) => `-c '${option}'`)
    .join(" ");
  return String.raw`set -eu
umask 077
D=${g.data}
G=${privateDir}
H=${gateHba}
S=${g.run}
C=/config/guard-check.sql
refuse() { echo "protected gate refused: $1" >&2; exit 78; }
psqlx() { psql -XwAt -h "$S" -U postgres -d minsky -v ON_ERROR_STOP=1 "$@"; }
owned() { [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u "$1")" = ${g.uid} ]; }
hba() {
  printf '%s\n' 'local all postgres peer'
  printf '%s\n' 'hostssl replication minsky_backup ${g.auth}'
  printf '%s\n' 'host all all all reject'
}
sane() {
  owned "$G" && [ "$(stat -c %a "$G")" = 700 ] || refuse "volatile directory is not a private directory"
  if [ -e "$H" ] || [ -L "$H" ]; then
    [ -f "$H" ] && [ ! -L "$H" ] || refuse "unsafe admission file"
  fi
}
start() {
  [ -d ${gateDir} ] && [ ! -L ${gateDir} ] || refuse "unsafe gate mount"
  if [ ! -e "$G" ]; then mkdir -m 700 "$G" || refuse "unsafe gate path"; fi
  sane
  [ -d "$S" ] && [ ! -L "$S" ] && [ -w "$S" ] || refuse "unsafe socket directory"
  owned "$D" || refuse "unsafe data directory"
  [ "$(stat -c %a "$D")" = 700 ] || refuse "data directory mode is not 0700"
  [ -f "$D/PG_VERSION" ] && [ ! -L "$D/PG_VERSION" ] && [ "$(cat "$D/PG_VERSION")" = 17 ] ||
    refuse "data directory is empty or not PostgreSQL 17"
  if [ -e "$D/recovery.signal" ] || [ -L "$D/recovery.signal" ] ||
     [ -e "$D/standby.signal" ] || [ -L "$D/standby.signal" ]; then
    refuse "recovery or standby state needs the offline recovery procedure"
  fi
  for f in postgresql.conf postgresql.auto.conf; do
    if [ -e "$D/$f" ] || [ -L "$D/$f" ]; then
      [ -f "$D/$f" ] && [ ! -L "$D/$f" ] || refuse "unsafe $f"
      if grep -Eqi '^[[:space:]]*(hba_file|ident_file|config_file|event_triggers|include)' "$D/$f"; then
        refuse "unsafe $f overrides access settings"
      fi
    fi
  done
  for f in ca.crt tls.crt tls.key; do
    [ -s "/tls/$f" ] && [ ! -L "/tls/$f" ] || refuse "missing TLS input $f"
  done
  rm -f "$H"
  t=$(mktemp "$G/.hba.XXXXXX") || refuse "volatile directory unavailable"
  hba >"$t"
  mv -fT "$t" "$H"
  ${g.supervised ? "supervise" : "exec"} postgres -D "$D" -c "data_directory=$D" ${options}
}
ready() {
  sane
  [ -f "$H" ] || refuse "closed admission file missing"
  ${g.supervised ? "policy" : "hba"} | cmp -s - "$H" || refuse "closed policy mismatch"
  [ "$(psqlx -f "$C")" = t ]
}
${g.supervised ? supervision(g.auth) : ""}case "$1" in
  start | ready) "$1" ;;
  *) refuse "unknown operation" ;;
esac
`;
}

export function protectedGate(g: Gate) {
  return {
    data: {
      "gate.sh": gateScript(g),
      "guard-check.sql": guardCheck(),
      ...(g.supervised ? { "receiver.sql": receiver } : {}),
    },
    command: ["/bin/sh", script, "start"],
    ready: ["/bin/sh", script, "ready"],
  };
}
