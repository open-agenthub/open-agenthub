# ---- builder: compile node-pty natively ----
FROM node:26-bookworm AS builder
WORKDIR /opt/session-agent
COPY session-agent/package.json session-agent/package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && npm ci --omit=dev \
 && apt-get purge -y python3 make g++ && apt-get autoremove -y

# ---- runtime (non-root) ----
FROM node:26-bookworm-slim
# https://cursor.com/install has no version selector — it always serves the newest build,
# so this image cannot pin the Cursor CLI the way the other runtimes pin theirs. Asserting
# an expected version here only converted "not reproducible" into "build broken" every
# time Cursor shipped, which blocked the whole image set. The installed version is
# recorded instead (INSTALLED_VERSION, exported as CURSOR_AGENT_VERSION by the entrypoint).
ARG GH_VERSION=2.108.0
ARG GLAB_VERSION=1.141.0
# Set by BuildKit per target platform (amd64, arm64); gh and glab use the same names.
ARG TARGETARCH
# OS_PACKAGES_REFRESH (a UTC date, passed by CI) is what makes this layer rebuild daily. Its RUN
# line never changes, so the CI layer cache otherwise served the packages of the first build
# indefinitely and images shipped CVEs the distribution had long fixed. See
# docs/image-os-packages.md.
ARG OS_PACKAGES_REFRESH
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      git xz-utils openssh-client ca-certificates bash curl tar python3 python3-pip python3-venv \
 && curl https://cursor.com/install -fsS | bash \
 && mkdir -p /usr/local/share/cursor-agent \
 && cp -a /root/.local/share/cursor-agent/versions /usr/local/share/cursor-agent/ \
 && AGENT_VER_DIR="$(dirname "$(readlink -f /root/.local/bin/agent)")" \
 && AGENT_VER="$(basename "$AGENT_VER_DIR")" \
 && test -x "/usr/local/share/cursor-agent/versions/${AGENT_VER}/cursor-agent" \
 && ln -sfn "/usr/local/share/cursor-agent/versions/${AGENT_VER}/cursor-agent" /usr/local/bin/agent \
 && ln -sfn "/usr/local/share/cursor-agent/versions/${AGENT_VER}/cursor-agent" /usr/local/bin/cursor-agent \
 && echo "$AGENT_VER" > /usr/local/share/cursor-agent/INSTALLED_VERSION \
 && agent --version 2>&1 | grep -Fq "$AGENT_VER" \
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
