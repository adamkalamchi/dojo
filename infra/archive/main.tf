# The canonical archive: append-only, versioned, Object Lock, no deletes.
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  backend "s3" { # the bucket is the install's own, given at init (TF_CLI_ARGS_init, infra/server/admin.sh and CI)
    key    = "dojo/archive.tfstate"
    region = "us-east-1"
  }
}

provider "aws" {
  region = "us-east-1"
}

data "aws_caller_identity" "me" {}

locals {
  bucket = "dojo-archive-${data.aws_caller_identity.me.account_id}"
}

resource "aws_s3_bucket" "archive" {
  bucket              = local.bucket
  object_lock_enabled = true
}

resource "aws_s3_bucket_versioning" "archive" {
  bucket = aws_s3_bucket.archive.id
  versioning_configuration { status = "Enabled" }
}

# Every object version is retained. Governance mode: only an explicit bypass can remove one,
# and the bucket policy below denies that bypass to everyone.
resource "aws_s3_bucket_object_lock_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    default_retention {
      mode  = "GOVERNANCE"
      years = 100
    }
  }
  depends_on = [aws_s3_bucket_versioning.archive]
}

resource "aws_s3_bucket_public_access_block" "archive" {
  bucket                  = aws_s3_bucket.archive.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule { object_ownership = "BucketOwnerEnforced" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_policy" "archive" {
  bucket = aws_s3_bucket.archive.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "NoDeletes"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:DeleteObject", "s3:DeleteObjectVersion", "s3:BypassGovernanceRetention", "s3:PutLifecycleConfiguration"]
        Resource  = [aws_s3_bucket.archive.arn, "${aws_s3_bucket.archive.arn}/*"]
      },
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.archive.arn, "${aws_s3_bucket.archive.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.archive]
}

# The always-on collector writes and reads; it cannot delete or change bucket settings.
resource "aws_iam_user" "writer" {
  name = "dojo-archive-writer"
}

resource "aws_iam_user_policy" "writer" {
  name = "archive-append"
  user = aws_iam_user.writer.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:ListBucket", "s3:ListBucketVersions"], Resource = aws_s3_bucket.archive.arn },
      { Effect = "Allow", Action = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:GetObjectAttributes"], Resource = "${aws_s3_bucket.archive.arn}/*" },
    ]
  })
}

resource "aws_iam_access_key" "writer" {
  user = aws_iam_user.writer.name
}

output "bucket" {
  value = aws_s3_bucket.archive.id
}

output "writer_access_key_id" {
  value = aws_iam_access_key.writer.id
}

output "writer_secret_access_key" {
  value     = aws_iam_access_key.writer.secret
  sensitive = true
}
