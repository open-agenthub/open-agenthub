# ---- builder: compile node-pty natively ----
FROM node:26-bookworm AS builder
WORKDIR /opt/session-agent
COPY session-agent/package.json session-agent/package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && npm ci --omit=dev \
 && apt-get purge -y python3 make g++ && apt-get autoremove -y

# ---- runtime (non-root) ----
FROM node:26-bookworm-slim
# Pinned so a rebuild of this commit yields the same CLI. The policy plugin depends on
# tool.execute.before firing for every tool call and the credential watcher on the auth.json
# layout, so update-agent-runtimes.yml reports a newer version instead of applying it — see
# docs/agent-runtime-updates.md for what to check by hand.
ARG OPENCODE_VERSION=1.18.35
ARG GH_VERSION=2.108.0
ARG GLAB_VERSION=1.141.0
# Set by BuildKit per target platform (amd64, arm64); gh and glab use the same names.
ARG TARGETARCH
ENV OPENCODE_VERSION=${OPENCODE_VERSION}
# The npm package's postinstall picks a binary by probing the *build* machine's CPU: on a runner
# with AVX2 it installs the AVX2 build, which then dies with an illegal instruction on a node
# without it. The binary is chosen here instead — the baseline build on amd64, which runs
# everywhere — and the platform packages are dropped afterwards: each is a second ~180 MB copy,
# and the custom-image init container copies the whole global node_modules into every pod.
# OS_PACKAGES_REFRESH (a UTC date, passed by CI) is what makes this layer rebuild daily. Its RUN
# line never changes, so the CI layer cache otherwise served the packages of the first build
# indefinitely and images shipped CVEs the distribution had long fixed. See
# docs/image-os-packages.md.
ARG OS_PACKAGES_REFRESH
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      git xz-utils openssh-client ca-certificates bash curl tar python3 python3-pip python3-venv \
 && npm install -g opencode-ai@${OPENCODE_VERSION} \
 && pkg=/usr/local/lib/node_modules/opencode-ai \
 && case "$TARGETARCH" in \
      amd64) platform=linux-x64-baseline ;; \
      arm64) platform=linux-arm64 ;; \
      *) echo "unsupported TARGETARCH '$TARGETARCH'" >&2; exit 1 ;; \
    esac \
 && cp "$pkg/node_modules/opencode-$platform/bin/opencode" "$pkg/bin/opencode.exe.new" \
 && mv -f "$pkg/bin/opencode.exe.new" "$pkg/bin/opencode.exe" \
 && chmod 0755 "$pkg/bin/opencode.exe" \
 && rm -rf "$pkg/node_modules" \
 && opencode --version | grep -Fxq "$OPENCODE_VERSION" \
 && mkdir -p /tmp/gh /tmp/glab \
 && curl -fsSL --retry 5 "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" | tar xz -C /tmp/gh \
 && install -m0755 "$(find /tmp/gh -type f -name gh | head -1)" /usr/local/bin/gh \
 && curl -fsSL --retry 5 "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${TARGETARCH}.tar.gz" | tar xz -C /tmp/glab \
 && install -m0755 "$(find /tmp/glab -type f -name glab | head -1)" /usr/local/bin/glab \
 && rm -rf /tmp/gh /tmp/glab /root/.cache /root/.local /root/.config /var/lib/apt/lists/* \
 && python3 --version \
 && python3 -m pip --version \
 && python3 -m venv /tmp/python-venv-smoke \
 && /tmp/python-venv-smoke/bin/python -m pip --version \
 && rm -rf /tmp/python-venv-smoke \
 && userdel -r node \
 && useradd -m -u 1000 -s /bin/bash agent \
 && test -x /usr/local/bin/node \
 && test -x /usr/local/bin/opencode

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
COPY opencode /opt/session-agent/opencode
# OpenCode installs npm packages inside its own process, and looks for the global npm configuration
# next to its own binary. npm in the workspace does not read this file. The check fails the build
# when a version stops reading it; see docs/agent-runtime-updates.md.
RUN etc=/usr/local/lib/node_modules/opencode-ai/etc \
 && mkdir -p "$etc" \
 && cp /opt/session-agent/opencode/installer.npmrc "$etc/npmrc" \
 && node /opt/session-agent/opencode/installer-check.mjs /usr/local/lib/node_modules/opencode-ai/bin/opencode.exe "$etc/npmrc"
COPY opencode/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
    /opt/session-agent/common/entrypoint-common.sh \
    /opt/session-agent/common/setup-cli-auth.sh \
    /opt/session-agent/opencode/entrypoint.sh \
    /opt/session-agent/opencode/login.sh

# Keep standalone image use safe; pod mounts are prepared separately.
RUN chmod 01777 /tmp

USER 1000:1000
ENV HOME=/home/agent
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
