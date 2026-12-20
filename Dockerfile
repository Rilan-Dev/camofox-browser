# Trixie (glibc 2.41), not bookworm (2.36): better-sqlite3 ships an arm64 prebuild
# linked against GLIBC_2.38, so on bookworm it loads and then dies at runtime with
# "version `GLIBC_2.38' not found" the first time a tab is opened. amd64 is
# unaffected because that prebuild targets an older glibc.
FROM node:22-trixie-slim AS browser-build

# Pinned Camoufox version for reproducible builds
# Update these when upgrading Camoufox
ARG CAMOUFOX_VERSION=152.0.4
ARG CAMOUFOX_RELEASE=beta.28
# Published GitHub release asset digests; update together with version/release.
ARG CAMOUFOX_SHA256_AMD64=924f3109ccd6d47cd6a0384d67a345fadf975d48b6319f8dbbd5954c588982bd
ARG CAMOUFOX_SHA256_ARM64=3a105a2fc929e80a79b4b7fce2c93ed62c4fb2c877f3c1ed2a5d66a1c4fe968f
ARG TARGETARCH
ARG YT_DLP_VERSION=2026.08.19
ARG YT_DLP_SHA256_AMD64=1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6
ARG YT_DLP_SHA256_ARM64=b16e4dab368a816cd05d477d698a605a6ae87ccee1c8ffd38fa21d7254141fcc

# Install dependencies for Camoufox (Firefox-based)
RUN apt-get update && apt-get install -y \
    # Firefox dependencies
    libgtk-3-0 \
    libdbus-glib-1-2 \
    libxt6 \
    libasound2 \
    libx11-xcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
    # Mesa OpenGL/EGL for WebGL support (software rendering via llvmpipe)
    # Without these, Firefox cannot create WebGL contexts -- a major bot detection signal
    # libegl1 -- named libegl1-mesa on bookworm, dropped in trixie
    libegl1 \
    libgl1-mesa-dri \
    libgbm1 \
    # Xvfb virtual display -- runs Camoufox as if on a real desktop (better anti-detection)
    xvfb \
    # Fonts
    fonts-liberation \
    fonts-noto-color-emoji \
    fontconfig \
    # Utils
    ca-certificates \
    curl \
    unzip \
    # yt-dlp runtime dependency
    python3-minimal \
    && rm -rf /var/lib/apt/lists/*

# Cache the digest-pinned release archive independently from image layers.
# An interrupted download can resume on this builder; no cached bytes are
# extracted until the complete archive matches the reviewed release digest.
COPY scripts/fetch-release-archive.sh /tmp/fetch-release-archive.sh
RUN --mount=type=cache,id=camofox-release-archives,target=/var/cache/camofox,sharing=locked \
    set -eux; case "${TARGETARCH}" in \
      amd64) CAMOUFOX_ARCH="x86_64"; CAMOUFOX_SHA256="$CAMOUFOX_SHA256_AMD64" ;; \
      arm64) CAMOUFOX_ARCH="arm64"; CAMOUFOX_SHA256="$CAMOUFOX_SHA256_ARM64" ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && mkdir -p /root/.cache/camoufox \
    && sh /tmp/fetch-release-archive.sh "https://github.com/daijro/camoufox/releases/download/v${CAMOUFOX_VERSION}-${CAMOUFOX_RELEASE}/camoufox-${CAMOUFOX_VERSION}-${CAMOUFOX_RELEASE}-lin.${CAMOUFOX_ARCH}.zip" "$CAMOUFOX_SHA256" /var/cache/camofox \
    && archive="/var/cache/camofox/$CAMOUFOX_SHA256.zip" \
    && printf '%s  %s\n' "$CAMOUFOX_SHA256" "$archive" | sha256sum -c - \
    && (unzip -q "$archive" -d /root/.cache/camoufox || test "$?" -eq 1) \
    && rm -f /tmp/fetch-release-archive.sh \
    && chmod -R 755 /root/.cache/camoufox \
    && echo "{\"version\":\"${CAMOUFOX_VERSION}\",\"release\":\"${CAMOUFOX_RELEASE}\"}" > /root/.cache/camoufox/version.json \
    && test -f /root/.cache/camoufox/camoufox-bin && echo "Camoufox installed successfully"

# yt-dlp is installed and verified by the enabled YouTube plugin hook below.

WORKDIR /app

# npm runs the package's postinstall lifecycle hook from /app. The hook is
# committed with the browser source, so it must exist before npm ci.
# camoufox-download.js is imported by that hook.
COPY package.json package-lock.json postinstall.js ./
COPY lib/camoufox-download.js ./lib/
COPY scripts/ ./scripts/
# Production browser image does not need the optional OpenClaw peer package.
# Keeping it out also avoids the Node 24-only OpenClaw engine from affecting
# this Node 22 runtime.
# better-sqlite3 has no prebuild matching this node/arch, so npm ci falls back to
# `node-gyp rebuild`, which fails on node:*-slim with "Error: not found: make".
# Install a toolchain for the build and purge it in the same layer so it does not
# land in the image. Independent of the glibc issue noted at the FROM line: this
# one fails at build time on any Debian release, that one at runtime on bookworm.
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential python3 \
    && npm ci --omit=dev --omit=peer \
    && apt-get purge -y --auto-remove build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY server.js ./
COPY camofox.config.json ./
COPY lib/ ./lib/
# lib/cookies.js is a compatibility re-export from ../mcp/lib/cookies.mjs, so mcp/
# must ship even though the MCP server itself is not run here. Without it the
# persistence plugin dies at load with ERR_MODULE_NOT_FOUND, the server starts
# anyway, /health keeps reporting ok, and no profile is ever written -- i.e. the
# container silently loses the durable-profile feature it exists to provide.
COPY mcp/ ./mcp/
COPY plugins/ ./plugins/
COPY scripts/ ./scripts/

# Shared agent-cursor module — the SAME source the Chrome extension ships
# (canonical: browser-extension/src, provided via the named build context
# "cursorshared" declared in docker-compose.yml). server.js loads it from
# /app/agent-cursor (see lib/agent-cursor.js SHARED_ROOTS).
COPY --from=cursorshared src/cursor-overlay.js ./agent-cursor/cursor-overlay.js
COPY --from=cursorshared src/humanize.js ./agent-cursor/humanize.js
COPY --from=cursorshared src/cursory ./agent-cursor/cursory

# Install default plugin dependencies (apt packages + post-install hooks)
RUN --mount=type=cache,id=camofox-release-archives,target=/var/cache/camofox,sharing=locked \
    case "${TARGETARCH}" in \
      amd64) export YT_DLP_ASSET=yt-dlp YT_DLP_SHA256="${YT_DLP_SHA256_AMD64}" ;; \
      arm64) export YT_DLP_ASSET=yt-dlp_linux_aarch64 YT_DLP_SHA256="${YT_DLP_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    export YT_DLP_VERSION; \
    CAMOFOX_RELEASE_CACHE=/var/cache/camofox sh scripts/install-plugin-deps.sh

# Serve the upstream static viewer without pulling Debian's second Node runtime.
RUN --mount=type=cache,id=camofox-release-archives,target=/var/cache/camofox,sharing=locked \
    sh scripts/install-novnc-assets.sh /usr/share/novnc /var/cache/camofox \
    && command -v websockify \
    && test ! -e /usr/bin/node

# Build provenance — embedded at build time via docker compose build args
# (see docker-compose.yml / scripts/deploy-release.sh) and surfaced by the
# /health endpoint's `build` object. Safe values only; 'unknown' fallbacks.
ARG CAMOFOX_BUILD_SHA
ARG CAMOFOX_BUILD_ID
ARG CAMOFOX_BUILD_TIME
ARG CAMOFOX_APP_VERSION

ENV NODE_ENV=production
ENV CAMOFOX_PORT=9377
ENV CAMOFOX_BUILD_SHA=${CAMOFOX_BUILD_SHA:-unknown}
ENV CAMOFOX_BUILD_ID=${CAMOFOX_BUILD_ID:-unknown}
ENV CAMOFOX_BUILD_TIME=${CAMOFOX_BUILD_TIME:-unknown}
ENV CAMOFOX_APP_VERSION=${CAMOFOX_APP_VERSION:-unknown}

EXPOSE 9377 6080

HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=5 \
  CMD curl -fsS http://127.0.0.1:9377/health >/dev/null || exit 1

CMD ["sh", "-c", "node --max-old-space-size=${MAX_OLD_SPACE_SIZE:-128} server.js"]

# Apply Debian's published security updates to the already-installed packages.
# Require at least the fixed versions; do not install packages from other releases.
RUN apt-get update \
    && apt-get install -y --only-upgrade --no-install-recommends libzstd1 login.defs passwd \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libzstd1)" ge '1.5.7+dfsg-1+deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' login.defs)" ge '1:4.17.5-0+deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' passwd)" ge '1:4.17.5-0+deb13u1' \
    && rm -rf /var/lib/apt/lists/*

# Remove container-inapplicable recommended system services after checking
# the exact removal set; reject dependency changes rather than breaking the browser.
RUN set -eu; \
    packages="dmsetup libcryptsetup12 libdevmapper1.02.1 libnss-systemd systemd-cryptsetup systemd-timesyncd"; \
    apt-get -s purge $packages > /tmp/camofox-purge.plan; \
    awk '/^Purg |^Remv /{print $2}' /tmp/camofox-purge.plan | sort > /tmp/camofox-purge.actual; \
    printf '%s\n' $packages | sort > /tmp/camofox-purge.expected; \
    cmp /tmp/camofox-purge.actual /tmp/camofox-purge.expected; \
    apt-get purge -y $packages; \
    test -z "$(dpkg --audit)"; \
    rm /tmp/camofox-purge.plan /tmp/camofox-purge.actual /tmp/camofox-purge.expected

# Default reviewed runtime target.
FROM browser-build AS camofox-browser
# Runtime images have no package manager. Install reviewed plugins in source
# and rebuild rather than mutating a running container.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && ! command -v npm && ! command -v npx
ENV CAMOFOX_RUNTIME_IMAGE=1

# Optional: rebuild plugin deps after adding third-party plugins
# Usage: docker build --target with-plugins -t camofox-browser .
FROM browser-build AS with-plugins
COPY plugins/ ./plugins/
COPY camofox.config.json ./
COPY scripts/install-plugin-deps.sh /tmp/install-plugin-deps.sh
RUN /tmp/install-plugin-deps.sh && rm /tmp/install-plugin-deps.sh

# Runtime images have no package manager. Install reviewed plugins in source
# and rebuild rather than mutating a running container.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && ! command -v npm && ! command -v npx
ENV CAMOFOX_RUNTIME_IMAGE=1
