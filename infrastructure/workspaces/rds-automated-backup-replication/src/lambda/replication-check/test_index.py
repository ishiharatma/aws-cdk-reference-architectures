"""Unit tests for the replication check (python3 -m unittest, no AWS access)."""

import unittest
from datetime import datetime, timedelta, timezone

import index

NOW = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)
REPLICATION_ARN = "arn:aws:rds:ap-northeast-3:123456789012:auto-backup:ab-example"


def source(status="available", latest=NOW - timedelta(minutes=5), registered=True):
    db = {"DBInstanceStatus": status, "LatestRestorableTime": latest}
    if registered:
        db["DBInstanceAutomatedBackupsReplications"] = [{"DBInstanceAutomatedBackupsArn": REPLICATION_ARN}]
    return db


def replicated(status="replicating", latest=NOW - timedelta(minutes=20)):
    return {"Status": status, "RestoreWindow": {"LatestTime": latest}}


class EvaluateTest(unittest.TestCase):
    def test_healthy_replication_reports_lag_and_age(self):
        metrics = index.evaluate(source(), replicated(), "ap-northeast-3", NOW)
        self.assertEqual(metrics, {"ReplicationHealthy": 1.0, "ReplicationLagMinutes": 15.0, "SourceBackupAgeMinutes": 5.0})

    def test_not_registered_is_unhealthy(self):
        metrics = index.evaluate(source(registered=False), None, "ap-northeast-3", NOW)
        self.assertEqual(metrics["ReplicationHealthy"], 0.0)

    def test_registered_for_another_region_is_unhealthy(self):
        metrics = index.evaluate(source(), replicated(), "us-west-2", NOW)
        self.assertEqual(metrics["ReplicationHealthy"], 0.0)

    def test_destination_not_replicating_is_unhealthy(self):
        metrics = index.evaluate(source(), replicated(status="pending"), "ap-northeast-3", NOW)
        self.assertEqual(metrics["ReplicationHealthy"], 0.0)

    def test_missing_restore_window_is_unhealthy_without_lag(self):
        metrics = index.evaluate(source(), {"Status": "replicating"}, "ap-northeast-3", NOW)
        self.assertEqual(metrics["ReplicationHealthy"], 0.0)
        self.assertNotIn("ReplicationLagMinutes", metrics)

    def test_stopped_source_only_checks_registration(self):
        self.assertEqual(index.evaluate(source(status="stopped"), None, "ap-northeast-3", NOW), {"ReplicationHealthy": 1.0})
        self.assertEqual(
            index.evaluate(source(status="stopped", registered=False), None, "ap-northeast-3", NOW),
            {"ReplicationHealthy": 0.0},
        )

    def test_destination_ahead_of_source_is_zero_lag(self):
        metrics = index.evaluate(source(), replicated(latest=NOW), "ap-northeast-3", NOW)
        self.assertEqual(metrics["ReplicationLagMinutes"], 0.0)

    def test_naive_datetimes_are_ignored(self):
        metrics = index.evaluate(source(latest=datetime(2026, 1, 1, 11, 55)), replicated(), "ap-northeast-3", NOW)
        self.assertEqual(metrics["ReplicationHealthy"], 0.0)
        self.assertNotIn("SourceBackupAgeMinutes", metrics)


if __name__ == "__main__":
    unittest.main()
