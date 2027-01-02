FROM node:26-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
# OS_PACKAGES_REFRESH (a UTC date, passed by CI) is what makes this layer rebuild daily. Its RUN
# line never changes, so the CI layer cache otherwise served the packages of the first build
# indefinitely and images shipped CVEs the distribution had long fixed. See
# docs/image-os-packages.md.
ARG OS_PACKAGES_REFRESH
# The two test -s lines: WebGL in a pod without a GPU is rendered by the software rasteriser
# that the distribution's chromium-common happens to ship. Nothing declares that as a
# dependency, so a package update that drops it would build fine and only show up as pages
# without a WebGL context. Fail the build instead.
RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y; \
    chromium_version="$(apt-cache policy chromium | awk '/Candidate:/ {print $2}')"; \
    xvfb_version="$(apt-cache policy xvfb | awk '/Candidate:/ {print $2}')"; \
    x11vnc_version="$(apt-cache policy x11vnc | awk '/Candidate:/ {print $2}')"; \
    xrandr_version="$(apt-cache policy x11-xserver-utils | awk '/Candidate:/ {print $2}')"; \
    websockify_version="$(apt-cache policy websockify | awk '/Candidate:/ {print $2}')"; \
    curl_version="$(apt-cache policy curl | awk '/Candidate:/ {print $2}')"; \
    symbols_version="$(apt-cache policy fonts-symbola | awk '/Candidate:/ {print $2}')"; \
    ca_version="$(apt-cache policy ca-certificates | awk '/Candidate:/ {print $2}')"; \
    apt-get install -y --no-install-recommends \
      "chromium=${chromium_version}" "xvfb=${xvfb_version}" \
      "x11vnc=${x11vnc_version}" "x11-xserver-utils=${xrandr_version}" "websockify=${websockify_version}" \
      "curl=${curl_version}" "ca-certificates=${ca_version}" "fonts-symbola=${symbols_version}"; \
    test -s /usr/lib/chromium/libvk_swiftshader.so; \
    test -s /usr/lib/chromium/vk_swiftshader_icd.json; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /opt/browser
COPY browser-runtime/package.json browser-runtime/package-lock.json ./
# npm is needed for this one step only. Left in, the image carries the findings of the libraries npm
# bundles, which only an npm release can fix.
RUN npm ci --omit=dev && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY browser-runtime/agenthub-browser.json /etc/chromium/policies/managed/agenthub-browser.json
COPY agent-runtime/browser/connection.mjs agent-runtime/browser/session.mjs agent-runtime/browser/snapshot.mjs /opt/agent-runtime/browser/
COPY browser-runtime/uploads.mjs browser-runtime/browser-process.mjs browser-runtime/supervisor.mjs browser-runtime/downloads.mjs browser-runtime/page-tools.mjs browser-runtime/page-text.mjs browser-runtime/page-picture.mjs browser-runtime/png.mjs browser-runtime/viewer_auth.py browser-runtime/entrypoint.sh ./
RUN chmod 0555 /opt/browser/entrypoint.sh \
    && mkdir -p /data/chromium /data/home \
    && chown -R 1000:1000 /data /opt/browser

ENV HOME=/data/home
EXPOSE 6080 6081 6082 9222
# Keep standalone image use safe; pod mounts are prepared separately.
RUN chmod 01777 /tmp

USER 1000:1000
ENTRYPOINT ["/opt/browser/entrypoint.sh"]
