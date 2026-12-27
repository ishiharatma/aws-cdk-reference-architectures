# RDS 自動バックアップのクロスリージョンレプリケーション(東京→大阪) - AWS CDK リファレンスアーキテクチャ

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **デプロイ検証済み**(ap-northeast-1 / ap-northeast-3、2026-12-25)。結果は[実測結果](#-実測結果)を参照。

東京(`ap-northeast-1`)の RDS for PostgreSQL の**自動バックアップを RDS 自身が大阪(`ap-northeast-3`)へ複製**し、DR リージョンでポイントインタイムリストアできるようにします。定期チェックが複製の状態をメトリクスとして発行し、複製の停止・遅延・ソースのバックアップ停止でアラームが上がります。

## 📑 目次

- [アーキテクチャ概要](#️-アーキテクチャ概要)
- [設計判断とベストプラクティス](#-設計判断とベストプラクティス)
- [実測結果](#-実測結果)
- [コスト](#-コスト)
- [セキュリティ](#-セキュリティ)
- [前提条件](#-前提条件)
- [デプロイ手順](#-デプロイ手順)
- [テスト戦略](#-テスト戦略)
- [カスタマイズ](#️-カスタマイズ)
- [トラブルシューティング](#-トラブルシューティング)
- [クリーンアップ](#-クリーンアップ)
- [参考資料](#-参考資料)

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
Stack 1 — DrKey (ap-northeast-3、先にデプロイ)
  複製先の自動バックアップを暗号化する KMS キー(ローテーション有効、RETAIN)

Stack 2 — Primary (ap-northeast-1、Stack 1 に依存)
  VPC(isolated サブネットのみ、NAT なし)+ フローログ
  RDS for PostgreSQL(プライマリリージョンのキーで暗号化)
    AutomaticBackupReplicationRegion   = ap-northeast-3
    AutomaticBackupReplicationKmsKeyId = Stack 1 のキー(crossRegionReferences)
    AutomaticBackupReplicationRetentionPeriod = N 日
  EventBridge スケジュール(rate N 分)→ Lambda「複製チェック」
    rds:DescribeDBInstances(東京)+ rds:DescribeDBInstanceAutomatedBackups(大阪)
    → PutMetricData: ReplicationHealthy / ReplicationLagMinutes / SourceBackupAgeMinutes
  CloudWatch アラーム → SNS(KMS 暗号化)
    不健全(欠損 = 異常扱い)/ 遅延大 / ソースが古い / チェック失敗
```

### 主要コンポーネント

- **`DrKeyStack`** – DR リージョンの KMS キー。KMS キーはリージョン単位なので、複製先にも専用キーが要ります。削除すると複製済みバックアップがすべて読めなくなるため、スタック削除時も残します。
- **`PrimaryStack`** – サンプル DB と複製設定。`DatabaseInstance` にはまだ複製のプロパティがないため、L1 の `CfnDBInstance` に設定しています。
- **`ReplicationMonitoringConstruct`** – 定期チェック(`src/lambda/replication-check/`)、最小権限のロール、4 つのアラーム。

## 🎯 設計判断とベストプラクティス

### 1. AWS Backup のクロスリージョンコピーではなく、RDS ネイティブの自動バックアップ複製を使う

**判断**: RDS 自身に自動バックアップ(スナップショットとトランザクションログ)を DR リージョンへ複製させる。

**理由**:
- ✅ 日次コピーの時点ではなく、数分前程度の時点まで DR リージョンでポイントインタイムリストアできる。
- ✅ AWS Backup による RDS スナップショットのクロスリージョンコピーが失敗するケース(一部のオプショングループなど)でも使える。エンジンごとに RDS と AWS Backup のドキュメントで確認すること。
- ✅ この DB のためにバックアッププランや Vault を管理しなくてよい。

**トレードオフ**:
- ❌ RDS DB インスタンスのみ(Aurora は対象外。Aurora は Global Database か AWS Backup を使う)。対応エンジン・バージョン・リージョンの組み合わせに限られる。
- ❌ Vault Lock や一元的なバックアップポリシーはない。必要なら [aws-backup-cross-region](../aws-backup-cross-region/) を使う(併用も可)。

### 2. 複製が止まっても RDS はイベントを出さないので、定期チェックで監視する

**判断**: Lambda が N 分ごとに両リージョンを読み、メトリクスを発行する。アラームはそのメトリクスを見る。

**理由**:
- ✅ `ReplicationHealthy` は `treatMissingData: breaching`。チェック自体が止まる(発行前に失敗する)と、黙るのではなく複製の故障と同じく通知される。
- ✅ 遅延とソースの鮮度を別アラームにしている。ソースがバックアップを作らなくなっても、複製先が追いついている限り遅延は小さいため、鮮度でも見る。
- ✅ ソースが停止中は登録状態だけを確認するので、計画停止で通知が飛ばない。

**トレードオフ**:
- ❌ 検知は `checkIntervalMinutes × unhealthyChecks` 分遅れる。

### 3. キー ARN はクロスリージョン参照で渡す

**判断**: 両スタックで `crossRegionReferences: true`。このリポジトリの CDK のバージョンでは、CloudFormation の組み込み関数 `Fn::GetStackOutput` として合成され、大阪のスタックの出力を直接読む。

**トレードオフ**:
- ❌ 東京のスタックが大阪のスタックの出力に依存するので、大阪を先にデプロイし、最後に削除する。古いバージョンの CDK は、同じ指定を SSM パラメータとカスタムリソースで実現する。

### 4. トピックポリシーで CloudWatch を明示的に許可する

**判断**: トピックポリシーで `cloudwatch.amazonaws.com` に `sns:Publish` を許可する。

**理由**:
- ✅ `enforceSSL: true` で作られるトピックポリシーは、SNS の既定のポリシーを置き換える。許可がないと、スタックは正常に見えるのにアラームの通知はすべて失敗する。

### Well-Architected Framework との対応

- **信頼性**: 別リージョンでのポイントインタイムリカバリ。監視自体も止まれば通知される。
- **セキュリティ**: 両リージョンで CMK、isolated サブネット、IAM DB 認証、最小権限のチェックロール。
- **運用上の優秀性**: 複製の健全性を手作業ではなくメトリクスとアラームで見る。

## 📊 実測結果

空の PostgreSQL 17.9、`db.t4g.micro`、20 GB で測りました。

| 項目 | 結果 |
| --- | --- |
| プライマリスタックの作成 | 約 14 分 |
| スタック完成後の複製の状態 | `pending` から 3 分以内に `replicating` |
| 大阪側の復旧ポイント | 現在時刻の 11〜17 分前。5 分刻みで進む |
| 複製したバックアップから大阪でリストア | 要求から 11〜14 分で `available`。DR のキーで暗号化される |
| スタックの削除 | 2 分 39 秒。大阪の複製バックアップは `retained` として残る |

- **`unhealthy` アラームは ALARM から始まります。** 欠損を異常として扱い、最初の定期チェックはその後に動くためです。最初の定期チェックが評価され、作成の 18 分後に OK へ戻りました。
- `ReplicationLagMinutes` は、DR 側のコピーをソース自身の最新の復元可能時刻と比べます。両方が同じだけ古ければ 0 です。実際に得られる復旧ポイントは、`check-replication.sh` の "behind now" で見てください。
- **試していないこと**: リストア後のテーブルの中身の比較と、書き込み負荷をかけたときの挙動。

## 💰 コスト

オンデマンド、月 730 時間、既定のパラメータ:

| 項目 | 計算 | USD/月 |
| --- | --- | --- |
| RDS `db.t4g.micro`(東京) | $0.025 × 730 | 18.25 |
| RDS gp3 20 GB | 20 × $0.138 | 2.76 |
| KMS キー(東京 2、大阪 1) | 3 × $1.00 | 3.00 |
| カスタムメトリクス | 3 × $0.30 | 0.90 |
| Secrets Manager | 1 × $0.40 | 0.40 |
| アラーム | 4 × $0.10 | 0.40 |
| **合計** | | **約 25.7** |

複製で増える費用は 2 つあり、どちらも DB の大きさに比例します。東京から大阪への転送が 1 GB あたり $0.09、大阪のバックアップストレージが 1 GB・月あたり $0.095 です。初回に 100 GB をコピーすると、転送は $9.00 です。サンプルを動かす費用は 1 時間あたり約 $0.03 です。

## 🔒 セキュリティ

- チェックロールが参照できるのはソースインスタンスと DR リージョンの複製バックアップだけで、メトリクスの発行先も自分の名前空間に限定(`cloudwatch:namespace` 条件)。
- アラーム用トピックは KMS 暗号化し、TLS 以外の発行を拒否。キーポリシーとトピックポリシーは、このアカウントの CloudWatch だけを許可。
- `test/compliance/` で cdk-nag(AwsSolutions)を実行。抑制はサンプル DB(シングル AZ、削除保護なし、既定ポート、シークレットローテーションなし)、CDK のクロスリージョン参照リーダー、チェックロールの 2 つのワイルドカード(RDS が DR リージョンで生成する複製バックアップの ARN と、リソースレベルの権限がなく名前空間の条件で限定している `cloudwatch:PutMetricData`)に限り、それぞれ理由を記載。

## 📋 前提条件

- Node.js と npm、AWS CLI、`jq`(`check-replication.sh` で使う)、`<project>-<env>` という名前のプロファイル
- 両方のリージョンがサービスコントロールポリシーで許可され、CDK のブートストラップが済んでいること

## 🚀 デプロイ手順

```bash
cd infrastructure
npm install
export PROJECT=<project>
export ENV=dev
npm run bootstrap -w workspaces/rds-automated-backup-replication   # 両リージョン、初回のみ
npm run stage:deploy:all -w workspaces/rds-automated-backup-replication

# DR 側のコピー、遅れ、アラームの状態を表示する
./workspaces/rds-automated-backup-replication/check-replication.sh --project ${PROJECT} --env ${ENV}
```

DR リージョン、保持期間、アラームの閾値は `parameters/dev-params.ts` で変更します。サンプルの閾値は仮の値なので、ワークロードの RPO から決めてください。

## 🧪 テスト戦略

```bash
npm test -w workspaces/rds-automated-backup-replication
# boto3 が必要
python3 -m unittest discover -s workspaces/rds-automated-backup-replication/src/lambda/replication-check -p 'test_*.py'
```

- **ユニット**(`test/unit/`): リージョンとスタック順序、複製設定、isolated サブネット、スケジュール、IAM の名前空間条件、アラームの挙動、パラメータ検証。
- **スナップショット**(`test/snapshot/`): 両テンプレートとリソース数(アセットハッシュはマスク)。
- **コンプライアンス**(`test/compliance/`): cdk-nag AwsSolutions。
- **Python**(`src/lambda/replication-check/test_index.py`): 健全性の判定ロジック(AWS 呼び出しなし)。

## ⚙️ カスタマイズ

- **DR リージョン**: `destinationRegion`。RDS がそのリージョン間の複製に対応していること。
- **保持期間**: `backupRetentionDays`(ソース)と `replicationRetentionDays`(DR)、各 1〜35 日。
- **アラームの感度**: `checkIntervalMinutes`、`unhealthyChecks`、`maxLagMinutes`、`maxSourceAgeMinutes`。
- **既存の DB**: インスタンス ID と ARN を `ReplicationMonitoringConstruct` に渡す。

## 🔧 トラブルシューティング

| 症状 | 確かめること |
| --- | --- |
| `cdk deploy --all` でスタックが見つからない | スタックは `cdk.Stage` の中にある。`'**'` を渡す `stage:deploy:all` を使う |
| DR 側のコピーが `pending` のまま | 最初の数分は正常。続くなら、DR のキーと、エンジンのバージョンがそのリージョン間の複製に対応しているかを確かめる |
| `source-stale` が鳴る | ソースがバックアップを作っていない。`BackupRetentionPeriod` とインスタンスの状態を確かめる |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all -w workspaces/rds-automated-backup-replication
```

スタックを削除しても、DR リージョンには課金の対象が 2 つ残ります。複製されたバックアップ（状態は `retained`、保持期間が終わるまで）と KMS キー（`RETAIN`）です。不要なら、バックアップ、キーの順に削除します。

```bash
aws rds describe-db-instance-automated-backups --region ap-northeast-3 \
  --query "DBInstanceAutomatedBackups[?Status=='retained'].[DBInstanceIdentifier,DBInstanceAutomatedBackupsArn,KmsKeyId]"
aws rds delete-db-instance-automated-backup --region ap-northeast-3 --db-instance-automated-backups-arn <arn>
aws kms schedule-key-deletion --region ap-northeast-3 --key-id <key-arn> --pending-window-in-days 7
```

## 📚 参考資料

- [Replicating automated backups to another AWS Region (Amazon RDS User Guide)](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ReplicateBackups.html)
- [AWS::RDS::DBInstance (CloudFormation)](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-rds-dbinstance.html)
- 関連: [aws-backup-cross-region](../aws-backup-cross-region/)、[multi-region-dr-strategies](../multi-region-dr-strategies/)

## 📄 ライセンス

このプロジェクトはApache License 2.0の下でライセンスされています。詳細は[LICENSE](../../LICENSE)ファイルをご覧ください。

## 👥 コントリビューション

コントリビューションを歓迎します。詳細は[CONTRIBUTING.md](../../CONTRIBUTING.md)をお読みください。

---

**注記**: これはリファレンス実装です。本番環境へデプロイする前に、必ずご自身の要件や組織のポリシーに照らしてレビュー・カスタマイズしてください。
