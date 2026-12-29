# Kinesis Data Streams → Lambda — シャードを詰まらせない順序付きストリーム処理

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

Kinesis データストリームは「Lambda が後ろにいるキュー」に見えますが、失敗したときの振る舞いがまったく違います。レコードは**シャードごとに順序が保たれ**、Lambda は各シャードをチェックポイントから読みます。既定の設定では、失敗し続けるバッチは**レコードが期限切れになるまで**（既定 24 時間）再試行され、その間、同じシャードの後ろのレコードは処理されません。このパターンでは、ポイズンレコードが止められる時間に上限を設け、スキップしたバッチを SQS キューに記録し、コンシューマーの遅れをアラームで知らせるようにストリームとイベントソースマッピングを構成します。

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
プロデューサー ──PutRecord(s)──> events (Kinesis Data Stream)
  パーティションキー → シャード    ON_DEMAND（または PROVISIONED、shardCount）
                                  SSE: aws/kinesis（またはカスタマーマネージドキー）、保持 24 時間
                                     │ シャードごとに順番に
                                     ▼
                 イベントソースマッピング (TRIM_HORIZON)
                 batch 100、window 5 秒、parallelizationFactor 2
                 bisectBatchOnError、maxRecordAge 1 時間、retryAttempts 3
                 ReportBatchItemFailures、タンブリングウィンドウ（任意）
                    │                                   │ 再試行を使い切った / レコードが古すぎる
                    ▼                                   ▼
          Lambda (Python、インライン)          events-consumer-failures (SQS)
          {"batchItemFailures":                シャード ID とシーケンス番号の範囲
           [最初に失敗した sequenceNumber]}     （レコード本体ではない）

CloudWatch アラーム ──> SNS (KMS CMK)
  AWS/Lambda IteratorAge (Maximum) > 60 秒が 5 分                  → コンシューマーが遅れている・止まっている
  AWS/Kinesis GetRecords.IteratorAgeMilliseconds (Maximum) > 60 秒 → ストリーム側の視点。期限切れが近い
  失敗キューの ApproximateNumberOfMessagesVisible > 0              → バッチがスキップされた。再処理が必要
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `events` ストリーム | オンデマンドまたはプロビジョンドの容量、サーバー側暗号化、保持期間 |
| コンシューマー関数 | インライン Python（`lib/lambda/handler.py`）。各レコードをデコードし、最初に失敗したシーケンス番号を返し、タンブリングウィンドウの状態を引き継ぐ |
| イベントソースマッピング | 開始位置、バッチサイズとウィンドウ、並列化係数、二分割、レコードの最大経過時間、再試行、部分バッチレスポンス、失敗時の送信先 |
| `events-consumer-failures` キュー | 失敗時の送信先。破棄したバッチごとに 1 メッセージ |
| アラーム + SNS トピック | Lambda の `IteratorAge`、ストリームの `GetRecords.IteratorAgeMilliseconds`、失敗キューが空でない。ALARM と OK の両方を通知 |

## 🎯 設計判断

### 1. シャード単位の順序は機能であり、リスクでもある

Kinesis はパーティションキーでレコードを振り分けます。同じキーは必ず同じシャードに入り、Lambda は 1 つのシャードのバッチを順番に処理します。だからこそキューではなくストリームを使います（1 つの注文・デバイス・アカウントのイベントを順番どおりに処理できる）。その代わり、SQS のコンシューマーのように失敗したバッチを飛ばして先に進むことはできません。バッチが成功するか破棄されるまで、そのシャード（`parallelizationFactor` を使う場合はそのシャード内の該当パーティションキーの範囲）は進みません。

### 2. ポイズンレコードがシャードを止められる時間に上限を設ける

既定値は `retryAttempts: -1` と `maxRecordAge: -1`（どちらも「無制限」）です。絶対に成功しないレコードは、ストリームから削除されるまで再試行されます。このパターンでは、組み合わせて働く 3 つの上限を設定します。

- **`bisectBatchOnError: true`** — 失敗したバッチを 2 つに分けてそれぞれ再試行します。ポイズンレコードの隣にある正常なレコードは処理され、失敗する部分は 1 件の不正レコードへと絞り込まれていきます。
- **`retryAttempts: 3`** — この回数だけ再試行したら、バッチを破棄して失敗時の送信先に送ります。
- **`maxRecordAge: 1 時間`** — 再試行回数が残っていても、これより古いレコードは破棄します。下流の依存先が長く止まった後などに、ポイズンレコードが追加できる遅延の上限になります。

破棄は意図した選択です。シャードは先に進み、スキップしたレコードは失敗キューから再処理します（判断 4）。データにとって順序が崩れるほうが遅延より悪い場合は、上限を大きくしてアラームに頼ってください。

### 3. 部分バッチレスポンスはリストではなくチェックポイント

`ReportBatchItemFailures` を使うと、ハンドラーは `{"batchItemFailures": [{"itemIdentifier": "<sequenceNumber>"}]}` を返します。ストリームでは順序を守るため、Lambda は報告された中で**最も小さい**シーケンス番号から再開し、それ以降のレコードをすべて送り直します。そのためハンドラーは最初に失敗したレコードを報告してバッチの処理をやめます。続けても、その後ろのレコードを 2 回処理するだけです。それより前のレコードはチェックポイントされ、再送されません。ハンドルされない例外はバッチ全体を失敗させ（二分割のきっかけにもなり）ます。1 件のレコードに起因しないエラーにはそれが正しい動きです。

### 4. 失敗時の送信先に届くのはメタデータなので、保持期間が重要

破棄されたバッチの SQS メッセージには、シャード ID、開始・終了シーケンス番号、理由が入り、レコードのデータは入りません。再処理するには、**ストリームがまだ保持している間に** `GetShardIterator`（`AT_SEQUENCE_NUMBER`）と `GetRecords` でレコードを読み直します。そのためパラメータを検証し（`maxRecordAgeSeconds` は保持期間を超えてはいけない）、失敗キューのアラームは最初の 1 件で発報します。保持期間が 24 時間なら猶予は 1 日未満です。再処理にもっと時間が必要なら `retentionHours`（最大 8760）を延ばしてください。延長保持は追加料金がかかります。

### 5. 並列化係数と同時実行数

既定では Lambda は 1 シャードにつき同時に 1 バッチしか実行しません。`parallelizationFactor`（1〜10）を使うと、パーティションキー単位の順序を保ったまま、1 シャードの最大その数のバッチを同時に処理できます。このマッピングの最大同時実行数は シャード数 × 係数 です。オンデマンドストリームはトラフィックに応じてシャードを増やすので、同時実行数もそれに合わせて増えます。下流に厳しい上限があるなら、関数の予約同時実行数を設定するか、係数を小さく保ってください。

### 6. Errors ではなく IteratorAge を監視する

詰まったシャードは関数のエラーとして現れるとは限りません（部分バッチレスポンスを使った再試行は呼び出しとしては成功します）。ポーリングしていないマッピングは Lambda のメトリクスを一切出しません。イテレーターエイジ（読まれたときにバッチ内の最新レコードがどれだけ古かったか）こそ、コンシューマーが遅れていることを示すシグナルです。2 つのアラームでこれを監視します。Lambda の `IteratorAge`（関数単位）と、ストリームの `GetRecords.IteratorAgeMilliseconds`（ストリームの全コンシューマー）です。1 つのシャードが詰まるだけで十分問題なので、どちらも Maximum 統計を使います。

### 7. オンデマンドとプロビジョンド

| | オンデマンド | プロビジョンド |
| --- | --- | --- |
| 容量 | Kinesis がトラフィックに応じてシャードを増減 | `shardCount` を自分で決める（1 シャードあたり書き込み 1 MB/秒または 1,000 レコード/秒、読み取り 2 MB/秒） |
| 課金 | ストリーム時間 + 書き込み・読み取りの GB 単位 | シャード時間 + PUT ペイロードユニット（25 KB） |
| 向いているもの | トラフィックが読めない・急増する、新しいワークロード | 安定して予測できるトラフィック |

オンデマンドにはストリームごとの固定の時間料金があるため、小さく安定したストリームは通常 1 シャードのプロビジョンドのほうが安くなります（コストを参照）。容量モードは後から切り替えられますが、1 日あたりの回数に制限があります。

### 8. 暗号化: 既定は `aws/kinesis`、オプションでカスタマーマネージドキー

`encryption: 'MANAGED'` は AWS マネージドキー `aws/kinesis` を使います。キーポリシーの管理は不要で、コンシューマーのロールに KMS 権限も要りません。`'KMS'` はカスタマーマネージドキーを作成します。この場合、イベントソースがコンシューマーに `kms:Decrypt` を付与し、すべてのプロデューサーに `kms:GenerateDataKey` が必要になります。cdk-nag（`AwsSolutions-KDS3`）は KMS リクエストのコストを理由に CMK を警告するため、コンプライアンステストではこのオプトインの場合だけ抑制しています。

### 9. `TRIM_HORIZON` とタンブリングウィンドウ

`TRIM_HORIZON` は保持されている最も古いレコードから読み始めるので、新規作成・再作成したマッピングが、それ以前に書かれたレコードを黙って読み飛ばすことはありません（`LATEST` だと読み飛ばします）。いずれにしても再試行と二分割でレコードは再送されるので、ハンドラーは冪等にしてください。任意のタンブリングウィンドウ（`tumblingWindowSeconds`、最大 15 分）は、同じウィンドウの呼び出し間で `state` を引き継ぎます。サンプルのハンドラーはレコード数を数え、各ウィンドウの最後の呼び出しで合計をログに出します。

### Kinesis か SQS か

| | Kinesis Data Streams | SQS 標準（[sqs-lambda-dlq-redrive](../sqs-lambda-dlq-redrive/README.ja.md)） |
| --- | --- | --- |
| 順序 | シャード / パーティションキー単位 | なし（FIFO キューはメッセージグループ単位） |
| 失敗した項目 | 成功するか破棄されるまでシャードを止める | キューに戻り、他は処理が続く |
| 再試行の設定 | マッピングの `retryAttempts`、`maxRecordAge`、二分割 | キューの `maxReceiveCount` |
| 失敗時の経路 | 失敗時の送信先（メタデータのみ） | DLQ（メッセージそのもの）+ 再ドライブ |
| 複数のコンシューマー | 可能。各コンシューマーがストリーム全体を読む（専用スループットは拡張ファンアウト） | 1 メッセージは 1 コンシューマーへ |
| 再読み込み | 保持期間内なら位置を指定して読み直せる | できない |

順序や複数コンシューマーによる再読み込みが重要ならストリーム、独立した作業項目ならキューを選びます。

## ⚙️ パラメータ

`parameters/dev-params.ts`:

| パラメータ | 既定値 | 意味 |
| --- | --- | --- |
| `stream.encryption` | `MANAGED` | `MANAGED`（`aws/kinesis`）または `KMS`（カスタマーマネージドキー） |
| `stream.capacityMode` / `shardCount` | `ON_DEMAND` / 1 | `shardCount` は `PROVISIONED` のときだけ使う |
| `stream.retentionHours` | 24 | 24〜8760 |
| `consumer.timeoutSeconds` / `memorySize` | 60 / 256 | 関数の設定 |
| `consumer.batchSize` / `maxBatchingWindowSeconds` | 100 / 5 | 1 回の呼び出しのレコード数、バッチを満たすまでの待ち時間 |
| `consumer.parallelizationFactor` | 2 | 1 シャードあたりの同時バッチ数（1〜10） |
| `consumer.bisectBatchOnError` | `true` | 失敗したバッチを二分割する |
| `consumer.maxRecordAgeSeconds` | 3600 | これより古いレコードを破棄（保持期間を超えないこと） |
| `consumer.retryAttempts` | 3 | 破棄するまでの再試行回数 |
| `consumer.tumblingWindowSeconds` | 未設定 | 任意のタンブリングウィンドウ（1〜900） |
| `alarms.iteratorAgeMilliseconds` / `EvaluationPeriods` | 60000 / 5 | 2 つのイテレーターエイジアラーム |
| `alarms.notificationEmail` | 未設定 | アラームトピックにメールアドレスを登録する |

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/kinesis-streams-lambda
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

正常なレコードとポイズンレコードを 1 件ずつ書き込み（AWS CLI v2）、ログを追います。

```bash
STREAM=<project>-dev-events
aws kinesis put-record --stream-name "$STREAM" --partition-key order-1 \
  --cli-binary-format raw-in-base64-out --data '{"id":"order-1"}'
aws kinesis put-record --stream-name "$STREAM" --partition-key order-2 \
  --cli-binary-format raw-in-base64-out --data 'not json'
aws logs tail /aws/lambda/<project>-dev-events-consumer --follow

# 再試行の後、スキップしたバッチのシャードとシーケンス番号が失敗キューに届く
aws sqs receive-message --queue-url <FailureQueueUrl の出力>

# 再処理: そのメッセージのシーケンス番号からレコードを読み直す
ITER=$(aws kinesis get-shard-iterator --stream-name "$STREAM" --shard-id <shardId> \
  --shard-iterator-type AT_SEQUENCE_NUMBER --starting-sequence-number <startSequenceNumber> \
  --query ShardIterator --output text)
aws kinesis get-records --shard-iterator "$ITER" --limit 10
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| 同じパーティションキーの正常な5件と、4番目に入れた不正な1件 | 1〜3件目は1回で処理。不正な1件は再試行後に飛ばされ、残りの2件が順番どおり処理される |
| 不正なレコードがシャードを止めた時間 | 約2秒 |
| 失敗キュー | `RetryAttemptsExhausted`、`approximateInvokeCount: 4`、`batchSize: 1` と、シャード ID、シーケンス番号 |
| そのシーケンス番号からの再読み取り | `get-records` で不正なレコードと後続の2件が返る |
| 失敗キューのアラーム | バッチの破棄から約3分で ALARM になり、トピックへ発行 |

- **3回の再試行は2秒で終わることがあります。** `retryAttempts` は回数であり、時間ではありません。下流のサービスがそれより長く止まると、正常なレコードも破棄され、失敗キューからの再処理が必要になります。短い停止をやり過ごしたい場合は `retryAttempts` を増やし、上限は `maxRecordAge` に任せてください。
- **未確認**: プロビジョンド、CMK、タンブリングウィンドウの各構成、イテレーター経過時間の増加、メールの到達。

## 🧪 テスト

```bash
npm test -w workspaces/kinesis-streams-lambda
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/kinesis-streams-lambda.test.ts` | ストリームのモード・暗号化・保持期間、イベントソースマッピングの全設定、コンシューマーの IAM、失敗キュー、3 つのアラームとアクション、プロビジョンド + CMK + タンブリングウィンドウの構成、パラメータ検証 |
| `test/compliance/cdk-nag.test.ts` | 両方の構成での AwsSolutions |
| `test/snapshot/snapshot.test.ts` | 両方の構成のテンプレートとリソース数 |

## 💰 コスト（概算）

ap-northeast-1、低トラフィックのサンプル（月数 GB）の大まかな月額です。見積もりではなく概算です。最新のリージョン料金は Kinesis Data Streams の料金ページで確認してください。

| 項目 | USD/月 |
| --- | --- |
| Kinesis オンデマンド: ストリームごとの時間料金（約 730 時間）+ 書き込み・読み取りの GB 料金 | およそ 30〜40 |
| 代わりに Kinesis プロビジョンド 1 シャード（シャード時間 + PUT ペイロードユニット） | およそ 11〜15 |
| Lambda（Kinesis のポーリングは無料。呼び出しと実行時間のみ） | < 1 |
| CloudWatch アラーム（3 個） | 0.30 |
| KMS キー: 1 個（アラームトピック）、`encryption: 'KMS'` では + 1 個とリクエスト料金 | 1〜2+ |
| SQS 失敗キュー | ほぼ 0 |

低トラフィックではストリームの固定料金が大半を占めます。延長保持と拡張ファンアウトは別料金です。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

ストリーム、キュー、ロググループ、KMS キーは `DESTROY` で作成しています（キーは KMS の待機期間の後に削除されます）。ストリームに残っているレコードは失われます。

## 📚 参考資料

- [Using Lambda with Kinesis Data Streams](https://docs.aws.amazon.com/lambda/latest/dg/with-kinesis.html)
- [Lambda event source mappings](https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventsourcemapping.html)
- [Choose the data stream capacity mode](https://docs.aws.amazon.com/streams/latest/dev/how-do-i-size-a-stream.html)
- [Data protection in Kinesis Data Streams (server-side encryption)](https://docs.aws.amazon.com/streams/latest/dev/server-side-encryption.html)
- [Monitor Kinesis Data Streams with CloudWatch](https://docs.aws.amazon.com/streams/latest/dev/monitoring-with-cloudwatch.html)
- [Amazon Kinesis Data Streams の料金](https://aws.amazon.com/jp/kinesis/data-streams/pricing/)
