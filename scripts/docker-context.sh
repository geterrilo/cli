#!/bin/sh
# Builds the Docker build context of docker/Dockerfile from the binaries of dist/:
#   sh scripts/docker-context.sh <dist directory> <context directory>
# Only the two Linux binaries and the Dockerfile go in: nothing else of the checkout (no .env, no
# source, no token) can end up in the image.
set -eu

dist=$1
context=$2

rm -rf "$context"
mkdir -p "$context/linux/amd64" "$context/linux/arm64"
cp "$dist/errilo-cli-linux-x64" "$context/linux/amd64/errilo-cli"
cp "$dist/errilo-cli-linux-arm64" "$context/linux/arm64/errilo-cli"
cp docker/Dockerfile "$context/Dockerfile"
echo "Docker context ready in $context"
