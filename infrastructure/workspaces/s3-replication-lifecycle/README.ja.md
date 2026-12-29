# S3 レプリケーション + ライフサイクル — RTC・SSE-KMS・ストレージクラス階層化によるクロスリージョンコピー

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-S3%20%7C%20KMS%20%7C%20CloudWatch-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

東京（ap-northeast-1）のバージョニング有効な S3 バケットから、大阪（ap-northeast-3）のバケットへ全オブジェクトを **S3 Replication Time Control (RTC)**、**レプリケーションメトリクス**、**削除マーカーのレプリケーション** 付きで複製します。両バケットはそれぞれ別のカスタマー管理キーで **SSE-KMS** 暗号化し、バケットごとの **ライフサイクルルール** で安価なストレージクラスへの移行と古いバージョンの削除を行い、2 つの **CloudWatch アラーム** でレプリケーションを監視します。

このパターンで学べること:

- CDK `Bucket` のネイティブな `replicationRules` で、CloudFormation のオーバーライドなしにクロスリージョンレプリケーション (CRR) を設定する方法
- SSE-KMS オブジェクトを、別リージョンの別キーで暗号化されたバケットへ複製する方法
- リージョンの異なる 2 スタックを、クロスリージョン参照 **なし** でつなぐ方法
- バージョニング有効バケットに必要なライフサイクルルールと、移行の実際のコスト（最小保存期間、最小オブジェクトサイズ、リクエスト料金）
- `ReplicationLatency` と `OperationsFailedReplication` のアラーム

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
ap-northeast-1（Source スタック）                            ap-northeast-3（Destination スタック、先にデプロイ）
┌───────────────────────────────────────────┐               ┌───────────────────────────────────────────┐
│ S3 ソースバケット（バージョニング, SSE-KMS）│  CRR + RTC    │ S3 宛先バケット（バージョニング, SSE-KMS） │
│   キー: alias/<prj>-<env>-s3-source        │ ────────────> │   キー: alias/<prj>-<env>-s3-replica      │
│   ライフサイクル:                          │  削除マーカー │   ライフサイクル:                         │
│     現行      -> Intelligent-Tiering 30日  │  も複製       │     現行      -> Glacier IR 30日          │
│     非現行    -> Glacier IR 30日,          │               │     非現行    -> 120日で削除              │
│                  120日で削除（最新3世代保持）│             │     MPU中断 7日, 期限切れ削除マーカー     │
│     MPU中断 7日, 期限切れ削除マーカー      │               │   Object Lock（任意、既定はオフ）         │
│ IAM レプリケーションロール（最小権限）     │               └───────────────────────────────────────────┘
│ CloudWatch アラーム（AWS/S3）              │
│   ReplicationLatency > 900 秒（5分 x 2）   │
│   OperationsFailedReplication >= 1         │──> SNS トピック（KMS CMK） ──> メール（任意）
└───────────────────────────────────────────┘

エクスポートなしで共有: バケット名 <prj>-<env>-s3repl-{src,dst}-<account>-<region>、キーエイリアス alias/<prj>-<env>-s3-replica
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `ReplicationDestinationStack`（ap-northeast-3） | 固定エイリアス付きのレプリカ用 KMS キー、独自ライフサイクルと任意の Object Lock を持つ宛先バケット |
| `ReplicationSourceStack`（ap-northeast-1） | ソース用 KMS キー、レプリケーションルールとライフサイクルを持つソースバケット、レプリケーション用 IAM ロール |
| `ReplicationAlarmsConstruct` | SNS トピック（KMS CMK、TLS 必須）と 2 つのレプリケーションアラーム |
| `replicationNames()`（ステージ） | 両スタックが使うバケット名とキーエイリアスを組み立てる |

## 🎯 設計判断

### 1. CRR と SRR

| | クロスリージョンレプリケーション (CRR) | 同一リージョンレプリケーション (SRR) |
| --- | --- | --- |
| 用途 | リージョン障害への DR、別リージョンでのデータ保管、別リージョンの利用者向け低レイテンシ | ログ集約、アカウント間コピー（本番 → 監査）、同一リージョン内で所有者の異なるコピー |
| データ転送 | GB 単位のリージョン間転送料金 | リージョン間転送料金なし |
| RTC | 利用可 | 利用可 |

このパターンは DR が目的なので、東京から大阪への CRR です。SRR でも CDK のコードは同じで、宛先リージョンが変わるだけです。名前とアラームが 2 リージョン前提のため、同じリージョンを宛先に指定するとスタックがエラーにします。

### 2. 2 スタック構成、クロスリージョン参照なし

スタックが参照できるのは同じリージョンのリソースだけです。CDK の `crossRegionReferences: true` は、カスタムリソース経由で値を別リージョンの SSM パラメータへ書き込みます。これには Lambda 関数が追加され、参照されている間はエクスポート値を変更できないため宛先スタックの更新が難しくなり、デプロイ順序もカスタムリソースに依存します。

ソース側が必要とする値は **名前** だけなので、このパターンでは名前を決定的にしています。

- バケット名: `<project>-<env>-s3repl-{src|dst}-<account>-<region>`。`Aws.ACCOUNT_ID` は各スタックで `AWS::AccountId` に解決され、同じアカウントです。
- レプリカ用キー: 宛先スタックが `alias/<project>-<env>-s3-replica` というエイリアスを付け、ソース側のルールは DR リージョンの **エイリアス ARN** を `ReplicaKmsKeyID` に使います（S3 はここでキー ARN とエイリアス ARN のどちらも受け付けます）。

ステージはスタック依存関係を追加し、宛先を先にデプロイします。S3 はレプリケーション設定の書き込み時に、宛先バケットが存在しバージョニング有効であることを確認するためです。既存のキーを使う場合は `replicaKmsKeyArn` を指定すると、エイリアスは使われません。

### 3. 独自のレプリケーションロール（`Alias.fromAliasName` を使わない理由）

`replicationRole` を省略すると、`Bucket` がレプリケーションロールを作って権限を付与します。エイリアス ARN でインポートしたキーでは、その付与は IAM の `Resource` に **エイリアス ARN** を入れますが、IAM は KMS の呼び出しを **キー ARN** で評価するため、この付与は一致しません。`kms.Alias.fromAliasName()` もリージョンをまたぐと使えません。`keyArn` はインポートしたスタックのリージョン（ここでは ap-northeast-1）で組み立てられ、キーのリージョンにはならないためです。

そこでソーススタックは独自のロールを渡し、ステートメントを明示的に書いています。

| ステートメント | アクション | 範囲 |
| --- | --- | --- |
| ソースバケット | `s3:GetReplicationConfiguration`, `s3:ListBucket` | ソースバケット |
| ソースのバージョン | `s3:GetObjectVersionForReplication`, `s3:GetObjectVersionAcl`, `s3:GetObjectVersionTagging`（Object Lock 時は `s3:GetObjectRetention`, `s3:GetObjectLegalHold` も） | ソースのオブジェクト |
| 宛先 | `s3:ReplicateObject`, `s3:ReplicateDelete`, `s3:ReplicateTags` | 宛先のオブジェクト |
| 復号 | `kms:Decrypt` | ソースキー、ap-northeast-1 の S3 経由、暗号化コンテキスト = ソースバケット |
| レプリカの暗号化 | `kms:Encrypt`, `kms:GenerateDataKey` | ap-northeast-3 の `key/*` を `kms:ResourceAliases = alias/<prj>-<env>-s3-replica` で限定、ap-northeast-3 の S3 経由、暗号化コンテキスト = 宛先バケット |

暗号化コンテキストの条件はバケット ARN と `bucket/*` の両方を許可しています。S3 バケットキー有効時はコンテキストがバケット ARN、無効時はオブジェクト ARN になるためです。

### 4. レプリケーションルールの設定

- **`sseKmsEncryptedObjects: true`**: これがないと S3 は SSE-KMS オブジェクトをすべてスキップします。このパターンでは全オブジェクトが該当します。
- **RTC**（`enableReplicationTimeControl`）: S3 はオブジェクトの 99.99% を 15 分以内に複製し、15 分のイベントしきい値付きでレプリケーションメトリクスを発行します。CDK は `metrics` なしの RTC を拒否するため、ルールでは常にメトリクスを有効にしています。RTC オフでもメトリクスはイベントしきい値なしで有効のままです。
- **削除マーカーのレプリケーション**: ソースでの単純な `DELETE` が複製先でもオブジェクトを隠すので、DR リージョンの読み手にも同じ状態が見えます。**特定バージョンの削除** は複製されないため、悪意や誤操作による完全削除から複製先は守られます。ライフサイクルの有効期限切れで作られた削除マーカーも複製されません。CDK はタグフィルターと削除マーカーのレプリケーションの併用を拒否するため、ルールにタグフィルターはありません。
- **既存オブジェクトは複製されません。** ルール作成前にアップロードされたオブジェクトには S3 バッチレプリケーションが必要です。

### 5. ライフサイクルルールと移行のコスト

ライフサイクルのアクションは **複製されない** ため、バケットごとにルールを持たせています。

| バケット | ルール | 理由 |
| --- | --- | --- |
| ソース | 現行 → 30 日後に Intelligent-Tiering | アクセスパターンが不明。Intelligent-Tiering は取り出し料金なしで階層間を移動し、最小保存期間もない |
| ソース | 非現行 → 30 日後に Glacier Instant Retrieval、120 日後に削除、最新 3 世代は保持 | 古いバージョンはほぼ読まれないが、ミリ秒で復元できる必要がある |
| 両方 | 未完了のマルチパートアップロードを 7 日で中断 | 失敗したアップロードのパーツは課金されるがオブジェクト一覧に出ない |
| 両方 | 期限切れの削除マーカーを削除 | 背後のバージョンがすべて期限切れになると削除マーカーだけが残り、`LIST` が遅くなる |
| 宛先 | 現行 → 30 日後に Glacier Instant Retrieval、非現行は 120 日後に削除 | レプリカは DR 時にしか読まれない |

`ExpiredObjectDeleteMarker` は現行バージョンの有効期限と同じルールに書けないため、クリーンアップはルールを分けています。

数値を変える前に確認すべきコストの要点:

- **最小保存期間**: Glacier Instant Retrieval は最低 90 日、Standard-IA は 30 日、Glacier Flexible Retrieval は 90 日、Deep Archive は 180 日分課金されます。それより早く削除・上書きしても残り期間分が請求されます。ここでは非現行バージョンは Glacier IR に最低 90 日（30 → 120 日）いるので二重に課金されません。
- **最小オブジェクトサイズ**: Standard-IA と Glacier IR は 1 オブジェクトあたり最低 128 KB で課金され、既定ではライフサイクルは 128 KB 未満のオブジェクトを移行しません。Intelligent-Tiering は 128 KB 未満のオブジェクトを監視・階層化しません。
- **移行リクエストは 1,000 オブジェクト単位で課金されます。** 小さなオブジェクトが数百万あると、移行の費用が節約額を上回ることがあります。
- **Intelligent-Tiering** は 1,000 オブジェクトあたりの少額の監視料金がかかります。

### 6. Object Lock（任意、既定はオフ）

`replicaObjectLock` を指定すると **宛先** バケットで Object Lock と既定の保持期間が有効になり、保持期間が終わるまで DR コピーを削除できなくなります（`GOVERNANCE` は `s3:BypassGovernanceRetention` で解除可能、`COMPLIANCE` は誰も解除できません）。レプリケーションロールには `s3:GetObjectRetention` と `s3:GetObjectLegalHold` も付きます。非現行バージョンの有効期限は、保持期間中のロックされたバージョンを削除できません。ロックされたオブジェクトはどのみち削除できないため、destroy 時に宛先バケットは保持されます（自動削除なし）。

### 7. アラーム

レプリケーションメトリクスは **ソース** リージョンの `AWS/S3` 名前空間に、`SourceBucket`、`DestinationBucket`、`RuleId` のディメンションで発行されるため、アラームはソーススタックに置いています。

| アラーム | メトリクス | 既定値 |
| --- | --- | --- |
| `<prj>-<env>-s3-replication-latency` | `ReplicationLatency`（Maximum, 5 分） | 900 秒超が 2 期間（RTC の目標） |
| `<prj>-<env>-s3-replication-failed-operations` | `OperationsFailedReplication`（Sum, 5 分） | 1 以上 |

メトリクスは複製対象があるときだけ発行されるため、欠損データは「しきい値を超えていない」として扱います。失敗したオペレーションは、たいていロール、レプリカ用キー、宛先バケットポリシーのどれかが原因です。

## ⚙️ パラメータ

`parameters/dev-params.ts` → `s3ReplicationLifecycle`:

| パラメータ | 既定値 | 説明 |
| --- | --- | --- |
| `destinationRegion` | `ap-northeast-3` | DR リージョン（ソースと別リージョン） |
| `enableReplicationTimeControl` | `true` | S3 RTC（GB 単位の追加料金） |
| `replicateDeleteMarkers` | `true` | 削除マーカーのレプリケーション |
| `replicaKmsKeyArn` | 未設定 | エイリアスの代わりに DR リージョンの既存キーを使う |
| `sourceLifecycle.*` | 30 / 30 / 120 / 3 / 7 | Intelligent-Tiering 日数、非現行 Glacier IR 日数、非現行の削除日数、保持する非現行世代数、MPU 中断日数 |
| `destinationLifecycle.*` | 30 / 120 / 7 | Glacier IR 日数、非現行の削除日数、MPU 中断日数 |
| `replicaObjectLock` | 未設定（オフ） | `{ mode: 'GOVERNANCE' \| 'COMPLIANCE', retentionDays }` |
| `alarms.*` | 900 / 2 / 1 | レイテンシしきい値（秒）、レイテンシ評価期間数、失敗オペレーションしきい値 |
| `notificationEmail` | 未設定 | アラームトピックに登録するメールアドレス |

`bin/s3-replication-lifecycle.ts` では `isAutoDeleteObject = true` です（サンプルのため、destroy 時に両バケットと全バージョンを削除）。実データでは `false` にしてください。

## 🚀 デプロイと動作確認

```bash
cd infrastructure/workspaces/s3-replication-lifecycle
export PROJECT=example ENV=dev
# 両リージョンを一度だけブートストラップ
npx cdk bootstrap aws://<account>/ap-northeast-1 aws://<account>/ap-northeast-3 --profile ${PROJECT}-${ENV}
npm run stage:deploy:all   # 大阪スタック → 東京スタックの順にデプロイ

# オブジェクトを置いてレプリケーション状態を確認
SRC=example-dev-s3repl-src-<account>-ap-northeast-1
DST=example-dev-s3repl-dst-<account>-ap-northeast-3
echo hello > hello.txt
aws s3 cp hello.txt s3://$SRC/hello.txt --profile ${PROJECT}-${ENV}
aws s3api head-object --bucket $SRC --key hello.txt --query ReplicationStatus --profile ${PROJECT}-${ENV}   # PENDING -> COMPLETED
aws s3api head-object --bucket $DST --key hello.txt --region ap-northeast-3 \
  --query '{status:ReplicationStatus,sse:ServerSideEncryption,key:SSEKMSKeyId}' --profile ${PROJECT}-${ENV}  # REPLICA, aws:kms, レプリカ用キー

# 削除マーカーのレプリケーション
aws s3 rm s3://$SRC/hello.txt --profile ${PROJECT}-${ENV}
aws s3api list-object-versions --bucket $DST --prefix hello.txt --region ap-northeast-3 --profile ${PROJECT}-${ENV}
```

アカウントなしで実行できるテスト:

```bash
npm test                 # ユニット + スナップショット + cdk-nag
npx cdk synth '**' -c project=example -c env=dev
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| 小さいオブジェクトのレプリケーション | 23秒で `COMPLETED` |
| レプリカ | `REPLICA`、大阪のキーによる `aws:kms`、S3 バケットキー有効 |
| ソースでの `DELETE` | 24秒で削除マーカーがレプリカに届く。オブジェクトのバージョンは残る |
| ソースでのバージョンの完全削除 | 40秒後もレプリカにバージョンが残っている |
| スタックの削除 | 両リージョンのバケットが空になり、削除される |

- **ルールが1つでも S3 は `Priority` を要求します。** CDK はルールが1つのときに省略するため、バケットの作成が `Priority must be specified for this version of Cross Region Replication configuration schema` で失敗します。ルールに `priority: 1` を設定しています。
- **未確認**: ライフサイクルによる移行、Object Lock、2つのアラームの発報、大きいオブジェクトや大量のオブジェクトのレプリケーション。

## 💰 コスト概算（概算、月額、ap-northeast-1 / ap-northeast-3）

あくまで概算です。最新の価格は S3、KMS、CloudWatch の料金ページで確認してください。

| 項目 | 概算 |
| --- | --- |
| KMS カスタマー管理キー（ソース、レプリカ、アラームトピック） | 約 3 USD（1 キー 1 USD）+ リクエスト（S3 バケットキーで少額） |
| CloudWatch アラーム（標準 2 個） | 約 0.20 USD |
| レプリケーションメトリクス | CloudWatch カスタムメトリクスと同様に課金 |
| S3 RTC | 複製した GB 単位（約 0.015 USD/GB） |
| 東京 → 大阪のリージョン間データ転送 | 複製した GB 単位 |
| ストレージ | データ量の 2 倍（ソース + レプリカ）、ライフサイクル移行で削減 |

数 GB のテストデータなら月数 USD 程度で、大半は KMS キーです。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

`isAutoDeleteObject = true` の場合、両バケットは全バージョンを空にしてから削除されます。Object Lock が有効なら宛先バケットは残るので、全オブジェクトの保持期間が終わってから削除してください。KMS キーは削除予定（7〜30 日の待機期間）になります。

## 📚 参考資料

- [Replicating objects within and across Regions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication.html)
- [Meeting compliance requirements with S3 Replication Time Control](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication-time-control.html)
- [Replicating encrypted objects (SSE-S3, SSE-KMS, DSSE-KMS, SSE-C)](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication-config-for-kms-objects.html)
- [Replicating delete markers between buckets](https://docs.aws.amazon.com/AmazonS3/latest/userguide/delete-marker-replication.html)
- [Monitoring progress with replication metrics](https://docs.aws.amazon.com/AmazonS3/latest/userguide/repl-metrics.html)
- [Managing the lifecycle of objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html)
- [Transitioning objects using Amazon S3 Lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-transition-general-considerations.html)
- [Locking objects with Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html)
