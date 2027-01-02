# ---- builder: compile node-pty natively ----
FROM node:26-bookworm AS builder
WORKDIR /opt/session-agent
COPY session-agent/package.json session-agent/package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && npm ci --omit=dev \
 && apt-get purge -y python3 make g++ && apt-get autoremove -y

# ---- runtime (non-root) ----
FROM node:26-bookworm-slim
# Pinned so a rebuild of this commit yields the same CLI. update-agent-runtimes.yml
# opens a PR when a newer version ships.
ARG CODEX_VERSION=0.180.0
ARG GH_VERSION=2.108.0
ARG GLAB_VERSION=1.141.0
# Set by BuildKit per target platform (amd64, arm64); gh and glab use the same names.
ARG TARGETARCH
ENV CODEX_VERSION=${CODEX_VERSION}
# procps provides `ps`: since 0.157 `codex resume` starts its app-server as a daemon and
# records the daemon's pid through `ps`. The slim base lacks it, so every resumed session
# exited with "failed to invoke ps for pid-managed app server".
# OS_PACKAGES_REFRESH (a UTC date, passed by CI) is what makes this layer rebuild daily. Its RUN
# line never changes, so the CI layer cache otherwise served the packages of the first build
# indefinitely and images shipped CVEs the distribution had long fixed. See
# docs/image-os-packages.md.
ARG OS_PACKAGES_REFRESH
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      git xz-utils openssh-client ca-certificates bash curl tar python3 python3-pip python3-venv bubblewrap procps \
 && npm install -g @openai/codex@${CODEX_VERSION} \
 && codex --version 2>&1 | grep -Fq "$CODEX_VERSION" \
 && mkdir -p /tmp/gh /tmp/glab \
 && curl -fsSL --retry 5 "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" | tar xz -C /tmp/gh \
 && install -m0755 "$(find /tmp/gh -type f -name gh | head -1)" /usr/local/bin/gh \
 && curl -fsSL --retry 5 "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${TARGETARCH}.tar.gz" | tar xz -C /tmp/glab \
 && install -m0755 "$(find /tmp/glab -type f -name glab | head -1)" /usr/local/bin/glab \
 && rm -rf /tmp/gh /tmp/glab /var/lib/apt/lists/* \
 && python3 --version \
 && python3 -m pip --version \
 && python3 -m venv /tmp/python-venv-smoke \
 && /tmp/python-venv-smoke/bin/python -m pip --version \
 && rm -rf /tmp/python-venv-smoke \
 && userdel -r node \
 && useradd -m -u 1000 -s /bin/bash agent \
 && test -x /usr/local/bin/node \
 && test -x /usr/local/bin/codex

COPY --from=builder /opt/session-agent/node_modules /opt/session-agent/node_modules
COPY session-agent/package.json /opt/session-agent/package.json
COPY session-agent/server.js /opt/session-agent/server.js
COPY common /opt/session-agent/common
RUN /opt/session-agent/common/install-gt.sh "$TARGETARCH"
COPY common/git-profile.sh /etc/profile.d/agenthub-git.sh
COPY files /opt/session-agent/files
COPY browser /opt/session-agent/browser
COPY sessions /opt/session-agent/sessions
COPY network /opt/session-agent/network
COPY skills /opt/session-agent/skills
COPY codex /opt/session-agent/codex
COPY codex/requirements.toml /etc/codex/requirements.toml
COPY codex/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
    /opt/session-agent/common/entrypoint-common.sh \
    /opt/session-agent/common/setup-cli-auth.sh \
    /opt/session-agent/codex/entrypoint.sh

# Keep standalone image use safe; pod mounts are prepared separately.
RUN chmod 01777 /tmp

USER 1000:1000
ENV HOME=/home/agent
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
