# S3 着信でバッチ起動 — ファイルの到着で常駐バッチサーバーのバッチを動かす

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-25）。結果は[実測結果](#-実測結果)にまとめました。

AWS へ移したシステムの多くは、今もバッチを常駐のバッチサーバーで動かしていて、別のシステムが置くファイル（SFTP、ファイル転送製品、直接のアップロード）で起動します。このパターンは、ディレクトリを見張る cron の代わりに、S3 へのファイルの到着でバッチを起動し、Step Functions で終わりまで待ち、実行が失われるすべての経路をアラームで知らせます。

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
送信元 ── PutObject inbound/<file> ──> S3 バケット（EventBridge への通知を有効）
                                            │ Object Created（キーの接頭辞 = inbound/）
                                            ▼
                                   EventBridge ルール ── 再試行・最大経過時間 ──> SQS DLQ ──> アラーム「起動できない」
                                            │ 入力: { bucket, key, size, eventId }
                                            ▼
                     Step Functions:  SendCommand ─> Wait ─> GetCommandInvocation ─> 成功 / 実行中（繰り返し）/ 失敗
                                            │ ssm:SendCommand（ドキュメントのパラメータは allowedPattern で検証）
                                            ▼
                     EC2 バッチサーバー（分離サブネット、インバウンドなし、SSM・Logs の VPC エンドポイント、S3 のゲートウェイエンドポイント）
                       inbound/<file> を読み、processed/<file>.result.json を書き、出力を CloudWatch Logs に送る

アラーム -> SNS（KMS）: 実行の失敗、実行のタイムアウト、DLQ に残ったイベント、[N 時間ファイルが来ない]
```

## 🎯 設計判断

### 1. S3 のイベント通知の設定ではなく EventBridge への通知を使う

`eventBridgeEnabled` にすると、すべての Object Created イベントが EventBridge に届き、受け手はバケットを変えずにルールを足せます。ルールはキーの接頭辞で絞るので、バッチの出力（`processed/`）が次のバッチを起動することはありません。接頭辞が重なるパラメータはスタックが受け付けません。

### 2. Run Command の終わりは Step Functions が明示的に待つ

Run Command には `.sync` の統合がありません。ワークフローはコマンドを送り、待ち、状態が Pending・InProgress・Delayed でなくなるまで `GetCommandInvocation` で確かめます。送った直後の `InvocationDoesNotExist` は再試行します。それ以外の最終状態（Failed、Cancelled、TimedOut など）は、状態を原因に入れて実行を失敗にします。

### 3. ファイルが失われるすべての経路にアラームを付ける

| 起きること | 信号 |
| --- | --- |
| バッチが失敗した、取り消された | `ExecutionsFailed` |
| バッチが実行のタイムアウトを超えて止まった | `ExecutionsTimedOut`（実行のタイムアウトは、配信とコマンドのタイムアウトの合計より長くする） |
| EventBridge がワークフローを起動できなかった | 再試行と最大経過時間の後、DLQ に残ったイベント |
| 送信元が送らなくなった（任意） | N 時間 `ExecutionsStarted` がない（欠損は異常として扱う） |

### 4. オブジェクトのキーを確かめずにシェルへ渡さない

キーはファイルを置いた側が決め、ドキュメントのシェルのコマンドに埋め込まれます。ドキュメントのパラメータには、引用符・空白・`$`・バッククォート・`;` を含まない `allowedPattern` を付けるので、引用符を抜け出せる値は `SendCommand` が受け付けず、その実行ははっきり失敗します。それ以外の文字（空白など）を含むキーは処理しません。パターンを広げるときは、値を安全に渡す方法と一緒に変えてください。

### 5. バッチサーバーには、入る経路もインターネットへ出る経路もない

インスタンスはインバウンドのルールのない分離サブネットに置きます。Run Command は SSM の VPC エンドポイントを、S3 はゲートウェイエンドポイントを通ります。ロールが読めるのは `inbound/*` だけ、書けるのは `processed/*` だけです。

### 6. `TimeoutSeconds` は実行時間を制限しないので、タイムアウトを 2 つに分ける

`SendCommand` の `TimeoutSeconds` が制限するのは、エージェントがコマンドを始めるまでの待ち時間だけです。実行時間は、ドキュメントのステップの `timeoutSeconds`（省略時は 3600 秒）で制限します。パラメータも `deliveryTimeoutSeconds` と `commandTimeoutSeconds` に分けました。

### 7. トピックポリシーで CloudWatch を明示的に許可する

`enforceSSL: true` で作られるトピックポリシーは、SNS の既定のポリシーを置き換えます。そのため `cloudwatch.amazonaws.com` に `sns:Publish` を許可しています。この許可がないと、スタックは正常に見えるのにアラームの通知はすべて失敗します。

## 📊 実測結果

| 試したこと | 結果 |
| --- | --- |
| 普通のファイル | アップロードの約 1 秒後に実行が始まり、30 秒で成功。バッチ自体は数秒で、残りは 30 秒の確認間隔 |
| 100 文字を超えるキー | 成功（コマンドのコメントには、キーではなくイベント ID を入れる） |
| 空白を含むキー | `Ssm.InvalidParametersException` ですぐに失敗し、`batch-failed` が通知 |
| `inbound/` の外のオブジェクト | 実行は始まらない |
| バッチサーバーが停止中 | `Ssm.InvalidInstanceIdException` ですぐに失敗。停止中のインスタンスあてのコマンドは待たされない。起動（17 秒でエージェントがオンライン）の後、`redrive-execution` で同じファイルを処理できた |
| EventBridge に起動の権限がない | 20 秒以内に、`ERROR_CODE=NO_PERMISSIONS` の付いたイベントが DLQ に入り、`batch-not-started` が通知 |
| `TimeoutSeconds: 30` で 42 秒のコマンド | **成功した。** 実行タイムアウトを 30 秒にすると止められた（`ExecutionTimedOut`、終了コード 137） |

- `batch-failed` が通知するのは、アラームの状態が変わったときです。ALARM の間に続けて失敗しても通知は増えないので、実行の一覧も確かめてください。
- **試していないこと**: ステートマシンの実行のタイムアウトと、任意の未着アラーム。

## 💰 コスト

ap-northeast-1、オンデマンド、月 730 時間、既定のパラメータ:

| 項目 | 計算 | USD/月 |
| --- | --- | --- |
| インターフェイス VPC エンドポイント（4 つ、1 AZ） | 4 × $0.014 × 730 | 40.88 |
| EC2 `t4g.micro` | $0.0108 × 730 | 7.88 |
| EBS gp3 8 GB | 8 × $0.096 | 0.77 |
| アラーム | 3 × $0.10 | 0.30 |
| KMS キー | 1 × $1.00 | 1.00 |
| **合計** | | **約 50.8** |

Step Functions は 1,000 遷移あたり $0.025 で、短いバッチなら 1 回に約 6 遷移です。ログ、S3、エンドポイントのデータ処理は含めていません。エンドポイントが費用の 80% を占めるので、VPC に既にあるなら共有してください。サンプルを動かす費用は 1 時間あたり約 $0.07 です。

## 📋 前提条件

- Node.js と npm、AWS CLI、`jq`（`test-batch.sh` で使う）、`<project>-<env>` という名前のプロファイル
- 対象のリージョンで CDK のブートストラップが済んでいること

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/s3-event-stepfunctions-batch
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all

# ファイルを置き、実行の終わりを待って、結果のファイルを確かめる
./test-batch.sh --project ${PROJECT} --env ${ENV}
```

最初の起動の後、インスタンスがコマンドを受け付けるまで SSM Agent に数分かかります。

## 🧪 テスト

```bash
npm test -w workspaces/s3-event-stepfunctions-batch
```

| テスト | 確かめること |
| --- | --- |
| `test/unit/s3-event-stepfunctions-batch.test.ts` | イベントパターン、再試行と DLQ、待ち合わせのワークフロー、キーのパターン（危険なキーを含む）、S3 の最小権限、アラーム、パラメータの検証 |
| `test/unit/process-object.test.ts` | AWS CLI をスタブにしてバッチのスクリプトを bash で実行し、終了コードを確かめる |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

## ⚙️ カスタマイズ

- **実際のバッチ**: `src/ssm/process-object.sh` を置き換えます。合成のときに SSM ドキュメントへ埋め込まれます。
- **常駐サーバーではなくコンテナで動かす**: Run Command の手順を、`.sync` の統合を使う ECS `RunTask` の手順に置き換えます。確認を繰り返さずにタスクの終わりを待てます。
- **別のアカウントからのファイル**: Object Created のイベントを、EventBridge のルールで相手のアカウントのイベントバスへ転送します。

## 🔧 トラブルシューティング

まず `./test-batch.sh` を実行します。イベント、実行、バッチのどこで失敗したかが分かります。

| 症状 | 確かめること |
| --- | --- |
| `Ssm.InvalidInstanceIdException` | インスタンスが停止中か、エージェントがオフライン。起動してから `aws stepfunctions redrive-execution --execution-arn <arn>` |
| `Ssm.InvalidParametersException` | キーに `allowedPattern` の外の文字がある |
| 結果のファイルがあるのに `BatchFailed` | 処理の後にスクリプトが 0 以外で終わっている。`/<project>-<env>/batch/run-command` の stderr のストリームを読む |
| デプロイで `invalid repeat count` | Systems Manager は `allowedPattern` を RE2 で解釈し、1000 を超える繰り返し回数を受け付けない |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```
