# GitHub ships every green push: a role its workflow assumes by OIDC (no stored keys) that can upload a
# release and run the deploy on the server, nothing else.
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

# The owner's settings (never in the repo) name the GitHub subject that may ship: repo:<owner>@<id>/<repo>@<id>:environment:ship.
data "aws_ssm_parameter" "owner" {
  name = "/dojo/secret/Dojo_owner_settings"
}

locals {
  settings     = jsondecode(nonsensitive(data.aws_ssm_parameter.owner.value)) # not secrets; keeps plans readable
  ship_subject = local.settings.deploySubject
  # The owner's apps repo (docs/apps.md), if any, ships its bundle with the same role: its subject is a setting too.
  apps_subject = try(local.settings.appsSubject, null)
  # GitHub's subject carries the immutable owner and repo ids. Trusting the ids under any repo name lets a repo be renamed
  # and keep shipping, while a re-created repo under an old name never can.
  pinned = { for k, s in { ship = local.ship_subject, apps = local.apps_subject } : k => replace(s, "/\\/[^@/]+@(\\d+):/", "/*@$1:") if s != null }
  # The administrator role's subject: the same repo in its own GitHub environment, `infra`, which only main may use
  # (a deployment branch rule), so a branch's code, which runs with `ship`, can never assume it.
  infra_subject = replace(local.pinned.ship, "/:environment:[^:]+$/", ":environment:infra")
  ship = {
    Effect    = "Allow"
    Action    = "sts:AssumeRoleWithWebIdentity"
    Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
    Condition = {
      StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }
      StringLike   = { "token.actions.githubusercontent.com:sub" = local.pinned.ship }
    }
  }
}

resource "aws_iam_role" "deploy" {
  name = "dojo-deploy"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([local.ship], [for s in compact([try(local.pinned.apps, "")]) : merge(local.ship, {
      Condition = {
        StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }
        StringLike   = { "token.actions.githubusercontent.com:sub" = s }
      }
    })])
  })
}

resource "aws_iam_role_policy" "deploy" {
  name = "dojo-deploy"
  role = aws_iam_role.deploy.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:PutObject", "s3:GetObject"], Resource = "${aws_s3_bucket.deploy.arn}/releases/*" },
      # The change a model reviews on the server before it lands (ci/review.ts).
      { Effect = "Allow", Action = "s3:PutObject", Resource = "${aws_s3_bucket.deploy.arn}/ci/review/*" },
      # The privacy check: the hashed private-name list and its key, read only.
      { Effect = "Allow", Action = "s3:GetObject", Resource = "${aws_s3_bucket.deploy.arn}/ci/*" },
      { Effect = "Allow", Action = "ssm:GetParameter", Resource = [for p in ["PII_hash_key", "Dojo_private_terms"] : "arn:aws:ssm:us-east-1:${local.account}:parameter/dojo/secret/${p}"] },
      { Effect = "Allow", Action = "ssm:SendCommand", Resource = [aws_instance.server.arn, "arn:aws:ssm:us-east-1::document/AWS-RunShellScript"] },
      { Effect = "Allow", Action = ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations"], Resource = "*" },
      # The stable release line waits for a clean day: no server alarm since a commit shipped (stable.yml).
      { Effect = "Allow", Action = "cloudwatch:DescribeAlarmHistory", Resource = "*" },
    ]
  })
}

output "deploy_role" {
  value = aws_iam_role.deploy.arn
}

# Infrastructure changes ship like code: a green push that touches the Terraform has main apply it (ci.yml, job infra;
# infra.yml), so no Mac is needed. Terraform manages IAM itself, so this role is an administrator; it trusts only dojo's
# `infra` environment (infra.yml, drill.yml, hosted.yml), never `ship`, which every branch's gates hold, nor the apps.
resource "aws_iam_role" "terraform" {
  name = "dojo-terraform"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [merge(local.ship, {
    Condition = merge(local.ship.Condition, { StringLike = { "token.actions.githubusercontent.com:sub" = local.infra_subject } })
  })] })
}

resource "aws_iam_role_policy_attachment" "terraform" {
  role       = aws_iam_role.terraform.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}

# The Cloudflare keys CI's Terraform reads (the Mac's admin.sh reads the vault).
variable "cloudflare_api_token" {
  type      = string
  sensitive = true
}

resource "aws_ssm_parameter" "cloudflare" {
  for_each = { Cloudflare_API_token = var.cloudflare_api_token, Cloudflare_zone_ID = var.cloudflare_zone_id }
  name     = "/dojo/secret/${each.key}"
  type     = "SecureString"
  value    = each.value
}

# The API token was already in Parameter Store before Terraform managed it.
import {
  to = aws_ssm_parameter.cloudflare["Cloudflare_API_token"]
  id = "/dojo/secret/Cloudflare_API_token"
}
