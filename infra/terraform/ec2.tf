# ─── One EC2 instance running deploy/aws/compose.yml ───

data "aws_ssm_parameter" "al2023_arm64" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

data "aws_vpc" "default" {
  default = true
}

resource "aws_security_group" "web" {
  name        = "pawfleet-web"
  description = "HTTP/HTTPS only; admin access goes through SSM Session Manager, so no SSH port"
  vpc_id      = data.aws_vpc.default.id

  ingress {
    description = "HTTP (redirect to HTTPS and ACME challenge)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "instance" {
  name = "pawfleet-instance"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Only this project's parameters
resource "aws_iam_role_policy" "read_params" {
  name = "read-pawfleet-params"
  role = aws_iam_role.instance.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
      Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter/pawfleet/*"
    }]
  })
}

resource "aws_iam_instance_profile" "instance" {
  name = "pawfleet-instance"
  role = aws_iam_role.instance.name
}

resource "aws_eip" "web" {
  domain = "vpc"
  tags   = { Name = "pawfleet" }
}

resource "aws_instance" "app" {
  ami                    = data.aws_ssm_parameter.al2023_arm64.value
  instance_type          = var.instance_type
  iam_instance_profile   = aws_iam_instance_profile.instance.name
  vpc_security_group_ids = [aws_security_group.web.id]

  user_data = templatefile("${path.module}/user-data.sh.tftpl", {
    repo_url = var.repo_url
    repo_ref = var.repo_ref
  })
  # Changing the bootstrap script rebuilds the instance; data lives in Docker volumes on the root disk
  user_data_replace_on_change = true

  metadata_options {
    http_tokens = "required" # IMDSv2 only
  }

  root_block_device {
    volume_size = 20
    volume_type = "gp3"
    encrypted   = true
  }

  tags = { Name = "pawfleet" }

  # The parameters must exist before the instance boots and reads them
  depends_on = [aws_ssm_parameter.dotenv, aws_ssm_parameter.cert]

  lifecycle {
    # The AMI comes from the "latest Amazon Linux 2023" SSM parameter, which moves every few weeks.
    # Without this, a routine apply would replace the instance (and its data) just because a newer image exists.
    ignore_changes = [ami]
  }
}

resource "aws_eip_association" "web" {
  instance_id   = aws_instance.app.id
  allocation_id = aws_eip.web.id
}
