# AWS Lambda MicroVMs — Gotchas

Findings from deploy-verifying `lambda-microvms-codex-appserver` and
`code-server-ec2-vs-lambda-microvms` (a preview/limited-availability service as of this writing). Six real, independently-confirmed bugs surfaced across the image
build and the session data plane — none caught by `cdk synth`, unit tests, or cdk-nag, since every
one of them is a live-service behavior no static check can see.

## Lifecycle hooks live under `/aws/lambda-microvms/runtime/v1/<hook-name>`, not bare paths

The single most consequential finding. The AWS Lambda MicroVMs Developer Guide's own OpenAPI spec
for the "Application Hook Interface" states `servers: [{ url: "/aws/lambda-microvms/runtime/v1" }]`
— every lifecycle hook (`ready`, `validate`, `run`, `suspend`, `resume`, `terminate`) is a **POST**
to that full path, e.g. `POST /aws/lambda-microvms/runtime/v1/ready`, not `GET /ready` or
`POST /ready`.

A server that only answers the bare path gets a silent 404 on every hook call from the platform.
There is no error surfaced anywhere obvious: the application container itself starts fine, prints
its own "listening" log line, and just sits there — the *build* eventually fails with
`AWS::Lambda::MicrovmImage ... did not stabilize` (`HandlerErrorCode: NotStabilized`), with **zero
application-level error in the logs**, because the 404 responses are never logged by the
application (it just doesn't recognize the path) and the platform's own retry/timeout behavior
isn't application-visible.

**Confirmed**: switching from `pathname === '/ready'` to
`` pathname === `${HOOK_PREFIX}/ready` `` (with `HOOK_PREFIX = '/aws/lambda-microvms/runtime/v1'`)
in the in-VM server was the single fix that took the image build from a two-attempts-both-timeout
failure to `state: CREATED` on the very next attempt, with nothing else changed.

Source: [AWS Lambda MicroVMs Developer Guide — "Lifecycle hooks"](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html),
which publishes the full OpenAPI spec inline.

## The `/run` hook body is `{ microvmId, runHookPayload }` — `runHookPayload` is a string, not an object

`RunMicrovmCommand.runHookPayload` (the string you pass at `RunMicrovm` time) is **not** delivered
to the `/run` hook directly as the request body — it's nested one level deeper:

```json
{ "microvmId": "mvm-...", "runHookPayload": "the-string-you-passed" }
```

If your own code does `JSON.stringify({ sessionId })` for `runHookPayload` (a common pattern for
passing structured per-session data through a string field), the `/run` handler needs to
`JSON.parse(body.runHookPayload)` — reading `body.sessionId` directly silently gets `undefined`
forever, since that key never exists at the top level.

## The IAM action prefix is `lambda:`, not `lambda-microvms:`

Despite the dedicated `@aws-sdk/client-lambda-microvms` SDK client and the `aws lambda-microvms
...` CLI command group, every MicroVM data-plane action (`RunMicrovm`, `GetMicrovm`,
`SuspendMicrovm`, `ResumeMicrovm`, `TerminateMicrovm`, `CreateMicrovmAuthToken`) is authorized
under IAM's **`lambda:`** namespace — matching the `AWS::Lambda::MicrovmImage` /
`AWS::Lambda::NetworkConnector` CloudFormation resource types, not the CLI/SDK grouping.

**Confirmed** via a real `AccessDeniedException`:
```
User: ...assumed-role/.../CreateSessionFunction... is not authorized to perform:
lambda:RunMicrovm ... because no identity-based policy allows the lambda:RunMicrovm action
```
— naming `lambda:RunMicrovm` as the missing action, when the deployed policy statement granted
`lambda-microvms:RunMicrovm`. IAM doesn't error on referencing a nonexistent action prefix in a
policy (it just silently never matches anything), so this class of mistake produces a plain
`AccessDeniedException` at call time, indistinguishable at a glance from a genuinely missing grant.

## `RunMicrovm` needs `lambda:PassRole` *and* `lambda:PassNetworkConnector` — for connectors you didn't even ask for

Passing `executionRoleArn` to `RunMicrovmCommand` requires the caller to hold `iam:PassRole` on
that role, same as any other AWS service that assumes a role on your behalf — unsurprising.

Less obvious: passing `egressNetworkConnectors` requires an analogous
**`lambda:PassNetworkConnector`** grant scoped to that connector's ARN. And even when
`ingressNetworkConnectors` is left unset entirely, `RunMicrovm` still implicitly attaches an
AWS-managed ingress connector to give the MicroVM its default per-instance HTTPS endpoint —
observed as `arn:aws:lambda:<region>:aws:network-connector:aws-network-connector:HTTP_INGRESS` —
and the caller needs `PassNetworkConnector` on *that* ARN too, discovered only via a second,
separate `AccessDeniedException` naming it once the first (egress) grant was already in place.

**Fix**: grant `lambda:PassNetworkConnector` on both the customer-owned egress connector's ARN and
the AWS-managed connector ARN pattern:
```
arn:<partition>:lambda:<region>:aws:network-connector:aws-network-connector:*
```

## The build's `/ready`/`/validate` hooks run under the *build* role's credentials, not the execution role's

If your application resolves a secret (or does anything else requiring AWS credentials) during
startup — before the platform's `/ready` hook returns 200 — that startup code runs with the
**build role**'s permissions during image creation, not the execution role's, even though the
exact same application code will later run under the execution role once a real MicroVM is
launched from the finished image.

**Confirmed** via a real `AccessDeniedException` naming the build role
(`.../MicrovmImageBuildRole.../...`) as the caller denied `secretsmanager:GetSecretValue`, even
though the execution role already held that exact grant. Fix: grant the build role the same
read-time permissions the execution role needs for whatever your entrypoint touches before
signaling ready.

## `AWS::Lambda::MicrovmImage`'s CloudWatch log group needs an explicit write grant on the build role

Setting `logging.cloudWatch.logGroup` on the image doesn't imply the build role can write to it.
Without `logGroup.grantWrite(buildRole)`, a failed build produces **zero log streams at all** —
not an empty stream, no stream whatsoever — making the actual root cause of a build failure
invisible. This is easy to misdiagnose as "the platform doesn't log anything for this failure
type" when it's actually a straightforward missing IAM grant on the log destination itself.

## Miscellaneous, confirmed facts

- **The base image ARN format is `arn:aws:lambda:<region>:aws:microvm-image:<name>-<version>`**
  (e.g. `arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1`), under the `lambda:`
  namespace with an `aws:` account segment — not `arn:aws:lambda-microvms:...:image/...` as a
  plausible-looking placeholder might suggest. Discover real values with
  `aws lambda-microvms list-managed-microvm-images` /
  `list-managed-microvm-image-versions --image-identifier <arn>`.
- **The Dockerfile-based build genuinely runs `docker build`** inside a Lambda-managed build
  MicroVM (confirmed via real CloudWatch build logs showing standard BuildKit output:
  `apt-get install`, `npm install`, layer export) — a packaged `Dockerfile` isn't just inert
  documentation; `RUN npm install` at build time really does install and bake in dependencies
  (e.g. `@openai/codex`) so they're present without any network access at MicroVM runtime.
- **`ENV CODEX_HOME=/some/path` in a Dockerfile does not create that directory.** `codex
  app-server` refuses to start at all if `CODEX_HOME` doesn't already exist on disk
  (`Error: CODEX_HOME points to "..." but that path does not exist`), so a `RUN mkdir -p
  "$CODEX_HOME"` step is required after setting the env var. This isn't Lambda MicroVMs-specific,
  but it's exactly the kind of small omission that only a real build (not `cdk synth`) surfaces.
- Once the above are all fixed, the full pipeline is genuinely solid: `RunMicrovm` →
  `CreateMicrovmAuthToken` → a client `POST {endpoint}/rpc` with `X-aws-proxy-auth` reaches the
  in-VM server, which relays to `codex app-server` over stdio and gets a real JSON-RPC response
  back (confirmed with a real `initialize` handshake returning `codexHome`/`platformOs`/etc.), and
  DynamoDB Streams-based event persistence + polling both work as documented.
- **IAM policy propagation lag is real and can exceed what `GetRolePolicy` shows.** After a stack
  `UPDATE_COMPLETE` that adds a new `PassNetworkConnector`/`PassRole` grant, `aws iam
  get-role-policy` can already show the new statement while the *authorization* decision used by
  the actual service call still evaluates the old policy for some seconds afterward. Don't
  conclude a fix didn't deploy just because a retry immediately after `UPDATE_COMPLETE` still
  fails with the exact same `AccessDeniedException` — confirm the deployed CloudFormation
  template's `IAM::Policy` resource (`aws cloudformation get-template`) matches your code first,
  then retry after a short wait before assuming the fix itself is wrong.

## Serving a browser app from a MicroVM (code-server)

Verified 2026-10-08 with `code-server-ec2-vs-lambda-microvms`.

- **A browser cannot reach a MicroVM endpoint directly.** Every request needs the JWE token in the
  `X-aws-proxy-auth` header, and a browser cannot add a header to a navigation or a WebSocket
  handshake. For `new WebSocket(...)` the documented alternative is the subprotocols
  `lambda-microvms`, `lambda-microvms.authentication.<token>` and `lambda-microvms.port.<N>`, but a page
  load still has no such option. A local relay that listens on `127.0.0.1`, injects the header and
  forwards HTTP and WebSocket traffic works for the whole app. Tokens last at most the
  `--expiration-in-minutes` given, so the relay re-issues them (every 25 minutes for a 30-minute token).
- **The relay must rewrite `Host` and `Origin` to the endpoint host.** Routing uses `Host`, and
  code-server refuses a WebSocket whose `Origin` differs from `Host`.
- **Strip `Domain=` (and `Secure`) from `Set-Cookie`.** code-server scopes its session cookie to the
  endpoint host, a browser on `localhost` discards it, and the symptom is a redirect back to the login
  page after a successful login.
- **code-server reads `$PORT` ahead of `--bind-addr`.** A helper process that used `PORT=8080` made
  code-server bind 8080 and collide with it. Name your own listener variable something else.
- **`AWS_REGION` is a reserved image environment variable name.** `AWS::Lambda::MicrovmImage` rejects it
  (`Environment variable key 'AWS_REGION' is reserved`) and the stack update rolls back. Derive the Region
  from an ARN you already have in the image environment.
- **Runtime logs are off unless `--logging '{"cloudWatch":{"logGroup":"..."}}'` is passed to
  `run-microvm`.** The log group must be writable by the execution role. Stream names are
  `<yyyy/mm/dd>[<image version>]<microvm id>`; `describe-log-streams` cannot combine
  `--order-by LastEventTime` with a name prefix.
- **A `/run` hook that returns non-200 terminates the MicroVM** within about 20 seconds. `get-microvm`
  then shows `state: TERMINATED` and `stateReason: Run lifecycle hook returned HTTP status 500`, and the
  endpoint answers 502 with `x-aws-proxy-error: MICROVM_CONNECT_FAILED`. The endpoint admits no traffic
  until `/run` returns 200, so starting the app from `/run` (per-MicroVM secrets) also means the first
  request never reaches a half-started app.
- **Default egress is the public internet; no VPC or NAT is needed.** The AWS-managed connector is
  `arn:aws:lambda:<region>:aws:network-connector:aws-network-connector:INTERNET_EGRESS`. It is accepted on
  both `AWS::Lambda::MicrovmImage.EgressNetworkConnectors` and `run-microvm`. Image builds run with
  network access (`curl`, `apt-get`, `npm install`, `code-server --install-extension` all worked).
- **`maximumDurationInSeconds` counts running and suspended time together (1 to 28800).** At the limit
  the MicroVM ends with `MicroVM exceeded maximum lifetime`. Each image change creates a new version
  (`imageVersion` in `get-microvm`), and `run-microvm` uses the latest active one.
- **Timing observed (ap-northeast-1, 2 GiB, arm64):** `run-microvm` to first healthy response 3 to 16
  seconds; the first request after `suspend-microvm` returned in 0.65 seconds with `autoResumeEnabled`;
  image build about 190 to 210 seconds.
- **List does not mean usable for Bedrock.** `aws bedrock list-inference-profiles` showed
  `global.anthropic.claude-sonnet-5-5`, `jp.anthropic.claude-opus-5-5` and `jp.anthropic.claude-haiku-5-5`,
  and `converse` returned `AccessDeniedException` for all three, while `jp.anthropic.claude-sonnet-4-6` and
  `jp.anthropic.claude-haiku-4-5-20251001-v1:0` answered. Call `converse` before choosing a model ID.


## Webhook-driven Claude Managed Agents worker (`claude-managed-agents-lambda-microvms`, verified 2026-10-09)

- **`NO_INGRESS` still delivers the `/run` hook.** With `ingressNetworkConnectors: [...:aws-network-connector:NO_INGRESS]` the worker received `/run`, so a pull-based worker does not need `ALL_INGRESS`.
- **An image whose build-time egress connector is `INTERNET_EGRESS` can be run with a VPC egress connector.** The build succeeded, and the VPC connector set in `RunMicrovm` carried the run-time traffic.
- **A VPC egress connector takes about 4 minutes to create** (`AWS::Lambda::NetworkConnector` CREATE_IN_PROGRESS to COMPLETE), so a firewall-mode stack takes about 11 minutes.
- **A MicroVM ENI in the connector subnet shows up in the Network Firewall flow log** (private source IP in the workload subnet, destination port 443). Use it to confirm a MicroVM's traffic goes through the firewall.
- **A pull-based worker that loses access to the Anthropic API does not exit.** The SDK poller logs `Request timed out` and backs off, so the MicroVM keeps running until the idle policy or `maximumDurationInSeconds` ends it. The stale-MicroVM alarm covers this; `terminate-microvm` ends it by hand.
- **Network Firewall rule group updates take one to two minutes to take effect**, even when `ConfigurationSyncStateSummary` already reads `IN_SYNC`. A test run right after the update still passed traffic that the new rule should block.

## Browser-only access with CloudFront + Lambda@Edge (`code-server-session-control-plane`, verified 2026-11-05)

- **The endpoint host is `<id>.lambda-microvm.<region>.on.aws`**: `lambda-microvm` is singular, unlike the SDK and CLI name. A pattern inferred from the service name rejects every request.
- **An origin-request Lambda@Edge function runs on WebSocket upgrades, and can replace the origin and add `X-aws-proxy-auth`.** Through CloudFront with a real token, the handshake returned 101 and code-server worked in a real browser. `AllViewer` keeps the viewer `Host` visible to the function; set `host` to the endpoint there.
- **Replacing `request.origin.custom.domainName` keeps the original `path`.** A placeholder origin with `originPath` sent `/dev/...` to the MicroVM. HTTP got 404 while code-server's WebSocket answered 101 on any path, so only the WebSocket looked healthy. Clear `request.origin.custom.path`.
- **`X-Forwarded-Host` passes through the MicroVM proxy to the application.** code-server compares it with `Origin`, so a relay or edge function need not rewrite `Origin`, and a WebSocket from another origin still gets 403. With `--auth none` there is no session cookie and no `Domain` attribute to strip.
- **A 1-minute token was honored for about 2 minutes** (200 at 119 seconds, 403 at 142 seconds). Rejection is `403` with `x-aws-proxy-error: UNAUTHORIZED` and the body `Token authentication failed`. **An open WebSocket survives expiry** and still answered ping. The SDK documents a 60-minute maximum for `expirationInMinutes`.
- **The token is about 900 bytes**, so endpoint plus token fits in one cookie (993 bytes with attributes).
- **A terminated MicroVM with a valid token answers `502` with `x-aws-proxy-error: MICROVM_CONNECT_FAILED`**; origin-response functions do run on these.
- **Node.js `fetch` overwrites `sec-fetch-mode` with `cors`.** Use `curl` or a real browser to test logic that depends on `navigate`.

## Handing out Session Manager without AWS credentials (verified 2026-11-05)

- **A Lambda can call `ssm:StartSession` and give the `SessionId`, `StreamUrl` and `TokenValue` to someone else.** `session-manager-plugin '<json>' <region> StartSession '' '<params json>' https://ssm.<region>.amazonaws.com` connected without any AWS credentials. Scope the policy to the tagged instance and `document/AWS-StartPortForwardingSession`.
- **`Connection to destination port failed, check SSM Agent logs` means the forward is up but nothing listens yet**; it stops once the application starts.
- **A spawned `session-manager-plugin` outlives its parent** and holds the local port, so forward signals to it.
- **Stack tags reach `ec2.LaunchTemplate` tag specifications**, so `RunInstances` from that template also needs `ec2:CreateTags` on `volume/*`, or it fails with `UnauthorizedOperation`.

## CodeCommit from a MicroVM (verified 2026-11-05)

- **`aws codecommit credential-helper` works with the MicroVM execution role** over `INTERNET_EGRESS`: `git clone` and `git push` succeeded with no key or password, and a repository outside the role's policy gives `fatal: unable to access`. Scope the helper with `credential.https://git-codecommit.*.amazonaws.com.helper` so other Git hosts are unaffected.
- **`runHookPayload` can carry per-user Git identity.** Set `user.email` in the `/run` hook; without it, `git commit` fails in a fresh image.
- **VS Code shows a trust prompt in a new browser before opening a terminal**, which also blocks browser automation waiting on `.xterm`.

## Closed network for MicroVMs (verified 2026-11-05)

- **A MicroVM on a VPC connector with no route out works with interface endpoints only.** Bedrock, `git-codecommit`, Lambda, STS, CodeArtifact and an S3 gateway endpoint were all reachable; `1.1.1.1` timed out. The image build can keep `INTERNET_EGRESS` while `RunMicrovm` passes the VPC connector. `lambda:PassNetworkConnector` is needed on the customer connector as well.
- **A Route 53 Resolver DNS Firewall on the VPC applies to MicroVM DNS.** With `*.amazonaws.com` and `*.internal` allowed and `*` blocked, `example.com` failed to resolve and service names resolved to `10.0.0.x`.
- **HTTP APIs cannot be reached from there**, so in-VM code that must call the control plane needs another path. Invoking a Lambda function through its VPC endpoint worked.
- **`/run` hook timeout is capped at 60 seconds by the resource schema** (`F3034` at synth).
- **The first use of a program pages it in from the image.** Starting code-server alongside two AWS CLI processes on 1 vCPU exceeded a 20-second wait. Running those programs in the `/validate` hook made a later start much faster (IDE in 9 to 17 seconds), as the documentation says Lambda samples what that hook touches.
- **`aws s3` to another Region stalls for minutes with default retries** because the connection attempts time out; set `AWS_MAX_ATTEMPTS=1` and `--cli-connect-timeout` in checks.
- **A closed session cannot install extensions from the gallery** (`getaddrinfo ENOTFOUND open-vsx.org`). `code-server --install-extension` at image build and from a `.vsix` file both work; a VSIX cloned from CodeCommit installed fine and shows after a page reload.
- **The `Max allocated ARM_64 MicroVM memory` quota was 8 GB in the verification account**, which caps 2 GiB sessions at 4 concurrent.
- **Cognito refuses a TOTP code from the window after the one it just accepted** with `Your software token has already been used once`; waiting about a minute works.

## `lambda.NetworkConnector` L2 and its default operator role (aws-cdk-lib 2.276.0, verified 2026-11-18)

- **The operator role the L2 creates by default works for a MicroVM `VPC_EGRESS` connector.** It attaches only `AWSLambdaNetworkConnectorOperatorPolicy`, whose statements allow `ec2:CreateNetworkInterface` (subnet, security group, and ENIs tagged `aws:lambda:networkConnectorName` / `aws:lambda:networkConnectorId`) and `ec2:CreateTags` on create. There is no `Describe*` or `DeleteNetworkInterface`. With it, the connector reached `ACTIVE` (`StateReason: Initial creation`), an image built against it, `RunMicrovm` succeeded, the session reached `api.openai.com` through the NAT gateway (`BytesOutToDestination` rose), and `cdk destroy` removed the connector, VPC and NAT gateway without errors. Confirmed with `lambda-microvms-codex-appserver` and `code-server-session-control-plane`.
- **No connector ENI appeared in the account's VPC**, even with a session `RUNNING` and its traffic leaving through the NAT gateway: `describe-network-interfaces` filtered by the VPC listed only the NAT gateway ENI (and, in the private variant, the interface-endpoint ENIs). Do not use that listing to decide whether a connector is in use; use NAT gateway metrics or flow logs.
- **Reading a connector**: AWS CLI 2.38.3 has no `get-network-connector`. boto3 1.44 has it under the service name **`lambda-core`** (not `lambda`), and the parameter is `Identifier` (ARN or ID).

## NAT instance size (verified 2026-11-05)

- **`ec2.NatProvider.instanceV2` with `t4g.nano` on Amazon Linux 2023 does not configure NAT.** Boot-time `yum install iptables-services` is `Killed` for lack of memory, `iptables` is absent, the stack succeeds and routes look healthy, but private subnets cannot get out. `t4g.micro` works. Changing the size later does not rerun UserData; recreating the instance does (for example, switching to a gateway and back).

See also [network-firewall-inspection.md](network-firewall-inspection.md) for the routing recipe.

## Driven by a Lambda durable function (`lambda-durable-functions-microvms`, verified 2026-11-30)

- **Suspend and resume keep memory and disk.** A file in `/workspace` and a value in `/dev/shm` written before
  `SuspendMicrovm` were read after `ResumeMicrovm`. The `suspend` and `resume` hooks were both called.
- **Timing (ap-northeast-1, arm64, 1 GiB, Node.js 22 image):** `RunMicrovm` returned in about 0.2 s and the
  `/run` hook arrived 0.9 s later; a step calling `GetMicrovm` + `SuspendMicrovm` took 0.16 s; the `resume`
  hook arrived 0.24 s after a step started `GetMicrovm` + `ResumeMicrovm`; image build plus stack creation 251 s.
- **`TerminateMicrovm` works on a `SUSPENDED` MicroVM** without resuming it first (`stateReason: Success.`).
- **The metadata endpoint gives the execution role's credentials to any process in the MicroVM.** A job run as
  uid 1000 (non-root, empty environment) got an IMDSv2 token from `PUT http://169.254.169.254/latest/api/token` and
  then `meta-data/iam/security-credentials/execution_role` returned `Code: Success` with `ASIA…` temporary keys.
  Clearing the environment is not isolation. The same process could not read `/proc/1/environ` and reached the
  internet over `INTERNET_EGRESS`.
- **Blocking it for one uid: netfilter is not usable, policy routing is.** With the default capabilities,
  `iptables` fails `Permission denied (you must be root)` even as root; set `additionalOsCapabilities: ['ALL']`
  (the only value). Then the iptables owner match fails (`Extension owner revision 0 not supported, missing kernel
  module?`) and an nftables `inet` table with `meta skuid … reject` fails (`Operation not supported`). What works:
  `ip route add unreachable 169.254.0.0/16 table 100` + `ip rule add uidrange 1000-1000 lookup 100 priority 100`
  (package `iproute2`). Result for uid 1000: `curl` exit 7, no token; internet unaffected; root keeps the endpoint.
  `ip route show table 100` errors with `FIB table does not exist` until the first route is added.
- **Network configuration made before the image snapshot survives into every MicroVM**: the rule installed by
  the entrypoint at build time was present at `/run` without being added again.
- **`clientToken` on `RunMicrovm`** is the idempotency handle for a retried orchestration step (job ID used here).
- **`idlePolicy.suspendedDurationSeconds` did not end a MicroVM suspended with `SuspendMicrovm`.** With 420 s it was
  still `SUSPENDED` 7.5 minutes after the suspend; it ended at `maximumDurationInSeconds` (1,320 s after launch) with
  `stateReason: MicroVM exceeded maximum lifetime.` Use `maximumDurationInSeconds` as the backstop for anything an
  orchestrator might fail to terminate.
- **`get-microvm` echoes the idle policy and `maximumDurationInSeconds`** passed at `RunMicrovm`.

## Running a monorepo's tests in a MicroVM (`lambda-microvms-remote-test-runner`, verified 2026-11-30)

- **`npm ci` of a whole npm-workspaces monorepo works in the image build** (4,008 packages in 21 s, arm64) when the
  build context holds the root `package.json`, `package-lock.json` and every workspace's `package.json`, and nothing
  else. A root `"workspaces": ["workspaces\\*"]` (Windows-style) still resolved on Linux. `HUSKY=0` skips the Git hook
  install of a root `prepare` script.
- **A 4 GiB image with node_modules started in about 26 s from `RunMicrovm` to Jest output** for a fresh session;
  a request to a suspended MicroVM with `autoResumeEnabled` added well under a second.
- **The MicroVM proxy streams a chunked HTTP response**: Jest output written to the response as it arrived reached a
  Node.js `fetch` client incrementally, and a 280 KB `application/gzip` request body was accepted.
- **Files under `/tmp` survive suspend and resume**, so a Jest/ts-jest transform cache there keeps repeat runs fast
  (Jest time 12 s on the first run, about 4.5 s afterwards).
- **esbuild bundles made on arm64 hashed the same as on x86_64**: CDK snapshot tests with `NodejsFunction` assets
  passed unchanged in the MicroVM.
- **`s3assets.Asset` with `bundling.local` (a file copy) and `assetHashType: OUTPUT`** builds a MicroVM image context
  at synth time without Docker; the hash then follows the copied manifests.


## Docker inside a MicroVM (Strix spike, verified 2026-12-07)

Base image `al2023-1` version 4.2, ARM_64, 4096 MiB, `additionalOsCapabilities: ['ALL']`, container base
`python:3.12-slim-bookworm` with Debian's `docker.io` (20.10.24).

- **`dockerd` starts with default options inside the MicroVM's application container**: storage driver `overlay2`,
  cgroup v2 (`/sys/fs/cgroup` is `cgroup2fs`, root filesystem ext4, 63 GB at a 4 GiB baseline). Containers ran on
  both `--network host` and the default bridge, so bridge networking (iptables NAT) works even though the iptables
  `owner` match and nftables do not (see the metadata endpoint section).
- **Start `dockerd` and `docker pull` before the snapshot by holding the `ready` hook at 503** until they finish
  (`readyTimeoutInSeconds` up to 3600). A 3.97 GB image pulled in 37–46 s during the build was still present, and
  `dockerd` was still answering, in MicroVMs started from the snapshot (`validate` hook and later `RunMicrovm`).
- **The application runs with `NoNewPrivs: 1`, and containers started by `dockerd` inherit it.** `sudo` inside such a
  container fails with `The "no new privileges" flag is set, which prevents sudo from running as root.` An image whose
  entrypoint calls `sudo` as a non-root user (the Strix sandbox runs as `pentester` and uses sudo for its proxy setup)
  exits 1 at start. A derived image with only `USER root` added avoids the setuid step and started normally.
  The flag cannot be cleared once set, so fix the image, not the VM.
- **A bridge-network container could not reach the metadata endpoint**: an IMDSv2 token `PUT` to `169.254.169.254`
  from busybox on the default bridge timed out, while root in the application container got a token. A container on
  `--network host` shares the application's network and is not covered by this.
- **A MicroVM with a 4 GiB baseline reported `nproc` 8 and 16 GB of memory** (the 4× peak).

## Image creation validation (Strix Executor B, verified 2026-12-07)

Both errors below come from the `AWS::Lambda::MicrovmImage` create call, not from `cdk synth`, unit tests or
cdk-nag, and each failed attempt cost a create plus a rollback (about 10 minutes).

- **`baseImageVersion` takes the major version only.** `'4.2'` fails with `Invalid baseMicroVMImageVersion: 4.2.
  Expected a single major version number (e.g., 1).` `list-managed-microvm-image-versions` lists `imageVersion`
  values `0` to `4` for `al2023-1` in ap-northeast-1; a version string such as 4.2 seen elsewhere is not accepted.
- **`AWS_REGION` is a reserved image environment variable name**: `Environment variable key 'AWS_REGION' is
  reserved`. Pass the Region under another name and set `AWS_REGION` in the entrypoint if the application needs it.
- **Docker setup during the image build with the build role**: `aws ecr get-login-password` + `docker pull` of a
  1.45 GB (3.97 GB unpacked) image from the account's ECR and a derived `docker build` took 48–54 s in the `ready`
  hook (`overlay2`, cgroup v2). The build role needs `ecr:GetAuthorizationToken` and pull permissions on the
  repository.
