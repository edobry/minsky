#!/usr/bin/env bash
# mt#5281 — `docker buildx build` with the bun base image taken from the GHCR
# mirror instead of Docker Hub.
#
# usage: docker-build-with-mirrored-base.sh <dockerfile> [docker buildx build args...]
#   e.g. docker-build-with-mirrored-base.sh services/reviewer/Dockerfile --tag smoke:1 .
#
# The Dockerfiles pin their base as `FROM oven/bun:<tag>@sha256:<digest>`. This
# script leaves them alone and passes BuildKit a named build context for each
# such reference:
#
#   --build-context "oven/bun:<tag>@sha256:<digest>=docker-image://<mirror>@sha256:<digest>"
#
# BuildKit matches the key against the FROM reference, so the key is read out
# of the Dockerfile rather than restated here. Because the mirror is addressed
# by the SAME digest, the build gets byte-identical base content; only the
# registry it comes from changes. Local builds and anything else that runs
# plain `docker build` keep using the Dockerfile's own reference.
#
# This script only READS the mirror. Filling it is mirror-ci-images.yml's job,
# which runs from `main` only — so a pull-request build never needs, and is
# never given, any package permission.
#
# If a pinned digest is not in the mirror (a base-image bump that has not
# reached `main` yet, or the mirror being unreachable), the build runs WITHOUT
# the override for that reference and says so. That is the pre-mirror
# behaviour: it can fail the way CI used to when Docker Hub refuses the pull,
# but it never produces a different image.
#
# A reference with no digest is never redirected: without a digest there is no
# way to hold the mirror to the same content.
#
# The mirror package is public, so no registry login is needed to read it.

set -uo pipefail

DOCKER_BIN="${DOCKER_BIN:-docker}"
BUN_MIRROR_REPOSITORY="${BUN_MIRROR_REPOSITORY:-ghcr.io/edobry/minsky-ci-mirror/bun}"
BUN_BASE_REFS_SCRIPT="$(dirname "$0")/bun-base-refs.sh"

if [ "$#" -lt 1 ]; then
  echo "usage: $(basename "$0") <dockerfile> [docker buildx build args...]" >&2
  exit 2
fi

DOCKERFILE="$1"
shift

base_refs="$("$BUN_BASE_REFS_SCRIPT" "$DOCKERFILE")" || exit $?

overrides=()

for ref in $base_refs; do
  case "$ref" in
    *@sha256:*) ;;
    *)
      echo "mt#5281: ${ref} is not pinned by digest — building it from its own registry."
      continue
      ;;
  esac

  mirror_ref="${BUN_MIRROR_REPOSITORY}@${ref##*@}"

  if "$DOCKER_BIN" buildx imagetools inspect "$mirror_ref" > /dev/null 2>&1; then
    echo "mt#5281: base ${ref} will be pulled from ${mirror_ref}"
    overrides+=(--build-context "${ref}=docker-image://${mirror_ref}")
  else
    echo "::warning::mt#5281: ${mirror_ref} is not readable — building ${ref} from its own registry (the pre-mirror behaviour). mirror-ci-images.yml fills the mirror from main."
  fi
done

# `${overrides[@]+…}` keeps an empty array from tripping `set -u` on bash 3.
exec "$DOCKER_BIN" buildx build ${overrides[@]+"${overrides[@]}"} --file "$DOCKERFILE" "$@"
