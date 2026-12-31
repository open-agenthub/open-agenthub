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
ARG CLAUDE_CODE_VERSION=2.1.358
ARG GH_VERSION=2.108.0
ARG GLAB_VERSION=1.141.0
# Set by BuildKit per target platform (amd64, arm64); gh and glab use the same names.
ARG TARGETARCH
ENV CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}
# OS_PACKAGES_REFRESH (a UTC date, passed by CI) is what makes this layer rebuild daily. Its RUN
# line never changes, so the CI layer cache otherwise served the packages of the first build
# indefinitely and images shipped CVEs the distribution had long fixed. See
# docs/image-os-packages.md.
ARG OS_PACKAGES_REFRESH
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      git xz-utils openssh-client ca-certificates bash curl tar python3 python3-pip python3-venv \
 && npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && claude --version 2>&1 | grep -Fq "$CLAUDE_CODE_VERSION" \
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
 && test -x /usr/local/bin/claude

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
COPY claude /opt/session-agent/claude
COPY claude/entrypoint.sh /usr/local/bin/entrypoint.sh
# The agenthub-fleet mod (docs/claude-code-mods.md) ships inside the runtime directory, so the
# copy a custom image receives carries it too; the entrypoint points CLAUDE_CODE_PLUGIN_DIRS at
# wherever the runtime ended up. The ENV here covers the plain image. Validated and tested at
# build time against the pinned CLI — both run without a login or the network — so a CLI bump
# that changes the mods API fails the build rather than loading a silent no-op into every
# session.
ENV CLAUDE_CODE_PLUGIN_DIRS=/opt/session-agent/claude/mods/agenthub-fleet
RUN claude plugin validate --strict /opt/session-agent/claude/mods/agenthub-fleet \
 && claude plugin test /opt/session-agent/claude/mods/agenthub-fleet
RUN chmod +x /usr/local/bin/entrypoint.sh \
    /opt/session-agent/common/entrypoint-common.sh \
    /opt/session-agent/common/setup-cli-auth.sh \
    /opt/session-agent/claude/entrypoint.sh \
    /opt/session-agent/claude/hooks/notify-hook.sh \
    /opt/session-agent/claude/hooks/pretooluse-hook.sh \
    /opt/session-agent/claude/hooks/mcp-policy-hook.sh

# Keep standalone image use safe; pod mounts are prepared separately.
RUN chmod 01777 /tmp

USER 1000:1000
ENV HOME=/home/agent
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
