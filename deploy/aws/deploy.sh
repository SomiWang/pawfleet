#!/bin/bash
# Runs on the EC2 instance at first boot and for every redeploy:
# pull secrets from SSM, update the code, rebuild and restart the stack.
set -euo pipefail
ROOT=/opt/pawfleet
TOKEN=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
export AWS_REGION=$(curl -fsS -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/placement/region)

umask 077
mkdir -p "$ROOT/certs"
aws ssm get-parameter --name /pawfleet/env --with-decryption --query Parameter.Value --output text > "$ROOT/.env"

MQTT_BROKER=$(grep '^MQTT_BROKER=' "$ROOT/.env" | cut -d= -f2)
MQTT_BROKER=${MQTT_BROKER:-mosquitto}

if [ "$MQTT_BROKER" = "iot-core" ]; then
  # One file per parameter under /pawfleet/certs/ (robot and backend certificates and keys)
  next=""
  while :; do
    page=$(aws ssm get-parameters-by-path --path /pawfleet/certs/ --with-decryption --max-results 10 ${next:+--starting-token "$next"} --output json)
    echo "$page" | jq -r '.Parameters[] | @base64' | while read -r p; do
      name=$(echo "$p" | base64 -d | jq -r '.Name | split("/") | last')
      echo "$p" | base64 -d | jq -r '.Value' > "$ROOT/certs/$name"
    done
    next=$(echo "$page" | jq -r '.NextToken // empty')
    [ -z "$next" ] && break
  done
  curl -fsSL https://www.amazontrust.com/repository/AmazonRootCA1.pem -o "$ROOT/certs/AmazonRootCA1.pem"
  # Containers run as the non-root "node" user (uid 1000)
  chown -R 1000:1000 "$ROOT/certs"
  chmod 500 "$ROOT/certs"
  chmod 400 "$ROOT/certs"/*
fi

# Secrets above are written with umask 077; the code must stay world-readable,
# because the images copy it as-is and the containers run as the non-root "node" user
umask 022
cd "$ROOT/src"
git fetch --quiet origin
git reset --hard --quiet "origin/$(git rev-parse --abbrev-ref HEAD)"
# Repair files written by an earlier run of this script that still had umask 077
chmod -R a+rX "$ROOT/src"

docker compose -f deploy/aws/compose.yml -f "deploy/aws/compose.$MQTT_BROKER.yml" --env-file "$ROOT/.env" \
  up -d --build --remove-orphans
docker image prune -f
echo "deployed $(git rev-parse --short HEAD) with broker $MQTT_BROKER"
