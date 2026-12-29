# Aurora Serverless v2 入門 — ゼロへのスケール、Data API、キャパシティアラーム

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-Aurora%20%7C%20RDS%20Data%20API%20%7C%20Lambda%20%7C%20CloudWatch-purple?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

## はじめに

このパターンは、Aurora PostgreSQL Serverless v2 を使い始めるための最小構成です。次のことを示します。

- ACU とは何か、`serverlessV2MinCapacity` / `serverlessV2MaxCapacity` が性能とコストをどう決めるか
- **ゼロへのスケール**（最小 0 ACU、自動一時停止）と、その代償である「一時停止後の最初のリクエストが再開を待つ」こと
- **RDS Data API**：**VPC の外**にある Lambda 関数が、IAM と Secrets Manager のシークレットで HTTPS 経由で SQL を実行する。ドライバー、セキュリティグループのルール、コネクションプールは不要
- Serverless v2 の 2 つのキャパシティメトリクス `ACUUtilization` と `ServerlessDatabaseCapacity` のアラーム
- 環境ごとの削除保護、バックアップ保持期間、オプションのリーダー

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
                         ┌──────────────────────────── AWS アカウント (ap-northeast-1) ──────────────────────────┐
                         │                                                                                        │
 aws lambda invoke ──▶   │  Lambda (Python、VPC の外)                                                             │
                         │    │  rds-data:ExecuteStatement (HTTPS、IAM)                                           │
                         │    ▼                                                                                   │
                         │  RDS Data API ──▶ Secrets Manager (マスターシークレット、自動生成)                     │
                         │    │                                                                                   │
                         │  ┌─┼──────────────────── VPC (隔離サブネットのみ、NAT なし) ─────────────────────┐     │
                         │  │ ▼                                                                             │     │
                         │  │  Aurora PostgreSQL 16.13 クラスター (ストレージ暗号化、IAM 認証、Data API 有効) │     │
                         │  │   ├─ ライター  db.serverless  0 – 2 ACU、10 分アイドルで一時停止               │     │
                         │  │   └─ リーダー  db.serverless  ティア 1、ライターに合わせてスケール (オプション) │     │
                         │  │  VPC フローログ (REJECT) ──▶ CloudWatch Logs                                  │     │
                         │  └───────────────────────────────────────────────────────────────────────────────┘     │
                         │                                                                                        │
                         │  CloudWatch アラーム: ACUUtilization > 80 %、ServerlessDatabaseCapacity >= 最大値       │
                         │    └──▶ SNS トピック (KMS カスタマーマネージドキー) ──▶ メール (オプション)            │
                         └────────────────────────────────────────────────────────────────────────────────────────┘
```

### 主なコンポーネント

| コンポーネント | リソース | 補足 |
| --- | --- | --- |
| ネットワーク | `PRIVATE_ISOLATED` サブネット（2 AZ）の `ec2.Vpc` | NAT ゲートウェイ、インターネットゲートウェイなし。拒否されたトラフィックのフローログ |
| データベース | `ClusterInstance.serverlessV2('Writer')` を持つ `rds.DatabaseCluster` | Aurora PostgreSQL 16.13、ストレージ暗号化、IAM データベース認証、Data API（`enableDataApi`） |
| リーダー（オプション） | `ClusterInstance.serverlessV2('Reader', { scaleWithWriter: true })` | 昇格ティア 1、フェイルオーバー先 |
| 認証情報 | `rds.Credentials.fromGeneratedSecret('dbadmin')` | パスワードは Secrets Manager で生成され、テンプレートには現れない |
| サンプルクライアント | `lambda.Function`（インライン Python 3.14） | Data API で読み取り専用の SQL を 1 本実行し、クラスターの再開中はリトライする |
| 監視 | `cloudwatch.Alarm` 2 個 → SNS | ACU 使用率と、キャパシティが上限に張り付いた状態 |

## 🎯 設計判断

### 1. ACU はサイズと料金の両方の単位

1 ACU（Aurora キャパシティユニット）は、約 2 GiB のメモリと、それに見合う CPU・ネットワークです。Serverless v2 のインスタンスは最小値と最大値の間を 0.5 ACU 刻みで動き、使った分を ACU 時間で支払います。つまり 2 つのパラメータの意味は次のとおりです。

- `maxCapacity` は各インスタンスの**性能とコストの上限**です。256 を超える値や 0.5 の倍数でない値は、aws-cdk-lib が synth 時に拒否します（`parameter validation by aws-cdk-lib` でテスト）。
- `minCapacity` は、インスタンスが動いている間は**常に支払う下限**であり、トラフィックが来たときにメモリ（バッファキャッシュ）に温まっている量でもあります。

### 2. ゼロへのスケールはトレードオフ

`minCapacity: 0` にすると、ユーザー接続のない状態が `autoPauseMinutes` 続いたあとにインスタンスが一時停止し、一時停止中はストレージ料金だけで ACU 料金はかかりません。代償は**再開の待ち時間**です。一時停止後の最初の接続や Data API 呼び出しが再開を始め、その完了を待つことになります（AWS のドキュメントでは約 15 秒、24 時間を超えて一時停止していた場合はもっと長くかかるとされています）。使う前に知っておくべきこと:

- 接続を開いたままにするもの（アプリケーションのコネクションプール、プロキシ、監視エージェント）があると、インスタンスは一時停止しません。ゼロへのスケールが向いているのは、開発・テスト用のクラスター、デモ、アイドル時間の長いバッチ的なワークロードです。
- クライアントが待ち時間に耐えられる必要があります。Data API では一時停止中のクラスターが `DatabaseResumingException` を返します。サンプル関数はバックオフしながら最大 60 秒リトライし、そのためにタイムアウトを 90 秒にしています。
- 自動一時停止には Aurora PostgreSQL 16.3 以降、15.7 以降、14.12 以降、13.15 以降が必要です。aws-cdk-lib は synth 時にこれを確認し、15.4 では `serverlessV2 auto-pause feature is not supported by aurora-postgresql 15.4` で失敗します（ユニットテスト）。
- 最初のリクエストでユーザーを待たせたくない本番環境では、`minCapacity: 0.5` 以上にします。その場合 `SecondsUntilAutoPause` は出力されません（ユニットテスト `min capacity 0.5 renders no auto-pause setting`）。

### 3. サンプルクライアントは直接接続ではなく Data API

| | RDS Data API | PostgreSQL への直接接続 |
| --- | --- | --- |
| クライアントの場所 | IAM の認証情報があればどこでも。この Lambda には **VPC 設定がない** | VPC 内（または VPC に接続された場所）。5432 へのセキュリティグループのルールが必要 |
| 認証 | クラスター ARN への IAM ポリシー + シークレットの読み取り権限 | シークレットのパスワード、または IAM データベース認証のトークン |
| 接続 | サービス側が管理。クライアントにプールは不要 | クライアントがプール（または RDS Proxy）を持つ |
| 向いている用途 | Lambda、スクリプト、ツールからの短い SQL | 高いリクエストレート、低レイテンシー、大きな結果セット、PostgreSQL プロトコルの機能（`COPY`、`LISTEN`、カーソル） |

Data API を使うと、ネットワークは単純（隔離サブネット、インバウンドなし）なまま、権限は IAM で管理できます。`cluster.grantDataApiAccess(fn)` は、このクラスター ARN に対する `rds-data:*` の SQL 実行系アクションと、マスターシークレットへの `GetSecretValue` / `DescribeSecret` だけを付与します。Data API にはリクエストとレスポンスのサイズ制限があるため、大量データの読み取りを移す前にドキュメントを確認してください。

### 4. 自動生成のシークレット、ローテーションは意図的に対象外

マスターパスワードは Secrets Manager で生成され（`Credentials.fromGeneratedSecret`）、クラスターにアタッチされ、Data API がそれを使います。ローテーションには、データベースと Secrets Manager の両方にネットワークで到達できるローテーション関数が必要で、これは [secrets-rotation-aurora](../secrets-rotation-aurora/) パターンのテーマです。そのため CDK Nag の `AwsSolutions-SMG4` はその理由で抑制しています。RDS 管理のマスターパスワード（`manageMasterUserPassword`）も選択肢ですが、切り替える前に、使っているクライアントが RDS 管理のシークレットで動くことを確認してください。

### 5. Serverless v2 のメトリクスでアラーム

- `ACUUtilization` は、使用中のキャパシティを最大キャパシティに対する割合で表したものです。3 × 5 分続けて 80 % を超える場合、最大 ACU がワークロードに対して低すぎる（またはクエリのチューニングが必要）ということです。
- `ServerlessDatabaseCapacity`（Maximum）が 15 分間 `maxCapacity` に達している場合、インスタンスはそれ以上大きくなれません。
- どちらも欠損データを「超過していない」として扱います。一時停止中のクラスターは想定どおりの状態で、障害ではありません。
- トピックは、CloudWatch が使えるようにキーポリシーを設定したカスタマーマネージドキーで暗号化しています（AWS マネージドの SNS キーで暗号化したトピックには CloudWatch アラームから発行できません）。また、`enforceSSL` が作るトピックポリシーに `cloudwatch.amazonaws.com` を許可するステートメントを明示的に追加しています。

### 6. 本番との違いはコードではなくパラメータ

| パラメータ | dev（デフォルト） | 本番の目安 |
| --- | --- | --- |
| `minCapacity` | 0（ゼロへのスケール） | 0.5 以上 |
| `withReader` | false | true（別 AZ のティア 1 リーダーがフェイルオーバー先） |
| `deletionProtection` | false（スタックと一緒に削除） | true（+ `RemovalPolicy.SNAPSHOT`：スタック削除時に最終スナップショット） |
| `backupRetentionDays` | 1 | 7 〜 35 |

CDK Nag のテストは両方のバリエーションで実行し、`AwsSolutions-RDS10`（削除保護）は dev のバリエーションでだけ抑制しています。

## ⚙️ パラメータ

`parameters/dev-params.ts` → `aurora`:

| 名前 | デフォルト | 説明 |
| --- | --- | --- |
| `vpcCidr` | `10.30.0.0/16` | VPC の CIDR |
| `maxAzs` | 2 | AZ 数（Aurora には 2 つ以上の AZ のサブネットが必要） |
| `databaseName` | `appdb` | クラスターに作成するデータベース |
| `minCapacity` | 0 | 最小 ACU（0 = 自動一時停止） |
| `maxCapacity` | 2 | インスタンスごとの最大 ACU |
| `autoPauseMinutes` | 10 | 一時停止までのアイドル時間（分、5 〜 1440）。`minCapacity` が 0 のときだけ使用 |
| `withReader` | false | 昇格ティア 1 の Serverless v2 リーダーを追加 |
| `backupRetentionDays` | 1 | 自動バックアップの保持期間 |
| `deletionProtection` | false | 削除保護と、スタック削除時のスナップショット |
| `acuUtilizationAlarmPercent` | 80 | ACU 使用率アラームのしきい値 |
| `notificationEmail` | （未設定） | アラームトピックを購読するメールアドレス |

## 💰 コスト

ap-northeast-1、Aurora Standard ストレージ構成での月額の概算です。**あくまで見積もりです**。最新の価格は Aurora の料金ページで確認してください。

| シナリオ | 計算（ACU 時間あたり約 $0.15） | USD/月 |
| --- | --- | --- |
| dev、ゼロへのスケール、1 日 2 時間ほど約 1 ACU で稼働 | 1 ACU × 2 時間 × 30 日 × $0.15 | 約 9 |
| 最小 0.5 ACU で常時稼働（ライターのみ） | 0.5 × 730 × $0.15 | 約 55 |
| 上記 + リーダー | 上の行の 2 倍 | 約 110 |
| ストレージ、I/O、Data API リクエスト | GB 月、100 万 I/O、100 万リクエストあたり | サンプルの規模ではわずか |
| KMS キー、アラーム 2 個 | $1 + 2 × $0.10 | 約 1.2 |

NAT ゲートウェイもインターフェイスエンドポイントも不要なので、ネットワークの固定費はありません。保持期間内でクラスターのサイズまでのバックアップストレージには追加料金はかかりません。

## 📋 前提条件

- Node.js と npm、AWS CLI、`<project>-<env>` という名前のプロファイル
- 対象リージョンで CDK のブートストラップが済んでいること

## 🚀 デプロイと動作確認

```bash
cd infrastructure
npm ci
cd workspaces/aurora-serverless-v2-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

サンプル関数で問い合わせます（一時停止後の最初の呼び出しは再開を待ちます。`attempts` と `elapsedMs` で分かります）。

```bash
aws lambda invoke --function-name ${PROJECT}-${ENV}-aurora-sv2-query \
  --profile ${PROJECT}-${ENV} /dev/stdout
```

スタックの出力を使って Data API を直接呼ぶこともできます。

```bash
aws rds-data execute-statement --profile ${PROJECT}-${ENV} \
  --resource-arn <ClusterArn> --secret-arn <SecretArn> \
  --database appdb --sql "select now()"
```

10 分間アイドルにしたあと、キャパシティが 0 になることを確認します。

```bash
aws cloudwatch get-metric-statistics --profile ${PROJECT}-${ENV} \
  --namespace AWS/RDS --metric-name ServerlessDatabaseCapacity \
  --dimensions Name=DBClusterIdentifier,Value=${PROJECT}-${ENV}-aurora-sv2 \
  --statistics Maximum --period 60 \
  --start-time $(date -u -d '-1 hour' +%FT%TZ) --end-time $(date -u +%FT%TZ)
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| サンプル関数（クラスター稼働中） | PostgreSQL 16.13。初回 1.5 秒、以降 12〜870 ms |
| 自動一時停止（`autoPauseMinutes: 10`） | `ServerlessDatabaseCapacity` は 1.5〜2 ACU のまま推移し、最後のクエリから約14分で 0 になる |
| 一時停止後の最初の呼び出し | 3回の試行、16秒で成功。次の呼び出しは 12 ms |
| 一時停止中のクラスターの状態 | `available`。状態には一時停止が表れず、容量のメトリクスでだけわかる |
| 一時停止中のアラーム | 2つとも `OK` のまま |
| デプロイ | 約8分 |

- **一時停止するまでは、アイドル中でも料金がかかります。** ほぼ負荷がなくても、この14分間は 1.5〜2 ACU を使っていました。短いアクセスが頻繁にあると、クエリの時間から想像するより高くなります。
- **未確認**: リーダー、`deletionProtection: true`、アラームの発報、24時間を超える一時停止からの再開時間。

## 🧪 テスト

```bash
npm test -w workspaces/aurora-serverless-v2-basics
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/aurora-serverless-v2.test.ts` | スケーリング設定（0 – 2 ACU、`SecondsUntilAutoPause: 600`）、暗号化 / Data API / IAM 認証、自動生成シークレット、隔離サブネット、環境ごとの削除ポリシー、オプションのリーダー、aws-cdk-lib による synth 時の検証、VPC 外の Lambda とその IAM の範囲、アラーム |
| `test/compliance/cdk-nag.test.ts` | dev のパラメータと本番相当のパラメータでの AwsSolutions |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

`deletionProtection: true` の場合は、先に削除保護を無効にしてください。クラスターは最終スナップショットを残すので、それは別途削除します。

## 📚 参考資料

- [Aurora Serverless v2](https://docs.aws.amazon.com/ja_jp/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.html)
- [自動一時停止と再開による 0 ACU へのスケーリング](https://docs.aws.amazon.com/ja_jp/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html)
- [RDS Data API の使用](https://docs.aws.amazon.com/ja_jp/AmazonRDS/latest/AuroraUserGuide/data-api.html)
- [Amazon Aurora の料金](https://aws.amazon.com/jp/rds/aurora/pricing/)
