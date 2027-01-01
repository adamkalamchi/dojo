# One customer: a KMS key only their attested server can use, an encrypted data disk, the server, its address,
# and the S3 access their Mac uses (their sealed copy and unlock answers; nothing it holds is readable here).
terraform {
  required_providers {
    aws        = { source = "hashicorp/aws" }
    cloudflare = { source = "cloudflare/cloudflare" }
  }
}

variable "id" { type = string }
variable "account" { type = string }
variable "bucket" { type = string }
variable "releases" { type = list(object({ version = string, pcr4 = string, pcr12 = string, ami = string })) }
variable "ami" { type = string }
variable "zone" { type = string }
variable "zone_id" { type = string }
variable "alert_email" { type = string }

# Small to start: resized on the evidence of its health telemetry; a customer can be given another
# size in their customers.json entry.
variable "type" {
  type     = string
  nullable = false
  default  = "m7g.medium" # Graviton3, which attests: on t4g (Graviton2) the TPM refused to make an attestation document
}
variable "disk_gb" {
  type     = number
  nullable = false
  default  = 50
}
variable "suspended" {
  type    = bool
  default = false # stopped for payment (join/billing.mjs): every apply keeps it stopped until they pay again
}
variable "paused" {
  type    = bool
  default = false # suspended by the owner, with no end set (no subscription): no address or alarms either
}
variable "budget_usd" {
  type = number # the operator's alert_usd_month (operator.sh): above what a server, its disk and address cost
}

locals {
  name   = "dojo-${var.id}"
  tags   = { Name = local.name, dojo-customer = var.id } # dojo-customer is also what its cost budget counts
  prefix = "arn:aws:s3:::${var.bucket}/customers/${var.id}/"
  domain = "${var.id}.${var.zone}"
}

resource "aws_iam_role" "server" {
  name = local.name
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "server" {
  name = local.name
  role = aws_iam_role.server.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:GetObjectAttributes"], Resource = "${local.prefix}*" },
      { Effect = "Allow", Action = "s3:ListBucket", Resource = "arn:aws:s3:::${var.bucket}", Condition = { StringLike = { "s3:prefix" = "customers/${var.id}/*" } } },
      { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = aws_kms_key.share.arn },
    ]
  })
}

resource "aws_iam_instance_profile" "server" {
  name = local.name
  role = aws_iam_role.server.name
}

# Share A. The account keeps managing the key but cannot use it: Decrypt and GenerateDataKey are allowed only
# to this customer's server, and only with an attestation whose measurements are one approved release: one statement
# per release, each with both of its measurements, so no mix of two releases' values passes. An admin who rewrote this
# policy would still lack share B, which only the customer's Mac gives, and only to that image.
resource "aws_kms_key" "share" {
  description             = "${local.name}: disk share A, released only to an attested published image"
  deletion_window_in_days = 7
  tags                    = local.tags
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid       = "AccountManagesButCannotUse"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${var.account}:root" }
        NotAction = ["kms:Decrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*", "kms:CreateGrant", "kms:Encrypt"]
        Resource  = "*"
        }], [for r in var.releases : {
        Sid       = "Release${r.version}"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.server.arn }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = "*"
        Condition = {
          StringEqualsIgnoreCase = {
            "kms:RecipientAttestation:NitroTPMPCR4"  = r.pcr4
            "kms:RecipientAttestation:NitroTPMPCR12" = r.pcr12
          }
        }
    }])
  })
}

resource "aws_security_group" "server" {
  name        = local.name
  description = "HTTPS in (and HTTP for its certificate); nothing else"
  dynamic "ingress" {
    for_each = [80, 443]
    content {
      from_port   = ingress.value
      to_port     = ingress.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# A new release replaces the server; the data disk stays and the new image reopens it (with the Mac's approval).
resource "aws_instance" "server" {
  ami                    = var.ami
  instance_type          = var.type
  availability_zone      = aws_ebs_volume.data.availability_zone # the server follows its disk
  iam_instance_profile   = aws_iam_instance_profile.server.name
  vpc_security_group_ids = [aws_security_group.server.id]
  metadata_options {
    http_tokens            = "required"
    instance_metadata_tags = "enabled" # the image has no user data; it learns who it serves from its tags
  }
  tags = merge(local.tags, {
    dojo-bucket  = var.bucket
    dojo-kms-key = aws_kms_key.share.key_id
    dojo-domain  = local.domain
  })
}

# A server stopped for payment stays stopped through an apply, a new release's replacement included. It stops only once
# its disk is attached: AWS refuses to attach a disk to a server that is stopping.
resource "aws_ec2_instance_state" "suspended" {
  count       = var.suspended ? 1 : 0
  instance_id = aws_instance.server.id
  state       = "stopped"
  depends_on  = [aws_volume_attachment.data]
}

data "aws_ec2_instance_type_offerings" "here" {
  location_type = "availability-zone"
  filter {
    name   = "instance-type"
    values = [var.type]
  }
}

# The customer's data, LUKS inside (dojo-unseal). It outlives every server, and Terraform never replaces or destroys
# it: a lost disk is rebuilt from the sealed copy (docs/hosted.md), and a customer who leaves is dropped by hand.
resource "aws_ebs_volume" "data" {
  availability_zone = sort(data.aws_ec2_instance_type_offerings.here.locations)[0]
  size              = var.disk_gb
  type              = "gp3"
  encrypted         = true
  tags              = local.tags
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [availability_zone] # set once, where the server type was offered
  }
}

resource "aws_volume_attachment" "data" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.data.id
  instance_id                    = aws_instance.server.id
  stop_instance_before_detaching = true # a replaced server lets go of the disk cleanly
}

# AWS bills an address and alarms while the server is stopped too, so a server the owner paused has none. To bring it
# back: take `suspended` off its customers.json entry, apply (a new address, the same name), then start it.
resource "aws_eip" "server" {
  count    = var.paused ? 0 : 1
  instance = aws_instance.server.id
  domain   = "vpc"
  tags     = local.tags
}

# As the owner's server: AWS moves it to healthy hardware when the host fails and reboots it when it hangs; either
# way the Mac unlocks it again.
resource "aws_cloudwatch_metric_alarm" "status" {
  for_each            = var.paused ? {} : { recover = "StatusCheckFailed_System", reboot = "StatusCheckFailed_Instance" }
  alarm_name          = "${local.name}-${each.key}"
  namespace           = "AWS/EC2"
  metric_name         = each.value
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions          = { InstanceId = aws_instance.server.id }
  alarm_actions       = ["arn:aws:automate:us-east-1:ec2:${each.key}"]
}

# The owner hears when a customer's server is on course to cost more than planned this month.
resource "aws_budgets_budget" "cost" {
  name         = local.name
  budget_type  = "COST"
  limit_amount = var.budget_usd
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  cost_filter {
    name   = "TagKeyValue"
    values = [format("user:dojo-customer$%s", var.id)]
  }
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}

resource "cloudflare_dns_record" "server" {
  count   = var.paused ? 0 : 1
  zone_id = var.zone_id
  name    = local.domain
  type    = "A"
  content = aws_eip.server[0].public_ip
  ttl     = 300
  proxied = false
}

# The customer's Mac: reads and writes only its own place; what it writes there is sealed or encrypted to the server.
# Its access keys are made by the join service, straight for the Mac; they go with the user when the customer leaves.
resource "aws_iam_user" "mac" {
  name          = "${local.name}-mac"
  force_destroy = true
}

resource "aws_iam_user_policy" "mac" {
  name = "${local.name}-mac"
  user = aws_iam_user.mac.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:GetObjectAttributes"], Resource = "${local.prefix}*" },
      { Effect = "Allow", Action = "s3:ListBucket", Resource = "arn:aws:s3:::${var.bucket}", Condition = { StringLike = { "s3:prefix" = "customers/${var.id}/*" } } },
      # What only the server, the operator's workflow or the join service write: the server's health (which resizes it),
      # its share A, its unlock requests and TLS key reports, resize news and billing notices.
      {
        Effect   = "Deny", Action = "s3:PutObject",
        Resource = [for k in ["telemetry/*-server.json", "telemetry/*-operator.json", "telemetry/*-join.json", "telemetry/resize.json", "telemetry/billing.json", "share-a.enc", "unlock/*.cbor", "unlock/*.pin"] : "${local.prefix}${k}"]
      },
    ]
  })
}

output "server" {
  value = { instance = aws_instance.server.id, disk = aws_ebs_volume.data.id, domain = local.domain, kms_key = aws_kms_key.share.key_id, mac_user = aws_iam_user.mac.name }
}

# These had no count before: the live ones are kept, not remade.
moved {
  from = aws_eip.server
  to   = aws_eip.server[0]
}

moved {
  from = cloudflare_dns_record.server
  to   = cloudflare_dns_record.server[0]
}
