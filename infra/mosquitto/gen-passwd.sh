#!/bin/sh
# Builds the hashed mosquitto password file from environment variables. Rebuilt on every start, so restart after editing .env.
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
