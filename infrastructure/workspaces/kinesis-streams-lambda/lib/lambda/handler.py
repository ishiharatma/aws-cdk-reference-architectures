"""Kinesis consumer: processes each record and reports the first failure per shard.

Kinesis keeps records in order per shard, so a partial batch response is a checkpoint, not a list:
Lambda retries from the lowest reported sequence number onward. Report the first record that failed
and stop, otherwise records after it are processed twice for no reason.
"""
import base64
import json
import logging

logger = logging.getLogger()
logger.setLevel(logging.INFO)


class PoisonRecord(Exception):
    """A record that can never be processed (malformed payload)."""


def process(payload):
    data = json.loads(payload)
    if not isinstance(data, dict) or "id" not in data:
        raise PoisonRecord("record has no id")
    logger.info(json.dumps({"processed": data["id"]}))


def handler(event, context):
    failures = []
    processed = 0
    for record in event.get("Records", []):
        kinesis = record["kinesis"]
        try:
            process(base64.b64decode(kinesis["data"]))
            processed += 1
        except Exception:  # noqa: BLE001 - report the record and let the mapping retry / bisect
            logger.exception(
                "failed sequenceNumber=%s partitionKey=%s",
                kinesis["sequenceNumber"],
                kinesis.get("partitionKey"),
            )
            failures.append({"itemIdentifier": kinesis["sequenceNumber"]})
            break

    response = {"batchItemFailures": failures}
    # Tumbling window: Lambda passes the state of the previous invocation of the same window.
    if "window" in event:
        state = event.get("state") or {}
        state["count"] = int(state.get("count", 0)) + processed
        if event.get("isFinalInvokeForWindow"):
            logger.info(json.dumps({"window": event["window"], "count": state["count"]}))
        response["state"] = state
    return response
