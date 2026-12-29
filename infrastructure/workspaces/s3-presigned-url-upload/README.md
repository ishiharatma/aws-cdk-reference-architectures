# S3 Presigned URL Upload — Direct Browser Uploads Without Passing Bytes Through Lambda

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-S3%20%7C%20API%20Gateway%20%7C%20Lambda%20%7C%20EventBridge%20%7C%20SQS-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

Uploading files through an API (browser → API Gateway → Lambda → S3) hits hard limits quickly: API Gateway payloads are capped at 10 MB, Lambda synchronous payloads at 6 MB, and you pay Lambda time for every byte you relay. The usual answer is to let the browser upload **directly to S3** with a short-lived **presigned** request issued by your backend. This pattern builds that flow with the guard rails it needs: a server-chosen key, size and content-type conditions, a private bucket with CORS for one origin, and an asynchronous validation step before a file is treated as accepted.

In this pattern, you learn:

- The difference between **presigned PUT and presigned POST**, and why POST is used here
- Why the **POST policy conditions** (key, `content-length-range`, `Content-Type`) are the security boundary
- How long a presigned URL really lives (**it dies with the credentials that signed it**)
- Why uploaded files go to a **quarantine prefix** first and are validated after the upload
- How to send **S3 events to EventBridge** without the CDK custom resource

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
 Browser (https://app.example.com)
   │ 1. POST /uploads {"contentType":"image/png"}
   ▼
 API Gateway HTTP API ($default stage: CORS, throttling, access logs)
   │
   ▼
 Lambda "issue-upload" ── signs a presigned POST for uploads/<uuid>
   │  returns {url, fields, key, expiresIn}            (role: s3:PutObject on uploads/* only)
   ▼
 Browser ── 2. multipart/form-data POST (fields + file) ──────────► S3 upload bucket (private)
                                                                    │  uploads/<uuid>   (quarantine)
                                                                    │  accepted/<uuid>  (validated)
                                    3. "Object Created" event       │
 EventBridge rule (prefix uploads/) ◄───────────────────────────────┘
   │ retries 4x / 2 h, then SQS DLQ
   ▼
 Lambda "validate-upload" ── HeadObject + first 16 bytes (magic number)
   ├─ OK  → CopyObject to accepted/<uuid>, DeleteObject uploads/<uuid>
   └─ NG  → tag validation=rejected, lifecycle deletes it after N days
```

### Main components

| Component | Purpose |
|---|---|
| `UploadBucket` | Private bucket: Block Public Access, BucketOwnerEnforced, SSE-S3, TLS 1.2+ only, CORS for one origin, lifecycle rules, EventBridge notifications |
| `UploadApi` + `DefaultStage` | HTTP API with one route `POST /uploads`, CORS preflight for the same origin, stage throttling and JSON access logs |
| `IssueFunction` | Python 3.15 (arm64). Checks the requested content type against the allow list and returns a presigned POST for a new random key |
| `UploadCreatedRule` | EventBridge rule for `Object Created` in this bucket under `uploads/`, with retry policy and an SQS dead-letter queue |
| `ValidateFunction` | Checks size, stored content type and magic bytes, then moves accepted files to `accepted/` |

## 🎯 Design Decisions

### 1. Presigned POST instead of presigned PUT

| | Presigned PUT | Presigned POST |
|---|---|---|
| What is signed | One request: method, bucket, key, (optionally) headers | A **policy document** with conditions; the form fields must satisfy it |
| Size limit | Cannot be enforced by S3 (you can sign `Content-Length`, but then the client must know it exactly in advance) | `content-length-range` condition: S3 rejects bodies outside the range |
| Content type | Only if `Content-Type` is a signed header | `Content-Type` condition (exact match or `starts-with`) |
| Client code | `fetch(url, {method:'PUT', body:file})` | `FormData` with every returned field, the file last |
| Multipart upload | Possible (presign each `UploadPart`) | Not possible; one request, up to 5 GB |

PUT is simpler for the client and the right choice for very large files (multipart). For a browser upload form where **you must cap the size**, POST is the one that lets S3 itself enforce it. This pattern uses POST.

### 2. The conditions are the security boundary

A presigned request is a bearer token: whoever holds it can use it until it expires. What it allows is exactly what the policy says, so the issuer pins:

- **`key = uploads/<uuid>`**, chosen by the server. The client cannot pick a path, overwrite another user's object or write outside the quarantine prefix. (A `starts-with` condition on the key would let the client choose any name under the prefix.)
- **`Content-Type` = the one requested**, which must be on the allow list (`allowedContentTypes`).
- **`content-length-range` 1 .. `maxUploadBytes`**, so an empty or oversized body is rejected by S3 before it is stored.
- **A short expiry** (`presignExpirySeconds`, 300 s by default): the browser asks for the POST right before uploading.

The declared content type is still only a label written by the client. That is why the validator reads the first bytes of the object (design decision 5).

### 3. A presigned URL lives no longer than the credentials that signed it

The URL is signed with the **issuer function's execution role session** (temporary credentials), so the form also carries `x-amz-security-token`. S3 checks the request against that session: when the session expires, the URL stops working even if `ExpiresIn` has not elapsed yet, and it can never outlive it. Two practical consequences:

- Keep `ExpiresIn` short and do not cache presigned POSTs; issue one per upload.
- The upload is authorised as **the signing role**, so the role's permissions are the real limit. Here the issuer role may only `s3:PutObject` on `uploads/*`; even a bug in the issuer that signed another key could not make an upload land in `accepted/`.

To revoke every outstanding URL at once, remove the `s3:PutObject` permission from the issuer role (or add a deny to the bucket policy).

### 4. HTTP API rather than REST API

The API has one route that returns a small JSON document. HTTP API is enough and is cheaper per request than REST API, has built-in CORS preflight handling, and supports JWT authorizers natively (Cognito or any OIDC provider) for when you add authentication. REST API features such as API keys and usage plans, request validation models or AWS WAF on the API are not needed here; choose REST API if you need them.

The default stage is created explicitly (`createDefaultStage: false` + `HttpStage '$default'`) so that throttling and access logs can be set on it.

### 5. Quarantine prefix, then asynchronous validation

Files land in `uploads/`. Nothing downstream should read that prefix. An EventBridge rule invokes the validator for each new object; it checks:

1. size is between 1 byte and `maxUploadBytes` (defence in depth; S3 already enforced it),
2. the stored `Content-Type` is on the allow list,
3. the first bytes match the declared type (PNG, JPEG, PDF, GIF signatures).

Accepted files are copied to `accepted/<uuid>` and the original is deleted. Rejected files are tagged `validation=rejected` and left in `uploads/`, where the lifecycle rule deletes them after `unprocessedExpirationDays` (this also removes files whose validation failed for any other reason). Add malware scanning (for example Amazon GuardDuty Malware Protection for S3) at this step for user-generated content.

The validator uses `CopyObject`, which handles objects up to 5 GB, the largest a single POST can upload.

### 6. S3 → EventBridge set on the L1, not with `eventBridgeEnabled`

`new s3.Bucket(..., { eventBridgeEnabled: true })` is implemented with the `Custom::S3BucketNotifications` resource, which adds a Lambda function and a role with the `AWSLambdaBasicExecutionRole` managed policy to the stack (cdk-nag flags it as IAM4). The CloudFormation property `NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled` does the same natively, so this pattern sets it on the `CfnBucket`. The unit test `uses no bucket-notification custom resource` checks that the custom resource is gone.

EventBridge (instead of a direct S3 → Lambda notification) gives prefix filtering in the rule, a retry policy, a dead-letter queue and the option to add more consumers later.

### 7. SSE-S3, not SSE-KMS

Objects are encrypted with SSE-S3. With SSE-KMS the presigned POST must include the encryption fields, the signing role and the validator need `kms:GenerateDataKey`/`kms:Decrypt`, and every upload and copy is a KMS request. Use a customer managed key (with S3 Bucket Keys) when you need key-level access control or audit; the flow stays the same.

### 8. CORS only for one origin, only for POST

Both the bucket CORS rule and the HTTP API CORS configuration allow only `allowedOrigin` and only `POST`. CORS is not access control (curl ignores it), but it stops other web sites from using your API and bucket from a visitor's browser. Access control is the presigned policy (and an authorizer, see below).

### 9. What is intentionally left out

- **Authentication.** `POST /uploads` is open so that the sample can be tried with curl. Put a JWT authorizer on the route before real use (see `cognito-apigw-auth`) and include the user id in the key (`uploads/<user>/<uuid>`).
- **Server access logs.** Each upload is visible as an EventBridge event and in the validator logs. Add a log bucket or CloudTrail S3 data events for a full request trail.

## ⚙️ Parameters

`parameters/dev-params.ts` → `presignedUpload`:

| Name | Default | Description |
|---|---|---|
| `allowedOrigin` | `https://app.example.com` | The one browser origin allowed by API and bucket CORS |
| `allowedContentTypes` | `image/png`, `image/jpeg`, `application/pdf` | Content types a client may request |
| `maxUploadBytes` | 10 MiB | Upper bound of `content-length-range` and of the validator |
| `presignExpirySeconds` | 300 | Lifetime of a presigned POST |
| `unprocessedExpirationDays` | 3 | Objects left in `uploads/` are deleted after this many days |
| `abortIncompleteMultipartUploadDays` | 1 | Incomplete multipart uploads are aborted after this many days |
| `apiRateLimit` / `apiBurstLimit` | 10 / 20 | HTTP API stage throttling |
| `logRetentionDays` | 14 | Lambda and access log retention |

## 💰 Cost

Rough monthly estimate for ap-northeast-1, **an estimate only** (check the pricing pages): 10,000 uploads of 1 MB, kept 1 month.

| Item | Approx. |
|---|---|
| HTTP API: 10,000 requests | < $0.02 |
| Lambda: 20,000 invocations, 256 MB arm64, short | < $0.05 (often within the free tier) |
| S3 requests: POST + COPY + DELETE + HEAD/GET | ~ $0.10 |
| S3 storage: ~10 GB in `accepted/` | ~ $0.25 |
| EventBridge: S3 events on the default bus | AWS service events on the default bus are not charged |
| CloudWatch Logs | a few cents at this volume |

Storage dominates as files accumulate; nothing in this pattern costs money while idle except stored objects and logs.

## 📋 Prerequisites

- Node.js and the repository dependencies (`npm ci` at `infrastructure/`)
- An AWS profile named `<project>-<env>` and a bootstrapped account/Region

## 🚀 Deploy

```bash
cd infrastructure/workspaces/s3-presigned-url-upload
export PROJECT=example ENV=dev
npm run synth
npm run stage:deploy:all
```

## 🔍 Try it manually

```bash
API=$(aws cloudformation describe-stacks --stack-name example-dev-s3-presigned-url-upload \
  --query "Stacks[0].Outputs[?OutputKey=='ApiEndpoint'].OutputValue" --output text --profile example-dev)

# 1. Ask for a presigned POST
curl -s -X POST "$API" -H 'content-type: application/json' -d '{"contentType":"image/png"}' > /tmp/post.json
cat /tmp/post.json

# 2. Upload: every returned field, the file LAST
python3 - <<'EOF'
import json, subprocess
p = json.load(open('/tmp/post.json'))
args = ['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}\n']
for k, v in p['fields'].items():
    args += ['-F', f'{k}={v}']
args += ['-F', 'file=@sample.png', p['url']]
subprocess.run(args)   # 204 = stored
EOF

# 3. Negative tests: a different Content-Type field -> 403, a file over maxUploadBytes -> 400 (EntityTooLarge)
# 4. A few seconds later the object is under accepted/
aws s3 ls s3://<BucketName>/accepted/ --profile example-dev
```

Browser side (sketch):

```js
const r = await fetch(`${api}/uploads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contentType: file.type }) });
const { url, fields } = await r.json();
const form = new FormData();
Object.entries(fields).forEach(([k, v]) => form.append(k, v));
form.append('file', file); // must be the last field
await fetch(url, { method: 'POST', body: form }); // 204 No Content on success
```

## 📊 Observed results

| Test | Result |
| --- | --- |
| Request with `text/html` | `400` from the API |
| Valid PNG | `204`; moved to `accepted/` within 12 seconds |
| HTML content declared as `image/png` | `204` from S3, then tagged `validation=rejected` and left under `uploads/` |
| Different `Content-Type` field, different `key` | `403 AccessDenied` (`Policy Condition failed`) |
| File over `maxUploadBytes` / empty file | `400 EntityTooLarge` / `400 EntityTooSmall` |
| Preflight from the allowed origin / another origin | `access-control-allow-origin` returned / not returned |
| Form reused after 285 s / 310 s | `204` / `403 AccessDenied` (`Policy expired`) |

- **Not tested**: deletion of rejected objects by the lifecycle rule, the rule DLQ, and an upload from a real browser.

## 🧪 Tests

```bash
npm test            # unit + snapshot + compliance
npm run test:unit
npm run test:compliance
```

### cdk-nag suppressions

| Rule | Resource | Reason |
|---|---|---|
| AwsSolutions-S1 | UploadBucket | Uploads are visible as EventBridge events and in the validator logs; add access logs or CloudTrail data events for a full audit trail |
| AwsSolutions-APIG4 | `POST /uploads` | Open for the sample (curl); add a JWT authorizer before real use |
| AwsSolutions-IAM5 | Issue/Validate role policies | Keys are random per upload, so permissions are scoped to the `uploads/` and `accepted/` prefixes |
| AwsSolutions-SQS3 | ValidateRuleDlq | It is the DLQ itself |

## 🧹 Cleanup

The bucket has `RemovalPolicy.DESTROY` but is not emptied automatically (no auto-delete custom resource). Empty it first:

```bash
aws s3 rm s3://<BucketName> --recursive --profile example-dev
npm run stage:destroy:all
```

## 📚 References

- [Uploading objects with presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html)
- [Browser-based uploads using POST (AWS Signature Version 4)](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-UsingHTTPPOST.html)
- [Creating a POST policy](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html)
- [Using EventBridge with Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventBridge.html)
- [Choosing between REST APIs and HTTP APIs](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html)
- [Using cross-origin resource sharing (CORS) in S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cors.html)
