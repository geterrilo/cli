#!/bin/sh
# Tests errilo-cli on Alpine (musl) with Docker, from the binaries of dist/ and the npm packages of
# npm-dist/ (bun run build, then bun scripts/npm-packages.ts), on x64:
#
# 1. the musl binary runs on Alpine (--version, --help, sourcemap inject) and the glibc one does not;
# 2. install.sh installs the musl binary on Alpine, checked against SHA256SUMS
#    (scripts/test-install.sh musl), and installs nothing when the binary cannot start;
# 3. npm picks the package of the libc, from the four Linux packages: musl on node:26-alpine,
#    glibc on node:26-slim and node:18-slim (the oldest Node.js of the README), and errilo-cli
#    --version runs in each;
# 4. glibc with the musl package installed still gets the glibc binary (scripts/test-install.sh glibc).
#
#   sh scripts/test-alpine.sh <expected version> <dist directory> <npm-dist directory>
#
# The directories are absolute paths (with Git Bash on Windows, run with MSYS_NO_PATHCONV=1).
# Images are pinned by digest, like the Docker base image.

set -eu

version=$1
dist=$2
npm_dist=$3
root=$(cd "$(dirname "$0")/.." && pwd)

alpine=alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
node_alpine=node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e
node_slim=node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
node_oldest=node:18-slim@sha256:f9ab18e354e6855ae56ef2b290dd225c1e51a564f87584b9bd21dd651838830e
debian=debian:13-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

# Pulled first: the progress of a pull goes to stderr and would end up in the output of a check.
for image in "$alpine" "$node_alpine" "$node_slim" "$node_oldest" "$debian"; do
  docker pull --quiet "$image" > /dev/null
done

failures=0
check() {
  if [ "$2" = ok ]; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi
}

# 1. The musl binary runs on Alpine (with libstdc++, which the Bun runtime needs: node:*-alpine
# has it, the plain alpine image does not); the glibc binary does not.
alpine_run() {
  docker run --rm -v "$dist:/dist:ro" -v "$root/test/fixtures:/fixtures:ro" "$alpine" \
    sh -c "apk add --no-cache libstdc++ > /dev/null 2>&1 && $1"
}
out=$(alpine_run '/dist/errilo-cli-linux-x64-musl --version' 2>&1) || out="failed: $out"
if [ "$out" = "errilo-cli $version" ]; then
  check "the musl binary prints its version on Alpine" ok
else
  check "the musl binary prints its version on Alpine" fail
  echo "$out"
fi
if alpine_run '/dist/errilo-cli-linux-x64-musl --help' 2>&1 | grep -q sourcemap; then
  check "the musl binary lists its commands on Alpine" ok
else
  check "the musl binary lists its commands on Alpine" fail
fi
# A real command, without network: sourcemap inject on a copy of a Vite bundle.
if alpine_run 'cp -R /fixtures/vite /tmp/vite && /dist/errilo-cli-linux-x64-musl sourcemap inject /tmp/vite > /dev/null && grep -q "debugId=" /tmp/vite/assets/*.js'; then
  check "the musl binary injects debug IDs on Alpine" ok
else
  check "the musl binary injects debug IDs on Alpine" fail
fi
if alpine_run '/dist/errilo-cli-linux-x64 --version' > /dev/null 2>&1; then
  check "the glibc binary does not run on Alpine" fail
else
  check "the glibc binary does not run on Alpine" ok
fi

# 2. install.sh on Alpine (curl for the file:// download, a busybox wget cannot read it).
if docker run --rm -v "$dist:/work/dist:ro" -v "$root/install:/work/install:ro" -v "$root/scripts:/work/scripts:ro" \
  -w /work "$alpine" sh -c "apk add --no-cache curl libstdc++ > /dev/null && sh scripts/test-install.sh '$version' musl"; then
  check "install.sh and its tests on Alpine" ok
else
  check "install.sh and its tests on Alpine" fail
fi

# 2b. Without libstdc++ the musl binary cannot start: install.sh installs nothing and says why.
out=$(docker run --rm -v "$dist:/dist:ro" -v "$root/install:/install:ro" "$alpine" sh -c '
  apk add --no-cache curl > /dev/null
  mkdir /release
  cp /dist/errilo-cli-* /release/
  (cd /release && sha256sum errilo-cli-* > SHA256SUMS)
  status=0
  ERRILO_CLI_DOWNLOAD_URL=file:///release INSTALL_DIR=/tmp/bin sh /install/install.sh 2>&1 || status=$?
  echo "status=$status"
  if [ -e /tmp/bin/errilo-cli ]; then echo "installed=yes"; else echo "installed=no"; fi
' 2>&1)
if echo "$out" | grep -q 'status=1' && echo "$out" | grep -q 'libstdc++' && echo "$out" | grep -q 'installed=no'; then
  check "install.sh installs nothing when libstdc++ is missing, and names it" ok
else
  check "install.sh installs nothing when libstdc++ is missing, and names it" fail
  echo "$out"
fi

# 3. npm install of @errilo/cli with the four Linux packages: npm itself picks the one of the libc
# (os, cpu, libc), without a registry the optional dependencies point at the local tarballs (the
# darwin and windows packages are left out). On musl only the musl package is installed, on glibc
# only the glibc one, and errilo-cli --version runs.
npm_libc() {
  if docker run --rm -v "$npm_dist:/npm-dist:ro" "$1" sh -c '
    set -eu
    mkdir /tmp/pack /tmp/app
    cp -R /npm-dist/cli /tmp/pack/
    cd /tmp/pack
    for p in linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl; do
      (cd /npm-dist/cli-$p && npm pack --silent --pack-destination /tmp/pack > /dev/null)
    done
    node -e "
      const fs = require(\"fs\");
      const manifest = JSON.parse(fs.readFileSync(\"cli/package.json\", \"utf8\"));
      manifest.optionalDependencies = {};
      for (const p of [\"linux-x64\", \"linux-arm64\", \"linux-x64-musl\", \"linux-arm64-musl\"]) {
        const file = fs.readdirSync(\"/tmp/pack\").find((f) => f === \"errilo-cli-\" + p + \"-\" + process.argv[1] + \".tgz\");
        manifest.optionalDependencies[\"@errilo/cli-\" + p] = \"file:/tmp/pack/\" + file;
      }
      fs.writeFileSync(\"cli/package.json\", JSON.stringify(manifest, null, 2));
    " "'"$version"'"
    cd /tmp/app
    npm init -y > /dev/null
    npm install --no-audit --no-fund --install-links /tmp/pack/cli > /dev/null
    test -d node_modules/@errilo/cli-linux-x64'"$2"'
    test ! -e node_modules/@errilo/cli-linux-x64'"$3"'
    test ! -e node_modules/@errilo/cli-linux-arm64'"$2"'
    test ! -e node_modules/@errilo/cli-linux-arm64'"$3"'
    test "$(npx --no-install errilo-cli --version)" = "errilo-cli '"$version"'"
  '; then
    check "npm install on $4 installs only the $5 package, errilo-cli --version runs" ok
  else
    check "npm install on $4 installs only the $5 package, errilo-cli --version runs" fail
  fi
}
# Arguments: image, suffix of the package that must be installed, suffix of the one that must not.
npm_libc "$node_alpine" -musl "" node:26-alpine musl
npm_libc "$node_slim" "" -musl node:26-slim glibc
npm_libc "$node_oldest" "" -musl node:18-slim glibc

# 4. glibc with the musl package installed (/lib/ld-musl-* exists): install.sh still installs the
# glibc binary, never the musl one (test-install.sh glibc: install, checksum cases, cmp).
if docker run --rm -v "$dist:/work/dist:ro" -v "$root/install:/work/install:ro" -v "$root/scripts:/work/scripts:ro"   -w /work "$debian" sh -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq > /dev/null
  apt-get install -y -qq musl curl ca-certificates > /dev/null
  ls /lib/ld-musl-* > /dev/null
  sh scripts/test-install.sh '"'$version'"' glibc
'; then
  check "glibc with the musl package installed gets the glibc binary" ok
else
  check "glibc with the musl package installed gets the glibc binary" fail
fi

exit "$failures"
