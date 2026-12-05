#!/bin/sh
# Builds the amd64 image from a context of scripts/docker-context.sh and checks it:
#   sh scripts/test-docker.sh <context directory> <expected version>
# The image prints the version, runs as a non-root user, works in /work, and holds nothing but the
# base image and the binary.
set -eu

context=$1
version=$2
image=errilo-cli:test

# The arm64 image is not run here (no emulation): each binary of the context is checked to be an
# ELF of its architecture (e_machine at offset 18: 0x3e x86-64, 0xb7 AArch64).
machine() {
  od -An -tx1 -j18 -N1 "$context/linux/$1/errilo-cli" | tr -d ' \n'
}
for pair in amd64:3e arm64:b7; do
  arch=${pair%%:*}
  expected=${pair#*:}
  if [ "$(machine "$arch")" != "$expected" ]; then
    echo "FAIL linux/$arch/errilo-cli is not a $arch binary"
    exit 1
  fi
done
echo "ok   linux/amd64 and linux/arm64 binaries of their architecture"

docker build --quiet --platform linux/amd64 --tag "$image" "$context" > /dev/null

printed=$(docker run --rm "$image" --version)
if [ "$printed" != "errilo-cli $version" ]; then
  echo "FAIL --version printed '$printed', expected 'errilo-cli $version'"
  exit 1
fi
echo "ok   --version: $printed"

user=$(docker image inspect --format '{{.Config.User}}' "$image")
if [ "$user" != "65532:65532" ]; then
  echo "FAIL the image runs as '$user', expected 65532:65532 (non-root)"
  exit 1
fi
echo "ok   runs as $user (non-root)"

workdir=$(docker image inspect --format '{{.Config.WorkingDir}}' "$image")
if [ "$workdir" != "/work" ]; then
  echo "FAIL working directory '$workdir', expected /work"
  exit 1
fi
echo "ok   working directory /work"

# The layers of the base image, then two: the binary and the empty /work directory.
base=$(sed -n 's/^FROM \([^ ]*\).*/\1/p' "$context/Dockerfile")
docker pull --quiet --platform linux/amd64 "$base" > /dev/null
base_layers=$(docker image inspect --format '{{len .RootFS.Layers}}' "$base")
layers=$(docker image inspect --format '{{len .RootFS.Layers}}' "$image")
if [ "$layers" != "$((base_layers + 2))" ]; then
  echo "FAIL $layers layers, expected the $base_layers of the base image, the binary and /work"
  exit 1
fi
echo "ok   layers added: the binary and /work"

# A command that writes in the mounted directory, as the README says: with the user of the host.
directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
mkdir "$directory/dist"
printf 'console.log(1)\n//# sourceMappingURL=app.js.map\n' > "$directory/dist/app.js"
printf '{"version":3,"sources":["app.ts"],"names":[],"mappings":"AAAA"}' > "$directory/dist/app.js.map"
docker run --rm --user "$(id -u):$(id -g)" -v "$directory:/work" "$image" sourcemap inject dist > /dev/null
if ! grep -q 'debugId=' "$directory/dist/app.js"; then
  echo "FAIL sourcemap inject did not write in the mounted /work"
  exit 1
fi
echo "ok   sourcemap inject writes in the mounted /work"
