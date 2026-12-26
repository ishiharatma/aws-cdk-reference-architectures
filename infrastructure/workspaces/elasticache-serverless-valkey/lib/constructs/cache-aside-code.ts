/**
 * Inline Python handler of the sample consumer function.
 *
 * The Lambda Python runtime has no Valkey client, and inline code cannot carry one. To stay free of
 * bundling, the handler speaks the small part of the RESP protocol it needs (AUTH / GET / SET) over a
 * TLS socket and builds the IAM authentication token with botocore, which the runtime includes.
 * A real application should use a Valkey client (for example valkey-glide or redis-py) from a layer
 * or a bundled package, with connection reuse and token refresh.
 */
export const CACHE_ASIDE_CODE = String.raw`
import json
import os
import socket
import ssl
import time
import urllib.parse

import botocore.session
from botocore.auth import SigV4QueryAuth
from botocore.awsrequest import AWSRequest

HOST = os.environ["CACHE_ENDPOINT"]
PORT = int(os.environ["CACHE_PORT"])
CACHE_NAME = os.environ["CACHE_NAME"]
USER = os.environ["CACHE_USER"]
KEY_PREFIX = os.environ["KEY_PREFIX"]
TTL = os.environ.get("TTL_SECONDS", "300")
REGION = os.environ["AWS_REGION"]
_session = botocore.session.get_session()


def iam_token():
    # SigV4-presigned "connect" request; valid for 15 minutes, used once as the AUTH password
    query = urllib.parse.urlencode({"Action": "connect", "User": USER, "ResourceType": "ServerlessCache"})
    req = AWSRequest(method="GET", url="https://" + CACHE_NAME + "/?" + query)
    SigV4QueryAuth(_session.get_credentials(), "elasticache", REGION, expires=900).add_auth(req)
    return req.url.removeprefix("https://")


def encode(args):
    out = b"*%d\r\n" % len(args)
    for arg in args:
        data = arg.encode()
        out += b"$%d\r\n%s\r\n" % (len(data), data)
    return out


def read_reply(f):
    line = f.readline().rstrip(b"\r\n")
    kind, rest = line[:1], line[1:]
    if kind == b"+":
        return rest.decode()
    if kind == b"-":
        raise RuntimeError("valkey error: " + rest.decode())
    if kind == b":":
        return int(rest)
    if kind == b"$":
        size = int(rest)
        return None if size < 0 else f.read(size + 2)[:-2].decode()
    raise RuntimeError("unexpected reply type")


def handler(event, context):
    key = KEY_PREFIX + str(event.get("id", "demo"))
    tls = ssl.create_default_context()
    with socket.create_connection((HOST, PORT), timeout=5) as raw:
        with tls.wrap_socket(raw, server_hostname=HOST) as sock:
            f = sock.makefile("rb")

            def call(*args):
                sock.sendall(encode(args))
                return read_reply(f)

            call("AUTH", USER, iam_token())
            started = time.time()
            value = call("GET", key)
            hit = value is not None
            if not hit:
                # Cache-aside: on a miss, load from the source of truth (simulated here) and store with a TTL
                value = json.dumps({"id": key, "loadedAt": int(time.time())})
                call("SET", key, value, "EX", TTL)
            elapsed_ms = round((time.time() - started) * 1000, 2)
    print(json.dumps({"key": key, "hit": hit, "elapsedMs": elapsed_ms}))
    return {"key": key, "hit": hit, "value": json.loads(value), "elapsedMs": elapsed_ms}
`;
