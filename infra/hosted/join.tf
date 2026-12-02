# The join service (join/): an invited customer's Mac claims a server with no step by the owner, and every five minutes
# its watch, a function of its own, watches the servers, decides resizes and turns paid sign-ups into invitations
# (join/watch.mjs). A public function
# URL; what it may touch is listed here: the customer list, invites and claims, telemetry, its watch state, the Macs'
# access keys, and the values it reads from Parameter Store. It never reads a customer's data (all of it sealed anyway).
variable "repo" {
  type = string # owner/name on GitHub, whose hosted workflow makes the servers (from the workflow)
}

variable "customer_repo" {
  type = string # the repo customers are invited to read (the operator's settings, operator.sh repo)
}

data "archive_file" "join" {
  type        = "zip"
  source_dir  = "${path.module}/join"
  output_path = "${path.module}/.join.zip"
}

resource "aws_iam_role" "join" {
  name = "dojo-hosted-join"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "join_logs" {
  role       = aws_iam_role.join.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "join" {
  name = "dojo-hosted-join"
  role = aws_iam_role.join.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject"],
        Resource = [for k in ["customers.json", "watch.json", "invites/*", "claims/*", "jobs/*", "telemetry/*", "customers/*/telemetry/*"] : "${aws_s3_bucket.hosted.arn}/${k}"]
      },
      { Effect = "Allow", Action = "ec2:DescribeInstances", Resource = "*" },
      {
        # A server stopped outside a resize starts again; one whose payment stopped stops (join/watch.mjs).
        Effect = "Allow", Action = ["ec2:StartInstances", "ec2:StopInstances"], Resource = "arn:aws:ec2:us-east-1:${local.account}:instance/*",
        Condition = { Null = { "aws:ResourceTag/dojo-customer" = "false" } }
      },
      { Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.hosted.arn },
      {
        Effect   = "Allow", Action = "ssm:GetParameter",
        Resource = [for t in ["GitHub_collaborator_token", "Google_desktop_OAuth_client_ID", "Google_desktop_OAuth_client_secret", "Stripe_API_key", "Telegram_bot_token", "Telegram_chat_ID"] : "arn:aws:ssm:us-east-1:${local.account}:parameter/dojo/secret/${t}"]
      },
      { Effect = "Allow", Action = "kms:Decrypt", Resource = "*", Condition = { StringEquals = { "kms:ViaService" = "ssm.us-east-1.amazonaws.com" } } },
      {
        Effect   = "Allow", Action = ["iam:ListAccessKeys", "iam:CreateAccessKey", "iam:DeleteAccessKey"],
        Resource = "arn:aws:iam::${local.account}:user/dojo-*-mac"
      },
    ]
  })
}

variable "join_concurrency" {
  type    = number
  default = -1 # none: a new AWS account's Lambda limit can be as low as 10, which a reservation may not dip into (docs)
}

# The public service and the watch: one code, two functions, so a flood of public requests never runs as the watch. A
# flood can still take the account's concurrency; the schedule's invocations are queued and retried (for hours) until
# it passes, and join_concurrency caps the public one once the account's limit allows it.
resource "aws_lambda_function" "join" {
  for_each                       = { join = 30, watch = 120 } # the watch reads three days of each customer's events hourly
  function_name                  = each.key == "join" ? "dojo-hosted-join" : "dojo-hosted-watch"
  role                           = aws_iam_role.join.arn
  runtime                        = "nodejs22.x"
  architectures                  = ["arm64"]
  handler                        = "index.handler"
  filename                       = data.archive_file.join.output_path
  source_code_hash               = data.archive_file.join.output_base64sha256
  timeout                        = each.value
  reserved_concurrent_executions = each.key == "join" ? var.join_concurrency : -1
  environment {
    variables = { BUCKET = aws_s3_bucket.hosted.id, ZONE = var.zone, REPO = var.repo, CUSTOMER_REPO = var.customer_repo }
  }
}

moved {
  from = aws_lambda_function.join
  to   = aws_lambda_function.join["join"]
}

resource "aws_lambda_function_url" "join" {
  function_name      = aws_lambda_function.join["join"].function_name
  authorization_type = "NONE"
}

# A public function URL needs both grants since 2025: invoking the URL, and the function behind it.
resource "aws_lambda_permission" "join_url" {
  statement_id           = "public-url"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.join["join"].function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "join_invoke" {
  statement_id             = "public-url-invoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.join["join"].function_name
  principal                = "*"
  invoked_via_function_url = true
}

# The watch, every five minutes.
resource "aws_cloudwatch_event_rule" "watch" {
  name                = "dojo-hosted-watch"
  schedule_expression = "rate(5 minutes)"
}

resource "aws_cloudwatch_event_target" "watch" {
  rule = aws_cloudwatch_event_rule.watch.name
  arn  = aws_lambda_function.join["watch"].arn
}

resource "aws_lambda_permission" "watch" {
  statement_id  = "watch"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.join["watch"].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.watch.arn
}

output "join_url" {
  value = aws_lambda_function_url.join.function_url
}
