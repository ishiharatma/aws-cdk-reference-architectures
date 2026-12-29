# 運用通知ベースライン — アカウントレベルのイベントを読みやすい1つのトピックへ

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

ワークロードのアラーム（CPU、5xx、unhealthy ターゲット）は、「来週 EC2 インスタンスがリタイアされる」「昨夜のバックアップが失敗した」「証明書があと 30 日で切れる」「誰かがルートユーザーでサインインした」といったことを教えてくれません。これらのイベントはどのアカウントの EventBridge にも流れていますが、既定では誰も受け取っていません。このパターンはアカウントレベルのベースラインです。こうしたイベント用の少数の EventBridge ルールを置き、それぞれを短いメッセージ（重要度・何が起きたか・リソース・リージョン・何をすべきか）に変換して KMS 暗号化された 1 つの SNS トピックに送ります。配信できなかった通知はデッドレターキューとアラームで気付けるようにしています。

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```
 home Region (e.g. ap-northeast-1)                         us-east-1 (optional stack)
 ┌──────────────────────────────────────────────┐         ┌──────────────────────────────────────┐
 │ default event bus                             │         │ default event bus                     │
 │  aws.health  issue / scheduledChange          │         │  aws.health (global services:         │
 │  aws.backup  job FAILED / ABORTED / EXPIRED   │         │   IAM, CloudFront, Route 53, ...)     │
 │  aws.acm     certificate approaching expiry   │         │  aws.signin root console sign-in      │
 │  aws.ec2     instance stopped / terminated    │         │                                       │
 │  aws.rds     failure / failover / low storage │         │  rules ── input transformer           │
 │  aws.guardduty severity >= 7                  │         │    │            │ (undeliverable)     │
 │  aws.securityhub CRITICAL (optional)          │         │    ▼            ▼                     │
 │  aws.signin  root console sign-in             │         │  SNS (KMS)    SQS DLQ ─► alarm ─► SNS │
 │        │                                      │         └──────────────────────────────────────┘
 │  rules ── input transformer (readable text)   │
 │        │                     │ (undeliverable after 8 retries / 24 h)
 │        ▼                     ▼                │
 │  SNS topic (CMK)        SQS DLQ ── alarm (>=1) ──► SNS topic
 │        │                                      │
 │        ▼                                      │
 │  e-mail / chat integration                    │
 └──────────────────────────────────────────────┘
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `NotificationTopicConstruct` | カスタマー管理 KMS キー、SNS トピック（`enforceSSL`）、任意のメール購読、SQS デッドレターキューと「DLQ が空でない」アラーム |
| `OpsEventRulesConstruct` | 通知ごとに 1 つの EventBridge ルール。入力トランスフォーマー、リトライポリシー、デッドレターキュー付き |
| `OpsNotificationBaselineStack`（`home`） | ホームリージョンのすべてのルール |
| `OpsNotificationBaselineStack`（`global`） | us-east-1 用。AWS Health とルートサインインのルールのみ。ホームリージョンが us-east-1 の場合は作成しない |

### イベントパターン

| ルール | ソース / detail-type | フィルタ | メッセージ上の重要度 |
| --- | --- | --- | --- |
| `health-issue` | `aws.health` / `AWS Health Event` | `eventTypeCategory: issue` | HIGH |
| `health-scheduled-change` | `aws.health` / `AWS Health Event` | `eventTypeCategory: scheduledChange`（EC2 のリタイアや予定された再起動もここに届く） | MEDIUM |
| `health-account-notification`（既定オフ） | `aws.health` / `AWS Health Event` | `eventTypeCategory: accountNotification` | LOW |
| `backup-job-failure` | `aws.backup` / `Backup Job State Change`、`Copy Job State Change`、`Restore Job State Change` | `state: FAILED, ABORTED, EXPIRED` | HIGH |
| `acm-certificate-expiration` | `aws.acm` / `ACM Certificate Approaching Expiration` | — | MEDIUM |
| `ec2-instance-state` | `aws.ec2` / `EC2 Instance State-change Notification` | `state: stopped, terminated`（パラメータ） | LOW |
| `rds-event` | `aws.rds` / `RDS DB Instance Event`、`RDS DB Cluster Event` | `EventCategories: failure, failover, low storage`（パラメータ） | HIGH |
| `guard-duty-finding` | `aws.guardduty` / `GuardDuty Finding` | `severity: [{ numeric: [">=", 7] }]` | HIGH |
| `security-hub-critical`（既定オフ） | `aws.securityhub` / `Security Hub Findings - Imported` | `Severity.Label: CRITICAL`、`Workflow.Status: NEW`、`RecordState: ACTIVE` | CRITICAL |
| `root-sign-in` | `aws.signin` / `AWS Console Sign In via CloudTrail` | `userIdentity.type: Root` | CRITICAL |

メッセージの例（GuardDuty）:

```
"[HIGH] GuardDuty: high severity finding"
"Account: 123456789012 / Region: ap-northeast-1"
"Finding: <title>"
"Type: <type> / Severity: 8"
"Resource type: Instance / Finding ID: <id>"
"Time: 2026-12-27T00:00:00Z"
"What to do: Open the finding in the GuardDuty console and follow the remediation for its type; ..."
```

## 🎯 設計判断

### 1. 生の JSON ではなく読めるメッセージにする

イベントの生 JSON は数 KB あり、必要な情報が埋もれます。すべてのルールで入力トランスフォーマー（`RuleTargetInput.fromMultilineText`）を使い、1 行目に重要度と何が起きたかを、最終行に何をすべきかを書いています。重要度はサービス独自の尺度ではなくこのパターンがルールごとに付けたもので、受信箱で並べ替えられるようにしています。GuardDuty の数値の重要度は本文にも入れています。

### 2. カスタマー管理キーと、CloudWatch 用の明示的なトピックポリシー

EventBridge と CloudWatch アラームが暗号化トピックに発行できるのは、キーを使う権限がある場合だけです。AWS 管理キー `alias/aws/sns` はこれらと共有できないため、`events.amazonaws.com` と `cloudwatch.amazonaws.com` に `kms:GenerateDataKey*` と `kms:Decrypt` を（`aws:SourceAccount` で絞って）許可するカスタマー管理キーを使います。なお、`SnsTopic` ターゲットも `events.amazonaws.com` 用のステートメントをキーポリシーに追加し、こちらにはこの条件が**付きません**（aws-cdk-lib 2.276.0 で確認）。そのため EventBridge については、キーに対する `aws:SourceAccount` の制限は効きません。`enforceSSL: true` はトピックポリシーを作成し、既定のポリシーを置き換えます。EventBridge の `SnsTopic` ターゲットは `events.amazonaws.com` 用の `sns:Publish` ステートメントを自動で追加しますが、CloudWatch 用は誰も追加しないため、そのままではデッドレターアラームが `not authorized to perform: SNS:Publish` で失敗します。そこで明示的に追加しています（[ecs-alb-composite-alarms](../ecs-alb-composite-alarms/) と同じ対処）。3 つのステートメントは `test/unit/notification-topic.test.ts` で確認しています。

### 3. デッドレターキューとそのアラーム

各ターゲットは最大 24 時間（8 回）リトライし、その後イベントを SQS キューに書き込みます（SQS 管理の暗号化なので EventBridge 用のキーポリシーは不要。CDK がルールごとに `aws:SourceArn` で絞った `sqs:SendMessage` ステートメントを追加します）。キューに 1 件以上メッセージがあるとアラームが発火します。EventBridge 側だけキーやトピックのポリシーが壊れた場合は、このアラームがトピック経由で届きます。トピック自体が消えた場合は届かないので、キーやトピックを変更した後はキューを確認するか、アラームの通知先を別経路にしてください。

### 4. us-east-1 に 2 つ目のスタック

グローバルサービス（IAM、CloudFront、Route 53 など）の AWS Health イベントは us-east-1 のイベントバスにのみ配信されます。コンソールのサインインイベントは使われたサインインエンドポイントのリージョンに記録され、ルートユーザーの場合は通常 us-east-1 です。ap-northeast-1 のルールだけではこれらを受け取れません。SNS ターゲットとアラームアクションはルールと同じリージョンにある必要があるため、`global` スタックは us-east-1 に独自のキー・トピック・DLQ・アラームを持ち、Health とルートサインインのルールだけを置きます。リージョナルエンドポイント経由のサインインにも対応するため、ルートサインインのルールは両方のスタックに置いています。両方のトピックに同じアドレスを購読させてください。

### 5. 重要度のフィルタは Lambda ではなくパターンで

GuardDuty の重要度は EventBridge の数値マッチ（`events.Match.greaterThanOrEqual(7)` から生成される `{ "numeric": [">=", 7] }`）で、Security Hub はラベルとワークフローステータスで絞っています。Lambda 関数が不要なので、保守するコード・ランタイム・ロググループがありません。

### 6. あえて通知しないもの

| 通知しないもの | 理由 |
| --- | --- |
| コスト異常・予算 | [budgets-cost-anomaly-detection](../budgets-cost-anomaly-detection/) で扱う |
| ワークロードのメトリクス（CPU、5xx、unhealthy ターゲット） | ワークロードごとのアラームで扱う（例: [ecs-alb-composite-alarms](../ecs-alb-composite-alarms/)） |
| AWS Health の `accountNotification`（既定オフ） | 件数が多く緊急性は低く、アカウントの連絡先にもメールで届く |
| 成功した Backup ジョブ、`PARTIAL` の複合ジョブ | 成功はノイズ。複合リソースをバックアップする場合は `PARTIAL` をパターンに追加する |
| EC2 の `pending` / `running` / `stopping` | 重要なのは最終状態のみ。Auto Scaling のフリートではルールごと無効化する（`ec2InstanceStates: undefined`） |
| failure / failover / low storage 以外の RDS カテゴリ | バックアップ・設定変更・メンテナンスの通知は情報レベル。予定メンテナンスは AWS Health 経由でも届く |
| 重要度 7 未満の GuardDuty 検出結果 | Low/Medium はコンソールで確認する。通知すると誰もトピックを見なくなる |
| Security Hub（既定オフ） | Security Hub の有効化が必要。有効にすると GuardDuty の検出結果が Security Hub 経由でも届くため、重大な GuardDuty 検出結果は重複しうる |
| IAM の変更、CloudTrail の API 呼び出し全般、AWS Config の準拠状況 | レビュー担当者が異なるセキュリティベースラインで扱う |

## 📊 パラメータ

`parameters/dev-params.ts` → `opsNotification`:

| パラメータ | 既定値（dev） | 意味 |
| --- | --- | --- |
| `notificationEmail` | 未設定 | 両方のトピックに購読させるメールアドレス |
| `globalRegionStack` | `true` | us-east-1 スタックを作成する（ホームリージョンが us-east-1 なら無視） |
| `health.issues` / `.scheduledChanges` / `.accountNotifications` | `true` / `true` / `false` | AWS Health のカテゴリ |
| `backupJobFailures` | `true` | 完了しなかったバックアップ・コピー・リストアジョブ |
| `acmCertificateExpiration` | `true` | 有効期限が近い ACM 証明書 |
| `ec2InstanceStates` | `['stopped', 'terminated']` | `undefined` でルールを無効化 |
| `rdsEventCategories` | `['failure', 'failover', 'low storage']` | `undefined` でルールを無効化 |
| `guardDutyMinSeverity` | `7` | `undefined` でルールを無効化 |
| `securityHubCritical` | `false` | Security Hub の有効化が必要 |
| `rootSignIn` | `true` | 管理イベントを記録する CloudTrail が必要 |

## 💰 コスト

既定パラメータでの ap-northeast-1（＋us-east-1）の月額の概算です。あくまで見積もりなので、利用状況に合わせて料金ページで確認してください。

| 項目 | 計算 | USD/月 |
| --- | --- | --- |
| KMS キー | 2 × $1.00 | 2.00 |
| CloudWatch アラーム | 2 × $0.10 | 0.20 |
| EventBridge ルール | デフォルトバス上の AWS サービスイベントは課金されない | 0.00 |
| SNS、SQS | 月数百件の通知なら無料利用枠内 | ~0.00 |
| **合計** | | **約 2.2** |

## 📋 前提条件

- Node.js と npm、AWS CLI、`<project>-<env>` という名前のプロファイル
- ホームリージョン**と us-east-1**（`globalRegionStack` が true の場合）で CDK のブートストラップ済み
- ルートサインインのルール用に、管理イベントを記録する CloudTrail
- 対象リージョンで GuardDuty（有効にする場合は Security Hub も）が有効

## 🚀 デプロイ

```bash
cd infrastructure
npm ci
cd workspaces/ops-notification-baseline
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

`parameters/dev-params.ts` の `notificationEmail` を設定し、購読確認メール（リージョンごとに 1 通）を承認してください。

### 手動での確認方法

`aws.*` ソースのイベントは `put-events` で送れないため、サービス自体を使います。

- **イベントパターン**: サービスのドキュメントにあるサンプルイベントで `aws events test-event-pattern --event-pattern file://pattern.json --event file://sample-event.json`
- **GuardDuty**: `aws guardduty create-sample-findings --detector-id <id> --finding-types <type>`（High の重要度のタイプを指定）
- **EC2**: テスト用インスタンスを停止する
- **Backup**: リソースへの権限がないロールでオンデマンドバックアップを開始し、ジョブを失敗させる
- **DLQ アラーム**: テスト用アカウントでキーポリシーから `events.amazonaws.com` のステートメントを**2つとも**（`AllowPublishFromevents` と、CDK が追加する `Sid` のないもの）外し、イベントを発生させてキューとアラームを確認する

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| EC2 インスタンスの停止と終了 | 状態が変わってから数秒で `[LOW]` のメッセージが1通ずつ届く |
| 権限のないロールでのバックアップジョブ | 失敗から約1分で `[HIGH]` のメッセージが届き、`Message` 行に不足している権限が出る |
| サンプルイベントでの `test-event-pattern` | 一致: Health の issue、root サインイン、GuardDuty 重要度 8、RDS の failure、ACM の期限切れ。不一致: Health の `accountNotification`、IAM ユーザーのサインイン、GuardDuty 重要度 5 |
| キーポリシーから EventBridge の許可を外す | 30秒以内に DLQ へ（`NO_PERMISSIONS`、`kms:GenerateDataKey`）。DLQ のアラームはイベントから約2分半で、同じトピック経由で発行 |
| us-east-1 のスタック | エラーなくデプロイ、削除できる |

- **`AllowPublishFromevents` だけを外しても何も変わりません。** CDK が `SnsTopic` ターゲット用に追加するステートメントが EventBridge を許可しているため、通知は届き続けました。上の DLQ の確認では、両方を外しています。
- **未確認**: Health、root サインイン、GuardDuty、RDS、ACM の実際のイベント（パターンのみ確認）、us-east-1 のトピックからの配信、メールの到達。通知は、トピックを購読させた SQS キューで読み取りました。

## 🧪 テスト

```bash
npm test -w workspaces/ops-notification-baseline
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/notification-topic.test.ts` | EventBridge と CloudWatch 用のキーポリシー、トピックポリシー、購読、DLQ とアラーム |
| `test/unit/event-rules.test.ts` | ルール一覧、各イベントパターン、全ターゲットの入力トランスフォーマー・リトライポリシー・DLQ、任意ルール |
| `test/unit/stage.test.ts` | us-east-1 スタックの内容と、不要な場合に作成されないこと |
| `test/compliance/cdk-nag.test.ts` | 任意ルールをすべて有効にした両スタックでの AwsSolutions |
| `test/snapshot/snapshot.test.ts` | 両スタックのテンプレートとリソース数 |

## 🔧 トラブルシューティング

| 症状 | 確認すること |
| --- | --- |
| ルールはマッチした（`TriggeredRules` メトリクス）が何も届かない | ルールの `FailedInvocations` と、DLQ のメッセージ属性 `ERROR_CODE` / `ERROR_MESSAGE`。KMS のエラーならキーポリシー、`AuthorizationError` ならトピックポリシー |
| IAM や CloudFront の Health イベントが届かない | us-east-1 に配信される。`-global` スタックがデプロイされ、購読が承認されているか確認 |
| メッセージの行が空 | そのイベントにそのフィールドがない（例: 一部の Backup イベントの `statusMessage`） |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

スタック削除時に KMS キーは削除予定（待機期間あり）になります。

## 📚 参考資料

- [Monitoring AWS Health events with Amazon EventBridge](https://docs.aws.amazon.com/health/latest/ug/cloudwatch-events-health.html)
- [Amazon EventBridge events for AWS Backup](https://docs.aws.amazon.com/aws-backup/latest/devguide/eventbridge.html)
- [Amazon EventBridge support for ACM](https://docs.aws.amazon.com/acm/latest/userguide/cloudwatch-events.html)
- [Understanding Amazon GuardDuty findings](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_findings.html)
- [Amazon EventBridge content filtering (numeric matching)](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-pattern-operators.html)
- [Amazon EventBridge input transformation](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-transform-target-input.html)
- [Using dead-letter queues for EventBridge targets](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-rule-dlq.html)
