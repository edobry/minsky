# Source this after setting $root to the script's private scratch directory.
# It installs the exit and signal traps that remove the database container and $root.
# The container itself is handled by throwaway-postgres.ts (mt#5819).
throwaway_lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/throwaway-postgres.ts"

# A client setting inherited from the caller must not redirect psql elsewhere.
unset PGHOSTADDR PGSERVICE PGSERVICEFILE

throwaway_cleanup() {
  # A second interrupt must not stop the removal half way.
  trap '' HUP INT TERM
  if bun --no-env-file "$throwaway_lib" stop "$root/container"; then
    rm -rf "$root"
  else
    # The handle is the only record of the container, so it stays for a retry.
    echo "Container not removed. Retry: bun $throwaway_lib stop $root/container" >&2
  fi
}
trap throwaway_cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# start_throwaway_postgres <purpose> <user>: sets $port on 127.0.0.1.
start_throwaway_postgres() {
  port=$(bun --no-env-file "$throwaway_lib" start "$root/container" "$1" "$2")
}
