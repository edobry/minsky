#!/usr/bin/env bash
# mt#5281 — copy one container image from a source registry to a mirror.
#
# usage: mirror-image.sh <source-ref> <dest-ref>
#   e.g. mirror-image.sh pgvector/pgvector:pg16 ghcr.io/edobry/minsky-ci-mirror/pgvector:pg16
#
# Why this exists: PR CI pulled its test database and its base image from
# Docker Hub, whose token endpoint started answering shared GitHub runners
# with `authentication required` and then `429 Too Many Requests`. Every job
# that needed an image failed, and no PR could merge. CI now pulls from a
# GHCR mirror; this script is what fills that mirror.
#
# The copy is registry-to-registry (`docker buildx imagetools create`), so no
# layers pass through the runner and a multi-platform index is copied whole.
#
# What it retries: ONLY the conditions in TRANSIENT_PATTERN, which are the
# source registry being rate-limited or briefly unreachable. Docker Hub
# reports its rate limit to anonymous clients as `authentication required`,
# or as `401 Unauthorized` from its own token endpoint (auth.docker.io) — an
# anonymous pull has no credentials to get wrong, so on that one host a 401 is
# the registry declining to serve, not a bad login. Both are in the set; the
# 401 is matched ONLY on auth.docker.io. Anything else — notably the mirror
# refusing the push (`denied`, `unauthorized`, a 401 from ghcr.io) — fails at
# once, because waiting cannot fix a missing permission.
#
# What it asserts: after the copy, the destination digest must equal the
# source digest. A copy that "succeeded" with a different digest would make
# the mirror a different image from the one a Dockerfile pins, so that is a
# failure, not a warning.
#
# Exit codes: 0 copied and verified; 2 usage; 3 digest mismatch; otherwise
# docker's own exit code from the last failed attempt.

set -uo pipefail

DOCKER_BIN="${DOCKER_BIN:-docker}"
MIRROR_ATTEMPTS="${MIRROR_ATTEMPTS:-6}"
MIRROR_RETRY_BASE_DELAY="${MIRROR_RETRY_BASE_DELAY:-15}"
MIRROR_RETRY_MAX_DELAY="${MIRROR_RETRY_MAX_DELAY:-120}"

TRANSIENT_PATTERN='429|Too Many Requests|toomanyrequests|authentication required|request to https://auth\.docker\.io/[^ ]*: 401|received unexpected HTTP status: 5[0-9][0-9]|unexpected status from [A-Z]+ request to [^ ]+: 5[0-9][0-9]|i/o timeout|TLS handshake timeout|connection reset by peer|(^|[^[:alnum:]_])EOF([^[:alnum:]_]|$)'

if [ "$#" -ne 2 ]; then
  echo "usage: $(basename "$0") <source-ref> <dest-ref>" >&2
  exit 2
fi

SOURCE_REF="$1"
DEST_REF="$2"

OUTPUT_FILE="$(mktemp)"
trap 'rm -f "$OUTPUT_FILE"' EXIT

# Runs one docker invocation with the retry policy above. Output goes to the
# log and to OUTPUT_FILE; stdout of the final successful attempt is left in
# OUTPUT_FILE for the caller to read.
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
      echo "::error::mt#5281: ${label} failed on all ${MIRROR_ATTEMPTS} attempts (exit ${rc}); the source registry did not recover within the retry budget."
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

# A source pinned by digest already states what the copy must produce, so the
# source registry is not asked again.
case "$SOURCE_REF" in
  *@sha256:*)
    expected_digest="${SOURCE_REF##*@}"
    ;;
  *)
    expected_digest="$(digest_of "$SOURCE_REF")" || exit $?
    ;;
esac

run_with_retry "copy of ${SOURCE_REF} to ${DEST_REF}" buildx imagetools create --tag "$DEST_REF" "$SOURCE_REF" || exit $?

actual_digest="$(digest_of "$DEST_REF")" || exit $?

if [ "$actual_digest" != "$expected_digest" ]; then
  echo "::error::mt#5281: ${DEST_REF} has digest ${actual_digest} but ${SOURCE_REF} is ${expected_digest}. The mirror is not the same image; refusing to report success."
  exit 3
fi

echo "mt#5281: mirrored ${SOURCE_REF} to ${DEST_REF} (${actual_digest})"
