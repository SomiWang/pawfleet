variable "mqtt_broker" {
  description = "\"mosquitto\": broker container on the EC2 instance (works on the AWS Free plan). \"iot-core\": AWS IoT Core with one X.509 certificate per robot (needs a paid plan, billed per message)."
  type        = string
  default     = "mosquitto"
  validation {
    condition     = contains(["mosquitto", "iot-core"], var.mqtt_broker)
    error_message = "mqtt_broker must be \"mosquitto\" or \"iot-core\"."
  }
}

variable "region" {
  description = "Everything runs in one region. AWS IoT Core is not offered in Taipei (ap-east-2), so Tokyo is the default."
  type        = string
  default     = "ap-northeast-1"
}

variable "aws_profile" {
  description = "AWS CLI profile with credentials for the target account"
  type        = string
  default     = "pawfleet"
}

variable "robot_count" {
  description = "Number of simulated robots (with iot-core, each gets its own IoT thing and X.509 certificate)"
  type        = number
  default     = 10
}

variable "instance_type" {
  description = "EC2 instance type (Graviton / arm64)"
  type        = string
  default     = "t4g.small"
}

variable "repo_url" {
  description = "Public Git repository the instance clones and builds"
  type        = string
  default     = "https://github.com/SomiWang/pawfleet.git"
}

variable "repo_ref" {
  description = "Branch or tag to deploy"
  type        = string
  default     = "main"
}

variable "alert_email" {
  description = "Email address for budget alerts"
  type        = string
}

variable "monthly_budget_usd" {
  description = "Monthly budget; alerts at 80% actual and 100% forecast"
  type        = number
  default     = 40
}

variable "basic_auth_user" {
  description = "User name for the site's basic auth (the password is generated and shown as an output)"
  type        = string
  default     = "demo"
}

variable "basic_auth_password" {
  description = "Optional fixed password for the site's basic auth; leave empty to use a generated one. Set it in terraform.tfvars, never in git."
  type        = string
  default     = ""
  sensitive   = true
}
