# DynamoDB 基礎 — TableV2 で学ぶシングルテーブル設計

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 100](https://img.shields.io/badge/Level-100-green?style=flat-square)
![Services](https://img.shields.io/badge/Services-DynamoDB%20%7C%20Lambda%20%7C%20KMS-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

## はじめに

このパターンで学べること:

- **アクセスパターン**からパーティションキー／ソートキーを設計する方法（顧客と注文を 1 テーブルに格納）
- **グローバルセカンダリインデックス（GSI）**とは何か、なぜ射影（Projection）が重要か
- **TTL** による無料の自動削除と、期限切れアイテムがしばらく読めてしまう理由
- **ポイントインタイムリカバリ（PITR）**と**削除保護**、そして環境ごとに値を変える理由
- 3 種類の**暗号化**（AWS 所有キー、AWS マネージドキー、カスタマーマネージドキー）
- **オンデマンドとプロビジョンド**のキャパシティ
- Lambda 関数への権限付与: `grantReadWriteData()` と**最小権限（fine-grained）**ポリシーの違い

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
aws lambda invoke ──> Lambda (Python, インライン) ──PutItem / Query──> DynamoDB テーブル <name>-orders (TableV2)
                       example-<env>-orders-api                         PK / SK        (ベーステーブル)
                       ロール: テーブルへの PutItem、                    GSI1PK / GSI1SK (GSI1, INCLUDE 射影)
                               テーブル + GSI1 への Query                 TTL: expiresAt
                                                                          PITR・削除保護・暗号化
                                                                          （環境ごとのパラメータ）
```

### アイテムの構成（シングルテーブル設計）

| アイテム | PK | SK | GSI1PK | GSI1SK | その他の属性 |
| --- | --- | --- | --- | --- | --- |
| 注文 | `CUSTOMER#C001` | `ORDER#2026-12-27T09:00:00Z#a1b2c3` | `STATUS#PENDING` | `2026-12-27T09:00:00Z#a1b2c3` | customerId, orderId, status, total, createdAt, expiresAt |
| （将来）顧客プロファイル | `CUSTOMER#C001` | `PROFILE` | – | – | name, email など |

| アクセスパターン | リクエスト |
| --- | --- |
| ある顧客の注文を新しい順に | テーブルへの `Query`: `PK = CUSTOMER#C001 AND begins_with(SK, "ORDER#")`、`ScanIndexForward=false` |
| あるステータスの注文を新しい順に | GSI1 への `Query`: `GSI1PK = STATUS#PENDING`、`ScanIndexForward=false` |

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `OrdersTableConstruct` | PK/SK・GSI1・TTL・PITR・削除保護・暗号化・Contributor Insights（任意）を持つ `dynamodb.TableV2` |
| `OrdersFunctionConstruct` | Python 3.15 の関数（コードは `lambda/orders/index.py`、インラインで埋め込み）、ロググループ、最小権限のロール |
| `parameters/dev-params.ts` / `prd-params.ts` | 同じスタックに対する開発環境と本番環境の値 |

## 🎯 設計判断

### 1. キーはエンティティではなくアクセスパターンから決める

RDB ではテーブルを先に設計し、クエリは後から書きます。DynamoDB では先にクエリを洗い出します。`Query` は **1 つのパーティションキーの値**しか読めず、結果はソートキー順に並ぶためです。そこで顧客 ID をパーティションキーにし、ソートキーを `ORDER#<createdAt>` で始めることで、「顧客の注文を新しい順に」が 1 回のリクエストで取れます。`PK` / `SK` という汎用的な名前にしておくと、後から顧客プロファイルや住所といった別のエンティティを同じ顧客の下にテーブル変更なしで追加できます。これがシングルテーブル設計です。

アプリケーションのクエリに `Scan` は使わないでください。テーブル全体を読み、その分課金されます。

### 2. 2 つ目のアクセスパターンには GSI、射影は INCLUDE

「ステータスが PENDING の注文」は、ステータスがキーに含まれないためベーステーブルでは取れません。GSI1 は同じアイテムを `GSI1PK = STATUS#<status>` でキーを付け直します。`GSI1PK` を持つアイテムだけがインデックスに載る（*スパースインデックス*）ため、注文以外のアイテムはインデックスへの書き込みコストが発生しません。

射影はインデックスにコピーする属性を決めます。`ALL` は簡単ですが全属性のストレージと書き込みコストが二重にかかり、`KEYS_ONLY` では 2 回目の読み取りが必要になります。このパターンでは「ステータス別一覧」に表示する属性（`customerId`、`orderId`、`total`、`expiresAt`）だけを `INCLUDE` で射影します。GSI は結果整合性なので、書き込んだ直後の注文が GSI1 に現れるまでわずかに遅れることがあります。

> ステータスのようにカーディナリティの低い値を GSI のパーティションキーにすると、書き込みが少数のパーティションに集中します。サンプルとしては問題ありませんが、規模が大きくなったらシャード番号を付ける（`STATUS#PENDING#3`）か日付でキーを分けてください。

### 3. TTL は無料の削除だが、即時ではない

関数は各注文に `expiresAt`（エポック**秒**）を書き込みます。DynamoDB は期限切れのアイテムを書き込みコストなしでバックグラウンド削除しますが、通常は数日以内であり、ちょうどその秒に消えるわけではありません。それまでは `Query` で返ってくるため、関数は `expiresAt > now` でフィルタしています（フィルタは読み取り後に適用されるので、除外されたアイテムも読み取りキャパシティを消費します）。

### 4. PITR と削除保護は環境ごとに変える

| パラメータ | dev | prd（例） |
| --- | --- | --- |
| `pointInTimeRecovery` / `recoveryPeriodInDays` | 有効 / 7 日 | 有効 / 35 日 |
| `deletionProtection` | `false` | `true` |
| `retainOnDelete`（DeletionPolicy） | `false`（Delete） | `true`（Retain） |
| `encryption` | `awsOwned` | `customerManaged` |
| `contributorInsights` | 有効（試すため） | 有効 |

- **PITR** は継続的なバックアップを保持し、期間内の任意の秒の状態を*新しい*テーブルに復元します。アプリケーションによる誤った書き込みや削除から守ります。
- **削除保護**はテーブルの設定で、無効にするまでコンソール・CLI・CloudFormation のいずれからも削除できません。`RemovalPolicy.RETAIN` は別のレイヤーで、スタック削除時に CloudFormation がテーブルを残します。本番では両方を使います。
- スタックの**終了保護**（`bin/` 内）はさらに別の、スタックに対するスイッチです。

### 5. 暗号化は「するかどうか」ではなく「どのキーか」

DynamoDB のテーブルはすべて保管時に暗号化されます。選ぶのは誰のキーを使うかです。

| モード | コスト | 可視性／制御 | 合成される `SSESpecification` |
| --- | --- | --- | --- |
| `awsOwned`（デフォルト） | 無料 | DynamoDB が所有するキー。キー使用は CloudTrail に出ない | `SSEEnabled: false`（これでも暗号化されています） |
| `awsManaged` | KMS リクエスト料金 | アカウント内の `aws/dynamodb` キー。キー使用が CloudTrail に出る | `SSEEnabled: true, SSEType: KMS` |
| `customerManaged` | KMS キー（月 約 1 USD）＋リクエスト料金 | キーポリシー・ローテーションを自分で管理し、キー無効化でアクセスを遮断できる | `SSEEnabled: true, SSEType: KMS` ＋ レプリカの `KMSMasterKeyId` |

キー管理者の分離、アクセスの取り消し、キー使用の監査などがポリシーで求められる場合にカスタマーマネージドキーを選びます。

### 6. 既定はオンデマンド、リクエストユニットの上限付き

オンデマンドはリクエスト単位の課金でキャパシティ計画が不要なため、新規・小規模・スパイクのあるワークロードに向きます。`maxReadRequestUnits` / `maxWriteRequestUnits` でスループットに上限を設けると、バグや負荷試験で料金が膨らむのを防げます（上限を超えたリクエストはスロットリングされます）。ここで設定する上限はテーブル本体のもので、`GSI1` には適用されません。安定して予測できるトラフィックにはプロビジョンド（`billing.mode: 'provisioned'`、このサンプルでは読み取り固定・書き込みオートスケーリング）の方が安くなります。

### 7. `grantReadWriteData()` と最小権限ポリシー

`grantReadWriteData()` は 1 行で済みますが、テーブル**と `index/*`** に対してすべてのデータプレーン操作（`GetItem`、`Scan`、`DeleteItem`、`BatchWriteItem` など）を許可します。デフォルトの `grantMode: 'fineGrained'` はコードが呼ぶ操作だけを許可します: テーブルへの `PutItem`、テーブルと `index/GSI1` への `Query` です。`grantMode` を切り替えて `cdk synth` で 2 つのポリシーを比較してみてください。

カスタマーマネージドキーの場合、手書きの DynamoDB ステートメントだけでは足りず、関数には KMS キーの権限も必要です。`grantReadWriteData()` は自動で追加しますが、fine-grained モードでは同じ KMS アクションを `kms:ViaService = dynamodb.<region>.amazonaws.com` 条件付きで追加し、キーを DynamoDB 経由でしか使えないようにしています。

### 8. TableV2 は `AWS::DynamoDB::GlobalTable` を出力する

`TableV2` はリージョンが 1 つでも常に `AWS::DynamoDB::GlobalTable` を合成します。PITR・削除保護・Contributor Insights・読み取り上限・KMS キー ARN といったレプリカ単位の設定はトップレベルではなく `Replicas[0]` の下に出ます。テンプレートを読むときやテストを書くときに注意してください。後からリージョンを追加するのは `replicas: [{ region: '...' }]` でテーブルの置き換えなしにできます（旧来の `Table` コンストラクトから `TableV2` への移行には別途移行作業が必要です）。

## ⚙️ パラメータ（`parameters/*.ts` → `dynamodb`）

| キー | 説明 |
| --- | --- |
| `billing` | `{ mode: 'onDemand', maxReadRequestUnits?, maxWriteRequestUnits? }` または `{ mode: 'provisioned', readCapacity, minWriteCapacity, maxWriteCapacity, targetWriteUtilizationPercent }` |
| `encryption` | `awsOwned` / `awsManaged` / `customerManaged` |
| `pointInTimeRecovery`, `recoveryPeriodInDays` | PITR の有効／無効と期間（1〜35 日） |
| `deletionProtection` | DynamoDB の削除保護 |
| `retainOnDelete` | スタック削除時にテーブル（とキー）を残す |
| `contributorInsights` | テーブルと GSI1 の CloudWatch Contributor Insights |
| `ttlAttributeName`, `orderTtlDays` | TTL 属性名と、サンプルが注文を保持する日数 |
| `grantMode` | `fineGrained` / `readWriteData` |
| `logRetentionDays` | 関数のログ保持期間 |

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/dynamodb-basics
export PROJECT=example ENV=dev
npm run synth
npm run stage:deploy:all

# 注文を 2 件書き込んで読み出す
FN=example-dev-orders-api
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"putOrder","customerId":"C001","status":"PENDING","total":1200}' /dev/stdout --profile $PROJECT-$ENV
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"putOrder","customerId":"C001","status":"SHIPPED","total":800}' /dev/stdout --profile $PROJECT-$ENV
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"listCustomerOrders","customerId":"C001"}' /dev/stdout --profile $PROJECT-$ENV
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"listOrdersByStatus","status":"PENDING"}' /dev/stdout --profile $PROJECT-$ENV

aws dynamodb describe-continuous-backups --table-name example-dev-orders --profile $PROJECT-$ENV
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| `putOrder` ×2、`listCustomerOrders` | 2件とも新しい順で返る |
| `listOrdersByStatus`（`PENDING`） | `PENDING` の注文だけが、射影した属性だけで返る（`status`、`createdAt`、`entityType` は含まれない） |
| 期限切れでまだ残っている項目 | 素の `Query` は3件、`listCustomerOrders` は有効な2件だけを返す |
| テーブルの設定 | PITR `ENABLED`（7日）、`expiresAt` の TTL、Contributor Insights `ENABLED`、オンデマンドの上限 100 / 100 |
| 関数のロール（IAM ポリシーシミュレーション） | `PutItem` と `Query` は許可、`Scan` と `DeleteItem` は拒否 |

- **オンデマンドの上限はテーブル本体だけに効きます。** `describe-table` では `GSI1` に上限がありません。インデックスへのクエリで料金が膨らむ可能性があるなら、インデックスにも上限を設定してください。
- **未確認**: TTL による実際の削除、ポイントインタイムリカバリからの復元、上限到達時のスロットリング、プロビジョンドモード。

## 🧪 テスト

```bash
npm test                 # ユニット + スナップショット + cdk-nag
npm run test:unit
npm run test:snapshot:update
```

cdk-nag テストは 4 つのバリエーション（デフォルト、カスタマーマネージドキー、`grantReadWriteData`、その両方）を検査します。抑制は、`grantReadWriteData()` が生成する `index/*` のワイルドカードと、テーブルキー 1 つに対する `kms:GenerateDataKey*` / `kms:ReEncrypt*` だけです。

## 💰 コスト（概算、ap-northeast-1）

あくまで概算です。[DynamoDB の料金](https://aws.amazon.com/dynamodb/pricing/)ページで確認してください。

| 項目 | サンプルを試す程度 | 備考 |
| --- | --- | --- |
| オンデマンドのリクエスト | 1 USD を大きく下回る | 読み取り／書き込みリクエストユニット 100 万単位で課金 |
| ストレージ | ほぼ 0 USD | GB 月単位。数件のアイテムは数 KB |
| PITR | ほぼ 0 USD | テーブルサイズの GB 月単位 |
| Contributor Insights | 数セント | イベント 100 万件単位。不要なら無効化 |
| カスタマーマネージド KMS キー（prd） | 月 約 1 USD | ＋リクエスト料金 |
| Lambda / CloudWatch Logs | ほぼ 0 USD | 数回の呼び出しなら無料利用枠内 |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

dev のパラメータではテーブルとロググループはスタックと一緒に削除されます。`deletionProtection: true` の場合は削除保護を無効にするまでスタック削除が失敗し、`retainOnDelete: true` の場合はテーブル（と KMS キー）が残るので手動で削除してください。

## 📚 参考資料

- [Best practices for designing and architecting with DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/best-practices.html)
- [Using Global Secondary Indexes in DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GSI.html)
- [Using time to live (TTL) in DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html)
- [Point-in-time recovery for DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery.html)
- [DynamoDB encryption at rest](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/EncryptionAtRest.html)
- [DynamoDB throughput capacity (on-demand and provisioned)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/capacity-mode.html)
- [aws-cdk-lib.aws_dynamodb.TableV2](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_dynamodb.TableV2.html)
