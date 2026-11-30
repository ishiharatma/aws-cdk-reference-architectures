# 承認付きサンドボックスジョブ: Lambda durable functions + Lambda MicroVMs - AWS CDK リファレンスアーキテクチャ

[![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md)
[![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

1 つのジョブで、隔離された **Lambda MicroVM** の中で 2 つのシェルコマンドを実行します。先に *plan* コマンドを実行し、その出力を人が承認したら *apply* コマンドを実行します。apply は **同じ MicroVM で、plan が作ったファイルとメモリが残った状態で** 動きます。ジョブ全体は **1 つの Lambda durable function** が制御します。MicroVM を起動し、MicroVM 内のエージェントからの報告を待ち、**承認を待つ間は MicroVM をサスペンド** し、apply のために再開し、最後に終了させます。

2 つのサービスは次のように役割を分けています。

| | Lambda durable functions | Lambda MicroVMs |
|---|---|---|
| この構成での役割 | 制御: ステップ、リトライ、待機、補償 | 実行: 信頼できないコマンド、フェーズ間の状態 |
| 承認待ちの間 | 中断中。コンピュートの課金なし | サスペンド中。メモリとディスクは残り、コンピュートの課金なし |
| 設計を決める上限 | 実行は最長 1 年 | 存続は最長 8 時間 (実行中とサスペンド中の合計) |

> **ステータス: 2026-11-30 に実機デプロイで検証済み** (ap-northeast-1、`aws-cdk-lib` 2.276.0、Lambda MicroVMs ベースイメージ `al2023-1`)。[デプロイ検証の結果](#-デプロイ検証の結果) を参照してください。

## 📑 目次

- [アーキテクチャ概要](#️-アーキテクチャ概要)
- [設計判断とベストプラクティス](#-設計判断とベストプラクティス)
- [コスト](#-コスト)
- [セキュリティ](#-セキュリティ)
- [前提条件](#-前提条件)
- [デプロイ](#-デプロイ)
- [使い方](#使い方)
- [テスト戦略](#-テスト戦略)
- [運用](#-運用)
- [デプロイ検証の結果](#-デプロイ検証の結果)
- [クリーンアップ](#-クリーンアップ)
- [参考資料](#-参考資料)

## 🏗️ アーキテクチャ概要

![アーキテクチャ図](overview.drawio.svg)

```text
Client (SigV4 / IAM)
  ▼
API Gateway (REST, AWS_IAM, JSON Schema validation, throttling)
  ├─ POST /jobs                 → StartJob ──Invoke(Event, DurableExecutionName = job-<id>)──▶ Workflow:live (durable)
  ├─ GET  /jobs/{id}            → GetJob ──▶ DynamoDB (status projection: status, MicroVM state, outputs)
  └─ POST /jobs/{id}/decision   → SubmitDecision ──SendDurableExecutionCallbackSuccess──▶ (waiting execution resumes)

Workflow (durable function, alias: live)
  register-job
  plan-result      createCallback (ID goes into the /run hook payload)
  start-sandbox    RunMicrovm(clientToken = job ID) ───────────────▶ MicroVM: /run hook → agent runs plan as uid 1000
                                                                        │ heartbeat every 30 s, result on exit
  ◀──────────────── SendDurableExecutionCallbackHeartbeat / Success ────┘
  record-plan      exit code ≠ 0 → FAILED
  suspend-sandbox  SuspendMicrovm ─────────────────────────────────▶ MicroVM SUSPENDED (memory + /workspace kept)
  wait-for-approval waitForCallback (≤ approvalTimeoutMinutes) → rejected: REJECTED / timeout: EXPIRED
  apply-result     createCallback
  dispatch-apply   ResumeMicrovm + POST https://<endpoint>/jobs/apply (X-aws-proxy-auth) ▶ agent runs apply
  ◀──────────────── callbacks ──────────────────────────────────────────┘
  record-apply     COMPLETED / FAILED
  terminate-sandbox (finally) TerminateMicrovm

Ops: EventBridge "Durable Execution Status Change" (FAILED / TIMED_OUT / STOPPED) ─▶ SNS (alerts, KMS)
     DLQ (SQS) ─▶ CloudWatch alarm ─▶ SNS (alerts)
```

### コンポーネント

| リソース | 目的 |
|---|---|
| `WorkflowFunction` (`durableConfig`、エイリアス `live`) | 1 つのジョブを 1 つの durable execution として実行する。実行中の execution が開始時のバージョンで再開できるよう、古いバージョンを残す |
| `AWS::Lambda::MicrovmImage` `SandboxImage` | エージェント (`src/microvm-image/agent/index.mjs`) 入りの Node.js 22 イメージ。フック (ready、validate、run、suspend、resume、terminate) はポート 8080 |
| MicroVM 実行ロール | このワークフローの execution に対する `lambda:SendDurableExecutionCallback{Success,Failure,Heartbeat}` と、サンドボックス用ロググループへの書き込みだけを持つ |
| `StartJob` / `GetJob` / `SubmitDecision` | API ハンドラー。コールバック ID はバックエンドの外に出さない |
| DynamoDB `jobs` | API が読む状態の写し。レート制限のある `GetDurableExecution` を API から呼ばない |
| SQS DLQ、EventBridge ルール、CloudWatch アラーム、SNS | FAILED / TIMED_OUT / STOPPED で終わった execution を通知する |
| CloudWatch Logs `/lambda-microvms/<prefix>-sandbox` | イメージのビルドログと、エージェントの実行ログ (`RunMicrovm` の `logging` で指定) |

## 🎯 設計判断とベストプラクティス

### 1. MicroVM より先にコールバックを作る

plan の指示は `/run` フックのペイロードで渡すので、`RunMicrovm` の時点でコールバック ID が決まっている必要があります。`context.createCallback('plan-result')` で先にコールバックを作り、`start-sandbox` でその ID を付けて MicroVM を起動し、そのあとでコールバックの Promise を待ちます。サブミッター形式の `waitForCallback` は、ID を保存するだけで済む承認待ちにだけ使っています。

apply でも順序が効きます。検証では、ID を渡した `dispatch-apply` ステップが終わる **前に**、エージェントが `apply-result` を完了させました (`CallbackSucceeded` 14:36:45.876、`StepSucceeded dispatch-apply` 14:36:46.028)。コールバックを先に作っておけば、この競合は問題になりません。

### 2. `RunMicrovm` はジョブごとに冪等にする

ステップは少なくとも 1 回実行されます。`start-sandbox` はジョブ ID を `clientToken` に渡すので、ステップがリトライされても 2 台目は起動せず、1 回目に起動した MicroVM が返ります。ほかの MicroVM 操作は先に `GetMicrovm` で状態を読み、済んでいる操作は飛ばします (`SUSPENDED` へのサスペンド、`RUNNING` への再開、`TERMINATED` への終了)。エージェントも、受け付け済みのコールバック ID を持つ 2 回目の指示を無視します。

### 3. 承認待ちの間はサスペンドする

plan のあと、ワークフローは MicroVM をサスペンドしてから承認を待ちます。待っている間はどちらもコンピュートを使いません。承認されると同じ MicroVM が状態を保ったまま再開します。検証では、plan が `/workspace` に書いたファイルと `/dev/shm` (メモリ) に書いた値の両方を apply が読めました。

`autoResumeEnabled` は `false` にして、サンドボックスを起こせるのはワークフローだけにしています。アイドルポリシーはどのコマンドのタイムアウトよりも長くし、コマンドの途中でプラットフォームがサスペンドしないようにしています。

### 4. 承認を待てる長さは MicroVM の寿命で決まる

durable execution は最長 1 年待てますが、MicroVM は実行中とサスペンド中を合わせて最長 8 時間です (`maximumDurationInSeconds` は 28,800 以下)。`microvmLifetime()` は plan、承認、apply の各タイムアウトに余裕を足して `maximumDurationInSeconds` を求め、合計が収まらなければ **synth で失敗** させます。承認をもっと長く待つ必要があるなら、plan の出力を MicroVM の外 (S3) に保存し、apply は新しい MicroVM で実行してください。

### 5. ハートビートで止まったサンドボックスを検知する

plan と apply のコールバックには `timeout` (コマンドの上限 + 2 分) と `heartbeatTimeout` (30 秒 × 3) を設定しています。エージェントはコマンドの実行中、30 秒ごとに `SendDurableExecutionCallbackHeartbeat` を送ります。検証では、5 分かかる plan の途中で MicroVM を終了させると、12 分のコールバックタイムアウトを待たずに、最後のハートビートから 90 秒でジョブが `FAILED` (`PLAN_NO_RESPONSE`) になりました。

コマンドの上限時間にはエージェント自身がコマンドを止めて `timedOut: true` を報告するので、コールバックのタイムアウトが発火するのはエージェントが動いていないときだけです。

### 6. 補償処理は `finally` に置く

MicroVM を起動したあとは、`terminate-sandbox` を `finally` で実行します。完了、却下、期限切れ、コマンドの失敗、想定外のエラーのどれでも動きます。durable の待機は決して解決しない Promise で関数を中断するので、待機中に `finally` が動くことはありません。`StopDurableExecution` は `finally` を実行せずに execution を終わらせるので、その場合の MicroVM は `maximumDurationInSeconds` まで残ります ([運用](#-運用) を参照)。この値を 8 時間のままにせず、ジョブのタイムアウトから求めているのはそのためです。

### 7. ジョブのコマンドからエージェントの認証情報を見せない

エージェントが root で動くのは、コマンドを uid 1000 (`node`) で起動するためだけです。コマンドは `/workspace` で、専用のプロセスグループとして、`PATH`、`HOME`、`LANG`、`JOB_ID`、`JOB_PHASE` だけの環境変数で動きます。検証では、コマンドから `/proc/1/environ` を読めませんでした。

ただし、環境変数を空にするだけでは足りません。**MicroVM のメタデータエンドポイント (`169.254.169.254`、IMDSv2 と同様の方式) は、uid 1000 にも実行ロールの一時認証情報を返しました** (実機で確認)。そこでエージェントがポリシールーティングの規則 (`ip rule add uidrange 1000-1000 lookup 100` と、経路表 100 の `unreachable 169.254.0.0/16`) を入れ、一般ユーザーからはリンクローカルのアドレスに届かないようにしています。root で動くエージェントは引き続き使えます。この操作にはイメージの `additionalOsCapabilities: ['ALL']` が必要です。先に netfilter を試しましたが、MicroVM のカーネルでは使えませんでした (iptables の owner マッチは `Extension owner revision 0 not supported`、nftables は `Operation not supported`)。エージェントはイメージのスナップショット前に規則を入れ、各フェーズの前にも確認し、規則を入れられないときはコマンドを実行せずに失敗を返します (コールバックの失敗 `IsolationError` → `PLAN_AGENT_ERROR`)。

### 8. 承認ワークフローから引き継いだ決まり

[lambda-durable-functions-approval](../lambda-durable-functions-approval/) から次の決まりを引き継いでいます。`DurableExecutionName` を付けた非同期呼び出しによる冪等な開始、同じ `Idempotency-Key` を別の本文で再利用したときの 409 (非同期呼び出しは受け付けてしまい、イベントがあとで DLQ に入るため)、非決定的な処理はすべてステップの中で行う、DynamoDB の状態の写し、`live` エイリアスと古いバージョンの保持、職務の分離 (申請者は自分のジョブを承認できない)。

## 💰 コスト

単価はリージョンで異なるので、AWS の料金ページで確認してください。下表は米国東部 (バージニア北部) の公表価格です。

| 項目 | 単価 | 1 ジョブ (plan 2 分、承認待ち 1 時間、apply 1 分) |
|---|---|---|
| MicroVM のコンピュート (arm64) | vCPU 秒あたり $0.0000276944 + GiB 秒あたり $0.0000036667 | ベースライン 1 GiB (0.5 vCPU) で約 3 分実行: 約 $0.003 |
| サスペンド中の MicroVM スナップショット | GB 月あたり $0.08 | 1 GB を 1 時間: 約 $0.0001 |
| durable の操作 | 100 万回あたり $8.00 | 検証の 8 ジョブで合計 86 回 (`DurableExecutionOperations`): 約 $0.0007 |
| Lambda の呼び出し | 通常の Lambda 料金 | 1 ジョブで短い呼び出し 3 回 (開始、plan のあと、承認のあと) |

ベースライン 1 GiB には 0.5 vCPU が付き、最大 4 倍まで一時的に増えます (MicroVM のサイズ表による)。ベースラインを超えた分は秒単位で課金されます。ほかに KMS キー (月額)、API Gateway、DynamoDB オンデマンド、SQS、SNS の通常料金がかかります。MicroVM イメージのビルドは `src/microvm-image/` を変更するたびに実行されます (約 3 分)。

## 🔒 セキュリティ

### 実装済み

- API の全メソッドで `AWS_IAM` 認可、JSON Schema による検証 (各コマンドは 4,000 文字まで)、ステージのスロットリング、アクセスログを有効にしています。
- MicroVM 実行ロール: `<workflow-function-arn>:*` (durable execution の ARN) に対する 3 つのコールバック操作と、サンドボックスのロググループだけです。
- ワークフロー関数: MicroVM のデータプレーン操作は `*` (MicroVM の ID は `RunMicrovm` のあとにしか決まらないため)、`iam:PassRole` は実行ロールだけ、`lambda:PassNetworkConnector` は AWS 管理のコネクターだけです。
- ジョブのコマンドは uid 1000、空の環境変数、専用のプロセスグループで動きます。上限時間になるとエージェントがプロセスグループごと止めます。
- uid 1000 からは `169.254.0.0/16` (メタデータエンドポイント) に届きません。エージェントが入れるポリシールーティングによるもので、規則がなければコマンドを実行しません。実機で、トークンが取れず (`curl` の終了コード 7)、インターネットには出られることを確認しました。
- `additionalOsCapabilities: ['ALL']` が効くのは VM の隔離境界の中だけです。ジョブのコマンドは一般ユーザーで動くので、この権限を持ちません。コマンドが MicroVM の中で root を得た場合は、規則を消せます。
- MicroVM のエンドポイントを呼ぶのはワークフローだけで、ポート 8080 に限った 5 分のトークンを使います。`autoResumeEnabled: false` です。
- SNS はローテーションを有効にしたカスタマーマネージド KMS キー、SQS は SSE-SQS で暗号化し、どちらも TLS を必須にしています。申請者は自分のジョブを承認できません。

### 確認していない点と、意図的に対象外にしたもの

- **外向き通信**: エージェントが Lambda API に届く必要があるため、イメージは AWS 管理の `INTERNET_EGRESS` コネクターを使います。そのためジョブのコマンドもインターネットに出られます (検証で `https://aws.amazon.com/` に 200)。コマンドの外向き通信を止める必要があるなら、VPC コネクターと外向き通信のファイアウォールを使ってください ([claude-managed-agents-lambda-microvms](../claude-managed-agents-lambda-microvms/) を参照)。
- API の WAF、承認者への通知 (承認者は `GET /jobs/{id}` で状態を確認する)、durable execution データの CMK による暗号化。

### CDK Nag

`test/compliance/cdk-nag.test.ts` で AwsSolutions を実行しています。抑制はすべて `appliesTo` で絞っています。対象は AWS 管理ポリシー 3 つ、コールバックの `:*`、MicroVM データプレーンの `Resource::*` (ワークフローのポリシーだけ)、AWS 管理のネットワークコネクターの ARN、アセットとロググループへの生成された権限、COG4、APIG3 です。

## 📋 前提条件

- Lambda durable functions と Lambda MicroVMs が使える AWS アカウントとリージョンで、CDK のブートストラップが済んでいること。既定は `ap-northeast-1` です。
- MicroVM のベースイメージ ARN。`aws lambda-microvms list-managed-microvm-images` で確認し、`parameters/dev-params.ts` の `microvm.baseImageArn` / `baseImageVersion` に設定します。
- 同時に動かすジョブの数だけの `Max allocated ARM_64 MicroVM memory` クォータ (既定は 1 ジョブ 1 GiB)。
- `${PROJECT}-${ENV}` プロファイルを設定した AWS CLI v2、Node.js 22 以上、`aws-cdk-lib` 2.276.0 以上、curl 7.75 以上 (`--aws-sigv4`)、`jq`。イメージは Lambda MicroVMs がビルドするので、手元に Docker は要りません。

## 🚀 デプロイ

```bash
cd infrastructure
npm install

export PROJECT=myproject
export ENV=dev

npm run bootstrap -w workspaces/lambda-durable-functions-microvms   # 初回のみ
npm run diff -w workspaces/lambda-durable-functions-microvms
npm run stage:deploy:all -w workspaces/lambda-durable-functions-microvms
```

初回のデプロイは約 4 分で、大半はイメージのビルドです。出力: `ApiUrl`、`WorkflowFunctionName`、`WorkflowAliasArn`、`JobsTableName`、`MicrovmImageArn`、`MicrovmLogGroupName`、`WorkflowDlqUrl`。

パラメータ (`parameters/dev-params.ts`): `job.planTimeoutMinutes` (10)、`job.approvalTimeoutMinutes` (60)、`job.applyTimeoutMinutes` (10)、`job.heartbeatIntervalSeconds` (30)、`workflow.invocationTimeoutSeconds` (300)、`microvm.minimumMemoryInMiB` (1024)、`alertEmails`。

## 使い方

`scripts/test-api.sh` は `${PROJECT}-${ENV}` プロファイルでリクエストに署名します (`AWS_PROFILE` で上書きできます)。

```bash
cd infrastructure/workspaces/lambda-durable-functions-microvms

# 1. 投入。plan がファイルを書き、承認後に apply がそれを読む
scripts/test-api.sh submit 'echo "planned at $(date -u +%T)" > plan.txt; cat plan.txt' 'cat plan.txt; echo applied' job-001

# 2. plan の完了を待つ (数秒)。承認待ちの間、MicroVM は SUSPENDED
scripts/test-api.sh wait job-001 WAITING_APPROVAL
scripts/test-api.sh get job-001          # plan.output、sandboxState: SUSPENDED
scripts/test-api.sh microvm job-001      # Lambda MicroVMs が返す状態

# 3. 申請者とは別の IAM プリンシパルで承認または却下 (申請者本人は 403)
AWS_PROFILE=<approver-profile> scripts/test-api.sh decide job-001 approve

# 4. 結果
scripts/test-api.sh wait job-001 COMPLETED
scripts/test-api.sh get job-001          # apply.output、sandboxState: TERMINATED
```

状態は `SUBMITTED` → `PLANNING` → `WAITING_APPROVAL` → `DECISION_RECEIVED` → `APPLYING` → `COMPLETED` と進みます。途中で終わる場合は `REJECTED` / `EXPIRED` / `FAILED` になり、`reason` (`PLAN_COMMAND_FAILED`、`APPLY_COMMAND_FAILED`、`PLAN_NO_RESPONSE`、`APPLY_NO_RESPONSE`、`PLAN_AGENT_ERROR`、`APPLY_AGENT_ERROR`、`WORKFLOW_ERROR`) が付きます。

## 🧪 テスト戦略

| 種類 | ファイル | 内容 |
|---|---|---|
| ワークフロー | `test/unit/sandbox-job-workflow.test.ts` | 実際の制御コードを `LocalDurableTestRunner` で実行する: 承認、却下、plan / apply コマンドの失敗、エージェントからの失敗報告、ステップのリトライ、リプレイで 2 台目を起動しないこと、MicroVM が起動しない場合、不正なエージェントの結果。タイムアウトの分岐 (ハートビート / コールバック、承認) はスタブのコンテキストで確認 |
| MicroVM の制御 | `test/unit/microvm-sandbox.test.ts` | `RunMicrovm` のパラメータ、サスペンド / 再開 / 終了の冪等性、502 とネットワークエラーでの POST のリトライ、403 ではリトライしないこと |
| スタック | `test/unit/lambda-durable-functions-microvms-stack.test.ts` | イメージのフックと外向き通信、実行ロールの範囲、ワークフローの権限、環境変数、エイリアスと保持するバージョン、API、通知、`microvmLifetime()` の上限 |
| スナップショット | `test/snapshot/` | テンプレート全体とリソース数 |
| コンプライアンス | `test/compliance/cdk-nag.test.ts` | AwsSolutions |

```bash
cd infrastructure/workspaces/lambda-durable-functions-microvms
npx jest
```

ローカルランナー (testing SDK 1.3.x) はコールバックとハートビートのタイムアウトを発火させないので、これらの分岐は実機で確認しました (下記)。

## 🛠️ 運用

- **停止した execution は MicroVM を残します。** `StopDurableExecution` は `finally` を実行しません。検証では MicroVM が `SUSPENDED` のまま、DynamoDB の項目も `WAITING_APPROVAL` のまま残り、EventBridge ルールと DLQ (1 件) で通知されました。手で execution を止めるときは、MicroVM も終了し (`aws lambda-microvms terminate-microvm`)、項目を直してください。何もしなければ、終了させるのは `maximumDurationInSeconds` だけです。検証では `suspendedDurationSeconds` (420 秒) を過ぎても MicroVM は `SUSPENDED` のままで、起動から設定どおり 1,320 秒で `MicroVM exceeded maximum lifetime.` として終了しました。
- **デプロイ**: イメージを変更すると新しいイメージバージョンができ、新しいジョブは最新の有効なバージョンを使います。関数を変更すると `live` エイリアスが移りますが、古いバージョンで承認を待っていたジョブはそのバージョンのまま完了します (検証済み)。
- **ログ**: MicroVM ごとに 1 ストリーム (`<yyyy/mm/dd>[<image version>]<microvm id>`) で、エージェントのフックとフェーズの行が出ます。
- **クォータ**: 実行中とサスペンド中のジョブは MicroVM のメモリを使います。承認待ちのジョブも、終わるまでその分を使い続けます。

## ✅ デプロイ検証の結果

2026-11-30 に ap-northeast-1 で、`dev` のパラメータと、タイムアウトの確認用に `planTimeoutMinutes: 1` / `approvalTimeoutMinutes: 2` で検証しました。

| 確認内容 | 結果 |
|---|---|
| デプロイ | イメージのビルドを含め 251 秒で `CREATE_COMPLETE` (1 回目で成功) |
| 投入 → plan 完了 → MicroVM のサスペンド | 202。execution 開始から 5.1 秒で承認待ちに入った。`RunMicrovm` から `/run` フックまで 0.9 秒、plan 1.7 秒、`suspend-sandbox` ステップ 0.16 秒 |
| 承認 → apply → 終了 | 承認から 3.7 秒で execution が成功。`dispatch-apply` の開始から 0.24 秒で `resume` フック。ジョブ全体でワークフローの呼び出しは 3 回 |
| サスペンドと再開をまたいだ状態 | plan が `/workspace` に書いたファイルと `/dev/shm` に書いた値を apply が読めた |
| 申請者本人による承認 | 403 |
| 却下 | `REJECTED`。サスペンド中の MicroVM を再開せずに終了 |
| plan が終了コード 3 | `FAILED` / `PLAN_COMMAND_FAILED`。終了コードと出力を記録し、MicroVM を終了 |
| plan が上限 (1 分) を超える | 60.0 秒で停止、`timedOut: true`、`FAILED` / `PLAN_COMMAND_FAILED` |
| plan の途中で MicroVM を終了 | 最後のハートビートから 90 秒 (終了から 78 秒) で `CallbackTimedOut`、`FAILED` / `PLAN_NO_RESPONSE` |
| 承認がない (2 分) | 待機開始からちょうど 120 秒で `CallbackTimedOut`、`EXPIRED`、MicroVM を終了 |
| 同じ `Idempotency-Key` で同じ本文 / 別の本文 | 既存の状態で 200 / 409 |
| 承認待ちの間にデプロイ | バージョン 1 のジョブが、エイリアスがバージョン 2 に移ったあとで完了 |
| ジョブのコマンドの環境 | uid 1000、上記の 5 つの環境変数だけ、`/proc/1/environ` は拒否、インターネットに出られる |
| ジョブのコマンドからメタデータエンドポイント | 対策前: IMDSv2 のトークン取得に成功し、実行ロールの一時認証情報が返った (`Code: Success`、`ASIA…`)。対策後: トークンが取れず接続も失敗 (`curl` の終了コード 7)、インターネットは 200 のまま、apply とコールバックにも影響なし。MicroVM のカーネルでは iptables の owner マッチと nftables は使えず、ポリシールーティングで遮断できた |
| 承認待ちで `StopDurableExecution` | MicroVM は `SUSPENDED`、項目は `WAITING_APPROVAL` のまま残り、DLQ に 1 件。明示的にサスペンドした MicroVM は `suspendedDurationSeconds` (420 秒) では終了せず、`maximumDurationInSeconds` (1,320 秒) で終了 (運用を参照) |

## 🧹 クリーンアップ

```bash
# 実行中の execution があると関数を削除できない。先に止めて MicroVM も終了する
aws lambda list-durable-executions-by-function --function-name "<WorkflowFunctionName>" --statuses RUNNING --profile ${PROJECT}-${ENV}
aws lambda-microvms list-microvms --profile ${PROJECT}-${ENV}

npm run stage:destroy:all -w workspaces/lambda-durable-functions-microvms
```

検証では、`destroy` でスタック、MicroVM イメージ、Lambda 関数、ロググループが削除され、`<project>-<env>-ldfm` で始まるリソースは残りませんでした。

## 📚 参考資料

### AWS ドキュメント (2026-11-30 確認)

- [Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html) / [ベストプラクティス](https://docs.aws.amazon.com/lambda/latest/dg/durable-best-practices.html)
- [AWS Durable Execution SDK Developer Guide](https://docs.aws.amazon.com/durable-execution/)
- [Lambda MicroVMs](https://aws.amazon.com/lambda/lambda-microvms/) / [MicroVM の起動とライフサイクルフック](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html) / [MicroVM イメージ](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html) / [ネットワーク](https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html)
- [AWS Lambda の料金](https://aws.amazon.com/lambda/pricing/)

### 関連するアーキテクチャ

- [lambda-durable-functions-approval](../lambda-durable-functions-approval/) — この構成の元になった承認ワークフロー
- [lambda-microvms-codex-appserver](../lambda-microvms-codex-appserver/) — コントロールプレーンから MicroVM のセッションを操作する構成
- [claude-managed-agents-lambda-microvms](../claude-managed-agents-lambda-microvms/) — ファイアウォールで外向き通信を制御する MicroVM ワーカー

## 📄 ライセンス

[LICENSE](../../LICENSE) を参照してください。

## 🏆 このリファレンスアーキテクチャについて

**対象レベル**: 300 (中級)
