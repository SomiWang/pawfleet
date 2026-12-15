#!/usr/bin/env bash
# Removes load-test simulated robots: clears their retained messages on the broker, live state in Redis, and DB registration (with history)
# Usage: scripts/remove-sim-robots.sh <prefix> <count>   e.g. scripts/remove-sim-robots.sh load 1000
# Stop that batch of simulators first; if the backend is still running, restart it so its in-memory state is cleared too.
set -euo pipefail
prefix=${1:?prefix}; count=${2:?count}
[[ "$prefix" =~ ^[a-z0-9-]+$ ]] || { echo "invalid prefix"; exit 1; }
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a

docker compose exec -T -e P="$prefix" -e N="$count" -e U="$MQTT_BACKEND_USER" -e PW="$MQTT_BACKEND_PASSWORD" mosquitto sh -c '
  i=1
  while [ "$i" -le "$N" ]; do
    id=$(printf "%s-%03d" "$P" "$i")
    for t in status config/reported config/desired; do
      mosquitto_pub -u "$U" -P "$PW" -t "fleet/$id/$t" -r -n
    done
    i=$((i + 1))
  done'

docker compose exec -T redis sh -c "redis-cli --raw HKEYS fleet:state | grep '^$prefix-' | xargs -r redis-cli HDEL fleet:state >/dev/null"

docker compose exec -T db psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
  "DELETE FROM telemetry WHERE robot_id LIKE '$prefix-%'; DELETE FROM robots WHERE id LIKE '$prefix-%';"

echo "removed $prefix-001 … $prefix-$(printf %03d "$count")"
