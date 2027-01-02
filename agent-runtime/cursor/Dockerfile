# ---- builder: compile node-pty natively ----
FROM node:26-bookworm AS builder
WORKDIR /opt/session-agent
COPY session-agent/package.json session-agent/package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && npm ci --omit=dev \
 && apt-get purge -y python3 make g++ && apt-get autoremove -y

# ---- runtime (non-root) ----
FROM node:26-bookworm-slim
# cursor.com/install always takes the newest build, so the package it would download is fetched here by its version. Cursor
# publishes checksums for recent builds only, which is why they stand here. cursor/latest.sh prints the three lines for a
# newer version; docs/agent-runtime-updates.md says what to run before they are replaced.
ARG CURSOR_AGENT_VERSION=2026.12.29-c9d2c23
ARG CURSOR_AGENT_SHA256_AMD64=64a6693919b85003f8af5da9485cd2e6ab1c1ded45f8ba72fa29eee65bebcf56
ARG CURSOR_AGENT_SHA256_ARM64=6fb4e18801d175ed286fbcaf8fe184f0817ecb9bc39ed621e50eb335be82aa38
ARG GH_VERSION=2.108.0
ARG GLAB_VERSION=1.141.0
# Set by BuildKit per target platform (amd64, arm64); gh and glab use the same names.
ARG TARGETARCH
ENV CURSOR_AGENT_VERSION=${CURSOR_AGENT_VERSION}
# OS_PACKAGES_REFRESH (a UTC date, passed by CI) is what makes this layer rebuild daily. Its RUN
# line never changes, so the CI layer cache otherwise served the packages of the first build
# indefinitely and images shipped CVEs the distribution had long fixed. See
# docs/image-os-packages.md.
# The CLI reads /tmp/project/.cursor/cli.json and stops at a broken one, unless --disable-project-configs works. Every
# session starts with that option (docs/cursor-permissions.md), and the CLI does not list it, so a new version has to show it here.
ARG OS_PACKAGES_REFRESH
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      git xz-utils openssh-client ca-certificates bash curl tar python3 python3-pip python3-venv \
 && case "$TARGETARCH" in \
      amd64) arch=x64 sha="$CURSOR_AGENT_SHA256_AMD64" ;; \
      arm64) arch=arm64 sha="$CURSOR_AGENT_SHA256_ARM64" ;; \
      *) echo "unsupported TARGETARCH '$TARGETARCH'" >&2; exit 1 ;; \
    esac \
 && dir="/usr/local/share/cursor-agent/versions/$CURSOR_AGENT_VERSION" \
 && curl -fsSL --retry 5 "https://downloads.cursor.com/lab/$CURSOR_AGENT_VERSION/linux/$arch/agent-cli-package.tar.gz" -o /tmp/cursor.tgz \
 && echo "$sha  /tmp/cursor.tgz" | sha256sum -c - \
 && mkdir -p "$dir" \
 && tar -xzf /tmp/cursor.tgz -C "$dir" --strip-components=1 --no-same-owner \
 && rm /tmp/cursor.tgz \
 && ln -s "$dir/cursor-agent" /usr/local/bin/agent \
 && ln -s "$dir/cursor-agent" /usr/local/bin/cursor-agent \
 && agent --version 2>&1 | grep -Fxq "$CURSOR_AGENT_VERSION" \
 && mkdir -p /tmp/project/.cursor \
 && echo broken > /tmp/project/.cursor/cli.json \
 && (cd /tmp/project && HOME=/tmp/project agent --disable-auto-update --disable-project-configs status) \
 && rm -rf /tmp/project \
 && mkdir -p /tmp/gh /tmp/glab \
 && curl -fsSL --retry 5 "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" | tar xz -C /tmp/gh \
 && install -m0755 "$(find /tmp/gh -type f -name gh | head -1)" /usr/local/bin/gh \
 && curl -fsSL --retry 5 "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${TARGETARCH}.tar.gz" | tar xz -C /tmp/glab \
 && install -m0755 "$(find /tmp/glab -type f -name glab | head -1)" /usr/local/bin/glab \
 && rm -rf /tmp/gh /tmp/glab /root/.local /var/lib/apt/lists/* \
 && python3 --version \
 && python3 -m pip --version \
 && python3 -m venv /tmp/python-venv-smoke \
 && /tmp/python-venv-smoke/bin/python -m pip --version \
 && rm -rf /tmp/python-venv-smoke \
 && userdel -r node \
 && useradd -m -u 1000 -s /bin/bash agent \
 && test -x /usr/local/bin/node \
 && test -x /usr/local/bin/agent

COPY --from=builder /opt/session-agent/node_modules /opt/session-agent/node_modules
COPY session-agent/package.json /opt/session-agent/package.json
COPY session-agent/server.js /opt/session-agent/server.js
COPY common /opt/session-agent/common
RUN /opt/session-agent/common/install-gt.sh "$TARGETARCH"
COPY common/git-profile.sh /etc/profile.d/agenthub-git.sh
COPY browser /opt/session-agent/browser
COPY files /opt/session-agent/files
COPY sessions /opt/session-agent/sessions
COPY network /opt/session-agent/network
COPY skills /opt/session-agent/skills
COPY cursor /opt/session-agent/cursor
COPY cursor/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
    /opt/session-agent/common/entrypoint-common.sh \
    /opt/session-agent/common/setup-cli-auth.sh \
    /opt/session-agent/cursor/entrypoint.sh \
    /opt/session-agent/cursor/login.sh

# Keep standalone image use safe; pod mounts are prepared separately.
RUN chmod 01777 /tmp

USER 1000:1000
ENV HOME=/home/agent
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
