# Restore drill: a throwaway server built from nothing (code + configuration + archive) to prove the three layers
# are really separate. Its own state, so the live server is never in the plan; it reads the archive and can
# write nothing there. CI (drill.yml) applies it, deploys, checks, then destroys it.
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  backend "s3" { # the bucket is the install's own, given at init (TF_CLI_ARGS_init, infra/server/admin.sh and CI)
    key    = "dojo/drill.tfstate"
    region = "us-east-1"
  }
}

provider "aws" {
  region = "us-east-1"
}

data "aws_caller_identity" "me" {}

locals {
  account = data.aws_caller_identity.me.account_id
  archive = "dojo-archive-${local.account}"
  deploy  = "dojo-deploy-${local.account}"
}

# Canonical publishes its current Ubuntu image here, so no account id is kept.
data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id"
}

resource "aws_iam_role" "drill" {
  name = "dojo-drill"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.drill.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Read only: the archive and the release tarballs. No secrets, so no source can be captured twice.
resource "aws_iam_role_policy" "drill" {
  name = "dojo-drill"
  role = aws_iam_role.drill.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = ["arn:aws:s3:::${local.archive}"] },
      { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectAttributes"], Resource = ["arn:aws:s3:::${local.archive}/*", "arn:aws:s3:::${local.deploy}/releases/*"] },
    ]
  })
}

resource "aws_iam_instance_profile" "drill" {
  name = "dojo-drill"
  role = aws_iam_role.drill.name
}

resource "aws_security_group" "drill" {
  name        = "dojo-drill"
  description = "Nothing in; out for packages and S3"
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_instance" "drill" {
  ami                    = nonsensitive(data.aws_ssm_parameter.ubuntu.value)
  instance_type          = "r7g.large" # the live box's shape at half size: enough to pull and index the whole archive
  iam_instance_profile   = aws_iam_instance_profile.drill.name
  vpc_security_group_ids = [aws_security_group.drill.id]
  # The live server's own first boot, then: no API sources, no nightly pass, a local token and its own address (no
  # Parameter Store, where the live server finds its domain: without one every request ends the process).
  user_data = join("\n", [
    templatefile("${path.module}/../server/bootstrap.sh", { domain = "drill.invalid", archive = local.archive }),
    "mkdir -p /etc/systemd/system/dojo.service.d",
    "printf '[Service]\\nEnvironment=DOJO_API_SOURCES=0\\nEnvironment=DOJO_DREAM=0\\nEnvironment=DOJO_TOKEN_PARAM=\\nEnvironment=DOJO_PUBLIC_URL=https://drill.invalid\\n' > /etc/systemd/system/dojo.service.d/drill.conf",
    "systemctl daemon-reload",
    "shutdown -h +700", # terminates the box (see below) even if CI never destroys it
  ])
  root_block_device {
    volume_size = 200
    volume_type = "gp3"
    encrypted   = true
  }
  metadata_options {
    http_tokens = "required"
  }
  instance_initiated_shutdown_behavior = "terminate" # the drill's own deadline (drill.yml) ends it even if CI does not
  tags                                 = { Name = "dojo-drill" }
}

output "instance_id" {
  value = aws_instance.drill.id
}
