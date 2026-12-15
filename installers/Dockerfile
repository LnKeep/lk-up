# syntax=docker/dockerfile:1
# LineKeeper Up — multi-stage Docker build (plan 5.3).
#
# CI-only, per CLAUDE.md's "Installers (track F) and CI (track A)" contract:
#   docker/build-push-action with file: installers/Dockerfile, context: .,
#   platforms: linux/amd64,linux/arm64, push: false
# There is no Docker on the developer machine; the image is built (never pushed) by the
# CI workflow on every push and by the tag workflow. The root .dockerignore trims the context.

########################################
# Stage 1 — build the web bundle and the server binary with Bun
########################################
# The build stage always runs on the build platform: Bun cross-compiles for TARGETARCH, so nothing
# has to run under QEMU emulation.
FROM --platform=$BUILDPLATFORM oven/bun:1.3 AS build
WORKDIR /repo

# buildx sets TARGETARCH per target platform ("amd64" / "arm64" — Go/Docker
# naming); map it to Bun's own `--target bun-linux-<arch>` naming (plan 5.3 /
# CLAUDE.md: compiled binaries are named apps/server/dist/lkup-server-<target>).
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) BUN_ARCH=x64 ;; \
      arm64) BUN_ARCH=arm64 ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    echo "${BUN_ARCH}" > /tmp/bun_arch

COPY . .
# --ignore-scripts: better-sqlite3 (the Node-only fallback driver and test dependency) would try to
# compile its native addon with node-gyp here; the compiled server uses bun:sqlite and never loads it.
RUN bun install --frozen-lockfile --ignore-scripts
RUN bun run build:web
RUN bun run build:server -- --target "bun-linux-$(cat /tmp/bun_arch)"
RUN mkdir -p /out \
    && cp "apps/server/dist/lkup-server-bun-linux-$(cat /tmp/bun_arch)" /out/lkup

########################################
# Stage 2 — minimal runtime image
########################################
FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Dedicated non-root user; /data is LKUP_DATA_DIR, owned by that user so the
# server can write lkup.db / blobs / ca.crt etc. under the mounted volume.
RUN useradd --system --no-create-home --shell /usr/sbin/nologin lkup \
    && mkdir -p /data \
    && chown lkup:lkup /data

COPY --from=build /out/lkup /usr/local/bin/lkup
RUN chmod 0755 /usr/local/bin/lkup

ENV LKUP_DATA_DIR=/data
VOLUME /data
EXPOSE 8420
USER lkup

ENTRYPOINT ["lkup"]
CMD ["serve"]
