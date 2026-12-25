# syntax=docker/dockerfile:1
# =============================================================================
#  safeagentbox image: Node + the four coding agents + a small dev toolchain.
#
#  Everything here is baked in at build time so the container can run with a
#  read-only root filesystem. Agent logins and settings are NOT in the image:
#  they live in a per-agent named volume mounted over /home/agent (see
#  docker-compose.yml), so nothing under /home/agent may be needed at runtime.
#
#  Rebuild with the newest agents:
#      docker compose -f docker-compose.yml build --pull claude
# =============================================================================
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}

# Pin or float the agents. Pass --build-arg <NAME>=<version> to pin.
ARG CLAUDE_CODE_VERSION=latest
ARG PI_VERSION=latest
ARG KIMI_CODE_VERSION=latest
ARG OPENCODE_VERSION=latest
# Extra apt packages, e.g. --build-arg EXTRA_APT_PACKAGES="build-essential"
ARG EXTRA_APT_PACKAGES=""

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash-completion \
      ca-certificates \
      curl \
      file \
      git \
      jq \
      less \
      procps \
      python3 \
      python3-venv \
      ripgrep \
      unzip \
      wget \
      xz-utils \
      zip \
 ${EXTRA_APT_PACKAGES:+${EXTRA_APT_PACKAGES}} \
 # Nothing in this image needs setuid (su, mount, passwd, ...): remove it.
 && find / -xdev -perm -4000 -type f -exec chmod u-s {} + \
 && rm -rf /var/lib/apt/lists/*

# The node image already has a uid-1000 user; rename it and give it a real home.
RUN groupmod --new-name agent node \
 && usermod --login agent --home /home/agent --move-home --shell /bin/bash node \
 && mkdir -p /home/agent/.npm-global /workspace \
 && chown -R agent:agent /home/agent \
 # Bind mounts are not owned by uid 1000 (Windows mounts are root:root 0777),
 # so git would refuse every repository as "dubious ownership".
 && git config --system --add safe.directory '*'

# Installed into /usr/local (image layer), NOT into /home/agent: the home
# directory is replaced by a volume at runtime and never receives updates.
# allow-scripts: npm >= 11 only runs a package's postinstall when it is listed;
# those scripts place the native claude/opencode binaries.
RUN npm install -g --no-audit --no-fund \
      --allow-scripts=@anthropic-ai/claude-code,@moonshot-ai/kimi-code,opencode-ai \
      @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
      @earendil-works/pi-coding-agent@${PI_VERSION} \
      @moonshot-ai/kimi-code@${KIMI_CODE_VERSION} \
      opencode-ai@${OPENCODE_VERSION} \
 && npm cache clean --force

# Fail the build if a postinstall did not place the native binaries. The
# CLIs get a throwaway HOME so no first-run config is baked into the image.
RUN set -eu; \
    CHECK_HOME=/tmp/build-check; mkdir -p "$CHECK_HOME"; export HOME="$CHECK_HOME"; \
    claude --version; opencode --version; pi --version; kimi --version; \
    for b in claude opencode; do \
      f="$(readlink -f "$(command -v "$b")")"; \
      head -c 4 "$f" | grep -q ELF || { echo "ERROR: $b is a placeholder stub, not a native binary"; exit 1; }; \
    done; \
    rm -rf "$CHECK_HOME"

LABEL org.opencontainers.image.title="safeagentbox" \
      ai.safeagentbox.claude-code="${CLAUDE_CODE_VERSION}" \
      ai.safeagentbox.pi="${PI_VERSION}" \
      ai.safeagentbox.kimi-code="${KIMI_CODE_VERSION}" \
      ai.safeagentbox.opencode="${OPENCODE_VERSION}"

# `npm i -g` inside the sandbox installs into the agent's home volume instead
# of failing on the read-only filesystem.
ENV HOME=/home/agent \
    NPM_CONFIG_PREFIX=/home/agent/.npm-global \
    PATH=/home/agent/.npm-global/bin:$PATH \
    LANG=C.UTF-8

USER agent
WORKDIR /workspace
CMD ["bash"]
