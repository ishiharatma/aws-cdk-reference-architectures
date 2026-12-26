/**
 * Inline Python handler of the sample Data API function.
 *
 * It runs one fixed, read-only statement through the RDS Data API. When the cluster is paused
 * (0 ACU), the Data API answers `DatabaseResumingException` and starts the resume, so the handler
 * retries with a short back-off and reports how long the call waited.
 */
export const DATA_API_QUERY_CODE = `
import os
import time

import boto3

rds_data = boto3.client("rds-data")

SQL = "SELECT current_database() AS db, version() AS version, now() AS server_time"
MAX_WAIT_SECONDS = int(os.environ.get("MAX_RESUME_WAIT_SECONDS", "60"))


def handler(event, context):
    started = time.monotonic()
    attempts = 0
    while True:
        attempts += 1
        try:
            result = rds_data.execute_statement(
                resourceArn=os.environ["CLUSTER_ARN"],
                secretArn=os.environ["SECRET_ARN"],
                database=os.environ["DATABASE_NAME"],
                sql=SQL,
                formatRecordsAs="JSON",
            )
            break
        except rds_data.exceptions.DatabaseResumingException:
            # The paused instance is resuming; the request itself triggered the resume.
            if time.monotonic() - started > MAX_WAIT_SECONDS:
                raise
            time.sleep(min(2 * attempts, 10))
    elapsed_ms = int((time.monotonic() - started) * 1000)
    response = {"attempts": attempts, "elapsedMs": elapsed_ms, "records": result.get("formattedRecords")}
    print(response)
    return response
`;
