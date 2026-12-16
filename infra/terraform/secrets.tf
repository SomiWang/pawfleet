# ─── Secrets in SSM Parameter Store (SecureString); the instance reads them at boot ───
# Certificates and passwords also end up in the Terraform state, so the state stays local and is git-ignored.

resource "random_password" "postgres" {
  length  = 32
  special = false
}

resource "random_password" "mqtt_backend" {
  length  = 32
  special = false
}

resource "random_password" "mqtt_robot" {
  length  = 32
  special = false
}

resource "random_password" "basic_auth" {
  length  = 20
  special = false
}

locals {
  basic_auth_password = var.basic_auth_password != "" ? var.basic_auth_password : random_password.basic_auth.result
  site_address        = "${replace(aws_eip.web.public_ip, ".", "-")}.sslip.io"
  dotenv              = join("\n", [
    "POSTGRES_USER=pawfleet",
    "POSTGRES_PASSWORD=${random_password.postgres.result}",
    "POSTGRES_DB=pawfleet",
    "MQTT_BROKER=${var.mqtt_broker}",
    "MQTT_BACKEND_PASSWORD=${random_password.mqtt_backend.result}",
    "MQTT_ROBOT_PASSWORD=${random_password.mqtt_robot.result}",
    "IOT_ENDPOINT=${local.use_iot ? data.aws_iot_endpoint.data[0].endpoint_address : ""}",
    "ROBOT_COUNT=${var.robot_count}",
    "SITE_ADDRESS=${local.site_address}",
    "BASIC_AUTH_USER=${var.basic_auth_user}",
    "BASIC_AUTH_PASSWORD=${local.basic_auth_password}",
    "",
  ])
  cert_files = local.use_iot ? merge(
    { for id in local.robot_ids : "${id}.cert.pem" => aws_iot_certificate.robot[id].certificate_pem },
    { for id in local.robot_ids : "${id}.private.key" => aws_iot_certificate.robot[id].private_key },
    {
      "backend.cert.pem"    = aws_iot_certificate.backend[0].certificate_pem
      "backend.private.key" = aws_iot_certificate.backend[0].private_key
    },
  ) : {}
  # for_each keys must not be derived from sensitive values, so list the file names separately
  cert_names = local.use_iot ? concat(
    flatten([for id in local.robot_ids : ["${id}.cert.pem", "${id}.private.key"]]),
    ["backend.cert.pem", "backend.private.key"],
  ) : []
}

resource "aws_ssm_parameter" "dotenv" {
  name  = "/pawfleet/env"
  type  = "SecureString"
  value = local.dotenv
}

resource "aws_ssm_parameter" "cert" {
  for_each = toset(local.cert_names)
  name     = "/pawfleet/certs/${each.key}"
  type     = "SecureString"
  value    = local.cert_files[each.key]
}
