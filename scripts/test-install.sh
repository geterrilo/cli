#!/bin/sh
# Tests install/install.sh on Linux against a local copy of a release (dist/ after bun run build):
# install and version check, checksum mismatch, unsupported platform, directory not writable.
#
#   sh scripts/test-install.sh <expected version>

set -eu

version=$1
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

release="$work/release"
mkdir -p "$release"
cp "$root"/dist/errilo-cli-* "$root/dist/SHA256SUMS" "$release/" 2> /dev/null || {
  cp "$root"/dist/errilo-cli-* "$release/"
  (cd "$release" && sha256sum errilo-cli-* > SHA256SUMS)
}

failures=0
check() {
  if [ "$2" = ok ]; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi
}

# 1. Installs the version asked for, in INSTALL_DIR, and nothing else.
dir="$work/bin"
out=$(ERRILO_CLI_DOWNLOAD_URL="file://$release" ERRILO_CLI_VERSION="$version" INSTALL_DIR="$dir" sh "$root/install/install.sh" 2>&1) && status=0 || status=$?
if [ "$status" -eq 0 ] && [ "$("$dir/errilo-cli" --version)" = "errilo-cli $version" ] && [ "$(ls -A "$dir")" = errilo-cli ]; then
  check "installs errilo-cli $version and only it" ok
else
  check "installs errilo-cli $version and only it" fail
  echo "$out"
fi

# 2. A checksum mismatch installs nothing.
tampered="$work/tampered"
cp -R "$release" "$tampered"
printf 'x' >> "$tampered/errilo-cli-linux-x64"
dir="$work/bin-tampered"
out=$(ERRILO_CLI_DOWNLOAD_URL="file://$tampered" INSTALL_DIR="$dir" sh "$root/install/install.sh" 2>&1) && status=0 || status=$?
if [ "$status" -ne 0 ] && echo "$out" | grep -q 'checksum mismatch' && [ ! -e "$dir/errilo-cli" ]; then
  check 'a checksum mismatch installs nothing' ok
else
  check 'a checksum mismatch installs nothing' fail
  echo "$out"
fi

# 2b. A binary missing from SHA256SUMS installs nothing.
unlisted="$work/unlisted"
cp -R "$release" "$unlisted"
grep -v 'errilo-cli-linux-x64$' "$release/SHA256SUMS" > "$unlisted/SHA256SUMS" || true
dir="$work/bin-unlisted"
out=$(ERRILO_CLI_DOWNLOAD_URL="file://$unlisted" INSTALL_DIR="$dir" sh "$root/install/install.sh" 2>&1) && status=0 || status=$?
if [ "$status" -ne 0 ] && echo "$out" | grep -q 'not listed in SHA256SUMS' && [ ! -e "$dir/errilo-cli" ]; then
  check 'a binary missing from SHA256SUMS installs nothing' ok
else
  check 'a binary missing from SHA256SUMS installs nothing' fail
  echo "$out"
fi

# 3. An unsupported platform stops with a clear message.
fake="$work/fake-bin"
mkdir -p "$fake"
# shellcheck disable=SC2016 # the fake uname is written as is
printf '#!/bin/sh\nif [ "$1" = -s ]; then echo FreeBSD; else echo x86_64; fi\n' > "$fake/uname"
chmod 755 "$fake/uname"
out=$(PATH="$fake:$PATH" ERRILO_CLI_DOWNLOAD_URL="file://$release" INSTALL_DIR="$work/bin-bsd" sh "$root/install/install.sh" 2>&1) && status=0 || status=$?
if [ "$status" -ne 0 ] && echo "$out" | grep -q 'unsupported system: FreeBSD' && [ ! -e "$work/bin-bsd/errilo-cli" ]; then
  check 'an unsupported platform stops with a clear message' ok
else
  check 'an unsupported platform stops with a clear message' fail
  echo "$out"
fi

# 4. A directory that is not writable: an error that never runs sudo.
if [ "$(id -u)" -ne 0 ]; then
  locked="$work/locked"
  mkdir -p "$locked"
  chmod 555 "$locked"
  out=$(ERRILO_CLI_DOWNLOAD_URL="file://$release" INSTALL_DIR="$locked" sh "$root/install/install.sh" 2>&1) && status=0 || status=$?
  if [ "$status" -ne 0 ] && echo "$out" | grep -q 'never asks for sudo' && [ ! -e "$locked/errilo-cli" ]; then
    check 'a directory that is not writable fails without sudo' ok
  else
    check 'a directory that is not writable fails without sudo' fail
    echo "$out"
  fi
  chmod 755 "$locked"
fi

exit "$failures"
