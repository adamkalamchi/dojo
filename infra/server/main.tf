# One small ARM server: dojo + Postgres + Caddy (automatic HTTPS). No SSH; admin via SSM.
# The database on it is derived and rebuildable from the S3 archive.
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws        = { source = "hashicorp/aws", version = "~> 6.0" }
    cloudflare = { source = "cloudflare/cloudflare", version = "~> 5.0" }
  }
  backend "s3" { # the bucket is the install's own, given at init (TF_CLI_ARGS_init, infra/server/admin.sh and CI)
    key    = "dojo/server.tfstate"
    region = "us-east-1"
  }
}

provider "aws" {
  region = "us-east-1"
}

provider "cloudflare" {} # CLOUDFLARE_API_TOKEN from the environment

# Configuration, and CI's apply logs are public: sensitive keeps both out of every plan.
variable "domain" {
  type      = string # the server's address, e.g. mcp.example.com: "Dojo domain" in the vault and Parameter Store
  sensitive = true
}

variable "cloudflare_zone_id" {
  type      = string
  sensitive = true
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

resource "aws_s3_bucket" "deploy" {
  bucket = local.deploy
}

resource "aws_s3_bucket_public_access_block" "deploy" {
  bucket                  = aws_s3_bucket.deploy.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_iam_role" "server" {
  name = "dojo-server"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.server.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Where the owner's apps write outside the archive: configuration, one SecureString per app under /dojo/app-writes, each
# "bucket/key" (a trailing * for a prefix). Sensitive, so a plan in a public log never shows where.
data "aws_ssm_parameters_by_path" "app_writes" {
  path = "/dojo/app-writes"
}

resource "aws_iam_role_policy" "server" {
  name = "dojo-server"
  role = aws_iam_role.server.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([for w in data.aws_ssm_parameters_by_path.app_writes.values : { Effect = "Allow", Action = ["s3:PutObject"], Resource = "arn:aws:s3:::${w}" }], [
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = ["arn:aws:s3:::${local.archive}", aws_s3_bucket.deploy.arn] },
      { Effect = "Allow", Action = ["s3:PutObject", "s3:GetObject", "s3:GetObjectAttributes"], Resource = "arn:aws:s3:::${local.archive}/*" },
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = "${aws_s3_bucket.deploy.arn}/*" },
      { Effect = "Allow", Action = ["s3:PutObject"], Resource = "${aws_s3_bucket.deploy.arn}/ci/*" }, # the hashed private-name list CI checks against
      # The hosted customers' daily count (infra/hosted/join/usage.mjs), numbers only, for the owner's chart.
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = "arn:aws:s3:::dojo-hosted-${local.account}/telemetry/usage/*" },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = "arn:aws:s3:::dojo-hosted-${local.account}", Condition = { StringLike = { "s3:prefix" = "telemetry/usage/*" } } },
      { Effect = "Allow", Action = ["ssm:GetParameter", "ssm:GetParametersByPath"], Resource = ["arn:aws:ssm:us-east-1:${local.account}:parameter/dojo/*", "arn:aws:ssm:us-east-1:${local.account}:parameter/dojo"] },
      { Effect = "Allow", Action = ["ce:GetCostAndUsage"], Resource = "*" }, # the daily cost report's fixed layer (AWS by service)
      # Rotating sign-ins store their newest token (a Google reconnect, a refresh that rotates it; an app's too): only
      # secrets named as one ("... refresh token", "... OAuth") are writable.
      { Effect = "Allow", Action = ["ssm:PutParameter"], Resource = [for p in ["*_refresh_token*", "*_OAuth"] : "arn:aws:ssm:us-east-1:${local.account}:parameter/dojo/secret/${p}"] },
    ])
  })
}

resource "aws_iam_instance_profile" "server" {
  name = "dojo-server"
  role = aws_iam_role.server.name
}

resource "aws_security_group" "server" {
  name        = "dojo-server"
  description = "HTTPS in (and HTTP for certificate issuance); no SSH"
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    from_port   = 80
    to_port     = 80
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

resource "aws_instance" "server" {
  ami = nonsensitive(data.aws_ssm_parameter.ubuntu.value)
  # 16 GB holds what search reads, not the whole index: a new question answers in under a second once warm, slower for
  # some minutes after a restart. Memory-heavy and non-burstable, so no CPU-credit throttling. After a resize: tune.sh.
  instance_type          = "r7g.large"
  iam_instance_profile   = aws_iam_instance_profile.server.name
  vpc_security_group_ids = [aws_security_group.server.id]
  user_data = templatefile("${path.module}/bootstrap.sh", {
    domain  = var.domain
    archive = local.archive
  })
  user_data_replace_on_change = false
  root_block_device {
    volume_size = 200
    volume_type = "gp3"
    iops        = 3000 # what gp3 includes: only the nightly rewrite and the minutes after a restart ever reach it
    throughput  = 125
    encrypted   = true
  }
  metadata_options {
    http_tokens = "required"
  }
  tags = { Name = "dojo-server" }
  lifecycle {
    ignore_changes = [ami, user_data] # bootstrap is for new boxes; live boxes change via deploy/SSM
  }
}

resource "aws_eip" "server" {
  instance = aws_instance.server.id
  domain   = "vpc"
}

resource "cloudflare_dns_record" "mcp" {
  zone_id = var.cloudflare_zone_id
  name    = var.domain
  type    = "A"
  content = aws_eip.server.public_ip
  ttl     = 300
  proxied = false
}

output "instance_id" {
  value = aws_instance.server.id
}

output "deploy_bucket" {
  value = aws_s3_bucket.deploy.id
}

output "ip" {
  value     = aws_eip.server.public_ip
  sensitive = true # CI's apply log is public; `tf.sh output -raw ip` still prints it on a Mac
}
