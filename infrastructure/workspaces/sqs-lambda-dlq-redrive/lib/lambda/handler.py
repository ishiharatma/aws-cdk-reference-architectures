"""SQS consumer that reports partial batch failures.

The event source mapping has ReportBatchItemFailures enabled, so the function returns the IDs of the
messages it could not process. Only those messages become visible again; the rest of the batch is
deleted. Raising an exception instead would return the whole batch to the queue.

Demo behaviour: a message body {"fail": true} (or a body that is not JSON) fails every time, so after
maxReceiveCount receives it is moved to the dead-letter queue.

SQS standard queues deliver at least once, so process_order must be idempotent: the same message can
arrive twice, and a message whose batch partly failed can be retried after its side effects happened.
"""
import json
import logging
import os

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))


class PermanentError(Exception):
    """A message that will never succeed, however often it is retried."""


def process_order(body, receive_count):
    if body.get("fail"):
        raise PermanentError("demo failure requested by the message")
    # Real work goes here. Make it idempotent, e.g. a DynamoDB PutItem with
    # ConditionExpression attribute_not_exists(pk) keyed by a business ID from the body.
    logger.info(json.dumps({"processed": body.get("orderId"), "receiveCount": receive_count}))


def handler(event, context):
    failures = []
    for record in event.get("Records", []):
        message_id = record["messageId"]
        receive_count = int(record.get("attributes", {}).get("ApproximateReceiveCount", "1"))
        try:
            body = json.loads(record["body"])
            if not isinstance(body, dict):
                raise PermanentError("body is not a JSON object")
            process_order(body, receive_count)
        except Exception as error:  # noqa: BLE001 - every failure is reported per message
            logger.warning(json.dumps({
                "failed": message_id,
                "receiveCount": receive_count,
                "error": f"{type(error).__name__}: {error}",
            }))
            failures.append({"itemIdentifier": message_id})
    # An empty list means the whole batch succeeded. Returning None or an invalid shape counts as success
    # for every message, so always return this structure.
    return {"batchItemFailures": failures}
