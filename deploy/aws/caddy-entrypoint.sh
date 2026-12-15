#!/bin/sh
# Hash the basic auth password at startup so only the plain password lives in the (root-only) .env on the host
set -eu
: "${BASIC_AUTH_PASSWORD:?BASIC_AUTH_PASSWORD is required}"
BASIC_AUTH_HASH="$(caddy hash-password --plaintext "$BASIC_AUTH_PASSWORD")"
export BASIC_AUTH_HASH
unset BASIC_AUTH_PASSWORD
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
