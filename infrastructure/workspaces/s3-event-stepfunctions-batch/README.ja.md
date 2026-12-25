# S3 着信でバッチ起動 — ファイルの到着で常駐バッチサーバーのバッチを動かす

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **ステータス: 仮実装。** ユニット・スナップショット・cdk-nag のテストが通り、`cdk synth` が成功することまで確かめました。まだデプロイしていません。構成図もこれから作ります。

AWS へ移したシステムの多くは、今もバッチを常駐のバッチサーバーで動かしていて、別のシステムが置くファイル（SFTP、ファイル転送製品、直接のアップロード）で起動します。このパターンは、ディレクトリを見張る cron の代わりに、S3 へのファイルの到着でバッチを起動し、Step Functions で終わりまで待ち、実行が失われるすべての経路をアラームで知らせます。

## 🏗️ アーキテクチャ概要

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
| バッチが実行のタイムアウトを超えて止まった | `ExecutionsTimedOut`（実行のタイムアウトはコマンドのタイムアウトより長くする） |
| EventBridge がワークフローを起動できなかった | 再試行と最大経過時間の後、DLQ に残ったイベント |
| 送信元が送らなくなった（任意） | N 時間 `ExecutionsStarted` がない（欠損は異常として扱う） |

### 4. オブジェクトのキーを確かめずにシェルへ渡さない

キーはファイルを置いた側が決め、ドキュメントのシェルのコマンドに埋め込まれます。ドキュメントのパラメータには、引用符・空白・`$`・バッククォート・`;` を含まない `allowedPattern` を付けるので、引用符を抜け出せる値は `SendCommand` が受け付けず、その実行ははっきり失敗します。それ以外の文字（空白など）を含むキーは処理しません。パターンを広げるときは、値を安全に渡す方法と一緒に変えてください。

### 5. バッチサーバーには、入る経路もインターネットへ出る経路もない

インスタンスはインバウンドのルールのない分離サブネットに置きます。Run Command は SSM の VPC エンドポイントを、S3 はゲートウェイエンドポイントを通ります。ロールが読めるのは `inbound/*` だけ、書けるのは `processed/*` だけです。

## 💰 コスト

主な費用（金額は AWS の料金ページで確かめてください。この仮実装には、まだ試算がありません）:

- EC2 インスタンスと EBS ボリューム（サンプルは小さな Graviton のインスタンス）
- インターフェイス VPC エンドポイント（SSM、SSM Messages、EC2 Messages、CloudWatch Logs）の時間とデータ量
- Step Functions の状態遷移（確認 1 回ごとに数回の遷移）、EventBridge、SQS、SNS、KMS、CloudWatch Logs とアラーム、S3

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/s3-event-stepfunctions-batch
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all

# ファイルを置き、実行が始まることを確かめる
aws s3 cp ./sample.csv s3://<DataBucketName>/inbound/sample.csv --profile ${PROJECT}-${ENV}
aws stepfunctions list-executions --state-machine-arn <StateMachineArn> --profile ${PROJECT}-${ENV}
```

最初の起動の後、インスタンスがコマンドを受け付けるまで SSM Agent に数分かかります。

## 🧪 テスト

```bash
npm test -w workspaces/s3-event-stepfunctions-batch
```

| テスト | 確かめること |
| --- | --- |
| `test/unit/s3-event-stepfunctions-batch.test.ts` | イベントパターン、再試行と DLQ、待ち合わせのワークフロー、キーのパターン（危険なキーを含む）、S3 の最小権限、アラーム、パラメータの検証 |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

## ⚙️ カスタマイズ

- **実際のバッチ**: `src/ssm/process-object.sh` を置き換えます。合成のときに SSM ドキュメントへ埋め込まれます。
- **常駐サーバーではなくコンテナで動かす**: Run Command の手順を、`.sync` の統合を使う ECS `RunTask` の手順に置き換えます。確認を繰り返さずにタスクの終わりを待てます。
- **別のアカウントからのファイル**: Object Created のイベントを、EventBridge のルールで相手のアカウントのイベントバスへ転送します。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```
