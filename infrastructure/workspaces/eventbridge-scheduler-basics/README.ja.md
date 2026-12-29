# EventBridge Scheduler 入門 — タイムゾーン付き cron、1 回限りのスケジュール、リトライと DLQ

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-EventBridge_Scheduler-purple?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

## はじめに

このパターンでは、**Amazon EventBridge Scheduler** と CDK の L2 コンストラクト `aws-cdk-lib/aws-scheduler`・`aws-cdk-lib/aws-scheduler-targets` を使って定期処理を動かします。

- **Asia/Tokyo** で評価される **cron** スケジュール（09:00 JST を UTC の `cron(0 0 ...)` に換算する必要がない）
- **rate** スケジュールと **1 回限りの `at()`** スケジュール
- スタックのスケジュールをまとめる **スケジュールグループ**
- **フレキシブルタイムウィンドウ**、**リトライポリシー**、**SQS デッドレターキュー**
- **Lambda を挟まないテンプレートターゲット**（SNS Publish）と、AWS API を直接呼ぶ **ユニバーサルターゲット**（`ec2:stopInstances`）
- DLQ の滞留数、Lambda 失敗キューの滞留数、「DLQ にすら書けなかった」に対する **アラーム**

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
                       スケジュールグループ: <project>-<env>-schedules
 ┌──────────────────────────────────────────────────────────────────────────────────────┐
 │ daily-report   cron(0 9 ? * MON-FRI *)  Asia/Tokyo  window 15 分  retry 3 / 1 時間 ─┐  │
 │ heartbeat      rate(30 minutes)                     window OFF    retry 2 / 5 分 ──┤  │
 │ one-time       at(2027-01-15T10:00:00)  Asia/Tokyo  (任意)        既定のリトライ ─┐│  │
 │ stop-instances cron(0 21 ? * MON-FRI *) Asia/Tokyo  (任意)        retry 3 / 1 時間┐││  │
 └───────────────────────────────────────────────────────────────────────────────│││──┘
                                                                                  │││
        ユニバーサルターゲット arn:aws:scheduler:::aws-sdk:ec2:stopInstances <─────┘││
          （ロール: AutoStop=true タグ付きインスタンスへの ec2:StopInstances のみ）   ││
        SNS トピック（KMS）<──────────────────────────────────────────────────────────┘│
        Lambda "scheduled-job" <────────────────────────────────────────────────────────┘
          └─ 失敗時（Lambda の 2 回リトライ後）──> SQS job-failure キュー

 全ターゲット共通: リトライポリシーを使い切っても届かないイベント ──> SQS schedule-dlq
 CloudWatch アラーム ──> SNS トピック:
   schedule-dlq 滞留 >= 1 · job-failure 滞留 >= 1 · InvocationsFailedToBeSentToDeadLetterCount >= 1
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `ScheduleGroup` | スケジュールをまとめる。タグとグループ単位メトリクスの単位であり、スケジューラーロールが信頼する `aws:SourceArn` にもなる |
| `DailyReportSchedule` | `ScheduleExpression.cron({ hour: '9', weekDay: 'MON-FRI', timeZone })` → Lambda、`TimeWindow.flexible(15 分)` |
| `HeartbeatSchedule` | `ScheduleExpression.rate(30 分)` → 同じ Lambda、短いリトライポリシー |
| `OneTimeReminderSchedule`（任意） | `ScheduleExpression.at()` → `SnsPublish`（Lambda なし） |
| `StopInstancesSchedule`（任意） | `Universal({ service: 'ec2', action: 'stopInstances' })`（Lambda なし） |
| `ScheduleDeadLetterQueue` | 全ターゲット共通の SQS（SSE-SQS）デッドレターキュー |
| `JobFunction` + `JobFailureQueue` | サンプルの Python ジョブ。関数内の例外は Lambda の失敗時送信先へ |
| `NotificationTopic` | リマインダーとアラーム用の SNS トピック（カスタマーマネージド KMS キー） |
| CloudWatch アラーム 3 個 | DLQ 滞留、ジョブ失敗キュー滞留、DLQ 送信失敗 |

## 🎯 設計判断

### 1. EventBridge ルールではなく EventBridge Scheduler を使う理由

| | EventBridge ルール（`events.Rule` + `Schedule.cron`） | EventBridge Scheduler（`scheduler.Schedule`） |
| --- | --- | --- |
| タイムゾーン | cron は常に **UTC**。換算は手作業、夏時間も自分で考える | `ScheduleExpressionTimezone`（IANA 名）。夏時間はサービス側で処理 |
| 1 回限り | 非対応 | `at(yyyy-mm-ddThh:mm:ss)` |
| 開始日・終了日 | 非対応 | スケジュールの `start` / `end` |
| ばらつき（ジッター） | 非対応 | フレキシブルタイムウィンドウ（1〜1440 分） |
| ターゲット | ルールのターゲット種別（1 ルール最大 5 個） | テンプレートターゲット + **ユニバーサルターゲット**（ほぼすべての AWS API アクション）、1 スケジュール 1 個 |
| 呼び出し権限 | Lambda はリソースベースポリシー（`AWS::Lambda::Permission`） | 常に Scheduler が引き受ける **IAM ロール**。Lambda のパーミッションは追加されない（合成テンプレートで確認） |
| 入力 | input / input transformer | 静的な入力 + **コンテキスト属性**（`<aws.scheduler.scheduled-time>`、`execution-id`、`attempt-number`） |
| リトライと DLQ | ターゲットごと（`RetryPolicy`、`DeadLetterConfig`） | スケジュールのターゲットごと（`RetryPolicy`、`DeadLetterConfig`） |
| 規模 | ルールはイベントバスごとに数える | 非常に多数のスケジュールを前提に設計（Service Quotas を確認） |

リトライポリシーと DLQ はどちらもターゲット単位で持てるので、乗り換える理由にはなりません。理由はタイムゾーン、`at()`、フレキシブルウィンドウ、ユニバーサルターゲット、そして「1 スケジュール = 1 リソース・1 ターゲット」という扱いやすさです。**イベント** に反応したい場合（それがルールの本来の用途）や、1 回の起動を複数ターゲットに配りたい場合はルールのままで構いません。

### 2. `at()` にはローカルの壁時計時刻を渡す — `Date` の落とし穴

`ScheduleExpression.at(date, timeZone)` は `date.toISOString()`（**UTC** の壁時計）を書き出し、それに `timeZone` のラベルを付けます。つまり

```ts
ScheduleExpression.at(new Date('2027-01-15T10:00:00+09:00'), TimeZone.ASIA_TOKYO)
// => Asia/Tokyo の at(2027-01-15T01:00:00) -> 01:00 JST に実行され、9 時間早い
```

この挙動はユニットテスト `ScheduleExpression.at() labels the UTC wall clock with the time zone` で固定しています。スタックは時刻を **オフセットなしのローカル壁時計文字列**（`2027-01-15T10:00:00`）で受け取り、オフセット付きの値はエラーにし、UTC として解釈させることで数字をそのまま CloudFormation に渡します: `at(2027-01-15T10:00:00)` + `Asia/Tokyo`。もう一つの方法は、本当の時刻（instant）を既定の `Etc/UTC` のまま渡すことです。

1 回限りのスケジュールは実行後もアカウントに残ります。実行後は日時を設定し直すか、パラメータから外してください。過去の `at()` をデプロイしても意味がありません。

### 3. リトライポリシーはスケジュールごとに決める — 既定値は 185 回・24 時間

何も指定しないと、ターゲットは `MaximumRetryAttempts: 185`、`MaximumEventAgeInSeconds: 86400` で出力されます（テンプレートの one-time リマインダーを参照）。「いつかは必ず実行したい」処理ならよいのですが、ハートビートや 15 時に届いても意味のない 9 時のレポートには合いません。

| スケジュール | リトライ | イベント最大経過時間 | 理由 |
| --- | --- | --- | --- |
| daily-report | 3 | 1 時間 | 少し遅れたレポートならまだ役に立つ |
| heartbeat | 2 | 5 分 | 次の起動がどうせ来る |
| stop-instances | 3 | 1 時間 | 22 時の停止ならまだ意味があるが、翌朝 9 時では意味がない |
| one-time リマインダー | 既定（185） | 既定（24 時間） | 既定値を見せるため |

リトライを使い切ったイベントは、エラー情報をメッセージ属性に付けて **デッドレターキュー** に送られます。Scheduler はターゲットのロールでキューに書き込むため、CDK が各ロールにキューへの `sqs:SendMessage` を追加します。キューは SSE-SQS なので KMS 権限は不要です（カスタマーマネージドキーにすると、ロールに `kms:GenerateDataKey`/`kms:Decrypt` も必要になります）。

### 4. 失敗は 2 種類、キューも 2 つ

Scheduler のリトライポリシーと DLQ が扱うのは、ターゲットへの **配信** の失敗です（スロットリング、権限不足、削除された関数など）。呼び出された後に Lambda 関数の **中で** 発生した例外は Scheduler の配信失敗ではなく、Lambda の非同期呼び出し設定で扱われます。そのため関数自体に `retryAttempts: 2` と **失敗時の送信先**（`JobFailureQueue`）を設定しています。この切り分けは、下記のデプロイ後確認で `{"fail": true}` を渡して関数を呼び出し、検証してください。

### 5. 正確な分が重要でなければフレキシブルタイムウィンドウ

`TimeWindow.flexible(15 分)` により、日次レポートは 09:00〜09:15 のどこかで開始されます。多くのチームが 9 時ちょうどにスケジュールするため、ウィンドウを持たせると下流 API への負荷が分散されます。ハートビートや停止処理のように時刻が重要なものは `TimeWindow.off()`（既定）にします。

### 6. ユニバーサルターゲット: API を直接呼び、ロールは自分で絞る

`Universal({ service: 'ec2', action: 'stopInstances' })` はターゲット ARN `arn:aws:scheduler:::aws-sdk:ec2:stopInstances` になります。入力は API リクエストそのもので、SDK の PascalCase の名前を使います（`{"InstanceIds": [...]}`）。Lambda もコードの保守も不要です。

`policyStatements` を指定しないと、CDK は `*` に対する `ec2:StopInstances` を付与し、警告を出します。ここでは `instance/*` に **`aws:ResourceTag/AutoStop = true` の条件付き** で絞っているため、誤ってリストに追加したインスタンス ID は、タグがなければ停止できません。なお `StopInstances` はインスタンス ID を受け取る API で、タグでインスタンスを選ぶことはできません。「タグ X の付いたもの全部」を止めたい場合は、SSM Automation ランブックか小さな Lambda をターゲットにしてください。

読み取り専用アクション（`describe*`、`get*`、`list*` など）は Scheduler のユニバーサルターゲットとして使えないため、コンストラクトが synth 時にエラーにします。

### 7. ロール: ターゲットごとに 1 つ、信頼するのはこのアカウントとこのグループだけ

`aws-scheduler-targets` はターゲット ARN ごとにロール（`SchedulerRoleForTarget-<hash>`）を作り、同じターゲットのスケジュールで共有します（daily-report と heartbeat は Lambda 用ロールを共有）。信頼ポリシーは `scheduler.amazonaws.com` を、`aws:SourceAccount` = このアカウント、`aws:SourceArn` = **スケジュールグループの ARN** の条件付きでのみ許可します。名前付きグループにスケジュールを入れる理由がここにもあります。`SnsPublish` はトピックキーに対する `kms:Decrypt`/`kms:GenerateDataKey*` も付与するので、暗号化トピックでも追加コードは不要です。

### 8. 静かな失敗を拾うアラーム

- `schedule-dlq-depth`: 配信できなかったイベントが 1 件以上（ALARM と OK の両方を通知）
- `job-failure-depth`: 関数自体がリトライ後も失敗
- `schedule-dlq-delivery-failed`: グループの `InvocationsFailedToBeSentToDeadLetterCount`。Scheduler が DLQ に書けない場合（キューポリシー、KMS）、イベントは失われ、DLQ 滞留アラームは鳴りません

スケジュールはグループを `Ref` ではなく **文字列の名前**（`GroupName: <project>-<env>-schedules`）で参照するため、スタックでは各スケジュールからグループへ明示的な `DependsOn` を追加しています。

## ⚙️ パラメータ

`parameters/dev-params.ts`:

| パラメータ | 既定値 | 説明 |
| --- | --- | --- |
| `timeZone` | `Asia/Tokyo` | cron と `at()` の IANA タイムゾーン |
| `dailyReport.hour` / `minute` / `weekDay` | `9` / `0` / `MON-FRI` | 日次レポートの時刻 |
| `dailyReport.flexibleWindowMinutes` | `15` | `0` でウィンドウなし |
| `dailyReport.retryAttempts` / `maxEventAgeMinutes` | `3` / `60` | リトライポリシー（0〜185 / 1〜1440） |
| `heartbeat.rateMinutes` / `enabled` | `30` / `true` | rate スケジュール。`false` で無効状態で作成 |
| `oneTimeReminder` | コメントアウト | `{ at: 'YYYY-MM-DDThh:mm:ss', message }`。ローカル時刻、オフセットなし、未来の日時 |
| `stopInstances` | コメントアウト | `{ hour, minute, weekDay, instanceIds, tagKey, tagValue }` |
| `notificationEmail` | コメントアウト | トピックに購読登録（確認メールを承認） |

## 💰 コスト（概算）

ap-northeast-1、既定パラメータでの月額の目安です。**あくまで概算です。料金ページで確認してください。**

| 項目 | 概算 |
| --- | --- |
| EventBridge Scheduler（約 1,500 回の呼び出し） | $0（月間の無料呼び出し枠内） |
| Lambda（約 1,500 回、128 MB、1 秒未満） | 約 $0 |
| KMS カスタマーマネージドキー | 約 $1.00 |
| CloudWatch アラーム（標準 3 個） | 約 $0.30 |
| SQS、SNS、CloudWatch Logs | $0.10 未満 |
| **合計** | **約 $1.5 / 月** |

## 📋 前提条件

- Node.js 24、CDK ブートストラップ済みのアカウント（`npm run bootstrap`）
- `stopInstances` を使う場合: `AutoStop=true` タグの付いたインスタンス

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/eventbridge-scheduler-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

デプロイ後に確認すること:

```bash
# スケジュールとタイムゾーン
aws scheduler list-schedules --group-name ${PROJECT}-${ENV}-schedules
aws scheduler get-schedule --group-name ${PROJECT}-${ENV}-schedules --name ${PROJECT}-${ENV}-daily-report

# ハートビートが関数に届く（コンテキスト属性が置換されている）
aws logs tail /aws/lambda/${PROJECT}-${ENV}-scheduled-job --since 1h

# 関数の失敗 -> job-failure キュー（Lambda の 2 回リトライ後、数分でメッセージが届くはず）
aws lambda invoke --function-name ${PROJECT}-${ENV}-scheduled-job --invocation-type Event \
  --cli-binary-format raw-in-base64-out --payload '{"fail": true}' /dev/null

# 配信失敗 -> スケジュール DLQ: 例えば heartbeat のロールのポリシーを一時的に外し、
# 次の起動 + 5 分待ってから
aws sqs receive-message --queue-url <DeadLetterQueueUrl> --message-attribute-names All
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| 心拍（heartbeat） | コンテキスト属性が置き換わった `scheduledTime` を関数が受け取る。初回はスケジュールの作成直後に実行 |
| ローカル時刻を指定した単発リマインダー | `Asia/Tokyo` の指定時刻から12秒後に到達 |
| タグ付きインスタンスの `stop-instances` | 指定時刻から約30秒以内に停止。Lambda は不要 |
| 関数の失敗（`{"fail": true}`） | 3回試行後、`RetriesExhausted` として `job-failure` キューへ。アラームがトピックへ発行 |
| 心拍用ロールから `lambda:InvokeFunction` を外す | `ERROR_CODE: AccessDeniedException`、`RETRY_ATTEMPTS: 0` でスケジュールの DLQ へ。アラームがトピックへ発行 |

- **権限エラーは再試行されません。** 2回の再試行を許していても、イベントはすぐ DLQ に入りました。
- **実行済みの単発スケジュールは `ENABLED` のまま残ります。** `ActionAfterCompletion` が `NONE` のため、発火後も一覧に出ていました。
- この確認では、心拍を1分間隔にし、任意の2つのスケジュールを有効にしました。
- **未確認**: 09:00 の日次レポートとフレキシブルウィンドウ、タグのないインスタンスへの停止要求、`schedule-dlq-delivery-failed` アラーム。

## 🧪 テスト

```bash
npm test -w workspaces/eventbridge-scheduler-basics
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/schedules.test.ts` | cron + タイムゾーン、フレキシブルウィンドウ、リトライポリシー（既定値 185 / 86400 を含む）、コンテキスト属性、`at()` の壁時計と落とし穴、ユニバーサルターゲットの ARN と入力、任意スケジュール、グループへの `DependsOn` |
| `test/unit/iam-and-alarms.test.ts` | ロールの信頼ポリシー（`aws:SourceAccount` / `aws:SourceArn`）、タグで絞った `ec2:StopInstances`、SNS 用の KMS 付与、SSE-SQS、Lambda の失敗時送信先、アラーム 3 個 |
| `test/compliance/cdk-nag.test.ts` | 全スケジュール構成と最小構成での AwsSolutions |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

## 🔧 トラブルシューティング

| 症状 | 確認すること |
| --- | --- |
| 9 時間ずれて実行される | スケジュールの `ScheduleExpressionTimezone`。`at()` なら設計判断 2 を参照 |
| DLQ にメッセージがある | メッセージ属性にエラーコードとメッセージがある。多くは権限不足かターゲットのスロットリング |
| 起動したのにインスタンスが止まらない | インスタンスに `AutoStop=true` タグがない（ロールが拒否される）。エラーは DLQ のメッセージにある |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

スケジュールグループはスタックと一緒に削除され（`RemovalPolicy.DESTROY`）、グループ内のスケジュールも一緒に削除されます。

## 📚 参考資料

- [What is Amazon EventBridge Scheduler?](https://docs.aws.amazon.com/scheduler/latest/UserGuide/what-is-scheduler.html)
- [Schedule types on EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html)
- [Managing targets (templated and universal targets)](https://docs.aws.amazon.com/scheduler/latest/UserGuide/managing-targets.html)
- [Configuring a dead-letter queue for EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/configuring-schedule-dlq.html)
- [aws-cdk-lib.aws_scheduler module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_scheduler-readme.html)
- [aws-cdk-lib.aws_scheduler_targets module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_scheduler_targets-readme.html)
- [Amazon EventBridge pricing](https://aws.amazon.com/eventbridge/pricing/)
