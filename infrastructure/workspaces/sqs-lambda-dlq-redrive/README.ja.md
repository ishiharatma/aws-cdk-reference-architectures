# SQS → Lambda と DLQ・再ドライブ — 信頼できる非同期処理

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

「Lambda 関数の前にキューを置く」こと自体は簡単です。設定の大半は、それを*信頼できる*ものにするためにあります。1 件の不正なメッセージのせいでバッチ全体をキューに戻さないこと、何度やっても成功しないメッセージを期限切れまでループさせずにキューから外すこと、そうなったときに誰かに知らせること、そして原因を直したらスクリプトなしでメッセージを戻せること。このパターンでは、SQS 標準キュー、部分バッチレスポンスを有効にした Lambda のイベントソースマッピング、デッドレターキュー（DLQ）、2 つのアラーム、DLQ を再ドライブする運用者向けの IAM ポリシーで、これらをまとめて構成します。

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
プロデューサー ──SendMessage──> orders（SQS 標準、SSE-SQS または SSE-KMS）
                                  │  可視性タイムアウト = 6 × 関数タイムアウト + バッチウィンドウ
                                  │  リドライブポリシー: maxReceiveCount = 3 ─────────┐
                                  ▼                                                    ▼
                    イベントソースマッピング                             orders-dlq（保持 14 日 > 4 日）
                    バッチ 10、ウィンドウ 5 秒、maxConcurrency 5          リドライブ許可ポリシー: orders のみ
                    ReportBatchItemFailures                                            │
                                  ▼                                                    │ StartMessageMoveTask
                    Lambda（Python、インライン）                                       │（原因修正後に運用者が実行）
                    {"batchItemFailures": [失敗した ID]} を返す  <──── orders に戻す ──┘

CloudWatch アラーム ──> SNS（KMS CMK）
  ApproximateAgeOfOldestMessage（orders）が 300 秒超を 3 分   → コンシューマーが遅れている、または止まっている
  ApproximateNumberOfMessagesVisible（orders-dlq）が 0 超     → 諦めたメッセージがある。人が確認する
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `orders` キュー | ソースキュー。可視性タイムアウトは関数タイムアウトから算出。DLQ へのリドライブポリシー |
| `orders-dlq` キュー | 失敗したメッセージを 14 日保持。リドライブ許可ポリシーでソースを `orders` だけに限定 |
| コンシューマー関数 | インラインの Python（`lib/lambda/handler.py`）。レコードごとに処理し、失敗した ID を返す |
| イベントソースマッピング | バッチサイズ、バッチウィンドウ、`maxConcurrency`、`ReportBatchItemFailures` |
| アラーム + SNS トピック | ソースの滞留時間、DLQ のメッセージ有無。ALARM と OK の両方を通知 |
| `RedriveOperatorPolicy` | DLQ を確認し、メッセージ移動タスクを実行する人向けのマネージドポリシー |
| `lib/constructs/queue-settings.ts` | 可視性タイムアウトの計算式とパラメータ検証（ユニットテスト対象） |

## 🎯 設計判断

### 1. 「全部か無か」ではなく部分バッチレスポンス

`ReportBatchItemFailures` がないと、10 件のバッチで 1 件でも例外が出れば、Lambda は 10 件すべてをキューに戻します。正常な 9 件は再処理され、不正な 1 件は DLQ に移るまで周りのメッセージを巻き込み続けます。有効にすると、ハンドラーはレコードごとに失敗を捕まえて `{"batchItemFailures": [{"itemIdentifier": "<messageId>"}]}` を返し、残りは Lambda が削除します。ハンドラーで大事な点は 2 つです。

- 構造は必ず返す。空のリストは「すべて成功」です。捕まえない例外はバッチ全体の失敗になります。データベースが落ちているなど、1 件のメッセージの問題ではないエラーではそれが正しい動きです。
- この方法で報告した失敗は Lambda の `Errors` に**数えられません**。呼び出し自体は成功しているためです。だからアラームは関数のエラー数ではなく、キューを見ています。

### 2. 可視性タイムアウト = 6 × 関数タイムアウト（+ バッチウィンドウ）

関数がスロットリングされると、イベントソースマッピングはメッセージを処理中（不可視）のまま呼び出しを再試行します。可視性タイムアウトがそれより短いと、メッセージが再び見えるようになり、最初の試行がまだ動いている間に別のポーラーがもう一度受信します。AWS は関数タイムアウトの 6 倍以上を推奨しています。このパターンでは、さらに最大バッチウィンドウを足しています。マッピングがバッチを埋めるのを待っている間も、メッセージはすでに不可視だからです。既定値では 6 × 30 秒 + 5 秒 = 185 秒です。計算式は `visibilityTimeoutSeconds()` にあり、合成された値をユニットテストで確認しています（cdk-nag にはこの確認のためのルール `LambdaEventSourceSQSVisibilityTimeout` がありますが、AwsSolutions パックには含まれていないため、テストで確認します）。

### 3. 予約同時実行数ではなく、イベントソースマッピングの `maxConcurrency`

予約同時実行数は関数を制限しますが、ポーラーはそれを知りません。呼び出しを続けてスロットリングされ、スロットリングされたメッセージも受信回数に数えられ、一度も実行されずに DLQ に移ることがあります。`maxConcurrency`（2〜1000）はこのマッピングが行う同時呼び出し数を制限するので、並列 5 本の書き込みまでしか受けられない下流には 5 本だけが届き、残りのメッセージはキューで待つだけです。

### 4. `maxReceiveCount` と「再試行」の場所

SQS に対する Lambda の再試行設定はありません。再試行はキューが担います。受信に失敗するたびに、メッセージは可視性タイムアウトの後で再び見えるようになり、`maxReceiveCount`（3）回受信されると SQS が DLQ に移します。Lambda の失敗時の送信先や関数の DLQ は非同期呼び出しのためのもので、SQS のイベントソースマッピングには使われません。失敗の経路はキューのリドライブポリシーだけです。`maxReceiveCount` は、ポイズンメッセージがすぐに抜ける程度に小さく、ただし依存先の短い障害で DLQ が埋まらないよう 1 より大きくします。

### 5. DLQ はソースより長く保持する

標準キューでは、メッセージが DLQ に移ってもエンキューのタイムスタンプは変わりません。保持期間 4 日のソースキューに 3 日 23 時間いたメッセージは、保持期間 4 日の DLQ では 1 時間後に期限切れになります。DLQ は最大の 14 日にし、パラメータも検証しています（`dlqRetentionDays` は `retentionDays` より長くする）。

### 6. DLQ はこのソースキューだけを受け付ける

`redriveAllowPolicy: byQueue` にソースの ARN を指定すると、他のキューが誤ってこの DLQ を使うことを防げます。この DLQ にメッセージがあれば、常に「orders のコンシューマーが諦めた」という意味になります。ソースキューはすでに DLQ の ARN を参照しているので、DLQ からソースキューのオブジェクトを参照すると循環依存になります。そこでソースの ARN は、固定のキュー名から `Stack.formatArn` で組み立てています。

### 7. 暗号化: 既定は SSE-SQS、オプションでカスタマーマネージドキー

`encryption: 'SQS_MANAGED'` ではキーも KMS の呼び出しも不要です。`'KMS'` にすると両方のキューに 1 つのカスタマーマネージドキーを作ります（KMS へのリクエストを抑えるため、データキーの再利用期間は 5 分）。両方で同じキーを使うので、コンシューマーと再ドライブの運用者は 1 つのキーへの復号権限だけで済みます。コンシューマーには CDK がイベントソース経由で `kms:Decrypt` を付与します。運用者のポリシーには、移動タスクが DLQ から読み出してソースに書き込むため、`kms:Decrypt` と `kms:GenerateDataKey` を加えています。

### 8. 少なくとも 1 回の配信なので、ハンドラーは冪等にする

標準キューは同じメッセージを複数回配信することがあり、部分的に失敗したバッチはトランザクションではありません。副作用がすでに起きた後でメッセージが再試行されることもあります。業務キーで処理を冪等にしてください。たとえば DynamoDB の `PutItem` に `attribute_not_exists(pk)` の条件を付ける、upsert にする、Powertools for AWS Lambda の冪等性ユーティリティを使う、などです。SQS のメッセージ ID には頼らないでください。プロデューサーが送信を再試行すると、同じ業務イベントでも新しいメッセージ ID になります。

## 🔁 DLQ の再ドライブ

原因を直したら、メッセージ移動タスクでメッセージを戻します。`--destination-arn` を省略すると、各メッセージは元のキューに戻ります。

```bash
DLQ_ARN=$(aws cloudformation describe-stacks --stack-name <project>-<env>-sqs-lambda-dlq-redrive \
  --query "Stacks[0].Outputs[?OutputKey=='DeadLetterQueueArn'].OutputValue" --output text)

# まず数件を確認する（可視性タイムアウトの後で再び見えるようになる）
aws sqs receive-message --queue-url <DeadLetterQueueUrl> --max-number-of-messages 5 --attribute-names All

# 毎秒 10 件に絞って戻す
aws sqs start-message-move-task --source-arn "$DLQ_ARN" --max-number-of-messages-per-second 10

# 進捗の確認。コンシューマーがまた失敗し始めたら取り消す
aws sqs list-message-move-tasks --source-arn "$DLQ_ARN"
aws sqs cancel-message-move-task --task-handle <TaskHandle>
```

これらのコマンドを実行するロールまたはグループに、出力 `RedriveOperatorPolicyArn` のポリシーをアタッチしてください。SQS コンソールの「DLQ redrive の開始」ボタンも同じ操作です。

## ⚙️ パラメータ

`parameters/dev-params.ts`:

| パラメータ | 既定値 | 意味 |
| --- | --- | --- |
| `queue.encryption` | `SQS_MANAGED` | `SQS_MANAGED`（SSE-SQS）または `KMS`（カスタマーマネージドキー） |
| `queue.retentionDays` / `dlqRetentionDays` | 4 / 14 | DLQ の方を長くする |
| `queue.maxReceiveCount` | 3 | DLQ に移るまでの受信回数 |
| `consumer.timeoutSeconds` | 30 | 関数タイムアウト。可視性タイムアウトはここから算出 |
| `consumer.batchSize` / `maxBatchingWindowSeconds` | 10 / 5 | 10 件を超えるにはウィンドウ > 0 が必要 |
| `consumer.maxConcurrency` | 5 | マッピングによる同時呼び出し数（2〜1000） |
| `alarms.oldestMessageAgeSeconds` / `EvaluationPeriods` | 300 / 3 | 滞留のアラーム |
| `alarms.notificationEmail` | 未設定 | アラームのトピックにメールアドレスを登録 |

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/sqs-lambda-dlq-redrive
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

正常なメッセージとポイズンメッセージを 1 件ずつ送り、ポイズンの方が 3 回受信された後（約 3 × 185 秒）に DLQ に移ることを確認します。

```bash
QUEUE_URL=<出力 SourceQueueUrl>
aws sqs send-message --queue-url "$QUEUE_URL" --message-body '{"orderId": "o-1"}'
aws sqs send-message --queue-url "$QUEUE_URL" --message-body '{"orderId": "o-2", "fail": true}'
aws logs tail /aws/lambda/<project>-dev-orders-consumer --follow
aws sqs get-queue-attributes --queue-url <DeadLetterQueueUrl> --attribute-names ApproximateNumberOfMessages
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| 正常な2件と不正な1件のバッチ | 正常な2件は1回で処理されて削除され、不正な1件だけがキューに戻る |
| 不正なメッセージ | 約3分間隔で3回受信され、送信から約9分で DLQ に移動 |
| `orders-dlq-not-empty` アラーム | 再投入したメッセージがもう3回失敗した後、再投入から約12分で ALARM になり、トピックへ発行 |
| `orders-oldest-message-age` アラーム | 送信から約10分で ALARM。不正なメッセージ1件でも鳴るため、コンシューマーを疑う前に DLQ も確認する |
| `--destination-arn` なしの再投入 | 15秒以内に `COMPLETED`。1件が元のキューに戻る |

- **再投入すると受信回数はリセットされます。** 不正なメッセージは `ApproximateReceiveCount` が 1 に戻り、もう3回試行されました。先に原因を直さないと、同じ経路をもう一度たどります。
- **未確認**: SSE-KMS の構成、`maxConcurrency` でのスロットリング、オペレーター用ポリシーだけでの再投入、メールの到達。

## 🧪 テスト

```bash
npm test -w workspaces/sqs-lambda-dlq-redrive
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/sqs-lambda-dlq-redrive.test.ts` | 可視性タイムアウトの計算式、リドライブポリシー、DLQ の保持期間とリドライブ許可ポリシー、ESM の設定、TLS 必須のキューポリシー、アラーム、運用者ポリシー、SSE-KMS の構成、パラメータ検証 |
| `test/compliance/cdk-nag.test.ts` | SSE-SQS と SSE-KMS の両方で AwsSolutions |
| `test/snapshot/snapshot.test.ts` | 両方の構成のテンプレートとリソース数 |

## 💰 コスト（概算）

ap-northeast-1、トラフィックの少ないサンプル（月 100 万メッセージ）のおおよその月額です。見積もりではなく概算です。

| 項目 | 計算 | USD/月 |
| --- | --- | --- |
| SQS リクエスト | 約 300 万リクエスト（送信・受信・削除。ロングポーリングの空受信が少し加わる）× 無料枠 100 万件を超えた分 100 万件あたり $0.40 | 約 1 |
| Lambda | 100 万件 / 1 バッチ 10 件 = 10 万回、256 MB、約 200 ms | 1 未満 |
| CloudWatch アラーム | 2 × $0.10 | 0.20 |
| KMS キー | 1（アラームのトピック）× $1.00、`encryption: 'KMS'` なら + $1.00 | 1〜2 |
| **合計** | | **約 2〜4** |

ログと SNS は含みません。イベントソースマッピングはキューが空でもポーリングし、それも SQS のリクエストとして課金されます。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

キュー、ロググループ、KMS キーは `DESTROY` で作成しています（キーは KMS の待機期間の後に削除されます）。キューに残っているメッセージは失われます。

## 📚 参考資料

- [Using Lambda with Amazon SQS](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html)
- [Handling errors for an SQS event source in Lambda](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html)
- [Configuring scaling behavior for SQS event source mappings](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-scaling.html)
- [Using dead-letter queues in Amazon SQS](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html)
- [StartMessageMoveTask](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_StartMessageMoveTask.html)
