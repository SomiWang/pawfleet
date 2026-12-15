# ─── AWS IoT Core: one thing + one X.509 certificate per robot, one for the backend ───

data "aws_iot_endpoint" "data" {
  endpoint_type = "iot:Data-ATS"
}

data "aws_caller_identity" "current" {}

locals {
  robot_ids = [for i in range(1, var.robot_count + 1) : format("dog-%03d", i)]
  iot_arn   = "arn:aws:iot:${var.region}:${data.aws_caller_identity.current.account_id}"
}

resource "aws_iot_thing" "robot" {
  for_each = toset(local.robot_ids)
  name     = each.key
}

resource "aws_iot_certificate" "robot" {
  for_each = toset(local.robot_ids)
  active   = true
}

resource "aws_iot_thing_principal_attachment" "robot" {
  for_each  = toset(local.robot_ids)
  thing     = aws_iot_thing.robot[each.key].name
  principal = aws_iot_certificate.robot[each.key].arn
}

# Same rules as infra/mosquitto/acl: a robot may only use its own client ID and its own topics.
# The thing name comes from the certificate's attached thing, so a stolen certificate cannot pose as another robot.
resource "aws_iot_policy" "robot" {
  name = "pawfleet-robot"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = "iot:Connect"
        Resource  = "${local.iot_arn}:client/$${iot:Connection.Thing.ThingName}"
        Condition = { Bool = { "iot:Connection.Thing.IsAttached" = "true" } }
      },
      {
        Effect = "Allow"
        Action = ["iot:Publish", "iot:RetainPublish"]
        Resource = [for t in ["telemetry", "status", "event", "cmd/ack", "config/reported"] :
        "${local.iot_arn}:topic/fleet/$${iot:Connection.Thing.ThingName}/${t}"]
      },
      {
        Effect = "Allow"
        Action = "iot:Subscribe"
        Resource = [for t in ["cmd", "config/desired"] :
        "${local.iot_arn}:topicfilter/fleet/$${iot:Connection.Thing.ThingName}/${t}"]
      },
      {
        Effect = "Allow"
        Action = "iot:Receive"
        Resource = [for t in ["cmd", "config/desired"] :
        "${local.iot_arn}:topic/fleet/$${iot:Connection.Thing.ThingName}/${t}"]
      },
    ]
  })
}

resource "aws_iot_policy_attachment" "robot" {
  for_each = toset(local.robot_ids)
  policy   = aws_iot_policy.robot.name
  target   = aws_iot_certificate.robot[each.key].arn
}

resource "aws_iot_certificate" "backend" {
  active = true
}

# The backend reads every robot's topics through a shared subscription and publishes commands and desired config
resource "aws_iot_policy" "backend" {
  name = "pawfleet-backend"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "iot:Connect"
        Resource = "${local.iot_arn}:client/backend-*"
      },
      {
        Effect   = "Allow"
        Action   = "iot:Subscribe"
        Resource = ["${local.iot_arn}:topicfilter/$share/*/fleet/*", "${local.iot_arn}:topicfilter/fleet/*"]
      },
      {
        Effect   = "Allow"
        Action   = "iot:Receive"
        Resource = "${local.iot_arn}:topic/fleet/*"
      },
      {
        Effect   = "Allow"
        Action   = ["iot:Publish", "iot:RetainPublish"]
        Resource = ["${local.iot_arn}:topic/fleet/*/cmd", "${local.iot_arn}:topic/fleet/*/config/desired"]
      },
    ]
  })
}

resource "aws_iot_policy_attachment" "backend" {
  policy = aws_iot_policy.backend.name
  target = aws_iot_certificate.backend.arn
}
