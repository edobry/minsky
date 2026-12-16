#!/usr/bin/env bash
# mt#5281 — copy one container image from a source registry to a mirror.
#
# usage: mirror-image.sh <source-ref> <dest-ref>
#   e.g. mirror-image.sh pgvector/pgvector:pg16 ghcr.io/edobry/minsky-ci-mirror/pgvector:pg16
#
# Why this exists: PR CI pulled its test database and its base image from
# Docker Hub, whose token endpoint started refusing shared GitHub runners
# (`401 Unauthorized`, then `429 Too Many Requests`, from auth.docker.io).
# Every job that needed an image failed, and no PR could merge. CI now pulls
# from a GHCR mirror; this script is what fills that mirror.
#
# The copy is registry-to-registry (`docker buildx imagetools create`), so no
# layers pass through the runner and a multi-platform index is copied whole.
#
# Order of operations — the destination tag is what CI jobs pull, so it is
# only ever moved to a digest that has already been checked:
#   1. Resolve the digest the source currently has (or take it from the ref,
#      if the source is pinned).
#   2. Copy THAT digest (never the mutable tag, which could move between
#      steps) to a staging tag in the destination repository.
#   3. Verify the staging tag has exactly that digest. A copy that changed the
#      digest — for example by re-wrapping the manifest — stops here, exit 3,
#      with the destination tag untouched.
#   4. Point the destination tag at the verified digest (a copy inside the
#      destination registry), and verify once more.
#
# What it retries: ONLY the conditions in TRANSIENT_PATTERN, which are a
# registry being rate-limited or briefly unreachable. The one authentication
# shape in the set is `401` from auth.docker.io: an anonymous pull has no
# credentials to get wrong, so on that host a 401 is Docker Hub declining to
# serve. Every other authentication or permission failure (`denied`,
# `unauthorized`, `authentication required`, a 401 from the mirror) fails at
# once, because waiting cannot fix a missing permission.
#
# Exit codes: 0 copied and verified; 2 usage; 3 digest mismatch; otherwise
# docker's own exit code from the last failed attempt.

set -uo pipefail

DOCKER_BIN="${DOCKER_BIN:-docker}"
MIRROR_ATTEMPTS="${MIRROR_ATTEMPTS:-6}"
MIRROR_RETRY_BASE_DELAY="${MIRROR_RETRY_BASE_DELAY:-15}"
MIRROR_RETRY_MAX_DELAY="${MIRROR_RETRY_MAX_DELAY:-120}"

TRANSIENT_PATTERN='429|Too Many Requests|toomanyrequests|request to https://auth\.docker\.io/[^ ]*: 401|received unexpected HTTP status: 5[0-9][0-9]|unexpected status from [A-Z]+ request to [^ ]+: 5[0-9][0-9]|i/o timeout|TLS handshake timeout|connection reset by peer|(^|[^[:alnum:]_])EOF([^[:alnum:]_]|$)'

if [ "$#" -ne 2 ]; then
  echo "usage: $(basename "$0") <source-ref> <dest-ref>" >&2
  exit 2
fi

SOURCE_REF="$1"
DEST_REF="$2"

OUTPUT_FILE="$(mktemp)"
trap 'rm -f "$OUTPUT_FILE"' EXIT

# Prints a ref's repository: the ref with any digest and any tag removed. A
# colon is a tag separator only in the last path segment (`host:5000/name` has
# a port, not a tag).
repository_of() {
  local ref="${1%%@*}"
  local last_segment="${ref##*/}"
  case "$last_segment" in
    *:*) echo "${ref%:*}" ;;
    *) echo "$ref" ;;
  esac
}

# Runs one docker invocation with the retry policy above. The command's
# output is left in OUTPUT_FILE; log lines go to stdout.
run_with_retry() {
  local label="$1"
  shift
  local attempt=1
  local rc
  local delay
  while : ; do
    "$DOCKER_BIN" "$@" > "$OUTPUT_FILE" 2>&1
    rc=$?
    if [ "$rc" -eq 0 ]; then
      return 0
    fi
    cat "$OUTPUT_FILE"
    if ! grep -Eqi "$TRANSIENT_PATTERN" "$OUTPUT_FILE"; then
      echo "::error::mt#5281: ${label} failed on attempt ${attempt}/${MIRROR_ATTEMPTS} with a NON-transient error (exit ${rc}) — not retrying."
      return "$rc"
    fi
    if [ "$attempt" -ge "$MIRROR_ATTEMPTS" ]; then
      echo "::error::mt#5281: ${label} failed on all ${MIRROR_ATTEMPTS} attempts (exit ${rc}); the registry did not recover within the retry budget."
      return "$rc"
    fi
    delay=$(( MIRROR_RETRY_BASE_DELAY * (2 ** (attempt - 1)) ))
    if [ "$delay" -gt "$MIRROR_RETRY_MAX_DELAY" ]; then
      delay="$MIRROR_RETRY_MAX_DELAY"
    fi
    echo "mt#5281: ${label} hit a transient registry error on attempt ${attempt}/${MIRROR_ATTEMPTS} — retrying in ${delay}s"
    sleep "$delay"
    attempt=$(( attempt + 1 ))
  done
}

# Prints the manifest digest of a ref on stdout, or returns non-zero.
digest_of() {
  local ref="$1"
  # The retry log lines go to stderr: this function's stdout is captured by
  # the caller and must carry the digest and nothing else.
  run_with_retry "digest lookup of ${ref}" buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' >&2 || return $?
  tr -d '[:space:]' < "$OUTPUT_FILE"
}

# Fails with exit 3 unless the ref has the expected digest.
require_digest() {
  local ref="$1"
  local actual
  actual="$(digest_of "$ref")" || return $?
  if [ "$actual" != "$expected_digest" ]; then
    echo "::error::mt#5281: ${ref} has digest ${actual} but ${SOURCE_REF} is ${expected_digest}. The copy is not the same image; refusing to continue."
    return 3
  fi
}

case "$SOURCE_REF" in
  *@sha256:*)
    expected_digest="${SOURCE_REF##*@}"
    ;;
  *)
    expected_digest="$(digest_of "$SOURCE_REF")" || exit $?
    ;;
esac

source_by_digest="$(repository_of "$SOURCE_REF")@${expected_digest}"
dest_repository="$(repository_of "$DEST_REF")"
digest_hex="${expected_digest#sha256:}"
staging_ref="${dest_repository}:mirror-staging-${digest_hex:0:12}"

run_with_retry "copy of ${source_by_digest} to ${staging_ref}" buildx imagetools create --tag "$staging_ref" "$source_by_digest" || exit $?

require_digest "$staging_ref" || exit $?

run_with_retry "promotion of ${expected_digest} to ${DEST_REF}" buildx imagetools create --tag "$DEST_REF" "${dest_repository}@${expected_digest}" || exit $?

require_digest "$DEST_REF" || exit $?

echo "mt#5281: mirrored ${SOURCE_REF} to ${DEST_REF} (${expected_digest})"
