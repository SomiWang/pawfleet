output "url" {
  description = "The site (HTTPS certificate is issued a minute or two after boot)"
  value       = "https://${local.site_address}"
}

output "basic_auth_user" {
  value = var.basic_auth_user
}

output "basic_auth_password" {
  value     = random_password.basic_auth.result
  sensitive = true
}

output "instance_id" {
  value = aws_instance.app.id
}

output "iot_endpoint" {
  value = data.aws_iot_endpoint.data.endpoint_address
}

output "redeploy_command" {
  description = "Pull the latest code on the instance and rebuild"
  value       = "aws ssm send-command --profile ${var.aws_profile} --region ${var.region} --instance-ids ${aws_instance.app.id} --document-name AWS-RunShellScript --parameters commands='bash /opt/pawfleet/src/deploy/aws/deploy.sh'"
}

output "shell_command" {
  description = "Open a shell on the instance (needs the Session Manager plugin)"
  value       = "aws ssm start-session --profile ${var.aws_profile} --region ${var.region} --target ${aws_instance.app.id}"
}
