#!/usr/bin/env bash
# 清掉壓測留下的 retained 訊息（status、config/reported、config/desired）
# 用法：scripts/clear-retained.sh <前綴> <台數>   例如 scripts/clear-retained.sh load 1000
set -euo pipefail
prefix=${1:?prefix}; count=${2:?count}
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
echo "cleared retained messages for $prefix-001 … $prefix-$(printf %03d "$count")"
