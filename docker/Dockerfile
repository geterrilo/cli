# errilo-cli in an image, for CI pipelines that prefer one:
#   docker run --rm -v "$PWD:/work" ghcr.io/geterrilo/cli sourcemap upload dist
#
# Built from the context of scripts/docker-context.sh: `linux/amd64/errilo-cli` and
# `linux/arm64/errilo-cli`, the binaries of the release (already checked by the build job). No RUN:
# nothing is executed during the build, and the arm64 image needs no emulation.
#
# distroless/cc: the C library the Bun binary links to, CA certificates, no shell, no package
# manager. Pinned by digest; Dependabot or a maintainer updates it.
FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f

ARG TARGETPLATFORM
COPY --chmod=755 ${TARGETPLATFORM}/errilo-cli /usr/local/bin/errilo-cli

# The user `nonroot` of distroless, by id so that `runAsNonRoot` can check it.
USER 65532:65532
WORKDIR /work

LABEL org.opencontainers.image.source="https://github.com/geterrilo/cli" \
      org.opencontainers.image.description="Errilo CLI: a drop-in replacement for Sentry CLI, plus commands Sentry does not have." \
      org.opencontainers.image.licenses="MIT"

ENTRYPOINT ["/usr/local/bin/errilo-cli"]
