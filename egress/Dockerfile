# syntax=docker/dockerfile:1
# =============================================================================
#  safeagentbox egress proxy: Squid in "allowlist only" mode.
#
#  Used only with --net allowlist. The agent container sits on an internal
#  network with no route to the internet; this proxy is its only way out and
#  forwards exclusively to the domains listed in allowlist.txt.
# =============================================================================
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends squid \
 # The package makes squid setuid-root when setcap is unavailable. This proxy
 # listens on an unprivileged port as an unprivileged user: no setuid needed.
 && find / -xdev -perm -4000 -type f -exec chmod u-s {} + \
 && rm -rf /var/lib/apt/lists/* /var/spool/squid/* /var/log/squid/*

# Baked-in defaults. docker-compose.yml bind-mounts the live files over these,
# so edits to egress/allowlist.txt apply on the next run without a rebuild.
COPY squid.conf /etc/squid/squid.conf
COPY allowlist.txt /etc/squid/allowlist.txt

# Debian's unprivileged "proxy" user (created by base-passwd).
USER proxy
EXPOSE 3128
CMD ["squid", "-N", "-f", "/etc/squid/squid.conf"]
