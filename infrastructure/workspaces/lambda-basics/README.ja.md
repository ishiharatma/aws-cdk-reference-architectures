# Lambda Basics — はじめての Lambda 関数を正しく作る

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 100](https://img.shields.io/badge/Level-100-green?style=flat-square)
![Services](https://img.shields.io/badge/Services-Lambda%20%7C%20CloudWatch%20%7C%20SQS%20%7C%20SNS-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

`new lambda.Function(...)` にプロパティを 3 つ渡すだけでも関数は動きます。ただしそのままでは、期限のないログ、どのロググループにも書けるロール、常に `$LATEST` を呼ぶ呼び出し元、2 回のリトライ後に消える非同期イベント、アラームなし、という状態になります。このパターンでは小さな Python 関数を 1 つ作り、誰かが依存する前に必要な設定を 1 つずつ足していきます。

このパターンで学べること:

- 関数ごとに **専用のロググループ** と **専用の実行ロール** を持たせる理由
- **バージョンとエイリアス** の意味と、呼び出し元が `live` エイリアスを使うべき理由
- **IAM 認証** の **Function URL** で HTTPS 公開する方法
- **同期呼び出しと非同期呼び出し** の違いと、失敗した非同期イベントの行き先
- どの関数にも入れておくべき **CloudWatch アラーム**

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
                      SigV4 署名付き HTTPS（IAM 認証）
  呼び出し元 ─────────────────────────────────────────>  Function URL（qualifier: live）
                                                              │
  aws lambda invoke --qualifier live                          ▼
  （同期: RequestResponse） ───────────────────────>  エイリアス "live" ──> バージョン N ──> 関数（python3.13, arm64）
  （非同期: Event） ──> Lambda 内部キュー ─────────>        │                               │  JSON ログ
                       リトライ 2 回、最大イベント経過時間 1 時間                            ▼
                       └─ すべて失敗 ──> SQS 失敗時送信先キュー             ロググループ /aws/lambda/<name>（14 日）
                                                              │
  CloudWatch アラーム: Errors（Sum >= 1） ─┐
                      Throttles（Sum >= 1） ─┼──> SNS トピック（SSL 必須） ──> メール（任意）
                      失敗キューのメッセージ数（Max >= 1） ─┘
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `Function` | ARM64（Graviton）上の Python 3.13、インラインコード、256 MB、タイムアウト 10 秒、環境変数 `GREETING` |
| `LogGroup` | `/aws/lambda/<project>-<env>-hello`、保持期間 14 日、スタック削除時に削除 |
| `ExecutionRole` | マネージドポリシーなし。自分のロググループへの書き込みと失敗キューへの送信のみ |
| `Version` + `Alias`（`live`） | `currentVersion` がコードや設定の変更時にバージョンを発行し、`live` がそれを指す |
| `EventInvokeConfig`（`live` に設定） | 非同期リトライ（2 回）、最大イベント経過時間（1 時間）、失敗時送信先 |
| `FailureQueue`（SQS） | すべての試行に失敗した非同期イベントを 14 日保持 |
| `FunctionUrl`（`live` に設定） | `AWS_IAM` 認証の HTTPS エンドポイント |
| アラーム + `AlarmTopic` | Errors／Throttles／失敗キューのアラーム。ALARM と OK の両方を通知 |

## 🎯 設計判断

### 1. 関数専用のロググループをスタックで作る

何もしないと、Lambda は関数が初めてログを書いたときに `/aws/lambda/<関数名>` を **保持期間なし（無期限）** で作ります。このロググループはスタックの外にあるため、ログは永遠にたまり（課金も続き）、`cdk destroy` しても残ります。ここでは `logs.LogGroup` を `retention` と `RemovalPolicy.DESTROY` 付きで作り、関数の `logGroup` に渡しているので、テンプレートには `LoggingConfig.LogGroup` が入ります。`logRetentionDays` は CloudWatch Logs が受け付ける値かを synth 時にチェックします（例: 10 はエラー、14 は OK）。

`Function` の古い `logRetention` プロパティはカスタムリソースの Lambda 関数で同じことをしていました。`LogGroup` コンストラクトなら余分な関数は不要です。

ログは **JSON 形式**（`loggingFormat: JSON`）で、アプリケーションログレベル（`INFO`）とシステムログレベル（`WARN`）を設定しています。Python の `logging` が 1 行 1 JSON で出力するので CloudWatch Logs Insights でフィールド検索でき、レベルもコードを変えずに変更できます。

### 2. 自分のリソースだけに絞った専用の実行ロール

`role` を指定しないと、CDK はマネージドポリシー `AWSLambdaBasicExecutionRole` 付きのロールを作ります。このポリシーはアカウント内の **どの** ロググループにも作成・書き込みができます。ここではマネージドポリシーを付けず、`logGroup.grants.write(role)` でこのロググループへの `logs:CreateLogStream` と `logs:PutLogEvents` だけを許可し、送信先の設定で失敗キューへの `sqs:SendMessage` が追加されます。ほかの権限も、関数が使うリソースの `grant*` メソッドで同じように足してください。

### 3. 呼び出し元は `$LATEST` ではなく `live` エイリアスを使う

`$LATEST` はデプロイした瞬間に変わります。**バージョン** はコードと設定の変更不可なスナップショット、**エイリアス** はバージョンを指す名前付きポインターです。

- `fn.currentVersion` はコードか設定が変わったときだけ新しいバージョンを発行します（論理 ID にそれらのハッシュが入ります）。
- `live` エイリアスがそのバージョンを指します。Function URL、非同期設定、呼び出し元はすべて `live` を使います。
- ロールバックは `live` を前のバージョンに向けるだけです。後から同じエイリアスで重み付きルーティングや CodeDeploy のカナリアデプロイも追加できます。

### 4. Function URL は `NONE` ではなく `AWS_IAM`

Function URL は関数を HTTPS で公開するいちばん簡単な方法です（API Gateway 不要）。`authType: NONE` だと URL を知った人は誰でもインターネットから呼べ、その呼び出しはすべてあなたに課金されます。`AWS_IAM` なら、`lambda:InvokeFunctionUrl` を許可されたプリンシパルが SigV4 で署名したリクエストだけが通り、署名なしは `403 Forbidden` になります。テンプレートには `AWS::Lambda::Permission` が **ありません**（CDK が公開用の許可を追加するのは `NONE` のときだけ）。別のロールに呼ばせるには `alias.grantInvokeUrl(role)` を使います。

ブラウザ向けや公開 API にするなら、URL を開放せずに API Gateway や CloudFront を前に置いてください。

### 5. 同期呼び出しと非同期呼び出し

| | 同期（`RequestResponse`） | 非同期（`Event`） |
| --- | --- | --- |
| 使う例 | Function URL、API Gateway、`aws lambda invoke` | S3 イベント、SNS、EventBridge、`--invocation-type Event` |
| 呼び出し元が受け取るもの | 結果またはエラー | `202 Accepted` のみ |
| リトライ | 呼び出し元が決める | Lambda がリトライ（既定 2 回、約 1 分と 2 分待つ） |
| 失敗したイベント | 呼び出し元に返る | 送信先か DLQ を設定しないと **破棄される** |

そのため非同期には専用の設定が必要で、エイリアスに `AWS::Lambda::EventInvokeConfig`（`Qualifier: live`）として設定しています。

- `retryAttempts: 2` と `maxEventAge: 1 時間`（既定は 6 時間。このサンプルではそれより古いイベントは処理する価値がないとしています）。
- `onFailure: SqsDestination`。メッセージには元のイベントとエラー内容が入るので、調査や再実行に使えます。イベントしか届かない DLQ より情報が多くなります。

`EventInvokeConfig` は **1 つの qualifier** にしか効きません。関数（`$LATEST`）側に設定しても `live` への呼び出しには効かないので、呼び出すエイリアスに設定します。

### 6. メモリ・タイムアウト・同時実行数を明示する

- **メモリ 256 MB**: CPU はメモリに比例して割り当てられます。128 MB が最安ですが CPU を使う処理は遅くなります。ログの `REPORT` 行（`Max Memory Used`、`Duration`）で測って決めてください。
- **タイムアウト 10 秒**: 既定は 3 秒、最大は 900 秒。実際の最悪ケースより少し上に設定します。900 秒にしておくと、固まった呼び出し 1 回で 15 分ぶん課金されます。
- **予約同時実行数（任意）**: 関数の上限を決めつつ容量を確保します。新しいアカウントはアカウント全体の同時実行数が 10 しかないことがあり、Lambda は 10 を予約なしで残すことを求めるため、そこでは少しでも予約するとデプロイが失敗します。`dev-params.ts` ではコメントアウトしています。
- **ARM64**: Graviton は GB 秒あたり x86 より約 20% 安く、この Python コードはそのまま動きます。

### 7. どの関数にも必要な 3 つのアラーム

| アラーム | メトリクス | 理由 |
| --- | --- | --- |
| `<name>-errors` | `AWS/Lambda Errors` 5 分間の Sum ≥ 1 | 未処理例外とタイムアウト |
| `<name>-throttles` | `AWS/Lambda Throttles` 5 分間の Sum ≥ 1 | 同時実行数の上限に達し、呼び出しが拒否された |
| `<name>-async-failures` | `AWS/SQS ApproximateNumberOfMessagesVisible` Max ≥ 1 | 非同期イベントが諦められた。誰かが確認する必要がある |

Lambda のメトリクスは `FunctionName` ディメンションを使い、すべてのバージョンとエイリアスを合算します。欠損データは `notBreaching`（呼び出しがなければエラーもない）です。SNS トピックは `enforceSSL` を有効にしています。これによりトピックポリシーが作られて既定のポリシーが置き換わるため、`cloudwatch.amazonaws.com` の発行を明示的に許可するステートメントを入れています。

## ⚙️ パラメータ

`parameters/dev-params.ts`（`lambdaBasics`）:

| パラメータ | 既定値 | 説明 |
| --- | --- | --- |
| `memorySize` | 256 | MB |
| `timeoutSeconds` | 10 | 秒 |
| `reservedConcurrentExecutions` | 未設定 | 設計判断 6 を参照 |
| `logRetentionDays` | 14 | CloudWatch Logs が受け付ける値 |
| `applicationLogLevel` | `INFO` | `TRACE` 〜 `FATAL` |
| `greeting` | `Hello from Lambda` | 環境変数 `GREETING` |
| `asyncInvoke.maxEventAgeSeconds` | 3600 | 60〜21600 |
| `asyncInvoke.retryAttempts` | 2 | 0〜2 |
| `alarms.errorsThreshold` / `throttlesThreshold` | 1 / 1 | 期間あたり |
| `alarms.periodMinutes` | 5 | |
| `alarms.notificationEmail` | 未設定 | トピックに登録するメールアドレス |

## 💰 コスト

ap-northeast-1 の月額の概算です（見積もりです。AWS の料金ページで確認してください）。

| 項目 | 計算 | USD/月 |
| --- | --- | --- |
| Lambda | 10 万リクエスト × 100 ms × 256 MB（ARM64） | 約 0.05（無料利用枠内） |
| CloudWatch アラーム | 標準アラーム 3 個 × $0.10 | 0.30 |
| CloudWatch Logs | 取り込み 約 $0.76/GB。サンプルなら数 MB | < 0.01 |
| SQS、SNS | 数リクエスト | < 0.01 |
| **合計** | | **約 0.40** |

時間課金はないので、トラフィックがなければアラームの料金だけです。

## 📋 前提条件

- Node.js と npm、AWS CLI v2、`<project>-<env>` という名前のプロファイル
- 対象リージョンで CDK のブートストラップ済みのアカウント

## 🚀 デプロイ

```bash
cd infrastructure
npm ci
cd workspaces/lambda-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

## 🔍 手動で試す

関数名は `<project>-dev-hello` です。URL とキュー URL はスタックの出力にあります。

```bash
export AWS_PROFILE=<project>-dev
FN=<project>-dev-hello

# 1. live エイリアスを同期呼び出し
aws lambda invoke --function-name $FN --qualifier live \
  --cli-binary-format raw-in-base64-out --payload '{}' out.json && cat out.json

# 2. Function URL: 署名なしは拒否、SigV4 署名ありは成功
URL=$(aws cloudformation describe-stacks --stack-name <project>-dev-lambda-basics \
  --query "Stacks[0].Outputs[?OutputKey=='FunctionUrl'].OutputValue" --output text)
curl -i "$URL"                      # 403 Forbidden
eval "$(aws configure export-credentials --format env)"
curl -i "$URL" --aws-sigv4 "aws:amz:ap-northeast-1:lambda" \
  --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
  -H "x-amz-security-token: $AWS_SESSION_TOKEN"   # 200（長期キーならヘッダーは不要）

# 3. 非同期の失敗: 1 回 + リトライ 2 回の後、イベントが失敗キューに届く（3 分以上かかる）
aws lambda invoke --function-name $FN --qualifier live --invocation-type Event \
  --cli-binary-format raw-in-base64-out --payload '{"fail": true}' /dev/null
QUEUE=$(aws cloudformation describe-stacks --stack-name <project>-dev-lambda-basics \
  --query "Stacks[0].Outputs[?OutputKey=='FailureQueueUrl'].OutputValue" --output text)
aws sqs receive-message --queue-url "$QUEUE"

# 4. ログ（JSON）
aws logs tail /aws/lambda/$FN --since 15m
```

手順 3 の後、`errors` アラーム、続いて `async-failures` アラームが ALARM になるはずです。

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| `live` エイリアスの呼び出し | `200`、バージョン `1` |
| Function URL（署名なし / SigV4 署名あり） | `403` / `200` |
| 非同期の失敗（`{"fail": true}`） | 0 秒、61 秒、172 秒に試行し、3回目の直後に失敗キューへ到達 |
| 失敗レコード | `condition: RetriesExhausted`、`approximateInvokeCount: 3`、元のペイロードとエラー内容 |
| `errors` アラーム | 最初の失敗から 51 秒で ALARM になり、トピックへ発行 |
| `async-failures` アラーム | イベントがキューに届いてから 2分19秒で ALARM になり、トピックへ発行 |
| ログ | アプリケーションの行はすべて `level` と `requestId` を持つ JSON |

- **未確認**: スロットリングとそのアラーム、メールの到達。

## 🧪 テスト

```bash
npm test -w workspaces/lambda-basics
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/lambda-basics.test.ts` | ランタイム、アーキテクチャ、メモリ、タイムアウト、同時実行数、ロググループとログ設定、ロールの権限、エイリアスとバージョン、エイリアス上の非同期設定、Function URL の認証、アラーム、トピックポリシー |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions。抑制にはすべて理由を記載 |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

### cdk-nag の抑制

| ルール | リソース | 理由 |
| --- | --- | --- |
| AwsSolutions-L1 | Function | ランタイムは意図して python3.13 に固定。L1 は aws-cdk-lib が知る最新ランタイム（2.276 では python3.15）と比較する |
| AwsSolutions-SQS3 | FailureQueue | このキュー自体が失敗時の送信先 |
| AwsSolutions-SNS2 | AlarmTopic | アラームの状態変化のみ。CloudWatch は AWS マネージドの SNS キーを使えず、CMK 版は `ecs-alb-composite-alarms` にある |
| AwsSolutions-IAM5 | 実行ロールのポリシー | ロググループの ARN が `:*` で終わり、Lambda が実行時に作るログストリームを含めるため |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

ロググループとキューもスタックと一緒に削除されます。

## 📚 参考資料

- [Lambda 関数 URL のアクセス制御](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/urls-auth.html)
- [Lambda のバージョン](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/configuration-versions.html)と[エイリアス](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/configuration-aliases.html)
- [非同期呼び出し](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/invocation-async.html)
- [Lambda 関数のログを CloudWatch Logs に送信する](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/monitoring-cloudwatchlogs.html)
- [Lambda 関数のスケーリングと同時実行](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/configuration-concurrency.html)
- [AWS CDK `aws-lambda` モジュール](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_lambda-readme.html)
