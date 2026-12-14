#!/bin/sh
# 由環境變數產生 mosquitto 密碼檔（雜湊）。每次啟動重建，改 .env 後重啟即可生效。
set -eu
f=/mosquitto/auth/passwd
umask 077
rm -f "$f"
touch "$f"
mosquitto_passwd -b "$f" "$MQTT_BACKEND_USER" "$MQTT_BACKEND_PASSWORD"
mosquitto_passwd -b "$f" "$MQTT_ROBOT_USER" "$MQTT_ROBOT_PASSWORD"
chown mosquitto:mosquitto "$f" 2>/dev/null || true
chmod 0600 "$f"
echo "mosquitto passwd generated"
