# Deploying to AWS

Everything runs in one region, Tokyo (`ap-northeast-1`), because AWS IoT Core is not offered in Taipei (`ap-east-2`).

The MQTT broker is a Terraform variable, `mqtt_broker`:

- **`mosquitto`** (default): the same Mosquitto config and ACL as local development, in a container on the EC2 instance and not exposed to the internet. Works on the AWS Free plan and has no per-message cost.
- **`iot-core`**: AWS IoT Core with one X.509 certificate per robot, as drawn below. Needs a paid account plan and is billed per message.

The backend and simulator support both; only the compose override (`deploy/aws/compose.<broker>.yml`) and the Terraform resources differ.

```
 robot simulator ──┐ MQTT over TLS (X.509 per robot)  ┌──────────────┐
 (in Docker on EC2) └────────────────────────────────► │ AWS IoT Core │
                                                       └──────┬───────┘
                                     $share/ingest/...        │
 ┌──────────────── EC2 t4g.small (docker compose) ────────────▼───────┐
 │ Caddy (HTTPS, basic auth) → backend → TimescaleDB, Redis           │
 └────────────────────────────────────────────────────────────────────┘
```

| Piece | What Terraform creates |
|---|---|
| IoT Core (`iot-core` only) | One thing and one X.509 certificate per robot, plus one for the backend. The robot policy only allows the client ID and topics of the thing attached to the certificate, the same rules as `infra/mosquitto/acl`. |
| Secrets | Certificates, private keys and generated passwords in SSM Parameter Store (SecureString). The instance role can read only `/pawfleet/*`. |
| EC2 | Amazon Linux 2023 (arm64), encrypted disk, IMDSv2 only, ports 80/443 only. No SSH: admin access goes through SSM Session Manager. At boot it clones this repo and runs [`deploy/aws/deploy.sh`](../deploy/aws/deploy.sh). |
| HTTPS | Caddy gets a Let's Encrypt certificate for `<elastic-ip>.sslip.io`. The site sits behind basic auth until user accounts arrive in step 5. |
| Budget | Monthly budget with email alerts at 80% (actual) and 100% (forecast). |

## IoT Core differences from Mosquitto

AWS IoT Core supports the MQTT subset the protocol uses (QoS 0/1, retained messages, Last Will, persistent sessions, shared subscriptions), with three differences that matter here:

- No subscription identifiers, and retained messages are not delivered to wildcard subscriptions. The backend's startup snapshot of retained status/config is turned off (`MQTT_RETAINED_SNAPSHOT=false`); live state is restored from Redis instead. Robots subscribe to exact topics, so they still get their retained `config/desired`.
- Minimum keepalive is 30 s, so a silent disconnect takes about 45 s to show up instead of 15 s.
- Billing is per message, so the cloud simulator reports telemetry every 5 s instead of every 1 s (`TELEMETRY_INTERVAL_MS`). It can be changed live from the config panel.

## Cost (estimate, Tokyo, 10 robots)

With `mosquitto`: about 20 USD a month (EC2, disk and public IPv4), which Free plan credits can cover. With `iot-core`:

| Item | USD / month |
|---|---|
| EC2 t4g.small, on 24/7 | ~16 |
| 20 GB gp3 + public IPv4 | ~6 |
| IoT Core messages (≈10 million: telemetry every 5 s, published + delivered) | ~10–12 |
| SSM, Budgets, IoT connectivity | < 1 |
| **Total** | **~30–35** |

Running `terraform destroy` when the demo is not needed brings this to zero.

## Steps (Windows PowerShell)

Requirements: the AWS CLI profile `pawfleet`, Git, and Terraform (`winget install Hashicorp.Terraform`).

```powershell
git clone https://github.com/SomiWang/pawfleet.git
cd pawfleet\infra\terraform
copy terraform.tfvars.example terraform.tfvars   # set alert_email (and mqtt_broker = "iot-core" to use IoT Core)
terraform init
terraform plan
terraform apply
terraform output url
terraform output -raw basic_auth_password
```

The first boot installs Docker and builds the images, which takes about 10 minutes. Then open the URL and sign in as `demo` with the password above.

Switching `mqtt_broker` later: run `terraform apply`, then the redeploy command below so the instance picks up the new setting.

Redeploy after pushing to `main`: run the command from `terraform output redeploy_command`.
Open a shell on the instance: `terraform output shell_command` (needs the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)).

The Terraform state holds the certificates and passwords. It stays on the local machine and is git-ignored.
