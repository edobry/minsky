// Local peer only. The Mac independently checks the primary identity and archive evidence.
// Keep SQL off the PID 1 loop so a stalled postgres process cannot extend its own lease.
export const receiver = `SELECT sys.system_identifier, ctl.timeline_id,
 (extract(epoch from pg_postmaster_start_time()) * 1000000)::bigint,
 r.pid, (extract(epoch from r.backend_start) * 1000000)::bigint
FROM pg_control_system() sys, pg_control_checkpoint() ctl,
 pg_stat_replication r JOIN pg_stat_ssl tls USING (pid)
 JOIN pg_replication_slots s ON s.active_pid=r.pid
WHERE current_setting('synchronous_standby_names')='minsky_receiver'
 AND current_setting('fsync')='on' AND current_setting('full_page_writes')='on'
 AND r.application_name='minsky_receiver' AND r.usename='minsky_backup'
 AND tls.ssl AND tls.client_dn='/CN=minsky_backup'
 AND s.slot_name='minsky_receiver' AND s.slot_type='physical' AND s.active
 AND s.wal_status IN ('reserved','extended')
 AND (SELECT count(*) FROM pg_stat_replication)=1
 AND r.state='streaming' AND r.sync_state='sync' AND r.flush_lsn>=:'floor'::pg_lsn
 AND NOT EXISTS (SELECT FROM pg_db_role_setting, unnest(setconfig) c
   WHERE c LIKE 'synchronous_commit=%' AND c<>'synchronous_commit=on')
`;

export function supervision(auth: string) {
  return String.raw`
L=$G/lease
now() {
  IFS=. read -r up rest < /proc/uptime || exit 78
  printf '%s\n' "$up"
}
# Arguments: current uptime, previous expiry (0 on first grant), proposed expiry.
# The 12s lease starts at challenge creation. Reserve its last 5s for expiry,
# so even a delayed request cannot use more than 7s of the Mac's 8s budget.
within_grant() {
  { [ "$2" -eq 0 ] || [ "$1" -lt "$2" ]; } && [ "$1" -lt "$(($3-5))" ]
}
valid_lease() {
  within_grant "$1" "$2" "$4" &&
    [ "$3" = "$5" ] && [ "$5" != "$6" ] &&
    [ "$4" -gt "$1" ] && [ "$4" -le "$(($1+12))" ] && [ "$4" -gt "$2" ]
}
open_policy() {
  hba | sed '/^host all/i\
hostssl minsky +minsky_clients ${auth}
'
}
fence() {
  kill -QUIT "$dbpid" || exit 78
  echo "protected PostgreSQL fenced" >&2
  # Bound immediate shutdown even with a wedged postmaster. PID 1 exit destroys
  # the private PID namespace and any remaining backends.
  sleep 1
  exit 78
}
check_grant() {
  [ ! -e "$L/stop" ] && within_grant "$(now)" "$until_sec" "$deadline" || fence
}
supervise() {
  mkdir -p "$L"
  if [ -d "$L/busy" ]; then rmdir "$L/busy"; fi
  rm -f "$L"/*
  printf '%s\n' 'cold 0' > "$L/current"
  "$@" &
  dbpid=$!
  trap 'fence' TERM INT
  previous=cold
  until_sec=0
  while kill -0 "$dbpid"; do
    [ ! -e "$L/stop" ] || fence
    tick=$(now)
    if [ "$until_sec" != 0 ] && [ "$tick" -ge "$until_sec" ]; then fence; fi
    if [ -f "$L/request" ]; then
      read -r deadline parent nonce < "$L/request" || fence
      valid_lease "$tick" "$until_sec" "$previous" "$deadline" "$parent" "$nonce" || fence
      rm "$L/request"
      if [ "$previous" = cold ]; then
        open_policy > "$L/new"
        mv -fT "$L/new" "$H"
        check_grant
        kill -HUP "$dbpid" || fence
        check_grant
      fi
      printf '%s %s\n' "$nonce" "$deadline" > "$L/ack"
      check_grant
      mv -fT "$L/ack" "$L/current"
      check_grant
      previous=$nonce
      until_sec=$deadline
    fi
    sleep 0.1
  done
  exit 78
}
policy() {
  read -r current expiry < "$L/current" || exit 78
  if [ "$current" = cold ]; then hba; else open_policy; fi
}
receiver_id() {
  sane || exit 78
  # Require the local Docker VM's 20 GiB free-space floor on the data volume.
  df -Pk "$D" | awk 'NR==2 && $4 ~ /^[0-9]+$/ && $4 >= 20971520 { ok=1 } END { exit !ok }' || exit 78
  policy | cmp -s - "$H" || exit 78
  [ "$(psqlx -f "$C")" = t ] || exit 78
  psqlx -F ' ' -v floor="$1" -f /config/receiver.sql
}
challenge() {
  [ ! -f "$L/token" ]
  deadline=$(($(now)+12))
  read -r parent prior < "$L/current"
  nonce=$(cat /proc/sys/kernel/random/uuid)
  id=$(receiver_id 0/0)
  [ -n "$id" ]
  if [ "$parent" != cold ]; then [ "$id" = "$(cat "$L/id")" ]; fi
  point=$(printf '%s' "$nonce" | tr -d '-')
  floor=$(psqlx -c "SELECT pg_create_restore_point('lease_$point')")
  [ -n "$floor" ]
  # Restore points generate WAL but do not themselves wait for replication.
  until [ "$(receiver_id "$floor")" = "$id" ]; do
    [ "$(now)" -lt "$((deadline-9))" ] || exit 78
    sleep 0.1
  done
  printf '%s %s %s %s\n' "$nonce" "$deadline" "$parent" "$floor" > "$L/token"
  printf '%s\n' "$id" > "$L/id"
  set -- $id
  [ "$#" = 5 ]
  printf '%s %s %s %s %s\n' "$nonce" "$1" "$2" "$3" "$floor"
}
accept() {
  read -r nonce deadline parent floor < "$L/token"
  rm "$L/token"
  [ "$nonce" = "$2" ]
  if [ "$1" = admit ]; then [ "$parent" = cold ]; else [ "$parent" != cold ]; fi
  read -r active prior < "$L/current"
  [ "$parent" = "$active" ]
  id=$(receiver_id "$floor")
  [ -n "$id" ] && [ "$id" = "$(cat "$L/id")" ] || exit 78
  within_grant "$(now)" "$prior" "$deadline"
  printf '%s %s %s\n' "$deadline" "$parent" "$nonce" > "$L/new-request"
  mv -fT "$L/new-request" "$L/request"
  until [ "$(cat "$L/current")" = "$nonce $deadline" ]; do
    within_grant "$(now)" "$prior" "$deadline"
    sleep 0.1
  done
  within_grant "$(now)" "$prior" "$deadline"
}
case "$1" in
  close) : > "$L/stop"; exit 0 ;;
  challenge | admit | renew)
    trap ': > "$L/stop"' EXIT
    # Concurrent, failed or interrupted operations require a cold restart.
    mkdir "$L/busy"
    [ ! -e "$L/stop" ]
    export PGCONNECT_TIMEOUT=2 PGOPTIONS='-c statement_timeout=2500'
    if [ "$1" = challenge ]; then challenge; else accept "$@"; fi
    rmdir "$L/busy"
    [ ! -e "$L/stop" ]
    if [ "$1" != challenge ]; then within_grant "$(now)" "$prior" "$deadline"; fi
    trap - EXIT
    exit 0 ;;
esac
`;
}
