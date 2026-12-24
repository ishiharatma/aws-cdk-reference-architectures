# RDS 自動バックアップのクロスリージョンレプリケーション(東京→大阪) - AWS CDK リファレンスアーキテクチャ

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **ステータス: 仮実装。** テンプレートの合成とテストは通っていますが、まだデプロイしていません。
> 構成図はまだありません。

東京(`ap-northeast-1`)の RDS for PostgreSQL の**自動バックアップを RDS 自身が大阪(`ap-northeast-3`)へ複製**し、DR リージョンでポイントインタイムリストアできるようにします。定期チェックが複製の状態をメトリクスとして発行し、複製の停止・遅延・ソースのバックアップ停止でアラームが上がります。

## 📑 目次

- [アーキテクチャ概要](#️-アーキテクチャ概要)
- [設計判断とベストプラクティス](#-設計判断とベストプラクティス)
- [セキュリティ](#-セキュリティ)
- [デプロイ手順](#-デプロイ手順)
- [テスト戦略](#-テスト戦略)
- [カスタマイズ](#️-カスタマイズ)
- [未検証事項](#️-未検証事項)
- [参考資料](#-参考資料)

## 🏗️ アーキテクチャ概要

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

**判断**: 両スタックで `crossRegionReferences: true`。CDK が大阪の SSM にキー ARN を書き、東京でカスタムリソースが読む。

**トレードオフ**:
- ❌ CDK 管理のカスタムリソースと SSM パラメータが増える。避けたい場合は決定的なエイリアス ARN を使う手もある。

### Well-Architected Framework との対応

- **信頼性**: 別リージョンでのポイントインタイムリカバリ。監視自体も止まれば通知される。
- **セキュリティ**: 両リージョンで CMK、isolated サブネット、IAM DB 認証、最小権限のチェックロール。
- **運用上の優秀性**: 複製の健全性を手作業ではなくメトリクスとアラームで見る。

## 🔒 セキュリティ

- チェックロールが参照できるのはソースインスタンスと DR リージョンの複製バックアップだけで、メトリクスの発行先も自分の名前空間に限定(`cloudwatch:namespace` 条件)。
- アラーム用トピックは KMS 暗号化し、TLS 以外の発行を拒否。キーポリシーはこのアカウントの CloudWatch だけを許可。
- `test/compliance/` で cdk-nag(AwsSolutions)を実行。抑制はサンプル DB(シングル AZ、削除保護なし、既定ポート、シークレットローテーションなし)と CDK のクロスリージョン参照リーダーに限り、それぞれ理由を記載。

## 🚀 デプロイ手順

```bash
cd infrastructure
npm install
export PROJECT=rds-replication-demo
export ENV=dev
npm run bootstrap -w workspaces/rds-automated-backup-replication   # 両リージョン、初回のみ
npm run deploy:all -w workspaces/rds-automated-backup-replication
```

DR リージョン、保持期間、アラームの閾値は `parameters/dev-params.ts` で変更します。サンプルの閾値は仮の値なので、ワークロードの RPO から決めてください。

## 🧪 テスト戦略

```bash
npm test -w workspaces/rds-automated-backup-replication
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

## ⚠️ 未検証事項

- 未デプロイ: 複製の開始までの時間、実際の遅延値、大阪でのリストアは試していません。
- コスト見積もり(複製先のストレージとリージョン間転送)はありません。
- 構成図 `overview.drawio.svg` と `pages/patterns.json` への登録はまだです。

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
