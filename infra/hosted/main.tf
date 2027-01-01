# Hosted dojo: one small locked server per customer, in this account, that the operator cannot read.
# The image (image/) is attested; each customer's KMS key releases its share only to a published image's
# fingerprint (releases.json), and the second share comes from the customer's Mac. Its own state, so the live
# server is never in the plan. The customer list (customers.json) lives in the hosted bucket, kept there by the join
# service (join.tf) and the hosted workflow, so no customer appears in this repo.
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws        = { source = "hashicorp/aws", version = "~> 6.0" }
    cloudflare = { source = "cloudflare/cloudflare", version = "~> 5.0" }
    archive    = { source = "hashicorp/archive", version = "~> 2.0" }
  }
  backend "s3" { # the bucket is the install's own, given at init (TF_CLI_ARGS_init, infra/server/admin.sh and CI)
    key    = "dojo/hosted.tfstate"
    region = "us-east-1"
  }
}

provider "aws" {
  region = "us-east-1"
}

provider "cloudflare" {} # CLOUDFLARE_API_TOKEN from the environment

variable "cloudflare_zone_id" {
  type = string
}

variable "zone" {
  type = string # customers are <id>.<zone>
}

variable "alert_usd" {
  type = number # the operator's monthly cost per customer that emails them (operator.sh alert_usd_month)
}

variable "alert_email" {
  type = string # where a customer's cost alert goes: the owner's own address, from Parameter Store
}

data "aws_caller_identity" "me" {}

# The hosted workflow writes an empty list before the first plan, so this is always there.
data "aws_s3_object" "customers" {
  bucket = "dojo-hosted-${data.aws_caller_identity.me.account_id}"
  key    = "customers.json"
}

locals {
  account   = data.aws_caller_identity.me.account_id
  bucket    = "dojo-hosted-${local.account}"
  customers = { for c in jsondecode(data.aws_s3_object.customers.body) : c.id => c }
  # Approved: the newest release and the one before it, while servers move onto the newest; older lines stay in
  # releases.json as the record of what ran, approved by nothing (src/hosted/unlock.ts reads them the same way).
  published = jsondecode(file("${path.module}/releases.json"))
  approved  = slice(local.published, max(0, length(local.published) - 2), length(local.published))
  releases  = [for r in local.approved : { version = r.version, pcr4 = r.pcr4, pcr12 = r.pcr12, ami = data.aws_ami.release[r.version].id }]
  current   = try(local.releases[length(local.releases) - 1], null)
}

# Each approved release's image, by the name the build registered it under (image/build.sh): its id is AWS's, not the repo's.
data "aws_ami" "release" {
  for_each = toset(local.approved[*].version)
  owners   = ["self"]
  filter {
    name   = "name"
    values = ["dojo-hosted-${each.key}"]
  }
}

# Every customer's sealed copy, shares and unlock requests: ciphertext only, kept in every version.
resource "aws_s3_bucket" "hosted" {
  bucket = local.bucket
}

resource "aws_s3_bucket_versioning" "hosted" {
  bucket = aws_s3_bucket.hosted.id
  versioning_configuration {
    status = "Enabled"
  }
}

# Overwritten objects (the Mac's answering note every five minutes, the lists) keep old versions 30 days, not forever;
# the join service's job records go after 30 days.
resource "aws_s3_bucket_lifecycle_configuration" "hosted" {
  bucket = aws_s3_bucket.hosted.id
  rule {
    id     = "old-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
  rule {
    id     = "jobs"
    status = "Enabled"
    filter {
      prefix = "jobs/"
    }
    expiration {
      days = 30
    }
  }
}

resource "aws_s3_bucket_public_access_block" "hosted" {
  bucket                  = aws_s3_bucket.hosted.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# The image builder (image/build.sh, run by hosted-image.yml): makes snapshots and registers images.
resource "aws_iam_role" "builder" {
  name = "dojo-hosted-builder"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "builder_ssm" {
  role       = aws_iam_role.builder.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "builder" {
  name = "dojo-hosted-builder"
  role = aws_iam_role.builder.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ebs:StartSnapshot", "ebs:PutSnapshotBlock", "ebs:CompleteSnapshot", "ec2:RegisterImage", "ec2:DescribeSnapshots", "ec2:CreateTags"], Resource = "*" },
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = "arn:aws:s3:::dojo-deploy-${local.account}/releases/*" },
      { Effect = "Allow", Action = ["s3:PutObject"], Resource = "${aws_s3_bucket.hosted.arn}/images/*" },
    ]
  })
}

resource "aws_iam_instance_profile" "builder" {
  name = "dojo-hosted-builder"
  role = aws_iam_role.builder.name
}

# Lets each customer's budget count what carries their tag.
resource "aws_ce_cost_allocation_tag" "customer" {
  tag_key = "dojo-customer"
  status  = "Active"
}

module "customer" {
  for_each = local.current == null ? {} : local.customers
  source   = "./customer"
  id       = each.key
  account  = local.account
  bucket   = aws_s3_bucket.hosted.id
  releases = local.releases
  # The release this customer's server is held on until they are away (join/watch.mjs, rollout); else the newest.
  ami = try([for r in local.releases : r.ami if r.version == each.value.release][0], local.current.ami, "")
  zone     = var.zone
  zone_id  = var.cloudflare_zone_id
  # A size other than the owner's, when customers.json gives one; null keeps the module's default.
  type        = try(each.value.type, null)
  disk_gb     = try(each.value.disk_gb, null)
  suspended   = try(each.value.suspended, null) != null
  paused      = try(each.value.suspended, null) != null && try(each.value.subscription, null) == null
  alert_email = var.alert_email
  budget_usd  = var.alert_usd
}

output "bucket" {
  value = aws_s3_bucket.hosted.id
}

output "customers" {
  value = { for id, c in module.customer : id => c.server }
}
