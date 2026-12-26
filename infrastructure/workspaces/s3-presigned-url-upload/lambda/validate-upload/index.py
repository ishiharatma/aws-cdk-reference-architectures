"""Validate a new object under uploads/ and move accepted files to accepted/.

Triggered by an EventBridge "Object Created" event. The presigned POST already limited
size and declared content type; this function checks what was actually stored (size,
declared type and the file's magic bytes) because the declared type is only a label.
Rejected objects are tagged and left for the bucket lifecycle rule to delete.
"""
import json
import os

import boto3

BUCKET = os.environ["BUCKET_NAME"]
MAX_BYTES = int(os.environ["MAX_UPLOAD_BYTES"])
ALLOWED = set(os.environ["ALLOWED_CONTENT_TYPES"].split(","))
ACCEPTED_PREFIX = "accepted/"

MAGIC = {
    "image/png": [b"\x89PNG\r\n\x1a\n"],
    "image/jpeg": [b"\xff\xd8\xff"],
    "application/pdf": [b"%PDF-"],
    "image/gif": [b"GIF87a", b"GIF89a"],
}

s3 = boto3.client("s3")


def _log(message, **kwargs):
    print(json.dumps({"level": "INFO", "message": message, **kwargs}))


def _reject(key, reason):
    s3.put_object_tagging(
        Bucket=BUCKET,
        Key=key,
        Tagging={"TagSet": [{"Key": "validation", "Value": "rejected"}]},
    )
    _log("rejected", key=key, reason=reason)
    return {"key": key, "result": "rejected", "reason": reason}


def handler(event, _context):
    detail = event["detail"]
    key = detail["object"]["key"]
    if detail["bucket"]["name"] != BUCKET or not key.startswith("uploads/"):
        return {"key": key, "result": "ignored"}

    head = s3.head_object(Bucket=BUCKET, Key=key)
    size = head["ContentLength"]
    content_type = head.get("ContentType", "")
    if size == 0 or size > MAX_BYTES:
        return _reject(key, f"size {size}")
    if content_type not in ALLOWED:
        return _reject(key, f"content type {content_type}")

    signatures = MAGIC.get(content_type)
    if signatures:
        first = s3.get_object(Bucket=BUCKET, Key=key, Range="bytes=0-15")["Body"].read()
        if not any(first.startswith(sig) for sig in signatures):
            return _reject(key, "content does not match the declared type")

    dest = ACCEPTED_PREFIX + key[len("uploads/"):]
    # CopyObject handles objects up to 5 GB, the largest a single POST can upload.
    s3.copy_object(
        Bucket=BUCKET,
        Key=dest,
        CopySource={"Bucket": BUCKET, "Key": key},
        MetadataDirective="COPY",
    )
    s3.delete_object(Bucket=BUCKET, Key=key)
    _log("accepted", key=key, dest=dest, size=size)
    return {"key": key, "result": "accepted", "dest": dest}
