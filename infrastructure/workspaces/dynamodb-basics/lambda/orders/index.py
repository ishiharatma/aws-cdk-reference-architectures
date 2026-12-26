"""Sample order API for the single-table design (invoked directly with `aws lambda invoke`).

Events:
  {"action": "putOrder", "customerId": "C001", "status": "PENDING", "total": 1200}
  {"action": "listCustomerOrders", "customerId": "C001"}
  {"action": "listOrdersByStatus", "status": "PENDING"}
"""
import json
import os
import time
import uuid
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Attr, Key

TABLE = boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])
GSI_NAME = os.environ["GSI_NAME"]
TTL_ATTRIBUTE = os.environ["TTL_ATTRIBUTE"]
ORDER_TTL_SECONDS = int(os.environ["ORDER_TTL_DAYS"]) * 86400


def handler(event, _context):
    action = event.get("action")
    if action == "putOrder":
        return put_order(event)
    if action == "listCustomerOrders":
        return query(
            KeyConditionExpression=Key("PK").eq(f"CUSTOMER#{event['customerId']}")
            & Key("SK").begins_with("ORDER#"),
        )
    if action == "listOrdersByStatus":
        return query(
            IndexName=GSI_NAME,
            KeyConditionExpression=Key("GSI1PK").eq(f"STATUS#{event['status']}"),
        )
    raise ValueError(f"unknown action: {action}")


def put_order(event):
    order_id = event.get("orderId") or uuid.uuid4().hex[:12]
    created_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    item = {
        "PK": f"CUSTOMER#{event['customerId']}",
        "SK": f"ORDER#{created_at}#{order_id}",
        "GSI1PK": f"STATUS#{event['status']}",
        "GSI1SK": f"{created_at}#{order_id}",
        "entityType": "Order",
        "customerId": event["customerId"],
        "orderId": order_id,
        "status": event["status"],
        "total": Decimal(str(event["total"])),
        "createdAt": created_at,
        TTL_ATTRIBUTE: int(time.time()) + ORDER_TTL_SECONDS,
    }
    # Never overwrite an existing order with the same key
    TABLE.put_item(Item=item, ConditionExpression="attribute_not_exists(PK)")
    return {"orderId": order_id, "createdAt": created_at}


def query(**kwargs):
    # TTL deletes items in the background (usually within a few days), so hide expired ones
    response = TABLE.query(
        FilterExpression=Attr(TTL_ATTRIBUTE).gt(int(time.time())),
        ScanIndexForward=False,
        Limit=50,
        **kwargs,
    )
    return json.loads(json.dumps(response["Items"], default=str))
