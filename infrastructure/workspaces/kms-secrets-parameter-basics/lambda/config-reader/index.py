"""Reads the app secret and parameters. Never logs or returns a secret value."""
import json
import os
import time
import urllib.parse
import urllib.request

import boto3

SECRET_ID = os.environ["SECRET_ARN"]
PARAMETER_NAMES = [n for n in os.environ.get("PARAMETER_NAMES", "").split(",") if n]
SECURE_PARAMETER_NAME = os.environ.get("SECURE_PARAMETER_NAME", "")
CACHE_TTL_SECONDS = int(os.environ.get("CACHE_TTL_SECONDS", "300"))
# Set by CDK only when the Parameters and Secrets Lambda Extension layer is attached
EXTENSION_PORT = os.environ.get("PARAMETERS_SECRETS_EXTENSION_HTTP_PORT")

# Clients and cache live outside the handler so that warm invocations reuse them
_secrets = boto3.client("secretsmanager")
_ssm = boto3.client("ssm")
_cache = {}


def _cached(key, loader):
    now = time.time()
    hit = _cache.get(key)
    if hit and now - hit[0] < CACHE_TTL_SECONDS:
        return hit[1]
    value = loader()
    _cache[key] = (now, value)
    return value


def _from_extension(path):
    # The extension caches values itself; the session token proves the caller is this function
    request = urllib.request.Request(
        f"http://localhost:{EXTENSION_PORT}{path}",
        headers={"X-Aws-Parameters-Secrets-Token": os.environ["AWS_SESSION_TOKEN"]},
    )
    with urllib.request.urlopen(request, timeout=3) as response:
        return json.loads(response.read())


def get_secret_string():
    if EXTENSION_PORT:
        query = urllib.parse.quote(SECRET_ID, safe="")
        return _from_extension(f"/secretsmanager/get?secretId={query}")["SecretString"]
    return _cached("secret", lambda: _secrets.get_secret_value(SecretId=SECRET_ID)["SecretString"])


def get_parameter(name, decrypt=False):
    if EXTENSION_PORT:
        query = urllib.parse.quote(name, safe="")
        flag = "true" if decrypt else "false"
        return _from_extension(f"/systemsmanager/parameters/get?name={query}&withDecryption={flag}")["Parameter"]["Value"]
    return _cached(
        f"param:{name}:{decrypt}",
        lambda: _ssm.get_parameter(Name=name, WithDecryption=decrypt)["Parameter"]["Value"],
    )


def handler(event, context):
    secret = json.loads(get_secret_string())
    result = {
        "source": "extension" if EXTENSION_PORT else "sdk",
        # Only metadata about the secret: key names and the password length
        "secretKeys": sorted(secret.keys()),
        "passwordLength": len(secret.get("password", "")),
        "parameters": {name: get_parameter(name) for name in PARAMETER_NAMES},
    }
    if SECURE_PARAMETER_NAME:
        result["secureParameterLength"] = len(get_parameter(SECURE_PARAMETER_NAME, decrypt=True))
    print(json.dumps({"message": "configuration loaded", "source": result["source"]}))
    return result
