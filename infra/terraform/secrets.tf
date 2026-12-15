# ─── Secrets in SSM Parameter Store (SecureString); the instance reads them at boot ───
# Certificates and passwords also end up in the Terraform state, so the state stays local and is git-ignored.

resource "random_password" "postgres" {
  length  = 32
  special = false
}

resource "random_password" "basic_auth" {
  length  = 20
  special = false
}

locals {
  site_address = "${replace(aws_eip.web.public_ip, ".", "-")}.sslip.io"
  dotenv = join("\n", [
    "POSTGRES_USER=pawfleet",
    "POSTGRES_PASSWORD=${random_password.postgres.result}",
    "POSTGRES_DB=pawfleet",
    "IOT_ENDPOINT=${data.aws_iot_endpoint.data.endpoint_address}",
    "ROBOT_COUNT=${var.robot_count}",
    "SITE_ADDRESS=${local.site_address}",
    "BASIC_AUTH_USER=${var.basic_auth_user}",
    "BASIC_AUTH_PASSWORD=${random_password.basic_auth.result}",
    "",
  ])
  cert_files = merge(
    { for id in local.robot_ids : "${id}.cert.pem" => aws_iot_certificate.robot[id].certificate_pem },
    { for id in local.robot_ids : "${id}.private.key" => aws_iot_certificate.robot[id].private_key },
    {
      "backend.cert.pem"    = aws_iot_certificate.backend.certificate_pem
      "backend.private.key" = aws_iot_certificate.backend.private_key
    },
  )
}

resource "aws_ssm_parameter" "dotenv" {
  name  = "/pawfleet/env"
  type  = "SecureString"
  value = local.dotenv
}

resource "aws_ssm_parameter" "cert" {
  for_each = local.cert_files
  name     = "/pawfleet/certs/${each.key}"
  type     = "SecureString"
  value    = each.value
}
