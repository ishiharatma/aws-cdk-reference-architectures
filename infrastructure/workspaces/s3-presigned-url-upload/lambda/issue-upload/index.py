"""Issue a presigned POST for one new object under uploads/<uuid>.

The browser never sends file bytes through this function: it receives a URL and form
fields, then POSTs the file straight to S3. The POST policy pins the key, the content
type and the size range, so the client cannot pick another key or upload something larger.
"""
import json
import os
import uuid

import boto3
from botocore.config import Config

BUCKET = os.environ["BUCKET_NAME"]
MAX_BYTES = int(os.environ["MAX_UPLOAD_BYTES"])
EXPIRES = int(os.environ["PRESIGN_EXPIRY_SECONDS"])
ALLOWED = set(os.environ["ALLOWED_CONTENT_TYPES"].split(","))

# SigV4 + the regional endpoint: the URL must point at the bucket's Region,
# otherwise the browser gets a redirect that a POST cannot follow.
s3 = boto3.client(
    "s3",
    region_name=os.environ["AWS_REGION"],
    config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
)


def _response(status, body):
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json", "Cache-Control": "no-store"},
        "body": json.dumps(body),
    }


def handler(event, _context):
    try:
        body = json.loads(event.get("body") or "{}")
    except json.JSONDecodeError:
        return _response(400, {"message": "body must be JSON"})

    content_type = body.get("contentType")
    if content_type not in ALLOWED:
        return _response(400, {"message": "contentType not allowed", "allowed": sorted(ALLOWED)})

    # The server chooses the key: no client-supplied path, no overwrite of someone else's object.
    key = f"uploads/{uuid.uuid4()}"
    post = s3.generate_presigned_post(
        Bucket=BUCKET,
        Key=key,
        Fields={"Content-Type": content_type},
        Conditions=[
            {"Content-Type": content_type},
            ["content-length-range", 1, MAX_BYTES],
        ],
        ExpiresIn=EXPIRES,
    )
    print(json.dumps({"level": "INFO", "message": "issued", "key": key, "contentType": content_type}))
    return _response(200, {"key": key, "url": post["url"], "fields": post["fields"], "expiresIn": EXPIRES})
