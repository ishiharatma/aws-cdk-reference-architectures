# RDS Automated Backup Replication Across Regions

Measured while deploy-verifying `rds-automated-backup-replication` (Tokyo to Osaka, December 2026) with an empty
PostgreSQL 17.9 `db.t4g.micro`, 20 GB, a customer managed key in each Region.

## Timings

| Step | Measured |
| --- | --- |
| Primary stack creation with replication | ~14 min |
| Stack complete to `Status: replicating` (`pending` before) | < 3 min |
| Recovery point in Osaka | 11 to 17 minutes behind the current time, advancing in 5-minute steps |
| `restore-db-instance-to-point-in-time --source-db-instance-automated-backups-arn` in Osaka to `available` | 11-14 min |

The restored instance uses the KMS key of the replicated backup. Contents were not compared.

## Two restorable times, two meanings of "lag"

Source `LatestRestorableTime` minus the DR `RestoreWindow.LatestTime` can be 0 or even negative while both are minutes
old. The recovery point objective is measured by now minus the DR `LatestTime`; monitor the age of the source as well.

## `crossRegionReferences` is synthesized as `Fn::GetStackOutput`

With this repository's CDK version, `crossRegionReferences: true` put
`{"Fn::GetStackOutput": {"StackName", "Region", "OutputName"}}` in the consuming template, without the SSM parameters and
custom resource of older versions. Check the synthesized template before describing or debugging the mechanism.

## Deleting the stack

Destroying the stacks (2 min 39 s) deleted the source instance, but the replicated backup stayed in the DR Region with
status `retained` until its retention period ends. It is billed, and it needs the DR key, which is why the key is
`RETAIN`. To remove everything: `aws rds delete-db-instance-automated-backup --db-instance-automated-backups-arn <arn>` in
the DR Region, then `aws kms schedule-key-deletion`.
