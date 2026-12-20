#!/bin/sh
# Builds the two offline inputs the tutanota development profile mounts (agent/js_profiles.py, TUTANOTA_MOUNTS),
# from public sources and the pinned task image, and verifies every artifact against a recorded hash:
#   pilot/dev/esbuild-arm64     @esbuild/linux-arm64 0.17.15 (the image's own amd64 esbuild crashes under emulation)
#   pilot/dev/tutanota-native/  better-sqlite3 and keytar addons, compiled by the image's own test build
# Needs curl, shasum, tar, base64 and Docker with the image already pulled; it never pulls. The image build runs with
# the network off and the Node v18.20.8 headers from nodejs.org mounted, because node-gyp would otherwise download them.
# Run from evals/:  sh hard51/tutanota-inputs.sh
set -eu
cd "$(dirname "$0")/.."
IMG=ghcr.io/scaleapi/swe-bench_pro-v2:instance_tutao__tutanota-f373ac3808deefce8183dad8d16729839cc330c1-v2939aa9f4356f0dc9f523ee5ce19d09e08ab979b
HEADERS_SHA256=10ef9e563840b5be0f291a114afb726523178ee5f51d23bf532d28f22c23bce9
ESBUILD_SHA512=T0MVnYw9KT6b83/SqyznTs/3Jg2ODWrZfNccg11XjDehIved2oQfrX/wVuev9N936BpMRaTR9I1J0tdGgUgpJA==
ESBUILD_SHA256=a4b8293dd4d8f6695521db082ae66f2405c74772098514ed0be742bb2ca98dd1
SQLITE_SHA256=9ad60a22044271ee6c4dfe77ca0cdea03f39de345788fcb2ce70899d33f34bfa
ADDON2_SHA256=d179a81d26c2416a10de1b56ba773c644aa3b11f8f56fdfa88a9313a3b6853ca

check() { # check FILE SHA256
  got=$(shasum -a 256 "$1" | cut -d' ' -f1)
  [ "$got" = "$2" ] || { echo "sha256 mismatch for $1: $got, expected $2" >&2; exit 1; }
  echo "ok $1"
}
docker image inspect "$IMG" >/dev/null 2>&1 || { echo "Pull $IMG first" >&2; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p pilot/dev

# Node headers for node-gyp, version-matched to the image's Node.
curl -fsSL -o "$tmp/headers.tgz" https://nodejs.org/download/release/v18.20.8/node-v18.20.8-headers.tar.gz
check "$tmp/headers.tgz" "$HEADERS_SHA256"
rm -rf pilot/dev/node-headers && mkdir -p pilot/dev/node-headers
tar -xzf "$tmp/headers.tgz" -C pilot/dev/node-headers

# esbuild for linux-arm64, at the version the image's package lock installs. The registry's sha512 integrity is checked
# on the tarball, then the binary's own sha256.
curl -fsSL -o "$tmp/esbuild.tgz" https://registry.npmjs.org/@esbuild/linux-arm64/-/linux-arm64-0.17.15.tgz
got=$(shasum -a 512 "$tmp/esbuild.tgz" | cut -d' ' -f1 | xxd -r -p | base64)
[ "$got" = "$ESBUILD_SHA512" ] || { echo "sha512 integrity mismatch for the esbuild tarball" >&2; exit 1; }
tar -xzf "$tmp/esbuild.tgz" -C "$tmp" package/bin/esbuild
cp "$tmp/package/bin/esbuild" pilot/dev/esbuild-arm64 && chmod 755 pilot/dev/esbuild-arm64
check pilot/dev/esbuild-arm64 "$ESBUILD_SHA256"

# The image's test build compiles both addons into test/native-cache/node before it bundles anything. Its exit status is
# not used: only the two cached addons are kept, and their hashes decide.
rm -rf pilot/dev/tutanota-native && mkdir -p pilot/dev/tutanota-native
docker run --rm --pull never --platform linux/amd64 --network none --memory 5g --cpus 2 \
  -v "$PWD/pilot/dev/node-headers/node-v18.20.8:/opt/node-headers:ro" \
  -v "$PWD/pilot/dev/esbuild-arm64:/opt/esbuild:ro" \
  -v "$PWD/pilot/dev/tutanota-native:/out" \
  -e npm_config_nodedir=/opt/node-headers -e ESBUILD_BINARY_PATH=/opt/esbuild -e CI=true -e TZ=UTC -e NODE_ENV=test \
  --entrypoint sh "$IMG" -c 'cd /app/test && { node test >/dev/null 2>&1 || true; } && cp native-cache/node/better-sqlite3-7.5.0-linux.node native-cache/node/keytar-7.7.0-linux.node /out/'
check pilot/dev/tutanota-native/better-sqlite3-7.5.0-linux.node "$SQLITE_SHA256"
check pilot/dev/tutanota-native/keytar-7.7.0-linux.node "$ADDON2_SHA256"
