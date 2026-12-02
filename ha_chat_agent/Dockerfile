# Pinned by digest (multi-arch index). Update procedure: docs/UPGRADING.md (M8).
ARG BUILD_FROM=ghcr.io/home-assistant/base-debian:trixie-2026.11.1@sha256:a7e1db1748f4b3c2d5c01d680f5f85ab32bfd3a0d320d1a9647e6a74e049ed9e
ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
# Production dependencies only. The web UI is prebuilt (web/dist) because
# Vite needs WebAssembly SIMD, which older virtual CPUs (e.g. Proxmox kvm64)
# do not provide. --ignore-scripts: no install-time scripts from dependencies.
# Optional deps stay enabled so npm installs the official Codex native binary
# for this build platform (static musl: linux-x64 or linux-arm64).
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && ls node_modules/@openai/ | grep -E '^codex-linux-(x64|arm64)$'
COPY server ./server
COPY web/dist ./web/dist
RUN test -f web/dist/index.html

FROM ${NODE_IMAGE} AS node

FROM ${BUILD_FROM}
# Layers are ordered from least to most frequently changing so that an
# app version bump only rebuilds the last few small layers: system packages
# and node_modules stay cached. Build args come last for the same reason.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libatomic1 libgcc-s1 libstdc++6 ffmpeg \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /app/bin \
 && cp /bin/cat /app/bin/hca-probe
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/package.json ./package.json
COPY rootfs /
RUN chmod 0755 /etc/s6-overlay/scripts/* /etc/s6-overlay/s6-rc.d/*/run /etc/s6-overlay/s6-rc.d/*/finish 2>/dev/null || true
COPY --from=build /src/web/dist ./web/dist
COPY --from=build /src/server ./server
ENV DISABLE_AUTOUPDATER=1 \
    NODE_ENV=production
ARG BUILD_VERSION=0.7.0
ARG BUILD_ARCH=amd64
LABEL io.hass.version="${BUILD_VERSION}" \
      io.hass.type="app" \
      io.hass.arch="${BUILD_ARCH}"
