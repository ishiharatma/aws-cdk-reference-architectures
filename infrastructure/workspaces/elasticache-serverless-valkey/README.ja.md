# ElastiCache Serverless for Valkey — 使用量上限、IAM 認証、キャッシュアサイド

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-ElastiCache%20Serverless%20%7C%20Valkey%20%7C%20Lambda%20%7C%20KMS%20%7C%20CloudWatch-purple?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

## はじめに

本番を意識した小さな ElastiCache Serverless for Valkey 構成で、次の点を示します。

- **サーバーレスとノードベース**の違い：ノードタイプ・シャード・レプリカのサイジングが不要で、保存データ量（GB 時間）とリクエスト（ECPU）に課金
- データ容量と秒間 ECPU の**使用量上限**（`CacheUsageLimits`）をコストの天井にし、上限に**達する前に**アラーム
- **カスタマー管理 KMS キー**による保管時の暗号化。サーバーレスキャッシュでは転送時の TLS は常に有効
- **IAM 認証による RBAC**：ユーザーグループに `default` ユーザーを入れず、アプリケーションユーザーはパスワードなしで IAM ロールが署名した SigV4 トークンで接続
- 6379 を**コンシューマー SG からのみ**許可するセキュリティグループ。NAT ゲートウェイなしの isolated サブネット
- VPC 内の Lambda 関数による**キャッシュアサイド**

aws-cdk-lib 2.276 には ElastiCache の L2 コンストラクトがないため、L1 の `CfnServerlessCache`、`CfnUser`、`CfnUserGroup` を直接使っています。

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
┌──────────────────────────────── AWS アカウント (ap-northeast-1) ──────────────────────────────┐
│                                                                                                │
│  ┌──────────────────────── VPC（2〜3 AZ の isolated サブネット、NAT なし） ─────────────────┐  │
│  │                                                                                           │  │
│  │  Lambda (Python, コンシューマー SG)          ElastiCache Serverless for Valkey (キャッシュ SG) │
│  │    1. IAM トークンをローカルで署名 (SigV4) ──TLS 6379──▶ プライマリエンドポイント (リーダー: 6380) │
│  │    2. AUTH app-user <token>                     ユーザーグループ: app-user (iam)、default なし  │
│  │    3. GET app:<id> → ミス → SET EX 300          使用量上限: データ GB / 秒間 ECPU           │  │
│  │                                                 保管時 KMS CMK、日次スナップショット        │  │
│  └───────────────────────────────────────────────────────────────────────────────────────────┘  │
│                                                                                                │
│  CloudWatch アラーム: BytesUsedForCache / ElastiCacheProcessingUnits / ThrottledCmds           │
│        └──▶ SNS トピック（KMS CMK、TLS のみ） ──▶ メール（任意）                               │
└────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 主なコンポーネント

| コンポーネント | リソース | 役割 |
|---|---|---|
| VPC | `AWS::EC2::VPC`（isolated サブネットのみ）+ REJECT フローログ | キャッシュとコンシューマーのプライベートネットワーク |
| キャッシュ | `AWS::ElastiCache::ServerlessCache`（`engine: valkey`、メジャーバージョン 8） | 使用量上限・CMK・スナップショット付きのキャッシュ |
| ユーザー | `AWS::ElastiCache::User`、`AWS::ElastiCache::UserGroup` | IAM 認証のアプリケーションユーザー（`default` なし） |
| キー | `AWS::KMS::Key`（ローテーション有効） | キャッシュのデータとスナップショットを暗号化 |
| セキュリティグループ | キャッシュ SG、コンシューマー SG | 6379 はコンシューマー SG からのみ。コンシューマーは 6379 にだけ接続可 |
| コンシューマー | `AWS::Lambda::Function`（Python 3.15、VPC 内） | クライアントライブラリなしのキャッシュアサイドのサンプル |
| アラーム | `AWS::CloudWatch::Alarm` × 3 + 暗号化 SNS トピック | 上限付近のストレージ・ECPU、スロットリングされたコマンド |

## 🎯 設計判断

### 1. サーバーレスか、ノードベースか

| | サーバーレス | ノードベース（クラスター） |
|---|---|---|
| サイジング | 不要。容量とスループットが自動でスケール | ノードタイプ、シャード数、レプリカを選ぶ |
| 高可用性 | 組み込み。データは複数 AZ に複製 | レプリカと Multi-AZ を自分で構成 |
| 課金 | 保存データ（GB 時間）+ ECPU | 使っていなくてもノード時間 |
| 最低コスト | Valkey は課金される最小データ量が小さい | 最小ノードを 24 時間稼働 |
| 設定の自由度 | 少ない（上限、スナップショット、ユーザー） | パラメータグループ、メンテナンスウィンドウ、データ階層化など |

負荷がスパイク的・未知のとき、ノードのサイジングをしたくないときはサーバーレス。負荷が安定して高い（リザーブドノードの方が安くなる）とき、サーバーレスにない設定が必要なときはノードベースを選びます。

### 2. ECPU：リクエストの課金単位

ElastiCache Processing Unit（ECPU）はコマンドごとに、vCPU 時間と転送データ量に応じて消費されます。約 1 KB までの単純な GET/SET でおよそ 1 ECPU、大きな値や重いコマンドはそれ以上です。ストレージは平均保存データ量の GB 時間で課金されます。`ElastiCacheProcessingUnits` メトリクスは期間あたりの件数なので、`maxEcpuPerSecond` の上限は 1 分間合計で `maxEcpuPerSecond × 60` に相当します。アラームの閾値はこの計算で求めています。

### 3. 使用量上限はコストの天井 — その手前でアラーム

上限がないとサーバーレスキャッシュはスケールし続け、請求額も増え続けます。`cacheUsageLimits.dataStorage.maximum` と `cacheUsageLimits.ecpuPerSecond.maximum` でこれを止めますが、上限に達するとキャッシュは**キーの追い出し／書き込み拒否**（ストレージ）や**スロットリング**（ECPU）を行います。アラームは上限の `storageAlarmPercent` / `ecpuAlarmPercent`（既定 80%）と `ThrottledCmds > 0` で発報し、クライアントが気づく前に上限を引き上げられるようにします。

### 4. パスワードではなく IAM 認証

アプリケーションユーザーは `AuthenticationMode: { Type: iam }` です。パスワードは Lambda ロールの認証情報で SigV4 署名した `connect` リクエスト（有効 15 分、`AUTH` で 1 回使用）です。保管・ローテーションするシークレットはありません。必要な条件（すべて本パターンで設定済み）：

- ユーザー ID とユーザー名が同一
- ロールにサーバーレスキャッシュの ARN とユーザーの ARN の**両方**に対する `elasticache:Connect`
- サーバーレスキャッシュ向けトークンには `ResourceType=ServerlessCache` を含める
- IAM 認証の接続は 12 時間で切断されるため、長時間接続するクライアントは新しいトークンで再接続が必要

`AUTH` なしのクライアントは `default` ユーザーとして扱われます。Valkey のユーザーグループに `default` は不要なので（Redis OSS では必須）、入れていません。名前付きユーザーなしではコマンドを実行できません。無効化した `default` を CloudFormation で追加することはできません。Valkey のユーザーでは `NoPasswordRequired` が拒否されます（`No-password-required is not allowed for a user with engine Valkey`）。アプリケーションユーザーは `appKeyPattern`（`~app:*`）に一致するキーと、read/write/connection のコマンドだけを使えます（`-@all +@read +@write +@connection`）。

### 5. ネットワーク：キャッシュに届くのはコンシューマーだけ

両方のセキュリティグループを `allowAllOutbound: false` で作成しています。キャッシュ SG はコンシューマー SG からの TCP 6379 のみ許可し、コンシューマー SG はキャッシュ SG への 6379 だけを開けます。IAM トークンは botocore でローカル署名するため、STS や ElastiCache の API エンドポイントは不要で、Lambda には他の経路が要りません。リーダーエンドポイント（ポート 6380、`READONLY`）は使っていないので、使う場合は 6380 のルールを追加してください。

### 6. 独自ロールの VPC Lambda には ENI 権限が必要

`role` を明示的に渡すと、`vpc` 付きの `lambda.Function` は `AWSLambdaVPCAccessExecutionRole` を付与**しません**（自動作成したロールにだけ付与します）。スタックでは ENI 操作をインラインステートメントで追加しています（ユニットテストで確認）。これがないと、Lambda がネットワークインターフェイスを作る段階でデプロイが失敗します。

### 7. サンプルはあえてクライアントライブラリなし

Lambda の Python ランタイムには Valkey クライアントが含まれず、インラインコードではバンドルもできません。ハンドラーは TLS ソケット上で必要最小限の RESP（`AUTH`、`GET`、`SET … EX`）だけを実装し、キャッシュアサイドの流れを示します。実際のアプリケーションでは valkey-glide や redis-py などのクライアントをレイヤーやバンドルで含め、呼び出し間で接続を再利用し、トークンを期限前に更新してください。

### 8. キャッシュアサイド

1. `GET app:<id>` — ヒットすればその値を返す
2. ミスなら正のデータソースから読み込み（ここでは模擬）、`SET app:<id> <value> EX 300`
3. TTL で古さとストレージの両方を抑える。古さが問題になる場合はデータソースへの書き込み時に `DEL` で無効化

## ⚙️ パラメータ

`parameters/dev-params.ts`（`valkey`）で設定します。

| パラメータ | dev の値 | 説明 |
|---|---|---|
| `vpcCidr` | `10.40.0.0/16` | VPC CIDR |
| `maxAzs` | `2` | 2 または 3 AZ（検証あり） |
| `majorEngineVersion` | `'8'` | Valkey のメジャーバージョン |
| `maxDataStorageGb` | `1` | データ容量の上限、1〜5000 GB（検証あり） |
| `maxEcpuPerSecond` | `5000` | 秒間 ECPU の上限、1000〜15,000,000（検証あり） |
| `snapshotRetentionDays` | `1` | 0 で自動スナップショット無効、最大 35 |
| `dailySnapshotTime` | `'18:00'` | UTC（JST 03:00） |
| `appUserName` | `'app-user'` | IAM 認証ユーザー（ユーザー ID = ユーザー名） |
| `appKeyPattern` | `'app:*'` | ユーザーがアクセスできるキー。プレフィックスを Lambda に渡す |
| `storageAlarmPercent` / `ecpuAlarmPercent` | `80` / `80` | 上限に対するアラーム閾値（%） |
| `retainOnDelete` | `false` | `true` でスタック削除時にキャッシュ・キー・ログを保持 |
| `notificationEmail` | （未設定） | アラーム通知メール（任意） |

## 💰 コスト

dev パラメータ・ごく軽いトラフィックでの月額の**概算**です。以下の単価は執筆時点の us-east-1 の Valkey の公表価格で、ap-northeast-1 はやや高いため、デプロイ前に[料金ページ](https://aws.amazon.com/elasticache/pricing/)を確認してください。

| 項目 | 前提 | 月額 |
|---|---|---|
| データストレージ | Valkey の課金最小量（100 MB）× 730 時間 × 約 $0.084/GB 時間 | 約 $6 |
| ECPU | 100 万リクエスト × 100 万 ECPU あたり約 $0.0023 | $0.01 未満 |
| スナップショット保存 | 小さなキャッシュの 1 日分 | $0.10 未満 |
| KMS | カスタマー管理キー 2 個 | 約 $2 |
| Lambda、CloudWatch アラーム、ログ | 軽い利用 | 約 $0.30 |
| **合計** | | **約 $8〜10（東京リージョンはやや高め）** |

使用量上限が最悪ケースを抑えます。`maxDataStorageGb: 1` なら、ストレージ分は約 1 GB × 730 時間 × GB 時間単価を超えません。

## 📋 前提条件

- Node.js 22 以上とリポジトリの依存関係（`infrastructure/` で `npm ci`）
- CDK ブートストラップ済みの AWS アカウントと AWS CLI プロファイル `${PROJECT}-${ENV}`

## 🚀 デプロイと動作確認

```bash
cd infrastructure/workspaces/elasticache-serverless-valkey
export PROJECT=example ENV=dev
npm run synth
npm run stage:deploy:all

# 2 回呼び出す：1 回目はミス（SET）、2 回目はヒット（GET）
FN=$(aws cloudformation describe-stacks --stack-name ${PROJECT}-${ENV}-elasticache-serverless-valkey \
  --query "Stacks[0].Outputs[?OutputKey=='ConsumerFunctionName'].OutputValue" --output text --profile ${PROJECT}-${ENV})
aws lambda invoke --function-name "$FN" --payload '{"id":"42"}' --cli-binary-format raw-in-base64-out out.json --profile ${PROJECT}-${ENV} && cat out.json
aws lambda invoke --function-name "$FN" --payload '{"id":"42"}' --cli-binary-format raw-in-base64-out out.json --profile ${PROJECT}-${ENV} && cat out.json
```

期待結果は `"hit": false` の次に `"hit": true` です。`AUTH` エラーは多くの場合、`elasticache:Connect` 権限かユーザー ID／ユーザー名の組み合わせの誤りです。

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| 同じ ID で4回呼び出し | 1回目は `hit: false`、以降は `hit: true`。ミスは `SET` 込みで 141 ms、ヒットは約 10 ms（TLS と `AUTH` を除く） |
| 呼び出し全体 | 課金時間は初回 1,155 ms、以降は約 275 ms。このサンプルは毎回 TLS 接続とトークンの署名を行うため |
| `AUTH` なしのコマンド | `PING` も含めて `NOAUTH Authentication required` |
| `app-user` で `app:*` 以外のキー | `NOPERM No permissions to access a key` |
| `app-user` で `FLUSHALL` | `NOPERM`。データは消えない |
| キャッシュ | Valkey 8.1、上限 1 GB と毎秒 5,000 ECPU、3つのアラームは `OK` |
| デプロイ | 約6分 |

- **接続は再利用してください。** ヒット時の時間の大半は、キャッシュではなく TLS ハンドシェイクと `AUTH` にかかっています。実際のクライアントでは、呼び出しをまたいで接続を保持します。
- **未確認**: アラームと使用量上限での動作、スナップショットの復元、IAM ユーザーの12時間の接続制限。

## 🧪 テスト

```bash
npm test                  # すべて
npm run test:unit         # キャッシュ、ユーザー、セキュリティグループ、関数、アラーム
npm run test:snapshot     # テンプレートのスナップショット
npm run test:compliance   # CDK Nag AwsSolutions（既定と本番相当のパラメータ）
```

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

`retainOnDelete: true` の場合、キャッシュ・CMK・ロググループは残ります。不要になったら手動で削除してください。

## 📚 参考資料

- [AWS::ElastiCache::ServerlessCache](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-elasticache-serverlesscache.html)
- [AWS::ElastiCache::User](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-elasticache-user.html)
- [IAM による認証（ElastiCache）](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/auth-iam.html)
- [Amazon ElastiCache の料金](https://aws.amazon.com/elasticache/pricing/)
