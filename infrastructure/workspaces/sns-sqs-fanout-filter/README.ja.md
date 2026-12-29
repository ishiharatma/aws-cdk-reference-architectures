# SNS → SQS ファンアウトとサブスクリプションフィルターポリシー — 1つのイベントを複数の独立したコンシューマーへ

*他の言語で読む:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

プロデューサーが注文イベントを1回発行し、複数のチームがそれぞれ一部のイベントだけを自分のペースで処理したい。定番の答えが SNS → SQS ファンアウトです。トピック1つ、コンシューマーごとにキュー1つ、そして各サブスクリプションに**サブスクリプションフィルターポリシー**を付けて、キューには必要なメッセージだけを届けます。このパターンでは、エンドツーエンドの暗号化、raw メッセージ配信、2種類のデッドレターキュー、そして気付きにくい失敗を検知するアラームまで構成します。FIFO 版（トピックと全キューを FIFO 化）はパラメータ1つで切り替えられます。

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```
                         ┌──────────────────────────────── SNS topic (CMK: TopicKey) ─────────────────────┐
  producer ── Publish ──▶│ <project>-<env>-fanout   (or ...-fanout.fifo)                                  │
  (PublisherPolicy)      └───────┬───────────────────────────┬───────────────────────────┬────────────────┘
                                 │ filter: MessageAttributes │ filter: MessageBody        │ no filter
                                 │ eventType prefix "order." │ amount >= 100000 AND       │ (everything)
                                 │ raw delivery              │ currency in [JPY, USD]     │ raw delivery
                                 ▼                           ▼                            ▼
                        ┌────────────────┐          ┌────────────────┐          ┌────────────────┐
     (CMK: QueueKey)    │  orders queue  │          │ high-value q.  │          │  audit queue   │
                        └───┬───────┬────┘          └───────┬────────┘          └───────┬────────┘
                            │       │ maxReceiveCount       │ maxReceiveCount           │ maxReceiveCount
              Lambda ◀──────┘       ▼                       ▼                           ▼
       (orders consumer,      orders-dlq             high-value-dlq                 audit-dlq        ← queue DLQs
        optional)
     SNS could not deliver to any of the three queues ──────────────────────▶ fanout-subscription-dlq ← subscription DLQ

  CloudWatch alarms ─▶ alarm topic (TopicKey) ─▶ e-mail (optional)
    NumberOfNotificationsFailed, NumberOfNotificationsFilteredOut-InvalidAttributes, depth of each of the 4 DLQs
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `TopicKey`（KMS CMK） | ファンアウトトピックとアラームトピックを暗号化。キーポリシーで `cloudwatch.amazonaws.com` の利用も許可し、暗号化されたアラームトピックへアラームが発行できるようにする |
| `QueueKey`（KMS CMK） | 7つのキューすべてを暗号化。CDK が `sns.amazonaws.com` 向けのステートメント（`kms:Decrypt`、`kms:GenerateDataKey`）を `aws:SourceArn` = トピックの条件付きで追加 |
| ファンアウトトピック | 標準（デフォルト）またはコンテンツベース重複排除付き FIFO。TLS 必須のトピックポリシー（`enforceSSL`） |
| `orders` キュー＋サブスクリプション | 属性スコープのフィルター: `eventType` が `order.` で始まる。オプションの Lambda が処理 |
| `high-value` キュー＋サブスクリプション | 本文スコープのフィルター（`FilterPolicyScope: MessageBody`）: `amount >= 100000` かつ `currency` が `JPY`/`USD` |
| `audit` キュー＋サブスクリプション | フィルターなし: 全メッセージを受信 |
| キューの DLQ（3つ） | 各キュー自身のリドライブポリシー: コンシューマーが `maxReceiveCount` 回受信しても処理できなかったメッセージ |
| サブスクリプション DLQ（1つ） | 3つのサブスクリプション共通の SNS リドライブポリシー: SNS が配信できなかったメッセージ |
| キューポリシー | `SqsSubscription` / `Subscription` が作成: `sns.amazonaws.com` に `aws:SourceArn` = トピック条件付きで `sqs:SendMessage`、加えて TLS 必須 |
| orders コンシューマー（オプション） | インライン Python（3.15）の Lambda、部分バッチレスポンス対応 |
| `PublisherPolicy` | プロデューサーにアタッチするマネージドポリシー: トピックへの `sns:Publish` と、SNS 経由に限定した `TopicKey` の KMS 操作 |
| アラーム＋アラームトピック | 配信失敗、不正な属性、各 DLQ へのメッセージ滞留 |

## 🎯 設計判断

### 1. SNS ファンアウトか EventBridge か

どちらも1つのイベントを複数のターゲットへ振り分けます。非常に高いスループットと低レイテンシーが必要なとき、エンドツーエンドの FIFO 順序（SNS FIFO → SQS FIFO）が必要なとき、あるいは単に「コンシューマーチームごとに1コピー」でよいときは **SNS → SQS** を選びます。フィルターポリシーより複雑なルーティング（任意フィールドのルールと入力トランスフォーマー、多様なターゲット、アーカイブとリプレイ、スキーマレジストリ、クロスアカウントバス）が必要なら **EventBridge** を選びます。EventBridge 側は [eventbridge-custom-bus](../eventbridge-custom-bus/)、SQS 以外の SNS プロトコルは [sns-basic](../sns-basic/) を参照してください。どちらの場合も、各コンシューマーの前にキューを置き、遅い・壊れたコンシューマーが他に影響しないようにします。

### 2. フィルターポリシーのスコープ: メッセージ属性かメッセージ本文か

- **`MessageAttributes`（デフォルト）**: プロデューサーがメッセージ属性（ここでは `eventType`）を設定する必要があります。評価が軽く、ルーティング用のメタデータをペイロードの外に置けます。ここでは**プレフィックス一致**（`{"prefix": "order."}`）で `order.created`、`order.cancelled` などを列挙せずに受け付けます。
- **`MessageBody`**（CDK では `filterPolicyWithMessageBody`）: JSON ペイロードに対してフィルターを評価するため、プロデューサーがフィールドを属性に二重で持つ必要がありません。ここでは**数値一致**（`{"numeric": [">=", 100000]}`）と `currency` の完全一致を使います。本文が正しい JSON でない場合は、除外されるのではなくサブスクリプション DLQ に送られます。
- 1つのサブスクリプションのスコープは1つで、混在はできません。1つのポリシー内のキーは AND、1つのキーの値は OR で評価されます。
- フィルタリングにより、コンシューマーは不要なイベントを受信・課金・破棄せずに済みます。どのサブスクリプションにも一致しないメッセージは配信されないだけで、エラーにはなりません。

### 3. 2種類のデッドレターキュー

| DLQ | 設定場所 | 受け止めるもの |
| --- | --- | --- |
| **サブスクリプション DLQ** | SNS サブスクリプションの `RedrivePolicy` | SNS がキューへ配信できなかったメッセージ: キュー削除、キューポリシーやキーポリシーの誤り、KMS キーの無効化など。`MessageBody` フィルターを持つサブスクリプションで、本文が JSON でない場合も含みます。クライアント側エラーは SNS が再試行しないため、この DLQ がなければメッセージは失われます |
| **キュー DLQ** | SQS キューの `RedrivePolicy` | キューには届いたが、コンシューマーが `maxReceiveCount` 回処理に失敗したメッセージ |

サブスクリプション DLQ は3つのサブスクリプションで共有します（キューポリシーはこのトピックのみ許可）。raw 配信を有効にしているため、中のメッセージには元の本文と属性しかなく、どのサブスクリプションで失敗したかは分かりません。判別が必要ならサブスクリプションごとに DLQ を分けてください。FIFO トピックではサブスクリプション DLQ も FIFO キューである必要があるため、このスタックは全キューを FIFO にします。

### 4. raw メッセージ配信

これがないと、SQS メッセージ本文は SNS の JSON エンベロープ（`Type`、`MessageId`、`Message`、`MessageAttributes` など）になり、コンシューマーで展開が必要です。`rawMessageDelivery: true` なら本文は発行されたメッセージそのものになり、SNS のメッセージ属性は SQS のメッセージ属性になります。ここのコンシューマーは `record["body"]` を直接読みます。

### 5. 暗号化: カスタマーマネージドキーを2つ

暗号化されたキューへ送信するとき、SNS はキューのキーでメッセージを暗号化する必要があるため、キューのキーポリシーで `sns.amazonaws.com` を許可しなければなりません。AWS マネージドキー `aws/sqs` はキーポリシーを変更できないため使えません。`cdk.json` のフィーチャーフラグ `@aws-cdk/aws-sns-subscriptions:restrictSqsDescryption` により、CDK はこのステートメントを `aws:SourceArn` = トピック ARN で限定します。この参照があるため、トピックには**専用のキー**を使います。トピックをキューと同じキーで暗号化すると、キーポリシーがトピックを参照し、トピックがキーを参照する循環依存（`FanoutKey -> FanoutTopic -> FanoutKey`、テストで `cdk.json` のフラグを読み込んだときに CDK の CloudFormation 検証が報告）になります。

jest の `new cdk.App()` は `cdk.json` を読まないため、`test/helpers.ts` でその `context` を明示的に読み込んでいます。そうしないとフラグなしでテストが走り、この循環を見逃します。

### 6. 気付きにくい失敗へのアラーム

- `NumberOfNotificationsFailed`（AWS/SNS）: SNS がサブスクリプションへの配信を諦めた。変更直後のポリシーやキーの問題であることが多い。
- `NumberOfNotificationsFilteredOut-InvalidAttributes`（AWS/SNS）: フィルターポリシーで評価できない属性をプロデューサーが送っている。プロデューサーとコンシューマー間の契約違反。
- 4つの DLQ それぞれの `ApproximateNumberOfMessagesVisible >= 1`。

アラームトピックは暗号化されているため、`cloudwatch.amazonaws.com` 向けにトピックポリシーとキーポリシーの両方のステートメントが必要です。CDK はどちらも自動では追加しません。

### 7. 標準か FIFO か

`topicType: 'FIFO'` にすると、トピックはコンテンツベース重複排除付きの `...fanout.fifo` になり、全キュー（DLQ 含む）が FIFO になります。順序はメッセージグループ単位（発行時に `MessageGroupId` が必須）で、スループットは標準トピックより低くなります。フィルターポリシーと raw メッセージ配信は同じように機能します。コンシューマーが順序に依存する場合だけ FIFO を選んでください。標準キューと冪等なコンシューマーの組み合わせの方がシンプルでスケールします。

## ⚙️ パラメータ

`parameters/dev-params.ts`:

| パラメータ | デフォルト | 意味 |
| --- | --- | --- |
| `topicType` | `STANDARD` | `STANDARD` または `FIFO`（トピックと全キュー） |
| `queues.retentionDays` / `dlqRetentionDays` | 4 / 14 | DLQ の方を長くする（エンキュー時刻は引き継がれる） |
| `queues.maxReceiveCount` | 3 | キュー DLQ へ移すまでの受信回数 |
| `queues.visibilityTimeoutSeconds` | 180 | コンシューマーのタイムアウトの6倍以上 |
| `filters.orderEventTypePrefix` | `order.` | orders キューの属性プレフィックス |
| `filters.highValueMinAmount` / `highValueCurrencies` | 100000 / `JPY`,`USD` | high-value キューの本文フィルター |
| `consumer.enabled` / `timeoutSeconds` / `batchSize` | true / 30 / 10 | オプションの orders コンシューマー |
| `alarms.notificationEmail` | 未設定 | アラームトピックにメールアドレスを登録 |

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/sns-sqs-fanout-filter
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

3つのメッセージを発行し、どこに届くか確認します（実行者には `PublisherPolicy` 相当の権限が必要です）:

```bash
TOPIC_ARN=<TopicArn output>
# orders と audit（属性のプレフィックス一致）。high-value には届かない（金額が小さい）
aws sns publish --topic-arn "$TOPIC_ARN" --message '{"orderId":"o-1","amount":1200,"currency":"JPY"}' \
  --message-attributes '{"eventType":{"DataType":"String","StringValue":"order.created"}}'
# high-value と audit。orders には届かない（eventType が order. で始まらない）
aws sns publish --topic-arn "$TOPIC_ARN" --message '{"orderId":"o-2","amount":250000,"currency":"USD"}' \
  --message-attributes '{"eventType":{"DataType":"String","StringValue":"payment.captured"}}'
# audit のみ
aws sns publish --topic-arn "$TOPIC_ARN" --message '{"note":"hello"}'

for q in <ordersQueueUrl> <highvalueQueueUrl> <auditQueueUrl>; do
  aws sqs get-queue-attributes --queue-url "$q" --attribute-names ApproximateNumberOfMessages
done
```

（orders コンシューマーはメッセージを削除するため orders キューはほぼ 0 のままです。ロググループ `/aws/lambda/<project>-dev-orders-consumer` を確認してください。）FIFO トピックの場合は各 publish に `--message-group-id <id>` を付けます。

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| `order.created`、1,200 JPY | orders と audit |
| `payment.captured`、250,000 USD | high-value と audit |
| 属性なし、`{"note":"hello"}` | audit のみ |
| raw 配信 | SQS の本文は発行したメッセージそのもの。`eventType` は SQS のメッセージ属性として届く |
| JSON ではない本文（`not json`、`order.broken`） | orders と audit には届き、high-value のサブスクリプションは**サブスクリプション DLQ** へ送る |
| orders キューに入った同じメッセージ | コンシューマーが180秒間隔で3回失敗し、発行から約9分で `orders-dlq` に移動 |
| `SubscriptionDlqDepth` アラーム | 発行から約2分で ALARM になり、アラームトピックへ発行 |

- **`MessageBody` フィルターは、JSON ではない本文を黙って捨てるわけではありません。** メッセージはサブスクリプション DLQ に入り、`NumberOfNotificationsFilteredOut-InvalidMessageBody` と `NumberOfNotificationsRedrivenToDlq` に数えられます。`NumberOfNotificationsFailed` は 0 のままなので、気付けるのは DLQ の滞留アラームです。リドライブポリシーがなければ、調べるためのコピーも残りません。
- **raw 配信では、サブスクリプション DLQ を見てもどのサブスクリプションで失敗したか分かりません。** メッセージには元の本文と属性しか残りません。判別が必要なら、サブスクリプションごとに DLQ を分けてください。
- **手動でキューを読むと受信回数を消費します。** `receive-message` は1回ごとに `maxReceiveCount`（3）へ加算されます。high-value や audit のキューを何度か確認すると、メッセージが DLQ に移り、アラームも鳴ります。
- **未確認**: FIFO 構成、キューポリシーやキーポリシーが原因の配信失敗、メールの到達。

## 🧪 テスト

```bash
npm test -w workspaces/sns-sqs-fanout-filter
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/sns-sqs-fanout-filter.test.ts` | トピック・キューの暗号化、フィルターポリシーとスコープ、raw 配信、2種類の DLQ、キューポリシー、キーポリシー、アラームトピックポリシー、アラーム、オプションのコンシューマー、FIFO 版、パラメータ検証 |
| `test/compliance/cdk-nag.test.ts` | STANDARD と FIFO の AwsSolutions |
| `test/snapshot/snapshot.test.ts` | 両バリアントのテンプレートとリソース数 |

## 💰 コスト（概算）

ap-northeast-1、低トラフィックのサンプル（月100万件の発行）を想定した月額の概算です。見積もりではありません:

| 項目 | 計算 | USD/月 |
| --- | --- | --- |
| SNS 発行 | 100万件 × 100万件あたり $0.50（最初の100万件は無料枠）。SNS → SQS の配信は無料 | 0-0.5 |
| SQS リクエスト | フィルター後の配信約200万件＋受信・削除、無料枠100万件を超えた分が100万件あたり $0.40 | 約1-2 |
| KMS | キー2つ × $1.00 ＋リクエスト（データキー再利用5分で抑制） | 約2-3 |
| CloudWatch アラーム | 6 × $0.10 | 0.60 |
| Lambda | 100万件 / バッチ10件、256 MB、短時間 | < 1 |
| **合計** | | **約4-7** |

FIFO トピック・キューはリクエスト単価が高くなります。ログは含みません。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

キュー、ロググループ、KMS キーは `DESTROY` で作成しています（キーは KMS の待機期間後に削除予定となります）。キューに残っているメッセージは失われます。

## 📚 参考資料

- [Fanout to Amazon SQS queues](https://docs.aws.amazon.com/sns/latest/dg/sns-sqs-as-subscriber.html)
- [Amazon SNS message filtering](https://docs.aws.amazon.com/sns/latest/dg/sns-message-filtering.html)
- [Amazon SNS dead-letter queues (DLQs)](https://docs.aws.amazon.com/sns/latest/dg/sns-dead-letter-queues.html)
- [Amazon SNS raw message delivery](https://docs.aws.amazon.com/sns/latest/dg/sns-large-payload-raw-message-delivery.html)
- [Encryption at rest for Amazon SNS](https://docs.aws.amazon.com/sns/latest/dg/sns-server-side-encryption.html)
- [Monitoring Amazon SNS topics using CloudWatch](https://docs.aws.amazon.com/sns/latest/dg/sns-monitoring-using-cloudwatch.html)
