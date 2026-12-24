"""Check the cross-Region replication of an RDS instance's automated backups and publish metrics.

RDS emits no event when the replication stops or falls behind, so this function runs on a schedule.

Metrics (dimension: DBInstanceIdentifier):
- ReplicationHealthy: 1 when the replication is registered for DESTINATION_REGION and, while the source is
  available, the replicated backups are "replicating" and both restorable times can be read. Otherwise 0.
  While the source is not available (stopped, for example) only the registration is checked.
- ReplicationLagMinutes: source LatestRestorableTime minus the destination RestoreWindow.LatestTime.
  Published only while the source is available and both times are known.
- SourceBackupAgeMinutes: now minus the source LatestRestorableTime, so a source that stopped producing
  backups is noticed even when the destination keeps up with it. Published only while the source is available.
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone
from typing import Any, Optional

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)


def find_replication_arn(db_instance: dict[str, Any], destination_region: str) -> Optional[str]:
    """ARN of the replicated automated backups in destination_region, if the replication is registered."""
    for replication in db_instance.get("DBInstanceAutomatedBackupsReplications") or []:
        arn = replication.get("DBInstanceAutomatedBackupsArn") or ""
        parts = arn.split(":")
        if len(parts) > 3 and parts[3] == destination_region:
            return arn
    return None


def minutes_between(later: Any, earlier: Any) -> Optional[float]:
    """Minutes from earlier to later (never negative), or None when either is not an aware datetime."""
    if not isinstance(later, datetime) or not isinstance(earlier, datetime):
        return None
    if later.tzinfo is None or earlier.tzinfo is None:
        return None
    return max(0.0, (later - earlier).total_seconds() / 60)


def evaluate(
    db_instance: dict[str, Any],
    replicated: Optional[dict[str, Any]],
    destination_region: str,
    now: datetime,
) -> dict[str, float]:
    """Metric values for one check."""
    registered = find_replication_arn(db_instance, destination_region) is not None
    if db_instance.get("DBInstanceStatus") != "available":
        return {"ReplicationHealthy": 1.0 if registered else 0.0}

    source_latest = db_instance.get("LatestRestorableTime")
    destination_latest = ((replicated or {}).get("RestoreWindow") or {}).get("LatestTime")
    lag = minutes_between(source_latest, destination_latest)
    age = minutes_between(now, source_latest)

    healthy = registered and replicated is not None and replicated.get("Status") == "replicating" and lag is not None
    metrics = {"ReplicationHealthy": 1.0 if healthy else 0.0}
    if lag is not None:
        metrics["ReplicationLagMinutes"] = round(lag, 1)
    if age is not None:
        metrics["SourceBackupAgeMinutes"] = round(age, 1)
    return metrics


def handler(_event: Any, _context: Any) -> dict[str, float]:
    """Scheduled entry point."""
    db_instance_id = os.environ["SOURCE_DB_INSTANCE_ID"]
    destination_region = os.environ["DESTINATION_REGION"]
    namespace = os.environ["METRIC_NAMESPACE"]

    source_rds = boto3.client("rds")
    db_instance = source_rds.describe_db_instances(DBInstanceIdentifier=db_instance_id)["DBInstances"][0]

    replicated = None
    arn = find_replication_arn(db_instance, destination_region)
    if arn is not None:
        destination_rds = boto3.client("rds", region_name=destination_region)
        backups = destination_rds.describe_db_instance_automated_backups(DBInstanceAutomatedBackupsArn=arn)
        replicated = next(iter(backups.get("DBInstanceAutomatedBackups") or []), None)

    metrics = evaluate(db_instance, replicated, destination_region, datetime.now(timezone.utc))
    logger.info("source=%s status=%s metrics=%s", db_instance_id, db_instance.get("DBInstanceStatus"), metrics)

    boto3.client("cloudwatch").put_metric_data(
        Namespace=namespace,
        MetricData=[
            {
                "MetricName": name,
                "Dimensions": [{"Name": "DBInstanceIdentifier", "Value": db_instance_id}],
                "Value": value,
                "Unit": "None" if name == "ReplicationHealthy" else "Count",
            }
            for name, value in metrics.items()
        ],
    )
    return metrics
