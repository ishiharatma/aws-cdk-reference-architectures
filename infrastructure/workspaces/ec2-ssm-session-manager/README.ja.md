# EC2-SSM-SESSION-MANAGER

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-EC2%20%7C%20Systems%20Manager%20%7C%20VPC%20Endpoints%20%7C%20CloudWatch%20Logs%20%7C%20KMS-purple?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#実測結果)にまとめました。

## はじめに

**SSH なし・キーペアなし・パブリック IP なし・踏み台なし・セキュリティグループのインバウンドルールなし** でログインできる EC2 インスタンスです。入口は AWS Systems Manager Session Manager だけで、インターネットへの経路を持たない VPC から VPC エンドポイント経由で接続します。

このパターンで学べること:

- Session Manager に `ssm`・`ssmmessages`・`ec2messages` の 3 つのエンドポイントが必要な理由（`logs`・`kms`・S3 が追加で必要になる場面）
- インスタンスの堅牢化: IMDSv2 必須、暗号化 gp3 ルートボリューム、最小限のインスタンスロール
- `SSM-SessionManagerRunShell` 設定ドキュメントで全セッションを暗号化された CloudWatch Logs に記録する方法
- シェル／ポートフォワーディング用の最小権限オペレーターポリシー
- 踏み台サーバー、Session Manager、EC2 Instance Connect Endpoint の比較

## アーキテクチャ概要

![構成図](./overview.png)

```
  オペレーター (AWS CLI + Session Manager プラグイン / コンソール)
      │  HTTPS (IAM 認証, ssm:StartSession)
      ▼
  AWS Systems Manager (リージョンサービス)
      ▲
      │  HTTPS 443 / インターフェースエンドポイント (プライベート DNS)
┌─────┼──────────────────────────── VPC 10.30.0.0/24 (IGW なし, NAT なし) ────┐
│     │                                                                       │
│  ┌──┴──────────────────────────── Isolated サブネット /28 ───────────────┐  │
│  │                                                                       │  │
│  │  インターフェースエンドポイント (SG: インスタンス SG からの 443 のみ) │  │
│  │   com.amazonaws.<region>.ssm / ssmmessages / ec2messages              │  │
│  │   com.amazonaws.<region>.logs  (セッションログ送信)                   │  │
│  │   com.amazonaws.<region>.kms   (セッションデータ暗号化, 任意)         │  │
│  │        ▲                                                              │  │
│  │        │ 443                                                          │  │
│  │  ┌─────┴──────────────────────────────┐                               │  │
│  │  │ EC2 t4g.nano  Amazon Linux 2023 arm │  SG: インバウンドなし, 443 out│  │
│  │  │ IMDSv2 必須, キーペアなし,          │                               │  │
│  │  │ パブリック IP なし, gp3 暗号化      │──► S3 ゲートウェイエンドポイント│ │
│  │  │ ロール: AmazonSSMManagedInstanceCore│    (エージェント更新, パッチ)  │  │
│  │  └────────────────────────────────────┘                               │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
│  VPC フローログ ──► CloudWatch Logs (KMS)                                   │
└─────────────────────────────────────────────────────────────────────────────┘

  SSM-SessionManagerRunShell (設定) ──► /ssm/session-manager/<project>-<env>
                                        (CloudWatch Logs, KMS CMK, アイドルタイムアウト)
```

## 主なコンポーネント

| コンポーネント | 役割 |
|---|---|
| VPC（Isolated サブネットのみ） | インターネットゲートウェイ・NAT ゲートウェイなし。VPC フローログを暗号化ロググループへ。 |
| インターフェースエンドポイント `ssm`・`ssmmessages`・`ec2messages` | SSM Agent の登録とセッションチャネルの確立に必要な 3 つ。 |
| インターフェースエンドポイント `logs` | SSM Agent がインスタンス内からセッション出力を CloudWatch Logs に送る。 |
| インターフェースエンドポイント `kms`（`encryptSessionData` 時） | SSM Agent がセッションデータキーを復号する。 |
| S3 ゲートウェイエンドポイント | 無料。エージェントが使うリージョンの S3 バケット（エージェント更新、パッチ、Run Command 出力）に届く。 |
| EC2 インスタンス | `t4g.nano` 上の AL2023 arm64、IMDSv2 必須、暗号化 gp3 ルートボリューム、キーペアなし、`AssociatePublicIpAddress: false`。 |
| インスタンスロール | マネージドポリシーは `AmazonSSMManagedInstanceCore` のみ。加えてセッションロググループに限定したインラインポリシー（とキーの `kms:Decrypt`）。 |
| KMS カスタマーマネージドキー | セッションロググループ、フローロググループ、（任意で）セッションデータを暗号化。ローテーション有効。 |
| `SSM-SessionManagerRunShell` ドキュメント | Session Manager の設定: 暗号化チェック付きの CloudWatch ストリーミング、KMS キー、アイドルタイムアウト、最大セッション時間、シェルプロファイル。 |
| オペレーター用マネージドポリシー | このインスタンスに対する `ssm:StartSession`（シェルとポートフォワーディングのドキュメントのみ）と、自分のセッションの終了／再開。誰にもアタッチしていない。 |

## 設計判断

### インバウンドルールが一切ない理由

SSM Agent は Systems Manager のエンドポイントへ **アウトバウンド** の HTTPS 接続を張り、それを維持します。シェルはその通信路を逆向きに流れます。インスタンス *へ* 接続してくるものは何もないので、セキュリティグループにはインバウンドルールが VPC 内からのものも含めて一切ありません。エンドポイント側のセキュリティグループは、インスタンスのセキュリティグループからの 443 だけを受け付けます。

### NAT ゲートウェイではなくエンドポイントにした理由

インターネットに出られない VPC で Session Manager を使う最小構成は `ssm`（登録・コマンド）、`ssmmessages`（セッションのデータチャネル）、`ec2messages`（エージェントのメッセージング）です。セッションを CloudWatch Logs に記録するとエージェント自身がログを書くため `logs` が、セッションデータを KMS で暗号化すると `kms` が追加で必要です。NAT ゲートウェイでも動きますが、インスタンスがインターネット全体に出られるようになり、小規模な単一 AZ 構成ではエンドポイントより高くつきます。

### 443 の 0.0.0.0/0 宛てアウトバウンドでも「閉じている」理由

S3 ゲートウェイエンドポイントはマネージドプレフィックスリスト経由で届きますが、その ID はコンテキストルックアップをしないと分かりません。そこでインスタンスのセキュリティグループは `0.0.0.0/0` への HTTPS を許可しています。Isolated サブネットのルートテーブルにはデフォルトルートがないため、実際に応答できるのはインターフェースエンドポイントと S3 ゲートウェイエンドポイントだけです。後から NAT ゲートウェイを足す場合はこのルールを絞ってください。

### `AmazonSSMManagedInstanceCore`（＋少しだけ）にした理由

SSM Agent 向けに AWS が保守している最小ポリシーで、エージェントに新しいアクションが必要になると AWS が更新します。ただし CloudWatch Logs の権限は **含まれていません**。セッションログには、セッションロググループに対する `logs:CreateLogStream`・`logs:PutLogEvents`・`logs:DescribeLogStreams` と、`cloudWatchEncryptionEnabled: true` でエージェントが行う暗号化チェック用の `logs:DescribeLogGroups`（リソースレベル指定不可）が必要です。これがないとセッション自体は始まりますが、何も記録されません。

### 設定ドキュメントをパラメータで切り替える理由

Session Manager の設定は、アカウント・リージョンごとに 1 つ、`SSM-SessionManagerRunShell` という固定名のドキュメントから読まれます。誰かがコンソールで設定を一度保存していると、このドキュメントは既に存在し、CloudFormation では作成できません。その場合は `session.createPreferencesDocument: false` にして、既存のドキュメントを更新してください（後述）。

### インスタンスの堅牢化

- `requireImdsv2: true` — CDK は起動テンプレート（`MetadataOptions.HttpTokens: required`）で適用します。
- `associatePublicIpAddress: false` — CDK はプライマリネットワークインターフェースを明示的に出力します（`NetworkInterfaces[0].AssociatePublicIpAddress: false`）。
- `keyName` なし: Session Manager なら失くしたりローテーションしたりする SSH キーがありません。
- 暗号化 gp3 ルートボリューム（インスタンスと一緒に削除）。
- ロールを渡しているので `ssmSessionPermissions: false`。指定しないと CDK が同じマネージドポリシーを追加します。

### オペレーターの権限

`ssm:StartSession` はこのインスタンスと 2 つのドキュメント、`SSM-SessionManagerRunShell`（シェル）と `AWS-StartPortForwardingSession` に限定しています。条件キー `ssm:SessionDocumentAccessCheck` により、要求したドキュメントを使う権限があるかを Session Manager が確認します。`TerminateSession`／`ResumeSession` は、タグ `aws:ssmmessages:session-id` の条件で自分のセッションに限定しています。このタグには、Session Manager が呼び出し元の `aws:userid` を設定します。セッション ARN を `session/${aws:userid}-*` で照合する方法は、IAM ロールでは機能しません。セッション ID はロールセッション名で始まりますが、`aws:userid` は `<ロール ID>:<セッション名>` だからです。

## 比較: 踏み台サーバー vs Session Manager vs EC2 Instance Connect Endpoint

| | 踏み台サーバー | Session Manager（本パターン） | EC2 Instance Connect Endpoint |
|---|---|---|---|
| 接続先のインバウンドルール | 踏み台からの SSH | **なし** | エンドポイント SG からの SSH |
| パブリック IP／インターネット経路 | 踏み台にパブリック IP | なし | なし |
| SSH キー | 必要（踏み台と接続先） | 不要 | 自前のキー、または EC2 Instance Connect が送る短命キー |
| インスタンス側のエージェント | 不要 | SSM Agent（AL2023 にプリインストール） | sshd。キー送信方式は `ec2-instance-connect` パッケージ（AL2023 にプリインストール）を使う |
| 認証 | SSH キー（IAM は別途） | IAM | IAM |
| セッションログ | 自前で作る | 標準機能（CloudWatch Logs／S3）、`StartSession` は CloudTrail にも残る | 接続は CloudTrail に残るがコマンドログはなし |
| ポートフォワーディング | SSH トンネル | `AWS-StartPortForwardingSession`／リモートホスト版 | `aws ec2-instance-connect open-tunnel` |
| Windows RDP | 踏み台経由 | 3389 へのポートフォワーディング | 可（トンネル経由の RDP） |
| ランニングコスト | 踏み台インスタンス＋EIP | インターフェースエンドポイント（または NAT ゲートウェイ） | エンドポイント自体は無料 |

目安: **インバウンドルールゼロで監査可能なシェルアクセス** が必要なら Session Manager。SSH／RDP 互換（SSH を話すツール）がエンドポイント料金なしで欲しいなら EC2 Instance Connect Endpoint。踏み台は既存ツールの都合がある場合だけ残します。

## パラメータ

`parameters/dev-params.ts`:

| パラメータ | 既定値 | 説明 |
|---|---|---|
| `vpcCidr` | `10.30.0.0/24` | VPC CIDR（Isolated `/28` サブネット） |
| `maxAzs` | `1` | サブネットとインターフェースエンドポイントの AZ 数（エンドポイントは AZ ごとに課金） |
| `instanceType` | `t4g.nano` | Graviton（arm64）必須。synth 時に検証 |
| `rootVolumeSizeGiB` | `8` | 暗号化 gp3 ルートボリューム |
| `detailedMonitoring` | `false` | 1 分間隔の CloudWatch メトリクス |
| `disableApiTermination` | `false` | 終了保護（本番では有効に） |
| `session.createPreferencesDocument` | `true` | `SSM-SessionManagerRunShell` が既にあるなら `false` |
| `session.idleSessionTimeoutMinutes` | `20` | 1〜60。synth 時に検証 |
| `session.maxSessionDurationMinutes` | `60` | 1〜1440。synth 時に検証 |
| `session.logRetentionDays` | `90` | セッションログの保持期間 |
| `session.encryptSessionData` | `true` | セッションストリームの KMS 暗号化（`kms` エンドポイントを追加） |
| `session.linuxShellProfile` | `cd ~ && exec bash` | Linux セッション開始時に実行するコマンド |

## デプロイと動作確認

```bash
cd infrastructure/workspaces/ec2-ssm-session-manager
npm run test                 # ユニット、スナップショット、cdk-nag
PROJECT=example ENV=dev npm run synth
PROJECT=example ENV=dev npm run stage:deploy:all   # example-dev という名前のプロファイルが必要
```

PC に [AWS CLI 用の Session Manager プラグイン](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) が必要です。出力 `OperatorPolicyArn` を自分のユーザー／ロールにアタッチしてから:

```bash
# シェルセッション（/ssm/session-manager/example-dev に記録）
aws ssm start-session --target <InstanceId>

# ポートフォワーディング: localhost:8080 -> インスタンス:80
aws ssm start-session --target <InstanceId> \
  --document-name AWS-StartPortForwardingSession \
  --parameters portNumber=80,localPortNumber=8080
```

デプロイ後の確認ポイント:

- 数分以内に Fleet Manager でインスタンスが **Online** になる。
- `aws ec2 describe-security-groups` で `example-dev-ssm-instance-sg` にインバウンドルールがない。
- セッションを終了すると、その出力がロググループに残る（セッションごとに 1 ストリーム）。
- 何もしないセッションが 20 分で切断される。

インスタンス経由で別ホスト（例: RDS エンドポイント）へポートフォワーディングする場合は、オペレーターポリシーに `arn:aws:ssm:<region>::document/AWS-StartPortForwardingSessionToRemoteHost` を追加します。

### `SSM-SessionManagerRunShell` が既にある場合

`session.createPreferencesDocument: false` でデプロイしてから、コンソール（Session Manager → 設定 → 編集）か `aws ssm update-document --name SSM-SessionManagerRunShell --content file://prefs.json --document-version '$LATEST'` で既存の設定を新しいロググループに向けます。

## 実測結果

| テスト | 結果 |
| --- | --- |
| デプロイ後のインスタンス | 起動から1分以内に Systems Manager で `Online`。パブリック IP なし、キーペアなし、IMDSv2 必須、インバウンドルール0件 |
| シェルセッション | `ssm-user` で動作し、`This session is encrypted using AWS KMS` と表示。インターネットには出られない |
| オペレーターポリシーだけでのポート80へのポートフォワーディング | インバウンドルールなしで成功 |
| オペレーターポリシー: 別のドキュメント、Run Command | どちらも `AccessDeniedException` |
| オペレーターポリシー: セッションの終了 | 自分のセッションは終了でき、他のユーザーのセッションは終了できない |
| セッションログ | シェルセッションごとに1ストリーム。呼び出し元の ARN と出力を含む JSON |
| 操作しないセッション | 20分12秒後に `Your session timed out due to inactivity` で切断 |
| デプロイ | 約4分 |

- **ポートフォワーディングのセッションは記録されません。** ログストリームができたのはシェルセッションだけでした。
- **未確認**: `createPreferencesDocument: false`、`ResumeSession`、最大セッション時間、IAM ユーザーをオペレーターにした場合。

## コスト見積もり

ap-northeast-1、オンデマンド、1 AZ、軽い利用を想定したおおよその月額です。**あくまで見積もり** なので、AWS Pricing Calculator で確認してください。

| 項目 | 概算 USD／月 |
|---|---|
| インターフェースエンドポイント × 5（ssm, ssmmessages, ec2messages, logs, kms）、1 AZ | 約 51（各 約 0.014/時）＋データ処理料 |
| EC2 t4g.nano | 約 3.9 |
| EBS gp3 8 GiB | 約 0.8 |
| KMS カスタマーマネージドキー | 1 ＋リクエスト料 |
| CloudWatch Logs（セッション、フローログ） | 従量、少額 |
| S3 ゲートウェイエンドポイント、Session Manager 自体 | 0 |
| **合計** | **約 57 ＋従量分** |

コストの大半はエンドポイントで、VPC 内の全インスタンスで共有されるため、インスタンスを増やすほど 1 台あたりは下がります。`encryptSessionData: false` にすると `kms` エンドポイント（約 10／月）がなくなります。

## クリーンアップ

```bash
PROJECT=example ENV=dev npm run stage:destroy:all
```

KMS キーは削除予約（既定の待機期間）され、ロググループはスタックと一緒に削除されます。設定ドキュメントをこのスタックで作った場合、スタック削除で `SSM-SessionManagerRunShell` も消え、Session Manager は既定の設定（ログ記録なし）に戻ります。

## 参考資料

- [AWS Systems Manager Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html)
- [Improve the security of EC2 instances by using VPC endpoints for Systems Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-create-vpc.html)
- [Logging session activity](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-logging.html)
- [Session document schema](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-schema.html)
- [Starting a session (port forwarding)](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html)
- [Connect using EC2 Instance Connect Endpoint](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/connect-using-eice.html)
- [Configure the instance metadata options (IMDSv2)](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-options.html)
