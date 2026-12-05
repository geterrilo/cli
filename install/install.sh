#!/bin/sh
# Installs errilo-cli, the Errilo CLI: a standalone binary, no Node.js needed.
#
#   curl -fsSL https://github.com/geterrilo/cli/releases/latest/download/install.sh | sh
#
# Environment:
#   ERRILO_CLI_VERSION   version to install, e.g. 0.1.0 (default: the latest release)
#   INSTALL_DIR          where to put errilo-cli (default: /usr/local/bin if writable,
#                        else ~/.local/bin). Never uses sudo: run the script with sudo yourself
#                        to install in a directory that needs it.
#   ERRILO_CLI_DOWNLOAD_URL  base URL of the release files (default: GitHub Releases)
#
# The binary is installed only if its SHA-256 matches SHA256SUMS of the same release.

set -eu

REPO_URL="https://github.com/geterrilo/cli/releases"

fail() {
  printf 'errilo-cli install: %s\n' "$1" >&2
  exit 1
}

say() {
  printf '%s\n' "$1"
}

detect_target() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "unsupported system: $os. On Windows, use install.ps1 or npm (npm install -g @errilo/cli)." ;;
  esac
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "unsupported architecture: $arch (supported: x64, arm64)." ;;
  esac
  if [ "$os" = linux ] && is_musl; then
    fail "Linux with musl (Alpine) is not supported yet: use a glibc-based image (Debian, Ubuntu)."
  fi
  printf '%s-%s' "$os" "$arch"
}

is_musl() {
  if ls /lib/ld-musl-* > /dev/null 2>&1; then return 0; fi
  if command -v ldd > /dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; then return 0; fi
  return 1
}

download() {
  url=$1
  file=$2
  if command -v curl > /dev/null 2>&1; then
    curl -fsSL --proto '=https,file' --tlsv1.2 --retry 3 -o "$file" "$url" || fail "cannot download $url"
  elif command -v wget > /dev/null 2>&1; then
    wget -q -O "$file" "$url" || fail "cannot download $url"
  else
    fail "curl or wget is needed to download errilo-cli."
  fi
}

sha256_of() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum > /dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail "sha256sum or shasum is needed to check the download: nothing was installed."
  fi
}

choose_install_dir() {
  if [ -n "${INSTALL_DIR:-}" ]; then
    printf '%s' "$INSTALL_DIR"
  elif [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
    printf '%s' /usr/local/bin
  else
    printf '%s' "$HOME/.local/bin"
  fi
}

main() {
  target=$(detect_target)
  asset="errilo-cli-$target"
  version="${ERRILO_CLI_VERSION:-}"
  version="${version#v}"
  if [ -n "${ERRILO_CLI_DOWNLOAD_URL:-}" ]; then
    base="${ERRILO_CLI_DOWNLOAD_URL%/}"
  elif [ -n "$version" ]; then
    base="$REPO_URL/download/v$version"
  else
    base="$REPO_URL/latest/download"
  fi

  dir=$(choose_install_dir)
  mkdir -p "$dir" 2> /dev/null || true
  if [ ! -d "$dir" ] || [ ! -w "$dir" ]; then
    fail "cannot write to $dir. Choose another directory (INSTALL_DIR=\$HOME/.local/bin) or run this script with sudo yourself: it never asks for sudo."
  fi

  tmp=$(mktemp -d 2> /dev/null || mktemp -d -t errilo-cli)
  trap 'rm -rf "$tmp"' EXIT INT TERM

  say "Downloading $asset${version:+ $version}..."
  download "$base/$asset" "$tmp/$asset"
  download "$base/SHA256SUMS" "$tmp/SHA256SUMS"

  expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1; exit }' "$tmp/SHA256SUMS")
  [ -n "$expected" ] || fail "$asset is not listed in SHA256SUMS: nothing was installed."
  actual=$(sha256_of "$tmp/$asset")
  if [ "$actual" != "$expected" ]; then
    fail "checksum mismatch for $asset (expected $expected, got $actual): nothing was installed."
  fi

  chmod 755 "$tmp/$asset"
  # Copy next to the destination, then rename: the binary is replaced in one step.
  staged=$(mktemp "$dir/.errilo-cli.XXXXXX") || fail "cannot write to $dir"
  cp "$tmp/$asset" "$staged" || { rm -f "$staged"; fail "cannot write to $dir"; }
  chmod 755 "$staged"
  mv -f "$staged" "$dir/errilo-cli" || { rm -f "$staged"; fail "cannot write to $dir"; }

  installed=$("$dir/errilo-cli" --version 2> /dev/null || true)
  [ -n "$installed" ] || fail "errilo-cli was copied to $dir but does not run on this machine."
  if [ -n "$version" ] && [ "$installed" != "errilo-cli $version" ]; then
    fail "installed $installed instead of $version."
  fi
  say "Installed $installed in $dir/errilo-cli"
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say "Add $dir to your PATH to run errilo-cli." ;;
  esac
}

main "$@"
