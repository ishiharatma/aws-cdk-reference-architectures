# SSM-SESSION-LOGS-MULTI-ACCOUNT — 全アカウントのSession Managerログを Log Archive アカウントに集約

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **デプロイ未検証です。** テスト、cdk-nag、`cdk validate`（オフライン）、cfn-lint は通過していますが、実際の AWS Organizations 環境へはまだデプロイしていません。

## はじめに

Session Manager のログは、セッションを実行したアカウントに出力されます。このパターンは、AWS Organizations 配下の全アカウントのログを Log Archive アカウントに集約します。経路は Amazon S3、CloudWatch Logs、またはその両方です。

[DevelopersIO の記事](https://dev.classmethod.jp/articles/ssm-session-manager-logs-multi-account/)の設計（Terraform と CloudFormation）を CDK で実装したものです。

このアーキテクチャで示す内容:

- CDK スタックから生成したテンプレートを使い、サービスマネージド型 StackSet で Session Manager の設定を全アカウントへ配布する方法
- 組織全体に許可しつつ、各アカウントの書き込みを自分のプレフィックスに限定するバケットポリシー
- 委任管理者を使った CloudWatch Logs の一元化と、構成要素を作る順序
- 1つの CDK アプリから2つのアカウントへのデプロイ

## 📑 目次

- [アーキテクチャ概要](#アーキテクチャ概要)
- [設計判断とベストプラクティス](#設計判断とベストプラクティス)
- [コスト最適化](#コスト最適化)
- [セキュリティに関する考慮事項](#セキュリティに関する考慮事項)
- [前提条件](#前提条件)
- [デプロイ手順](#デプロイ手順)
- [テスト戦略](#テスト戦略)
- [カスタマイズ](#カスタマイズ)
- [トラブルシューティング](#トラブルシューティング)
- [参考資料](#参考資料)

## アーキテクチャ概要

![アーキテクチャ図](overview.drawio.svg)

### 主要コンポーネント

| スタック | アカウント | リソース |
| --- | --- | --- |
| `OrganizationSetup` | 管理アカウント | サービスリンクロール `AWSServiceRoleForObservabilityAdmin`（CloudWatch Logs 方式のみ） |
| `LogArchive` | Log Archive | S3 バケットとそのアクセスログ用バケット、集約先ロググループ、一元化ルール、サービスリンクロール `AWSServiceRoleForObservabilityAdmin_LogsCentralization` |
| `Distribution` | 管理アカウント | StackSet |
| StackSet のスタックインスタンス | 各メンバーアカウントの各リージョン | 設定ドキュメント `SSM-SessionManagerRunShell`、ロググループ `/ssm/session-logs`、インスタンスロール用の管理ポリシー |

ログを送るのはインスタンス上の SSM Agent で、使われるのは**インスタンスロール**の権限です。セッションを開始したユーザーや Systems Manager サービスが書き込むわけではありません。

### アーキテクチャの特性

| 特性 | 値 | 理由 |
| --- | --- | --- |
| 可用性 | リージョン単位のマネージドサービス | 運用するサーバーがない |
| スケーラビリティ | 新しいアカウントも自動で対象になる | 対象 OU に対する StackSet の自動デプロイ |
| セキュリティ | ログを発生元アカウントの外に置く | メンバーアカウントの管理者は集約先のログを変更できない |
| コスト | 従量課金 | [コスト最適化](#コスト最適化)を参照 |

## 設計判断とベストプラクティス

### 1. S3、CloudWatch Logs、または両方

| | S3（`s3`） | CloudWatch Logs（`cloudWatchLogs`） |
| --- | --- | --- |
| 経路 | Agent が Log Archive アカウントへ直接アップロード | Agent が自アカウントに書き込み、一元化ルールが複製 |
| タイミング | セッション終了時 | セッション中にストリーミング |
| 検索 | Athena またはダウンロード | Logs Insights、メトリクスフィルター |
| メンバーアカウント側のコピー | なし | あり（既定は90日） |
| 組織側の準備 | なし | 信頼されたアクセス、委任管理者、サービスリンクロール2つ |
| 料金（東京） | $0.025/GB・月 | 取り込み $0.76/GB、保存 $0.033/GB・月（両アカウント） |

安価な長期保管なら S3、検索や通知が必要なら CloudWatch Logs を選びます。`dev-params.ts` では両方が有効です。片方だけ使う場合は、もう一方のブロックを削除します。

### 2. 設定の配布に StackSet を使う

**決定**: 通常の CDK スタック（`MemberAccountStack`）からテンプレートを生成し、サービスマネージド型 StackSet で配布します。

**理由**:

- ✅ Session Manager はアカウントとリージョンごとに1つのドキュメントから設定を読むため、すべての組み合わせに配布が必要
- ✅ 後から OU に加わったアカウントにも、デプロイ作業なしで配布される
- ✅ テンプレートはアセットを持たずインラインで渡すため、メンバーアカウントの CDK bootstrap が不要
- ✅ テンプレート内の `AWS::AccountId` と `AWS::Region` により、アカウントごとに S3 プレフィックスが分かれる

**トレードオフ**:

- ❌ StackSets は管理アカウントにはデプロイしない。管理アカウントでインスタンスを動かす場合は、ドキュメントを別途作成する
- ❌ `SSM-SessionManagerRunShell` が既にあるアカウントでは失敗する。失敗の許容数が0なので、操作が止まって原因のアカウントが分かる
- ❌ 自動デプロイはアカウントフィルターを無視する。そのため `accountIds` と `autoDeployment` の併用はパラメータ検証で拒否する

### 3. 各アカウントは自分のプレフィックスにだけ書き込める

まだ存在しないインスタンスロールも受け入れる必要があるため、バケットポリシーは組織内の全プリンシパルを許可します。この条件だけでは、他のアカウントのプレフィックスにも書き込めてしまいます。そこでリソースにポリシー変数を使います。

```typescript
resources: [this.bucket.arnForObjects('${aws:PrincipalAccount}/*')],
conditions: { StringEquals: { 'aws:PrincipalOrgID': props.organizationId } },
```

S3 のブロックパブリックアクセスは有効のままです。`aws:PrincipalOrgID` が固定値であれば、S3 はそのポリシーをパブリックとは判定しません。

### 4. 設定の配布より先に集約先を作る

一元化ルールが複製するのは、ルールの作成後に届いたログだけです。スタックは `OrganizationSetup` → `LogArchive` → `Distribution` の順に依存しているため、集約先の準備前にログが出ることはありません。

集約先のロググループも明示的に作成します。CloudWatch に任せても作成されますが、保持期間が設定されません。

### 5. CloudWatch Logs 方式では Log Archive アカウントを配布対象から外す

集約元と集約先のロググループが同名のため、Log Archive アカウントに配布すると StackSet が失敗します。フィルタータイプ `DIFFERENCE` で除外しています。このアカウント内のインスタンスへのセッションには、アカウント自身の設定が使われます。S3 方式だけの場合は配布対象に含まれます。

### 6. カスタマー管理キーを使わない暗号化

バケットは SSE-S3、ロググループは既定の暗号化です。カスタマー管理キーを使うと、組織内のすべてのインスタンスロールに、別アカウントの KMS キーの権限も必要になります。`cloudWatchEncryptionEnabled` を `false` にしているのも同じ理由で、`true` にするとロググループにカスタマー管理キーが必須になります。

### 7. Well-Architected Framework との対応

| 柱 | 実装 |
| --- | --- |
| **運用上の優秀性** | 1つのアプリから全体を配布し、`check-session-logs.sh` で到達を確認 |
| **セキュリティ** | 別アカウントでの保管、アカウント別プレフィックス、TLS 必須、バージョニング、アクセスログ |
| **信頼性** | StackSet は最初の失敗で停止。スタックの順序でログの欠落を防止 |
| **パフォーマンス効率** | マネージドサービスのみで、ログ転送用の仕組みが不要 |
| **コスト最適化** | 方式ごとに無効化可能。すべてのバケットとロググループに保持期間を設定 |
| **持続可能性** | ログは期限切れで削除。集約元のコピーは短期間だけ保持 |

## コスト最適化

### 月額コストの目安（ap-northeast-1）

単価は DevelopersIO の記事（2026年12月）に記載の値です。保存料金は3年後の定常状態で、CloudWatch Logs が行う圧縮を考慮していないため、上限の目安です。

#### 開発環境（ログ 1 GB/月）

```
S3 保存:                     $0.90  (1 GB × 36か月 × $0.025)
CloudWatch Logs 取り込み:    $0.76  (1 GB × $0.76)
集約元ロググループ:          $0.10  (1 GB × 3か月 × $0.033)
集約先ロググループ:          $1.19  (1 GB × 36か月 × $0.033)
------------------------------------------------------------
合計: S3のみ $0.90 / CloudWatch Logsのみ $2.05 / 両方 $2.95
```

#### 本番環境（ログ 50 GB/月）

```
S3 保存:                     $45.00  (50 GB × 36か月 × $0.025)
CloudWatch Logs 取り込み:    $38.00  (50 GB × $0.76)
集約元ロググループ:           $4.95  (50 GB × 3か月 × $0.033)
集約先ロググループ:          $59.40  (50 GB × 36か月 × $0.033)
------------------------------------------------------------
合計: S3のみ $45.00 / CloudWatch Logsのみ $102.35 / 両方 $147.35
```

S3 のリクエスト料金とアクセスログは含みません。一元化の1つ目のコピーは[無料](https://aws.amazon.com/about-aws/whats-new/2025/09/amazon-cloudwatch-cross-account-cross-region-log-centralization)で、バックアップリージョンを含む2つ目以降は $0.05/GB です。StackSets と設定ドキュメントに料金はかかりません。

### コスト最適化の方法

1. **両方式を使い、集約先ロググループの保持期間を短くする**: `centralRetentionDays: 90` にすると、本番環境の例で集約先ロググループが $59.40 から $4.95 になり、3年分は S3 に残ります。
2. **ログを定期的に検索しないなら CloudWatch Logs 方式を外す**: 本番環境の例で $102.35 の削減になります。

## セキュリティに関する考慮事項

### アクセス制御

- バケットポリシーが許可するのは `s3:PutObject`、`s3:PutObjectAcl`、`s3:GetEncryptionConfiguration` です。メンバーアカウントに読み取りは許可しません。
- `s3:PutObjectAcl` は、別アカウントのバケットに出力する場合に必要と AWS のドキュメントに記載されています。このバケットでは ACL が無効なので、この権限でオブジェクトを公開することはできません。
- すべてのオブジェクトは Log Archive アカウントが所有します（`BucketOwnerEnforced`）。
- インスタンス用ポリシーは、自アカウント・自リージョンのプレフィックスとロググループに限定しています。

### このパターンで対応していないこと

- **セッションログには入力と表示の内容がそのまま残ります。** 機密情報も含まれるため、Log Archive アカウントの読み取り権限を絞ってください。
- **ポートフォワーディングと SSH のセッションは記録されません。** Session Manager から見えるのは、暗号化された、または生のストリームだけです。
- **メンバーアカウントの管理者は、設定ドキュメントの変更や削除、インスタンス用ポリシーの取り外しができます。** ドキュメントは次のようなサービスコントロールポリシーで保護できます（未検証）。

```json
{
  "Effect": "Deny",
  "Action": ["ssm:CreateDocument", "ssm:UpdateDocument", "ssm:UpdateDocumentDefaultVersion", "ssm:DeleteDocument"],
  "Resource": "arn:aws:ssm:*:*:document/SSM-SessionManagerRunShell",
  "Condition": { "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::*:role/stacksets-exec-*" } }
}
```

### CDK Nag への準拠

`npm run test:compliance` で、全スタックとメンバーアカウント用スタックに `AwsSolutionsChecks` を実行します。理由を付けて許容している指摘は2つです。アクセスログ用バケット自身にアクセスログがないこと（`S1`）と、インスタンス用ポリシーのオブジェクトキー、ストリーム名、`logs:DescribeLogGroups` のワイルドカード（`IAM5`）です。

## 前提条件

- **すべての機能**を有効にした AWS Organizations と、Log Archive アカウント
- AWS CLI v2、Node.js 22 以降、AWS CDK 2.x
- **管理アカウント**の管理者権限を持つ、`<PROJECT>-<ENV>` という名前のプロファイル
- 両アカウントの bootstrap。Log Archive アカウントは管理アカウントを信頼する設定にします。

```bash
# 管理アカウント
npx cdk bootstrap aws://<management>/ap-northeast-1 --profile example-dev

# Log Archive アカウント（そのアカウントのプロファイルで実行）
npx cdk bootstrap aws://<log-archive>/ap-northeast-1 --profile <log-archive-profile> \
  --trust <management> \
  --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess
```

### 組織の設定

次の設定には CloudFormation のリソースタイプがないため、管理アカウントから一度だけ実行します。

```bash
# StackSets
aws cloudformation activate-organizations-access --profile example-dev

# CloudWatch Logs 方式のみ
aws organizations enable-aws-service-access \
  --service-principal observabilityadmin.amazonaws.com --profile example-dev
aws organizations register-delegated-administrator --account-id <log-archive> \
  --service-principal observabilityadmin.amazonaws.com --profile example-dev
```

CloudWatch コンソールで有効化した場合は、サービスリンクロールもコンソールが作成します。既に存在するロールについては、`createManagementServiceLinkedRole` と `createCentralizationServiceLinkedRole` を `false` にしてください。

```bash
aws iam get-role --role-name AWSServiceRoleForObservabilityAdmin --profile example-dev
aws iam get-role --role-name AWSServiceRoleForObservabilityAdmin_LogsCentralization --profile <log-archive-profile>
```

### 既存の設定ドキュメント

コンソールで設定を保存したことがあるなど、ドキュメントが既に存在するアカウントではデプロイが失敗します。メンバーアカウントとリージョンごとに確認してください。

```bash
aws ssm get-document --name SSM-SessionManagerRunShell --query Content --output text --profile <member-profile>
```

`InvalidDocument` が返れば問題ありません。内容が返った場合は出力を保存し、残したい設定をパラメータの `session` に移してから、ドキュメントを削除します。StackSet が実行されるまで、そのアカウントのセッションは既定の設定（ログなし）になります。

## デプロイ手順

### 1. 設定

公開リポジトリのため、ID は環境変数で渡します。

```bash
export PROJECT=example ENV=dev
export CDK_DEFAULT_REGION=ap-northeast-1
export ORGANIZATION_ID=o-xxxxxxxxxx
export MANAGEMENT_ACCOUNT_ID=111111111111
export LOG_ARCHIVE_ACCOUNT_ID=222222222222
export TARGET_OU_IDS=ou-xxxx-xxxxxxxx      # カンマ区切り。組織全体なら r-xxxx
export TARGET_ACCOUNT_IDS=333333333333     # 任意: このアカウントだけに配布（自動デプロイなし）
```

最初は `TARGET_ACCOUNT_IDS` に検証用アカウントを1つだけ指定することを推奨します。その他の設定は `parameters/dev-params.ts` にあります。

### 2. デプロイ

```bash
cd infrastructure
npm ci
npm run stage:deploy:all -w workspaces/ssm-session-logs-multi-account
```

### 3. インスタンス用ポリシーのアタッチ

StackSet は各メンバーアカウントに管理ポリシー `<PROJECT>-<ENV>-ssm-session-logs-<Region>` を作成します。**`AmazonSSMManagedInstanceCore` に加えてこのポリシーをインスタンスロールに付けるまで、そのインスタンスのログは出力されません。**

```bash
aws iam attach-role-policy --role-name <instance-role> \
  --policy-arn arn:aws:iam::<member>:policy/example-dev-ssm-session-logs-ap-northeast-1 --profile <member-profile>
```

プライベートサブネットのインスタンスには、S3 と CloudWatch Logs への経路（VPC エンドポイントまたは NAT Gateway）も必要です。

### 4. 確認

メンバーアカウントでセッションを開始し、コマンドを実行して終了します。その後、次を実行します。

```bash
cd workspaces/ssm-session-logs-multi-account
./check-session-logs.sh --project example --env dev \
  --profile <log-archive-profile> --source-account 333333333333
```

スクリプトは読み取り専用です。送信元アカウントの新しいオブジェクト、一元化ルールの状態、集約先の新しいログストリームを表示し、どれかが欠けていれば終了コード1を返します。どのアカウントのログが届いているかは、集約先ロググループに対する次の Logs Insights クエリで確認できます。

```
stats count(*) by @aws.account, @aws.region
```

### 5. 削除

先に、インスタンス用ポリシーをすべてのロールから外します。アタッチされたままのポリシーは IAM が削除を拒否します。

```bash
npm run stage:destroy:all -w workspaces/ssm-session-logs-multi-account   # infrastructure/ で実行
```

- サンプルのため、`bin/` の `isAutoDeleteObject` は `true` です。**スタックと一緒にログも削除されます。** 実際の監査ログでは `false` にしてください。
- サービスリンクロールは他の CloudWatch の機能も使うため残ります。再デプロイの前に、2つの `create...ServiceLinkedRole` パラメータを `false` にしてください。
- 組織の設定も残ります。

## テスト戦略

```
test/
├── unit/         # バケットポリシー、一元化ルール、StackSet の対象、メンバー用テンプレート
├── validation/   # パラメータ検証と境界値
├── compliance/   # cdk-nag
└── snapshot/     # 両方式、S3 のみ、CloudWatch Logs のみの全テンプレート
```

```bash
npm test -w workspaces/ssm-session-logs-multi-account
npm run test:snapshot:update -w workspaces/ssm-session-logs-multi-account
```

StackSet はメンバー用テンプレートを文字列として持ちます。テストではこれを解析し、他のスタックと同じようにリソースを検証しています。

ワークスペースを変更するプルリクエストでは、`.github/workflows/cdk-ci-workspace.yml` がテストを実行します。

## カスタマイズ

### 片方の方式だけを使う

`parameters/dev-params.ts` の `s3` または `cloudWatchLogs` のブロックを削除します。バケット、ロググループ、権限、設定ドキュメントの内容も連動して変わります。

### バケットに書き込める OU を限定する

```typescript
s3: {
  expirationDays: 1095,
  principalOrgPaths: ['o-xxxxxxxxxx/r-xxxx/ou-xxxx-xxxxxxxx/*'],
},
```

### リージョンを追加する

```typescript
targets: { ..., regions: ['ap-northeast-1', 'us-east-1'] },
```

バケットと集約先ロググループはホームリージョンのままです。追加したリージョンの bootstrap は不要です。

### セッションの設定

`session` で、アイドルタイムアウト（1〜60分）、最大セッション時間（1〜1440分）、Linux のシェルプロファイルを全アカウント共通で設定します。

## トラブルシューティング

### 問題: 特定のアカウントで StackSet の操作が失敗する

**症状**: `Distribution` がロールバックし、StackSet の操作にドキュメントまたはロググループが既に存在すると表示される。

**解決方法**: [既存の設定ドキュメント](#既存の設定ドキュメント)を参照してください。該当アカウントは次のコマンドで分かります。

```bash
aws cloudformation list-stack-instances --stack-set-name example-dev-ssm-session-logs \
  --query 'Summaries[?Status!=`CURRENT`].[Account,Region,StatusReason]' --profile example-dev
```

### 問題: セッションは使えるがログが届かない

1. インスタンスロールにインスタンス用ポリシーが付いているか。
2. インスタンスから S3 と CloudWatch Logs に到達できるか。
3. S3 への出力はセッション終了後に行われる。
4. ポートフォワーディングや SSH ではなく、シェルのセッションか。
5. インスタンスの `/var/log/amazon/ssm/errors.log` に、失敗した呼び出しが記録される。

### 問題: メンバーアカウントにはログがあるが、Log Archive アカウントにない

`check-session-logs.sh` がルールの状態を表示します。`TRUSTED_ACCESS_NOT_ENABLED` は組織の設定が不足していることを示します。ルールが正常なら、ログの時刻とルールの作成時刻を比べてください。作成前のログは複製されません。同じロググループを対象とする別の一元化ルールがないかも確認します。

### 問題: サービスリンクロールの作成に失敗する

ロールが既に存在します。対応する `create...ServiceLinkedRole` パラメータを `false` にしてください。

### 問題: 一元化ルールの作成が拒否される

Log Archive アカウントが委任管理者として登録されていないか、信頼されたアクセスが無効です。

## 参考資料

- [Session Manager のログをマルチアカウントで集約する（DevelopersIO）](https://dev.classmethod.jp/articles/ssm-session-manager-logs-multi-account/)
- [Session Manager、S3、CloudWatch Logs の権限を持つ IAM ロール](https://docs.aws.amazon.com/ja_jp/systems-manager/latest/userguide/getting-started-create-iam-instance-profile.html)
- [セッションドキュメントのスキーマ](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-schema.html)
- [複数アカウントのセッションログを1つのバケットに集約する（AWS re:Post）](https://repost.aws/ja/knowledge-center/ssm-s3-bucket-logging-multiple-accounts)
- [クロスアカウント・クロスリージョンのログ一元化](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CloudWatchLogs_Centralization.html)
- [CloudWatch のサービスリンクロール](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/using-service-linked-roles.html)
- [StackSets の自動デプロイ](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/stacksets-orgs-manage-auto-deployment.html)
- [S3 バケットポリシーにおける「パブリック」の意味](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html)
- [ec2-ssm-session-manager](../ec2-ssm-session-manager/README.ja.md): 接続先インスタンスを含む単一アカウントの構成

---

**アーキテクチャレベル**: 300
