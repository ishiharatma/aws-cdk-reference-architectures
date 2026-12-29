# Step Functions 基礎 - AWS CDK リファレンスアーキテクチャ

*他の言語で読む:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> [!NOTE]
> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

小さな注文フローを AWS Step Functions の **Standard** ワークフローとして、CDK と **JSONata** クエリ言語で実装したパターンです。日常的に使うステートタイプ（Pass、Task、Choice、Parallel、Map、Wait、Succeed、Fail）を一通り使い、**Lambda を使わずに** DynamoDB を呼ぶ 2 つの方法を並べて示します。Retry（指数バックオフ＋ジッター）と Catch（SNS への失敗通知）は、本来置くべき場所に置いています。実行履歴は CloudWatch Logs に出力し、X-Ray でトレースし、実行失敗でアラームを発報します。

## 📑 目次

- [アーキテクチャ概要](#️-アーキテクチャ概要)
- [設計判断](#-設計判断)
- [パラメータ](#️-パラメータ)
- [デプロイと手動テスト](#-デプロイと手動テスト)
- [実測結果](#-実測結果)
- [テスト戦略](#-テスト戦略)
- [コスト試算](#-コスト試算)
- [クリーンアップ](#-クリーンアップ)
- [参考資料](#-参考資料)

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
StartExecution（CLI / コンソール / EventBridge / API Gateway など）
  │
  ▼
┌────────────────────── ステートマシン: <project>-<env>-order-flow（STANDARD, JSONata）─────────────────────┐
│ ReceiveOrder (Pass)            $orderId を変数に格納                                                        │
│   ▼                                                                                                         │
│ ValidateOrder (Task: lambda:invoke) ──► Lambda: <project>-<env>-validate-order（Python）                    │
│   │  Retry: Lambda サービスエラー / TransientValidationError（バックオフ＋上限＋FULL ジッター）             │
│   │  Catch: States.ALL ─────────────────────────────────────────────┐                                       │
│   ▼                                                                 │                                       │
│ IsOrderValid (Choice) ── otherwise ──► OrderRejected (Fail)         │                                       │
│   │ valid = true                                                    │                                       │
│   ▼                                                                 │                                       │
│ PersistOrder (Parallel)  Catch: States.ALL ─────────────────────────┤                                       │
│   ├─ SaveOrderHeader (Task: dynamodb:putItem, 最適化統合) ──► DynamoDB <project>-<env>-order-flow-orders ORDER#id/META │
│   └─ SaveOrderLines (items を Map, MaxConcurrency 5)                                                        │
│        └─ PutOrderLine (Task: aws-sdk:dynamodb:putItem) ──► DynamoDB  ORDER#id/LINE#sku                     │
│   ▼                                                                 ▼                                       │
│ WaitForConfirmation (Wait 10 秒)                       NotifyFailure (Task: sns:publish) ──► SNS トピック  │
│   ▼                                                                 ▼                  (KMS CMK) ──► メール │
│ OrderAccepted (Succeed)                                OrderFailed (Fail)                                   │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
  │ ログ（レベル ALL / ERROR など）     │ トレース               │ メトリクス
  ▼                                     ▼                        ▼
CloudWatch Logs                       AWS X-Ray        アラーム: ExecutionsFailed + TimedOut + Aborted >= 1 ──► SNS トピック
/aws/vendedlogs/states/<project>-<env>-order-flow
```

### 主なコンポーネント

| コンポーネント | 役割 |
|---|---|
| ステートマシン（Standard, JSONata） | 注文フロー本体。タイムアウト 5 分、X-Ray トレース有効、CloudWatch Logs へログ出力 |
| Lambda `validate-order`（Python, インライン） | 注文をチェックし合計金額を計算。業務エラーは `valid: false` で返し、再試行すべき技術的エラーだけ `TransientValidationError` を送出 |
| DynamoDB `order-flow-orders`（オンデマンド, PITR） | シングルテーブル。注文ヘッダー（`ORDER#<id>` / `META`）と明細（`ORDER#<id>` / `LINE#<sku>`） |
| SNS トピック（KMS カスタマーマネージドキー） | ワークフローとアラームからの失敗通知。メール購読は任意 |
| CloudWatch アラーム | 5 分間で `ExecutionsFailed + ExecutionsTimedOut + ExecutionsAborted >= 1`。ALARM と OK の両方をトピックへ通知 |

## 🎯 設計判断

### Standard と Express

| | Standard（本パターン） | Express |
|---|---|---|
| 最大実行時間 | 1 年 | 5 分 |
| 実行セマンティクス | ステートごとに exactly-once | at-least-once（非同期）／ at-most-once（同期） |
| 課金 | 状態遷移数 | リクエスト数＋実行時間とメモリ |
| 実行履歴 | サービス側で 90 日保持、コンソールで確認可能 | CloudWatch Logs のみ（ログを有効にした場合） |
| `.sync` と `waitForTaskToken` | 使える | 使えない |

注文フローは業務プロセスです。各ステップは exactly-once で動いてほしく、1 件の注文を調査するには実行履歴を画面で追えると便利です。将来、人の承認や長時間ジョブを待つ可能性もあります。そのため Standard を選びます。Express は、大量・短時間・冪等なイベント処理（ストリームの全レコード変換など）で、Standard の状態遷移課金が支配的になる場合に選びます。

### サービス統合パターン

Step Functions からサービスを呼ぶ方法は 3 種類あります。本パターンの呼び出しはすべてミリ秒で終わるため、1 つ目だけを使っています。

| パターン | リソースの末尾 | ステートが待つもの | 典型的な用途 |
|---|---|---|---|
| リクエストレスポンス | なし（例: `arn:aws:states:::lambda:invoke`） | API のレスポンスのみ | Lambda、DynamoDB、SNS、SQS の呼び出し |
| ジョブの実行 | `.sync` | ジョブの完了（Step Functions がポーリング） | ECS RunTask、Glue ジョブ、CodeBuild、ネストしたステートマシン |
| コールバック待ち | `.waitForTaskToken` | トークン付きの `SendTaskSuccess` / `SendTaskFailure` | 人による承認、外部システム連携 |

リクエストレスポンス統合の 2 つの書き方を並べています。

- **最適化統合**（`tasks.DynamoPutItem`、リソース `arn:aws:states:::dynamodb:putItem`）: CDK が API を理解しており、最小権限のポリシー（テーブルに対する `dynamodb:PutItem`）を生成し、属性値も型付きで書けます。
- **AWS SDK 統合**（`tasks.CallAwsService`、リソース `arn:aws:states:::aws-sdk:dynamodb:putItem`）: ほぼすべての AWS API を呼べます。API パラメータをそのまま書き、`iamResources` も自分で指定します。

どちらも Lambda 関数が不要です。保守するコードもコールドスタートも Lambda の料金もありません。Lambda は本当の業務ロジック（ここでは検証）にだけ使います。

### JSONPath ではなく JSONata

ステートマシンに `queryLanguage: JSONATA` を指定し、各ステートは `*.jsonata()` ファクトリ（`sfn.Pass.jsonata`、`tasks.LambdaInvoke.jsonata` など）で作成しています。JSONata を使うと次の利点があります。

- `Arguments` と `Output` の 2 つで、JSONPath の 5 つのフィールド（`InputPath`、`Parameters`、`ResultSelector`、`ResultPath`、`OutputPath`）を置き換えられます。たとえば `ValidateOrder` は `{ order: $states.input, validation: $states.result.Payload }` を 1 か所で出力します。
- `"ORDER#" & $orderId` や `$string(total)`（DynamoDB の数値は文字列で渡す）のような式を、組み込み関数なしで書けます。
- **ワークフロー変数**（`Assign`）: `ReceiveOrder` で `$orderId` を一度だけ格納し、Parallel の各ブランチ、Map の各イテレーション、失敗通知から参照します。ステート間で受け渡すデータを小さく保てます。

### Retry と Catch

- **業務エラーと技術的エラーを分ける。** 不正な注文は正常な結果（`valid: false`）として返し、Choice ステートで `OrderRejected` に振り分けます。再試行も通知もしません。例外を送出するのは技術的エラーだけです。
- **再試行するのは、もう一度やれば成功しうるもの、かつ冪等な操作だけ。** `ValidateOrder` は Lambda のサービスエラー（`Lambda.ServiceException`、`Lambda.TooManyRequestsException` など）と独自の `TransientValidationError` を再試行します。`retryOnServiceExceptions: false` にして、CDK が既定で再試行するエラーに `Lambda.TooManyRequestsException` を加えて明示的に宣言し、ポリシーを 1 か所で読めるようにし、バックオフ値もパラメータで制御しています。DynamoDB への 2 つの書き込みはキー固定の `PutItem`（同じ注文を 2 回書いても同じアイテムになる）なので、`States.TaskFailed` を再試行しても安全です。冪等でない呼び出しでは、エラー名を具体的に列挙してください。
- **バックオフ＋上限＋ジッター。** 待機時間は `IntervalSeconds` × `BackoffRate`ⁿ で、`MaxDelaySeconds` で上限を設け、`JitterStrategy: FULL` で同時に失敗した多数の実行（スロットリング時など）が足並みをそろえて再試行しないようにします。
- **境界で Catch する。** 再試行しても残ったエラーは `ValidateOrder` と Parallel ステート `PersistOrder`（ブランチが 1 つ失敗すると Parallel 全体が失敗）で捕捉し、`NotifyFailure`（注文 ID、実行 ARN、`Error`、`Cause` を SNS に発行）を経て `OrderFailed` で終了します。実行ステータスは **Failed** のままなので、アラームにも実行一覧にも表れます。Catch した後に成功で終わらせると、失敗が見えなくなります。

### ログレベルと X-Ray

| レベル | 出力される内容 |
|---|---|
| `ALL` | すべての履歴イベント（ステート開始／終了、タスクのスケジュール／成功など） |
| `ERROR` | エラーイベントのみ（タスク失敗、実行失敗） |
| `FATAL` | 失敗した実行のイベントのみ |
| `OFF` | 出力しない |

学習用パターンなので、dev パラメータは `ALL` と `includeExecutionData: true` にしています。各ステートの入出力を CloudWatch Logs で追えます。本番では `ERROR` と `includeExecutionData: false` がよく使われます。CloudWatch Logs の取り込みは GB 単位の課金で、ステートのデータに個人情報が含まれることもあるためです。なお cdk-nag のルール `AwsSolutions-SF1` は `ALL` を求めるため、本番で `ERROR` にする場合は理由を書いて抑制してください。ロググループ名は、Step Functions で推奨される `/aws/vendedlogs/states/` で始めています。CloudWatch Logs のリソースポリシーのサイズ上限に当たらないようにするためです。

X-Ray トレースはステートマシンと Lambda 関数の両方で有効にしています。1 つのトレースで、ステートマシン、Lambda 呼び出し、DynamoDB／SNS の呼び出しを確認できます。

### 暗号化トピックとアラーム

CloudWatch アラームは、AWS マネージドキー `alias/aws/sns` で暗号化したトピックには発行できません。そのため、トピックには `cloudwatch.amazonaws.com` を許可した（`aws:SourceAccount` で限定）カスタマーマネージドキーを使います。`enforceSSL: true` はトピックポリシーを作成し、それが既定のポリシーを置き換えるため、トピックポリシーにも `cloudwatch.amazonaws.com` の発行許可を加えています。`tasks.SnsPublish` が付与するのは `sns:Publish` だけなので、ステートマシンのロールにはキーに対する `kms:Decrypt` / `kms:GenerateDataKey*` をスタック側で付与しています。

### 失敗系メトリクスの合計でアラーム

`ExecutionsFailed` だけでは、5 分のタイムアウトに達した実行（`ExecutionsTimedOut`）や停止された実行（`ExecutionsAborted`）を見逃します。メトリクス数式で 3 つを合計し、実行がなければデータポイントもないため `treatMissingData: notBreaching` にしています。

## ⚙️ パラメータ

`parameters/dev-params.ts` → `orderFlow`:

| パラメータ | dev の値 | 説明 |
|---|---|---|
| `logging.level` | `ALL` | `ALL` / `ERROR` / `FATAL` / `OFF` |
| `logging.includeExecutionData` | `true` | ステートの入出力をログに含める |
| `logging.retentionDays` | `14` | 2 つのロググループの保持期間（CloudWatch Logs で有効な値） |
| `tracingEnabled` | `true` | ステートマシンと Lambda 関数の X-Ray |
| `executionTimeoutMinutes` | `5` | 実行のタイムアウト |
| `confirmationWaitSeconds` | `10` | Wait ステートの待機時間 |
| `mapMaxConcurrency` | `5` | Map ステートの並列イテレーション数 |
| `lambdaRetry` | 3 回, 2 秒, ×2, 上限 10 秒 | `ValidateOrder` の再試行 |
| `dynamoRetry` | 5 回, 1 秒, ×2, 上限 8 秒 | DynamoDB 書き込み 2 つの再試行 |
| `notificationEmail` | （未設定） | トピックを購読するメールアドレス |

## 🚀 デプロイと手動テスト

```bash
cd infrastructure
npm ci

# synth（このパターンは CDK のルックアップを使わないため AWS へのアクセスは不要）
cd workspaces/stepfunctions-basics
CDK_CONTEXT_JSON='{"project":"example","env":"dev"}' CDK_DEFAULT_ACCOUNT=123456789012 \
  CDK_DEFAULT_REGION=ap-northeast-1 npx tsx bin/stepfunctions-basics.ts

# デプロイ（AWS CLI プロファイル ${PROJECT}-${ENV} を使用）
export PROJECT=example ENV=dev
npm run bootstrap          # 初回のみ（アカウント／リージョンごと）
npm run stage:deploy:all
```

実行を開始します（ARN は出力 `StateMachineArn` に置き換えてください）。

```bash
SM_ARN=arn:aws:states:ap-northeast-1:<account-id>:stateMachine:example-dev-order-flow

# 1. 正常系: Choice → Parallel（ヘッダー＋明細 2 件）→ Wait → Succeed
aws stepfunctions start-execution --state-machine-arn "$SM_ARN" --input '{
  "orderId": "o-1001", "customerId": "c-1",
  "items": [{"sku": "A-1", "quantity": 2, "unitPrice": 500}, {"sku": "B-2", "quantity": 1, "unitPrice": 1200}]
}'

# 2. 業務エラー: OrderRejected で終了し、通知はしない
aws stepfunctions start-execution --state-machine-arn "$SM_ARN" --input '{"orderId": "o-1002", "customerId": "c-1", "items": []}'

# 3. 技術的エラー: ジッター付きで 3 回再試行 → NotifyFailure → OrderFailed → アラーム
aws stepfunctions start-execution --state-machine-arn "$SM_ARN" --input '{
  "orderId": "o-1003", "customerId": "c-1", "simulateTransientError": true,
  "items": [{"sku": "A-1", "quantity": 1, "unitPrice": 500}]
}'

# 結果と書き込まれたアイテムを確認
aws stepfunctions describe-execution --execution-arn <executionArn> --query '{status:status,output:output}'
aws dynamodb query --table-name example-dev-order-flow-orders \
  --key-condition-expression 'pk = :pk' --expression-attribute-values '{":pk":{"S":"ORDER#o-1001"}}'
```

コンソールで実行の **グラフビュー** と **イベント** を開くと、再試行（ジッターで揺らいだ待機時間）と変数を確認できます。X-Ray のトレースマップではエンドツーエンドのトレースを確認できます。

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| 正しい注文 | 10.6 秒で `SUCCEEDED`（うち 10 秒は Wait ステート）。出力は `{"orderId":"o-1001","status":"ACCEPTED","total":2200}` |
| 書き込まれた項目 | `META` 1件と `LINE#` 2件 |
| 明細のない注文 | 0.2 秒で `OrderRejected` の `FAILED`。書き込みも `NotifyFailure` もなし |
| `simulateTransientError` | 4回試行した後、5.2 秒で `NotifyFailure` を経て `OrderFlowFailed` |
| アラーム | 最後の失敗から 16 秒後に `executions-failed` が ALARM になり、トピックへ発行 |
| ログとトレース | 実行イベントが vended ロググループに出力され、実行ごとに X-Ray トレースが1つできる |

- **フルジッターでは待ち時間がほぼゼロになることがあります。** 再試行前の待ち時間は 2.1 秒、0.02 秒、2.1 秒でした。試行の間隔に下限があると考えないでください。
- **アラームは業務上の却下も数えます。** `OrderRejected` は `FAILED` で終わるため、ワークフロー自身は通知しなくても `ExecutionsFailed` に含まれます。却下で呼び出したくない場合は、この分岐を Succeed ステートで終わらせてください。
- **未確認**: ステートマシンのタイムアウト、Parallel ステート内での失敗、メールの到達。

## 🧪 テスト戦略

```bash
cd infrastructure/workspaces/stepfunctions-basics
npm test   # ユニット＋スナップショット＋cdk-nag
```

- `test/unit/order-flow.test.ts` は合成された `DefinitionString`（ASL）をパースし、ステートの遷移、Retry と Catch、使っている統合、ステートマシンロールの IAM ポリシー、アラームを検証します。
- `test/snapshot` は意図しないテンプレートの変化を検出します。
- `test/compliance/cdk-nag.test.ts` は AwsSolutions チェックを実行します。抑制（すべて理由付き）は、マネージドポリシー `AWSLambdaBasicExecutionRole` と、CDK が生成するログ配信・X-Ray・`<function-arn>:*`・`kms:GenerateDataKey*` のワイルドカードです。

## 💰 コスト試算

ap-northeast-1、月 10,000 件の注文を想定した概算です（あくまで見積もりです。最新の料金ページを確認してください）。

| 項目 | 前提 | 概算 USD / 月 |
|---|---|---|
| Step Functions Standard | 1 注文あたり約 12 遷移（明細 2 件）→ 約 120,000 遷移。毎月 4,000 遷移は無料 | 約 3 |
| Lambda | 10,000 回、128 MB、100 ms 未満 | 0.1 未満 |
| DynamoDB オンデマンド | 30,000 書き込み、数 MB、PITR | 0.1 未満 |
| KMS カスタマーマネージドキー | キー 1 つ＋リクエスト | 約 1 |
| CloudWatch アラーム | メトリクス 3 つのアラーム 1 つ | 約 0.3 |
| CloudWatch Logs | レベル `ALL`、実行データ込みで数百 MB | 約 0.5〜2 |
| X-Ray | 10,000 トレース（無料枠 100,000 トレース以内） | 0 |
| **合計** | | **約 5〜7** |

実行がない場合の固定費は KMS キーとアラームで、約 1.3 USD です。

## 🧹 クリーンアップ

```bash
export PROJECT=example ENV=dev
npm run stage:destroy:all
```

サンプルのため、テーブル、ロググループ、KMS キーは `RemovalPolicy.DESTROY` です。KMS キーは即時削除ではなく削除予定（7〜30 日、CloudFormation の既定は 30 日）になります。実データで使う場合は削除ポリシーを変更してください。

## 📚 参考資料

- [Choosing workflow type in Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/choosing-workflow-type.html)
- [Discover service integration patterns in Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/connect-to-resource.html)
- [Handling errors in Step Functions workflows](https://docs.aws.amazon.com/step-functions/latest/dg/concepts-error-handling.html)
- [Transforming data with JSONata in Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/transforming-data.html)
- [Passing data between states with variables](https://docs.aws.amazon.com/step-functions/latest/dg/workflow-variables.html)
- [Logging execution history in CloudWatch Logs](https://docs.aws.amazon.com/step-functions/latest/dg/cw-logs.html)
- [AWS CDK: aws-cdk-lib.aws_stepfunctions module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_stepfunctions-readme.html)
