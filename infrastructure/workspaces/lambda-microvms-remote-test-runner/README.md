# Remote Test Runner on Lambda MicroVMs - AWS CDK Reference Architecture

[![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md)
[![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

Run any workspace's Jest tests of this repository in a **Lambda MicroVM** instead of on the local machine, and get the output and the exit code back as if the tests ran locally.

The MicroVM image holds the repository's `node_modules` (`npm ci` at image build time, kept in the snapshot), so a run sends **only the sources** (about 200-300 KiB as tar.gz). One session MicroVM is reused across runs, suspends itself when idle and resumes on the next request.

```bash
node infrastructure/workspaces/lambda-microvms-remote-test-runner/scripts/remote-test.mjs run lambda-durable-functions-microvms -- --ci
```

> **Status: prototype, deploy-verified on 2026-11-30** (ap-northeast-1, `aws-cdk-lib` 2.276.0, base image `al2023-1`). See [Deploy verification results](#-deploy-verification-results).

## 📑 Table of Contents

- [Why](#-why)
- [Architecture Overview](#️-architecture-overview)
- [Design Decisions](#-design-decisions)
- [Cost](#-cost)
- [Security Considerations](#-security-considerations)
- [Prerequisites](#-prerequisites)
- [Deployment](#-deployment)
- [Usage](#usage)
- [Testing Strategy](#-testing-strategy)
- [Limitations](#-limitations)
- [Deploy verification results](#-deploy-verification-results)
- [Cleanup](#-cleanup)
- [References](#-references)

## 💡 Why

In the development environment this was built for, the repository lives on the Windows drive and is mounted into the Linux dev container over 9p (`C:\ on /workspaces/... type 9p`). Jest, ts-jest and esbuild read thousands of small files from `node_modules`, and each read crosses that mount. A workspace with 36 tests took 37 seconds locally and 9.4 seconds in a MicroVM.

Moving the repository onto a Linux file system (WSL ext4 or a container volume) removes the same bottleneck without AWS. This pattern is for when that is not an option, or when you want a clean, identical Linux environment for every run.

## 🏗️ Architecture Overview

![Architecture Diagram](overview.drawio.svg)

```text
Developer machine (AWS credentials)
  scripts/remote-test.mjs run <workspace> [-- <jest args>]
    1. git ls-files -co --exclude-standard: common/, workspaces/<workspace>/, tsconfig*.json → tar.gz
    2. GetMicrovm (state file) → reuse, or RunMicrovm (autoResumeEnabled, idle 10 min, max 8 h)
    3. CreateMicrovmAuthToken (port 8080, 30 min)
    4. GET  https://<endpoint>/info   lock file hash of the image (warns when it differs)
    5. POST https://<endpoint>/sync?workspace=…   tar.gz → /opt/repo/infrastructure
    6. POST https://<endpoint>/run    {"workspace", "args"} → streamed output, "__REMOTE_EXIT__ <code> <ms>"
    7. exit with the remote exit code

cdk deploy
  S3 asset: Dockerfile + agent + infrastructure/package.json + package-lock.json + workspaces/*/package.json
  AWS::Lambda::MicrovmImage: npm ci → snapshot (agent running, node_modules on disk)
```

### Components

| Resource | Purpose |
|---|---|
| `AWS::Lambda::MicrovmImage` `TestRunnerImage` | Node.js 22 + `npm ci` of all workspaces + the agent (`src/microvm-image/agent/index.mjs`). 4 GiB baseline (2 vCPU, bursts to 8 vCPU) |
| S3 asset `MicrovmImageAsset` | Assembled at synth time by local bundling (a file copy; no Docker). Its hash covers the manifests, so a changed `package-lock.json` rebuilds the image on the next deploy |
| Build role / execution role | The build role reads the asset and writes logs. The execution role only writes logs; tests need no AWS access |
| CloudWatch Logs `/lambda-microvms/<prefix>-rtr` | Image build logs (BuildKit output, `npm ci`) and session logs |
| `scripts/remote-test.mjs` | The client. Uses the developer's AWS credentials; there is no API Gateway or Lambda function in between |

## 🎯 Design Decisions

### 1. Dependencies in the image, sources per run

`node_modules` is the expensive part (4,008 packages; `npm ci` took 21 s in the build). The image gets only the manifests, so it changes when dependencies change, not when code changes. The sources of one run are the shared `common/` directory, the workspace and the root `tsconfig` files: 116 files, 273 KiB compressed for `lambda-durable-functions-microvms`. `/info` returns the SHA-256 of the image's lock file and the client warns when the local one differs.

### 2. No control plane

The developer already has AWS credentials. The client calls `RunMicrovm` and `CreateMicrovmAuthToken` itself and talks to the MicroVM endpoint with the token, so the stack has no API, no function and no table. The session's ID is kept in `scripts/.remote-test-state.json` (git-ignored).

### 3. One session, suspended when idle

`autoResumeEnabled: true` and `maxIdleDurationSeconds: 600`: the MicroVM suspends itself after 10 idle minutes and the next request resumes it. A run after a suspension took 10.1 s against 9.4 s for a running session. Jest's transform cache in `/tmp` survives suspension, which is why repeat runs report about 4.5 s of Jest time against 12 s for the first.

### 4. Sources are replaced, not merged

`/sync` deletes the previous `common/` and workspace sources (keeping `node_modules`) before extracting, so a file deleted locally does not linger remotely. `git ls-files -co --exclude-standard` includes uncommitted and untracked files and skips ignored ones (`cdk.out`, `node_modules`).

### 5. Tests run as an unprivileged user without the metadata endpoint

Jest runs as uid 1000 with an environment of `PATH`, `HOME`, `CI` and `FORCE_COLOR` only. The MicroVM metadata endpoint gives the execution role's credentials to any process (verified in [lambda-durable-functions-microvms](../lambda-durable-functions-microvms/)), so the agent sends uid 1000's routes for `169.254.0.0/16` to an `unreachable` table (`ip rule ... uidrange 1000-1000`). This needs `additionalOsCapabilities: ['ALL']`.

### 6. Output is streamed

`/run` writes the process output to the HTTP response as it arrives and ends with a trailer line carrying the exit code and the duration. The MicroVM proxy passed the chunked response through.

## 💰 Cost

US East (N. Virginia) list prices; check your Region.

| Item | Rate | Example |
|---|---|---|
| Running MicroVM | $0.0000276944 per vCPU-second + $0.0000036667 per GiB-second | 4 GiB / 2 vCPU baseline: $0.25 per running hour. A 10-second run followed by the 10-minute idle period: about $0.043 |
| Burst above baseline | Billed per second | Not measured |
| Suspended session | Snapshot storage, $0.08 per GB-month | Not measured |
| Image build | MicroVM build time on each deploy that changes the asset | About 4 minutes per build |

Idle time before the automatic suspend is billed at the baseline rate, so `session.maxIdleMinutes` is the main cost setting. Run `remote-test.mjs stop` when done.

## 🔒 Security Considerations

- The client authenticates with the developer's AWS credentials. The MicroVM endpoint accepts only requests with a token from `CreateMicrovmAuthToken`, scoped to port 8080.
- Tests run as uid 1000 and cannot reach the metadata endpoint; the execution role only writes logs anyway.
- Elevated OS capabilities (`ALL`) apply inside the VM boundary; Jest runs as a non-root user without them.
- The image build reaches the npm registry through `INTERNET_EGRESS`; the session MicroVM also has internet access, as the local machine would.
- Sources leave the machine. Do not use this for code that must stay on the developer's machine.

## 📋 Prerequisites

- An account and Region with Lambda MicroVMs, bootstrapped for CDK; `Max allocated ARM_64 MicroVM memory` quota of at least 4 GiB (8 GiB in the verification account).
- AWS CLI v2 with a `${PROJECT}-${ENV}` profile, Node.js 22+ (the client uses `fetch`), `git` and `tar`.

## 🚀 Deployment

```bash
cd infrastructure
export PROJECT=myproject ENV=dev
npm run stage:deploy:all -w workspaces/lambda-microvms-remote-test-runner
```

The first deployment took 245 s, almost all of it the image build. Redeploy after `package-lock.json` changes.

## Usage

```bash
R=infrastructure/workspaces/lambda-microvms-remote-test-runner/scripts/remote-test.mjs
export PROJECT=myproject ENV=dev          # profile: ${PROJECT}-${ENV}, or set AWS_PROFILE

node $R run lambda-durable-functions-microvms -- --ci                  # whole workspace
node $R run lambda-durable-functions-microvms -- --ci test/unit        # Jest arguments after --
node $R status                                                           # session MicroVM and its state
node $R stop                                                             # terminate the session
```

The command exits with Jest's exit code, so it can replace `npx jest` in scripts.

## 🧪 Testing Strategy

| Kind | File | What it covers |
|---|---|---|
| Stack | `test/unit/lambda-microvms-remote-test-runner-stack.test.ts` | Image egress, hooks, memory, OS capabilities, the execution role's log-only policy, outputs, the 8-hour limit, `listManifests()` |
| Snapshot | `test/snapshot/` | Full template (with the image asset key normalized, because it follows every dependency change) and resource counts |
| Compliance | `test/compliance/cdk-nag.test.ts` | AwsSolutions |

## ⚠️ Limitations

- Jest only. Linting, `tsc` or `cdk synth` would need more endpoints in the agent.
- Tests that need Docker (asset bundling in a container) or AWS credentials do not run in the MicroVM.
- One run at a time per session (`409` while busy).
- `package-lock.json` changes need a redeploy (about 4 minutes); until then the client warns and uses the old `node_modules`.
- arm64 only was verified. Snapshots containing esbuild bundles matched the local (x86_64) ones.

## ✅ Deploy verification results

Verified on 2026-11-30 in ap-northeast-1. The local machine: 16 logical CPUs, 14 GiB memory, repository on a 9p mount of the Windows drive.

| Check | Result |
|---|---|
| Deployment | `CREATE_COMPLETE` in 245 s on the first attempt; `npm ci` in the image: 4,008 packages in 21 s |
| `lambda-durable-functions-microvms` (36 tests, esbuild bundling, snapshots, cdk-nag) | Local: 37.2 s / 36.9 s. Remote, new session: 26.0 s. Remote, running session: 9.4 s. Remote, after `suspend-microvm`: 10.1 s. All 36 passed and the snapshots matched |
| `apigw-lambdalith` (13 tests, its own nested `node_modules`) | Local: 41.8 s. Remote, running session: 9.6 s |
| Breakdown of a warm run (9.4 s) | stack outputs + pack 1.5 s (pack alone 0.7 s), session check 1.2 s, token + `/info` 0.1 s, `/sync` 0.2 s (0.03 s inside the MicroVM), Jest process 5.1 s, Node.js start and exit about 1 s |
| Uncommitted file | An untracked failing test ran remotely; exit code 1 reached the local shell |
| Deleted file | After deleting it locally, the next run reported `No tests found` (the file was gone remotely) |
| Metadata endpoint | The agent logged the block at image build; the rule was present at run time |

## 🧹 Cleanup

```bash
node infrastructure/workspaces/lambda-microvms-remote-test-runner/scripts/remote-test.mjs stop
npm run stage:destroy:all -w workspaces/lambda-microvms-remote-test-runner
```

## 📚 References

- [Lambda MicroVMs](https://aws.amazon.com/lambda/lambda-microvms/) / [MicroVM images (sizing, OS capabilities)](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html) / [Launching MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html)
- [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/)
- [lambda-durable-functions-microvms](../lambda-durable-functions-microvms/) — where the agent pattern and the metadata endpoint finding come from

## 📄 License

See [LICENSE](../../LICENSE).

## 🏆 About This Reference Architecture

**Target level**: 300 (Intermediate)
