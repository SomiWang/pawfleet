#!/usr/bin/env bash
# 移除壓測用的模擬機器狗：清掉 broker 上的 retained 訊息、Redis 即時狀態、資料庫登記（連同歷史）
# 用法：scripts/remove-sim-robots.sh <前綴> <台數>   例如 scripts/remove-sim-robots.sh load 1000
# 先停掉該批模擬器再執行；後端若仍在跑，重啟後端讓記憶體中的狀態一併清掉。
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
