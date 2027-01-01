# Insurance for a single server, for a few dollars a month: AWS moves the box to healthy hardware when the
# host fails and reboots it when it hangs; the disk is snapshotted daily (3 kept: the record itself is in the
# archive bucket). The down alert
# lives outside AWS, on the collector Mac (src/notify/digest.ts), because a dead server can't report itself.

resource "aws_cloudwatch_metric_alarm" "recover" {
  alarm_name          = "dojo-recover-on-host-failure"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions          = { InstanceId = aws_instance.server.id }
  alarm_actions       = ["arn:aws:automate:us-east-1:ec2:recover"]
}

resource "aws_cloudwatch_metric_alarm" "reboot" {
  alarm_name          = "dojo-reboot-on-hang"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_Instance"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions          = { InstanceId = aws_instance.server.id }
  alarm_actions       = ["arn:aws:automate:us-east-1:ec2:reboot"]
}

resource "aws_iam_role" "dlm" {
  name = "dojo-snapshots"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "dlm.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy_attachment" "dlm" {
  role       = aws_iam_role.dlm.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "daily" {
  description        = "dojo server disk daily 3 kept"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"
  policy_details {
    resource_types = ["INSTANCE"]
    target_tags    = { Name = "dojo-server" }
    schedule {
      name = "daily"
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["09:30"] # UTC, after the nightly rewrite
      }
      retain_rule { count = 3 }
      copy_tags = true
    }
  }
}
